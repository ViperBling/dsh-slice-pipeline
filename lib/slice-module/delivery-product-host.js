/**
 * The regular product assembly of the team delivery protocol: what a normally loaded plugin may
 * really do.
 *
 * A plugin owns no permission by itself, and neither does this process's memory. This module is the
 * one place that answers what this installation can do and what a person approved for which
 * project:
 *
 * - it reads the host's own services for the facts it can prove (the registered tool definition
 *   object, the session registry, the session-ownership service, the allowed child routes, the
 *   human-question entry) and takes the in-process seams the composition wired (independent person
 *   verification, the trusted persistent record, trusted route classification, write-area authority,
 *   root pairing, trusted reads and trusted originals);
 * - an ordinary question with an approve option, answered for a registered root session, is not
 *   proof of the answering person. Every human operation additionally needs the independent trusted
 *   verifier to re-check the person, the approval original, its scope, its version and its
 *   freshness; without it every enable, upgrade, start, revocation and rollback is refused;
 * - the durable record is the only authority on what is held. Grants, deduplication and revocation
 *   are re-read from the trusted persistent port at every effective point, never from a cached
 *   boolean, and a port that cannot answer is a refusal, never an absence;
 * - the controlled event group is mounted lazily, only on an explicit request from a connected
 *   composition and only for the modules a person approved.
 *
 * @module dsh-slice-pipeline/slice-module/delivery-product-host
 */

import { createHash, randomUUID } from 'node:crypto'
import { readFileSync } from 'node:fs'
import { join } from 'node:path'
import { isAbsolutePath } from '../config.js'
import {
  bindingProblemOf, consentAnswerOf, consentAskFailureOf, consentStateOf, deliveryModeParamOf,
  leadOperationQuestionOf, sliceProtocolGenerationOf
} from './delivery-consent.js'
import { createDeliveryPilotHost } from './delivery-host.js'
import { moduleWriteAreaOf } from './delivery-collaboration.js'
import { isTeamDelivery } from './delivery-contract.js'
import { moduleSuspendedOf, relayBlockedBySuspensionOf, suspensionProblemOf } from './delivery-suspension.js'
import {
  mixedWorkspaceGateOf, resumeWorkspaceGateOf, workspaceAreasOf, workspaceAssignmentOf,
  workspaceStaticEligibilityOf
} from './delivery-workspaces.js'
import { hostSummaryFactsOf, moduleProgressSummaryOf, workspaceModuleGroupsOf } from './delivery-progress.js'
import { pathKey, resolveAbsolute } from './fs-utils.js'
import { assessProjectOwnership } from './module-actions.js'
import { readModule } from './store.js'

/** Every event the controlled group owns; `discarded` exists for the root-pairing relay only. */
const GROUP_EVENTS = [
  'tools/execute', 'subagent/start', 'subagent/end', 'session/event',
  'agent/inbox/inserted', 'agent/inbox/claimed', 'agent/inbox/discarded'
]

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
    label: '受信持久记录端口（acquire / revoke / current / append / entries / reserve）',
    shape: (value) => isPlainObject(value)
      && ['acquire', 'revoke', 'current', 'append', 'entries', 'reserve'].every((method) => typeof value[method] === 'function')
  },
  {
    id: 'route-classification',
    name: 'route',
    label: '受信路由分类（capabilities）',
    shape: (value) => isPlainObject(value) && Array.isArray(value.capabilities) && value.capabilities.length > 0
  },
  {
    id: 'write-boundary',
    name: 'writerGate',
    label: '写区占用权威（claim / verify / requestStop / release）',
    shape: (value) => isPlainObject(value)
      && ['claim', 'verify', 'requestStop', 'release'].every((method) => typeof value[method] === 'function')
  },
  {
    id: 'root-pairing',
    name: 'coordinator',
    label: '双根配对协调器（upgrade / confirm / openExecution）',
    shape: (value) => isPlainObject(value)
      && ['upgrade', 'confirm', 'openExecution'].every((method) => typeof value[method] === 'function')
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

/** Actions that only read; they stay available while writes are sealed. */
const READ_ACTIONS = new Set(['status'])
/** The required items whose proof is this process's own memory of an earlier verified human answer. */
const PROCESS_PROOF_IDS = new Set(['human-approval', 'session-identity'])
/** Actions that record a person's own decision; they need the technical root's grant, not a dispatch. */
const RECORD_ACTIONS = new Set(['decide', 'resolve', 'skip', 'unskip', 'abandon', 'close', 'replan'])
/** The action class that never rides on the grant that authorized the work it takes back. */
const ROLLBACK_ACTIONS = new Set(['revert'])
/** An installation identity is an opaque token of the trusted authority, never a path or a host name. */
const OPAQUE_ID = /^[A-Za-z0-9_-]{8,64}$/

/** One context's live host, so a reload on the same context keeps exactly one group and one index. */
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
 *
 * A cancelled call is not a valid approval: a confirmation only counts while the request that asked for
 * it is alive, and a signal whose state cannot be read at all is treated as no longer alive.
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
 *
 * A module created by the tool carries no top-level generation until it is re-planned: that is the first
 * generation, exactly as the delivery records count it. A record that cannot be read, or one whose
 * generation is not a positive integer, stays unknown instead of being guessed.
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

/** The action class one action belongs to. */
function actionClassOf(action) {
  if (READ_ACTIONS.has(action)) return 'read'
  if (RECORD_ACTIONS.has(action)) return 'record'
  if (ROLLBACK_ACTIONS.has(action)) return 'rollback'
  return 'advance'
}

/** The comparison keys of the workspace roots one module registered. */
function workspaceRootKeysOf(module) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const keys = []
  for (const workspace of Object.values(workspaces)) {
    const root = textOf(workspace?.root)
    if (root === '') continue
    try {
      keys.push(pathKey(root))
    } catch {
      /* an unreadable root is simply not a key */
    }
  }
  return keys
}

/**
 * The static, read-only eligibility of every workspace one module registered.
 *
 * `workspaceStaticEligibilityOf` is the single source of per-area eligibility; this wrapper adds the
 * P4 port facts the host knows and a digest of the static report. It never runs git or p4 and never
 * touches disk, so `status` cannot implicitly send a P4 command. The `p4` block of a P4 area always
 * says `realP4Enabled: false`: even a wired isolated entry is a simulation, never a production grant.
 * @param module - module document
 * @param options - `{ p4Trusted, p4Command, p4Port, p4RealRequested }`
 * @returns `{ workspaces, summary }`
 */
function workspaceReportOf(module, {
  p4Trusted = false, p4Command = false, p4Port = 'missing', p4RealRequested = false
} = {}) {
  let info = null
  try {
    info = workspaceStaticEligibilityOf(module, { p4Trusted, p4Command })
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
        realP4Enabled: false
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

/** One grant as the outside sees it: the reference and the state, never the approval original. */
function publicGrantOf(grant) {
  return {
    id: grant.id,
    kind: grant.kind,
    scope: { ...grant.scope },
    sliceId: grant.sliceId,
    subject: { ...grant.subject },
    executionRootId: grant.executionRootId,
    version: grant.version,
    at: grant.at,
    state: grant.state
  }
}

/** The stable summary of one held operation a write-area authority may store and re-judge. */
function authorizationRecordOf(record, local) {
  return {
    operationId: textOf(record.id),
    kind: textOf(record.kind),
    scope: scopeOf(record.scope),
    version: Number.isSafeInteger(record.version) ? record.version : null,
    subject: isPlainObject(record.subject) ? { ...record.subject } : null,
    ...(local?.executionRootId ? { executionRootId: local.executionRootId } : {})
  }
}

/** An error a caller of the consent seam can map to its own refusal sentence. */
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
 * that is absent, and a seam that declares a non-host source from one that does not.
 * @param options - `{ installation, personVerifier, holdAuthority, route, writerGate, coordinator,
 *   deliveryStrongReview, deliveryOriginalEvidence, sessions, now, logger }`
 * @returns the frozen provider the product host consumes
 */
export function createDeliveryHostProvider(options = {}) {
  const seams = {}
  for (const name of [
    ...SEAM_SPECS.map((spec) => spec.name), 'sessions', 'deliveryWriteEvidence', 'submissionIdentity',
    'legacyWriterFactsOf', 'deliverySuspension', 'deliveryIntegrationEvidence', 'deliveryIsolation',
    // V2.1 remaining: strict P4 / mixed-workspace seams, per-item revert recheck and the matched
    // measurement seam travel the very same trusted path; a regular installation wires none of them.
    'deliveryWorkspaces', 'deliveryRevert', 'deliveryMeasurement', 'deliveryGuidance'
  ]) {
    const value = options?.[name]
    if (value === undefined || value === null) continue
    seams[name] = Object.freeze({ value, source: textOf(value?.source) })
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
 * @param ctx - Cordis context; its services are read for the facts, its events are subscribed only
 *   while a project is authorized
 * @param options - `{ provider }` from `createDeliveryHostProvider` and `inherit` (default true): a
 *   replacement passes `inherit: false`, so the host it replaces releases its listeners and its local
 *   bindings first and nothing it held keeps working under the new one
 * @returns `{ diagnose, requestLeadOperation, requestRollbackAuthorization, admit, attachCoordinator,
 *   toolOptions, sessions, authority, journal, takeover, dispose }`
 */
export function createDeliveryProductHost(ctx, { provider = null, inherit = true } = {}) {
  const seams = isPlainObject(provider?.seams) ? provider.seams : {}
  const installation = isPlainObject(provider?.installation) ? provider.installation : null
  const version = textOf(provider?.version) === '' ? pluginVersion() : textOf(provider.version)
  const clock = typeof provider?.now === 'function' ? provider.now : () => new Date().toISOString()
  const warn = (message) => {
    try {
      provider?.logger?.warn?.(`delivery product host: ${message}`)
    } catch {
      /* a logger failure never changes a decision */
    }
  }
  const ctxObject = ctx !== null && typeof ctx === 'object'

  // A replacement never inherits: the host being replaced releases its group and its local bindings
  // first, so no grant, listener or adapter of the old host keeps working under the new one.
  if (ctxObject && !inherit) {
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
  // A reload on the same context takes the index and the one mounted group over instead of adding a
  // second group; this bookkeeping is lifecycle only and is never an authorization. A host of another
  // installation is never taken over: it releases what it owns and the new one starts clean.
  let previous = ctxObject && inherit ? LIVE_HOSTS.get(ctx) : undefined
  if (previous !== undefined && !sameInstallationOf(previous)) {
    LIVE_HOSTS.delete(ctx)
    try {
      previous.dispose?.()
    } catch {
      /* a host that cannot release must not keep the replacement from being built */
    }
    previous = undefined
  }
  const inherited = previous !== undefined && typeof previous.takeover === 'function' ? previous.takeover() : null
  const grants = inherited?.grants ?? new Map()
  const listeners = inherited?.listeners ?? new Set()
  const facts = inherited?.facts ?? { verifiedAsk: null, resolvedSubject: null }
  let adapter = inherited?.adapter ?? null
  let group = inherited?.group ?? null
  let mountError = inherited?.mountError ?? ''
  // Why the last synchronous read of the durable record could not be judged; it only ever denies.
  let syncReadProblem = inherited?.syncReadProblem ?? ''
  // The pairing coordinator is built from this host's own authority and journal ports, so it can only
  // exist after the host does. A coordinator of the host being replaced keeps no callback: it is
  // released here, and the composition attaches the one that belongs to this host.
  const inheritedCoordinator = inherited?.coordinator ?? null
  if (inheritedCoordinator !== null) {
    try {
      inheritedCoordinator.dispose?.()
    } catch {
      /* a coordinator that cannot release must not keep the replacement from being built */
    }
  }
  let attachedCoordinator = null
  // Cold start: until the durable record has been re-read, no native dispatch of this installation may
  // pass as an ordinary one. The seal holds the bound dispatch tool and is replaced by the real
  // controlled group as soon as the record answers.
  let seal = null
  const sealRefusal = (reason) => ({
    isError: true,
    error: { message: reason, info: { name: 'DeliveryPilotRefusal', code: 'DELIVERY_PILOT_SEALED' } },
    content: [{ type: 'text', text: `Error: ${reason}` }]
  })
  /** Hold every native dispatch of this installation until the controlled scope is proven again. */
  function installSeal() {
    if (disposed || group !== null || seal !== null) return
    if (seams.holdAuthority === undefined || typeof ctx?.on !== 'function') return
    try {
      const dispose = ctx.on('tools/execute', async (exec, next) => {
        // The first thing that arrives after a restart may be an in-flight controlled dispatch: it waits
        // for the record and then goes through the real boundary, or it is refused.
        await ensureRestored()
        if (group !== null && adapter !== null) return adapter.handleExecute(exec, next)
        const toolName = textOf(exec?.name) || textOf(exec?.definition?.name)
        if (toolName !== 'subagent') return next()
        // A record that was read as a whole and holds no controlled scope proves this dispatch ordinary.
        if (restore.attempted && restore.ok) return next()
        return sealRefusal('这个安装刚重启，受控范围还没按持久记录核对完：这次派发没有交给子智能体；'
          + '先按原尝试核对现场，再决定续办')
      })
      if (typeof dispose === 'function') seal = { disposers: [dispose] }
    } catch {
      // A host that cannot hold the dispatch tool is reported by the restore itself: nothing is sealed.
      seal = null
    }
  }
  /** Let go of the seal once the real boundary is mounted, or when this host goes away. */
  function releaseSeal() {
    if (seal === null) return
    for (const dispose of [...seal.disposers].reverse()) {
      try {
        dispose()
      } catch {
        /* a failing disposer must not keep the seal attached */
      }
    }
    seal = null
  }
  // Execution roots this process re-read from the durable association record after a cold restart.
  const reboundRoots = inherited?.reboundRoots ?? new Map()
  // Module directories the durable record still holds after a cold restart, so the controlled dispatch
  // boundary knows them before any person acts again.
  const restoredDirs = inherited?.restoredDirs ?? new Set()
  let restore = inherited?.restore ?? { attempted: false, ok: false, problem: '', scopes: 0 }
  let restoreRun = null
  let restoreSettled = true
  // Operations whose durable state is not settled yet, by operation id. They keep their own reference:
  // a retry resumes them instead of minting a second identity for the same pairing.
  const pendingOperations = inherited?.pendingOperations ?? new Map()
  // Scopes this process stopped authorizing after a person asked to take the grants back. This mark only
  // ever denies; it is never a grant, and a new confirmed operation of the scope clears it.
  const deniedScopes = inherited?.deniedScopes ?? new Set()
  let disposed = false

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

  /** Whether a host on this context belongs to the same installation as this one. */
  function sameInstallationOf(other) {
    try {
      const theirs = other?.installation
      if (!isPlainObject(theirs)) return installation === null
      return installation !== null
        && textOf(theirs.installId) === installation.installId
        && textOf(theirs.hostId) === installation.hostId
    } catch {
      return false
    }
  }

  /** One wired seam, the attached coordinator taking the place of the provider's own entry. */
  function seamOf(name) {
    if (name === 'coordinator' && attachedCoordinator !== null) return { value: attachedCoordinator, source: '' }
    return seams[name]
  }

  /**
   * The value of one optional trusted seam, or undefined when it is absent or self-reported as untrusted.
   * An optional port a composition cannot vouch for is never handed to a write boundary.
   * @param name - the seam name
   * @returns the seam value, or undefined
   */
  function trustedSeamOf(name) {
    const seam = seams[name]
    if (seam === undefined) return undefined
    if (seam.source !== '' && seam.source !== 'host') return undefined
    return seam.value
  }

  /**
   * What the explicit isolated trusted entry wired for strict P4, or why it did not.
   *
   * Strict P4 is never a production capability of this round: the only accepted entry is the isolated
   * trusted port handed in through the explicit composition, carrying both an injected absolute P4
   * command and the trusted parser methods. A port that claims `realP4Enabled: true`, lives outside the
   * trusted source or misses a parser method is refused here; the default installation wires nothing.
   * @returns the facts of the port, with `connected` only when every strict precondition is carried
   */
  function p4PortInfoOf() {
    const seam = seams.deliveryWorkspaces
    const value = isPlainObject(seam?.value) ? seam.value : null
    const trustedSource = seam !== undefined && (seam.source === '' || seam.source === 'host')
    const p4Trusted = isPlainObject(value?.p4Trusted) ? value.p4Trusted : null
    const p4 = isPlainObject(value?.p4) ? value.p4 : null
    const realAsked = value?.realP4Enabled === true
      || p4Trusted?.realP4Enabled === true
      || p4?.realP4Enabled === true
    const reasons = []
    if (seam === undefined) {
      reasons.push('组合没有接入受信逐区核验或严格 P4 端口（deliveryWorkspaces / p4Trusted）')
    } else if (!trustedSource) {
      reasons.push(`逐区核验端口自报来源是「${seam.source}」：试验来源单列，不能作为真实可用`)
    }
    if (realAsked) {
      reasons.push('受信端口声明 realP4Enabled=true：真实 P4 仍禁止，本入口只接受隔离模拟（realP4Enabled 必须缺省或 false）')
    }
    if (seam !== undefined && trustedSource && !realAsked) {
      if (p4Trusted === null) {
        reasons.push('deliveryWorkspaces 没有给出 p4Trusted（受信 P4 身份与归属解析）')
      } else {
        // The strict reads actually call these three parsers; `noHave`, `binary` and `timeoutMs` are
        // optional parts of the same trusted seam and are validated by the strict reader when supplied.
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
    return { seam, value, p4, p4Trusted, trustedSource, realAsked, connected, reasons }
  }

  /**
   * The single executable P4 context of this host.
   *
   * `p4PortInfoOf()` reads the seam as it was handed in and keeps its refusal reasons for diagnostics.
   * Only this function decides what may actually be executed or trusted: while the port is not fully
   * connected it yields no command, no parser and no candidate map, so a gate still requires the
   * isolated pilot path (and refuses an unqualified P4/mixed module) without any raw port reaching a
   * strict reader. `requestOperation`, `admit`, the resume wrapper, `diagnose` and `toolOptions` all
   * take the executable parts from this one place.
   * @returns the raw info plus the executable context (all executable fields null unless connected)
   */
  function p4ExecutionContextOf() {
    const info = p4PortInfoOf()
    const connected = info.connected === true
    return {
      info,
      connected,
      p4: connected ? info.p4 : null,
      p4Trusted: connected ? info.p4Trusted : null,
      pendingChanges: connected && isPlainObject(info.value?.pendingChanges) ? info.value.pendingChanges : null,
      deliveryWorkspaces: connected ? info.value : null,
      context: {
        deliveryPilot: true,
        p4: connected ? info.p4 : null,
        p4Trusted: connected ? info.p4Trusted : null
      }
    }
  }

  /**
   * Whether a failing mixed/P4 gate is exactly "this legacy module lacks its explicit pre-registration
   * on P4 areas that all have a trusted candidate", so an explicit team-v2 enable may reach the
   * original registration branch.
   *
   * This is deliberately narrow: the executable P4 context must be connected; every area's static
   * conditions must pass except the missing `preRegisteredCl` check on a P4 area that has no explicit
   * `preRegistered` object and does carry a trusted positive-integer candidate; assignments must be
   * consistent; and every area that is already statically eligible must have passed the live gate.
   * It never qualifies an area, writes a binding, grants anything or admits a start or a write.
   * @param module - current module document
   * @param gate - the failed `mixedWorkspaceGateOf` answer
   * @param exec - the result of `p4ExecutionContextOf()`
   * @returns true only when the missing explicit binding with a trusted candidate is the sole gap
   */
  function preregistrationOnlyGateFailureOf(module, gate, exec) {
    if (exec?.connected !== true || !isPlainObject(exec.pendingChanges)) return false
    const areas = Array.isArray(gate?.areas) ? gate.areas : []
    if (areas.length === 0) return false
    let staticInfo = null
    let assignment = null
    try {
      staticInfo = workspaceStaticEligibilityOf(module, { p4Trusted: true, p4Command: true })
      assignment = workspaceAssignmentOf(module)
    } catch {
      return false
    }
    if (!isPlainObject(staticInfo) || !Array.isArray(staticInfo.areas)
      || staticInfo.areas.length !== areas.length || assignment.ok !== true) return false
    let needsRegistration = 0
    for (const area of staticInfo.areas) {
      const live = areas.find((item) => textOf(item?.name) === textOf(area?.name)) ?? null
      if (live === null) return false
      const failed = (Array.isArray(area.checks) ? area.checks : [])
        .filter((check) => check.ok !== true).map((check) => textOf(check?.id))
      if (failed.length === 0) {
        // Already statically eligible: only the live qualification can prove identity/mapping/opened.
        if (live.state !== 'qualified') return false
        continue
      }
      if (area.vcs !== 'p4' || failed.length !== 1 || failed[0] !== 'preRegisteredCl') return false
      const candidate = exec.pendingChanges[textOf(area.name)]
      if (!Number.isSafeInteger(candidate) || candidate <= 0) return false
      // A damaged explicit binding object is not "missing": the registration entry refuses it
      // instead of overwriting it, so the host never routes such a record through this narrow path.
      const cls = isPlainObject(module?.cls) ? module.cls : {}
      const record = isPlainObject(cls[textOf(area.name)]) ? cls[textOf(area.name)] : null
      if (record !== null && Object.hasOwn(record, 'preRegistered')) return false
      // The live gate must have failed on exactly that missing pre-registration (anchors and binary
      // passed, no other check failed); otherwise another qualification is missing too.
      const liveFailed = (Array.isArray(live.checks) ? live.checks : [])
        .filter((check) => check.ok !== true).map((check) => textOf(check?.id))
      if (liveFailed.length !== 1 || liveFailed[0] !== 'preRegisteredCl' || live.state === 'qualified') return false
      needsRegistration += 1
    }
    return needsRegistration > 0
  }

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
      syncReadProblem = `没有接入受信持久记录端口的 ${name}：受控写入的同步末核无法判定`
      return null
    }
    try {
      const answer = port[name]({ installation, ...factsIn })
      // A promise is not a synchronous answer: the write could not be judged inside its own lock, so the
      // answer stays unknown and the port is named instead of being treated as connected.
      if (isThenable(answer)) {
        syncReadProblem = `持久记录端口的 ${name} 返回的是异步结果：受控写入的同步末核无法判定`
        return null
      }
      if (!isPlainObject(answer)) {
        syncReadProblem = `持久记录端口的 ${name} 没有返回结构化结果：受控写入的同步末核无法判定`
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
    // A read that claims success without a list is unknown, never an empty scope.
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
   * One real synchronous read of the durable record, judged for shape; it never writes.
   * @param scope - the scope to read, or null when only the shape of the answer matters
   * @returns `{ ok, problem }`; a promise, a malformed answer or a throw is not a connection
   */
  function probeSyncRead(scope) {
    const port = seams.holdAuthority?.value
    try {
      const answer = port.currentSync({ installation, ...(scope === null ? {} : { scope }) })
      if (isThenable(answer)) {
        return { ok: false, problem: '受信持久记录端口的 holdAuthority.currentSync 返回的是异步结果（Promise）：末核必须同步返回，不能开工' }
      }
      if (!isPlainObject(answer)) {
        return { ok: false, problem: '受信持久记录端口的 holdAuthority.currentSync 没有返回结构化结果：末核无法判定，不能开工' }
      }
      // Without a scope only the shape of the answer can be judged: a port that refuses an unnamed scope
      // is not a broken port, and the real scope is read again before anything is asked or written.
      if (scope === null) return { ok: true, problem: '' }
      if (answer.ok !== true) {
        return {
          ok: false,
          problem: `受信持久记录端口的 holdAuthority.currentSync 没有确认这个范围的读取（${textOf(answer.problem) || '状态未知'}）：不能开工`
        }
      }
      if (!Array.isArray(answer.held)) {
        return { ok: false, problem: '受信持久记录端口的 holdAuthority.currentSync 没有给出可核对的持有列表（held）：不能开工' }
      }
      return { ok: true, problem: '' }
    } catch (error) {
      return { ok: false, problem: `受信持久记录端口的 holdAuthority.currentSync 调用失败（${String(error?.message ?? error)}）：不能开工` }
    }
  }

  /** The held start confirmation of one scope, or null. */
  function heldStartOf(records) {
    return records.find((item) => textOf(item.kind) === 'start-confirmation') ?? null
  }

  /** What this installation can prove right now, one item per required capability. */
  function probe(scope = null) {
    const items = []
    const push = (id, state, source, itemFacts = {}, gaps = []) => {
      items.push({ id, required: true, state, source, facts: itemFacts, gaps })
    }
    const userQuestions = serviceOf('userQuestions')
    const agents = serviceOf('agents')
    const subagents = serviceOf('subagents')
    const query = serviceOf('sessionQuery')
    const teams = serviceOf('agentTeams')
    const tools = serviceOf('tools')
    const selection = serviceOf('subagentModelSelection')

    {
      const gaps = []
      if (!offers(userQuestions, 'ask')) gaps.push('宿主没有 userQuestions.ask（问答入口）')
      if (!offers(agents, 'get')) gaps.push('宿主没有 agents.get（活会话登记）')
      if (!offers(subagents, 'rootOf')) gaps.push('宿主没有 subagents.rootOf（会话归属）')
      if (!offers(query, 'readSession')) gaps.push('宿主没有 sessionQuery.readSession（答复会话的记录）')
      const itemFacts = {}
      if (offers(serviceOf('approval'), 'request')) {
        itemFacts.approvalEntry = 'approval.request 存在；它的 allowed-once 没有答复主体，单独不授权'
      }
      if (facts.verifiedAsk !== null) {
        itemFacts.verifiedAt = facts.verifiedAsk.at
        itemFacts.subject = facts.verifiedAsk.rootId
      }
      // A signature and an ordinary question never prove anything; only a verified approval does.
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
        ['agents.create', offers(agents, 'create')],
        ['agents.resume', offers(agents, 'resume')],
        ['subagents.rootOf', offers(subagents, 'rootOf')],
        ['subagents.listDescendants', offers(subagents, 'listDescendants')],
        ['agentTeams.isEnabled', offers(teams, 'isEnabled')],
        ['agentTeams.setEnabled', offers(teams, 'setEnabled')]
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
      let definition = null
      let state = 'missing'
      if (!offers(tools, 'get')) {
        gaps.push('宿主没有 tools.get（已注册工具表）')
      } else {
        try {
          definition = tools.get('subagent')
        } catch (error) {
          gaps.push(`读工具表失败（${String(error?.message ?? error)}）`)
        }
        if (isPlainObject(definition) && textOf(definition.name) === 'subagent') state = 'proven'
        else {
          state = 'signature-only'
          gaps.push('工具表里没有已注册的 subagent definition 对象')
        }
      }
      // A tool table that answers `undefined` for an unregistered tool is a normal answer, not a crash:
      // only a real definition object may be reported as a fact.
      push(
        'native-dispatch',
        state,
        'host',
        isPlainObject(definition) ? { definition: textOf(definition.name) } : {},
        gaps
      )
    }

    {
      const gaps = []
      let routes = null
      let state = 'missing'
      if (!offers(selection, 'allowedRoutes')) {
        gaps.push('宿主没有 subagentModelSelection.allowedRoutes')
      } else {
        try {
          routes = selection.allowedRoutes()
        } catch (error) {
          gaps.push(`读允许路由失败（${String(error?.message ?? error)}）`)
        }
        if (Array.isArray(routes) && routes.length > 0) state = 'proven'
        else {
          state = 'signature-only'
          gaps.push('宿主没有给出任何允许的子智能体路由')
        }
      }
      push('model-routes', state, 'host', Array.isArray(routes) ? { routes: routes.length } : {}, gaps)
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
      const seam = seamOf(spec.name)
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

    // The final check of a controlled write is synchronous. A port that only answers asynchronously, or
    // not at all, leaves every controlled write unknown, so this is part of the start contract itself and
    // is named before any grant or pairing side effect happens. A signature alone proves nothing: the
    // read is really called here, and a promise, a malformed answer or a throw is not a connection.
    {
      const seam = seams.holdAuthority
      const gaps = []
      let state = 'missing'
      if (seam === undefined) {
        gaps.push('组合没有接入受信持久记录端口：受控写入的同步权限读取（holdAuthority.currentSync）无从判定，不能开工')
      } else if (seam.source !== '' && seam.source !== 'host') {
        state = 'experimental'
        gaps.push(`受信持久记录端口自报来源是「${seam.source}」：试验来源单列，不投影为真实可用`)
      } else if (!offers(seam.value, 'currentSync')) {
        gaps.push('受信持久记录端口没有同步权限读取（holdAuthority.currentSync）：受控写入的末核只能在异步读取下判定，不能开工')
      } else {
        const answer = probeSyncRead(scope)
        if (answer.ok) state = 'connected'
        else gaps.push(answer.problem)
      }
      push('sync-permission-read', state, 'composition', {}, gaps)
    }

    // The old path writes the same physical area, so it has to compete for the very same authority. A
    // composition that cannot say which old-path dispatch writes a controlled area leaves that side
    // unproven, and an unproven old writer is never a reason to open a new-protocol start.
    {
      const seam = seams.legacyWriterFactsOf
      const gaps = []
      let state = 'missing'
      if (seam === undefined) {
        gaps.push('组合没有接入旧路写区事实（legacyWriterFactsOf）：旧路没有接到同一个写区权威，缺双向接入，不能开工')
      } else if (seam.source !== '' && seam.source !== 'host') {
        state = 'experimental'
        gaps.push(`旧路写区事实自报来源是「${seam.source}」：试验来源单列，不投影为真实可用`)
      } else if (typeof seam.value !== 'function') {
        gaps.push('旧路写区事实（legacyWriterFactsOf）的形状不完整：不是可调用的方法，缺双向接入，不能开工')
      } else {
        state = 'connected'
      }
      push('legacy-writer-facts', state, 'composition', {}, gaps)
    }

    if (seams.sessions !== undefined) {
      items.push({
        id: 'session-ports',
        required: false,
        state: seams.sessions.source !== '' && seams.sessions.source !== 'host' ? 'experimental' : 'connected',
        source: 'composition',
        facts: {},
        gaps: []
      })
    }
    // These two are optional to load and required for what depends on them: their absence is reported as
    // a gap instead of being filled from a request, a setting or a self-reported name.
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
    // These three ports are optional to load and required for what depends on them. Without them the
    // dependent action is refused as missing evidence; a request, a setting or a self-reported source
    // never fills them in.
    optionalOf('delivery-suspension', 'deliverySuspension', '受信挂起恢复端口（deliverySuspension）',
      '挂起与恢复会按缺证拒绝：没有受信宿主证明停止写入、让位和现场复核，默认封闭',
      (value) => isPlainObject(value)
        && ['approve', 'seal', 'quiesce', 'proveInterruptArea', 'verifyResume', 'finalCheck', 'release']
          .every((method) => typeof value[method] === 'function'))
    {
      const seam = seams.deliveryIntegrationEvidence
      items.push({
        id: 'integration-evidence',
        required: false,
        state: seam === undefined
          ? 'missing'
          : (seam.source !== '' && seam.source !== 'host'
            ? 'experimental'
            : (typeof seam.value === 'function' ? 'connected' : 'signature-only')),
        source: 'composition',
        facts: {},
        gaps: seam === undefined
          ? ['组合没有接入受信集成核对（deliveryIntegrationEvidence）：同一段轮的支线整合按缺证拒绝，不能当成整包交付']
          : []
      })
    }
    optionalOf('isolation-facts', 'deliveryIsolation', '受信隔离写域证明（deliveryIsolation）',
      '每路独立写域不会开放：隔离写者按缺证拒绝，默认只允许单写',
      (value) => typeof value === 'function' || (isPlainObject(value) && typeof value.factsOf === 'function'))
    // The attested submitter is not an extra: without it no round can carry a verified reviewer, so this
    // installation could never finish the review, the report and the acceptance this product path needs.
    // Method presence, source trust and the fact of one real receipt are told apart here.
    {
      const seam = seams.submissionIdentity
      const gaps = []
      const methodPresent = seam !== undefined && typeof seam.value === 'function'
      const sourceTrusted = seam !== undefined && (seam.source === '' || seam.source === 'host')
      let state = 'missing'
      if (seam === undefined) {
        gaps.push('组合没有接入受信交件身份（submissionIdentity）：正式受控审查没有经核实的提交身份，不能开工')
      } else if (!sourceTrusted) {
        state = 'experimental'
        gaps.push(`受信交件身份自报来源是「${seam.source}」：试验来源单列，不投影为真实可用`)
      } else if (!methodPresent) {
        gaps.push('受信交件身份（submissionIdentity）的形状不完整：不是可调用的方法，不能开工')
      } else {
        state = 'connected'
      }
      items.push({
        id: 'submission-identity',
        required: true,
        state,
        source: 'composition',
        facts: {
          methodPresent,
          sourceTrusted,
          // The identity of one real receipt is judged when that receipt arrives; nothing here claims it.
          currentSubmissionFact: 'unknown'
        },
        gaps
      })
    }
    // Strict P4 and the per-area qualification are this round's isolated, explicit trusted entry only.
    // They are optional for a Git-only installation and never gate the old path; a P4 or mixed module
    // without them is reported unqualified by the workspace report (never re-labelled as pure Git).
    {
      const info = p4PortInfoOf()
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
          isolatedExercise: info.connected,
          realP4Enabled: false,
          realP4Allowed: false,
          mode: 'isolated-simulation'
        },
        gaps: [...info.reasons]
      })
    }
    optionalOf('workspace-areas', 'deliveryWorkspaces', '受信逐区资格核验（deliveryWorkspaces）',
      'P4 与混合工作区不会开放：缺受信逐区核验，含 P4 的模块按未资格拒绝、不按纯 Git 放行',
      (value) => isPlainObject(value))
    optionalOf('measurement', 'deliveryMeasurement', '受信测量登记（deliveryMeasurement）',
      '受控检查不登记测量样本；缺失不影响旧流程，也不拿模拟数据补成生产样本',
      (value) => typeof value === 'function')
    optionalOf('strict-revert', 'deliveryRevert', '受信逐件回退复核（deliveryRevert）',
      '严格逐件回退按缺证拒绝：仅隔离显式受信入口可用，普通 revert 不替代失败项',
      (value) => isPlainObject(value) && typeof value.authorizeItem === 'function')
    // Structured minimum guidance reaches the existing guidance check only through this trusted seam;
    // a missing seam or one with an untrusted source keeps the risk-based refusal (no template is ever
    // filled in here, and the seam can only add fields, never lower the frozen risk).
    optionalOf('guidance', 'deliveryGuidance', '受信最低指导（deliveryGuidance）',
      '默认风险的结构化指导只能来自受信组合；缺它或来源不可信时按原风险拒绝，不自动补模板',
      (value) => typeof value === 'function')
    return items
  }

  /** Which required capabilities block a request, and which only block a start. */
  function summary(items) {
    const required = items.filter((item) => item.required)
    const missing = required
      .filter((item) => item.state === 'missing' || item.state === 'experimental')
      .map((item) => item.id)
    const unproven = required.filter((item) => item.state === 'signature-only').map((item) => item.id)
    // What this process itself remembers of an earlier verified answer is not what an action that already
    // rides on a durable record needs: the record is the proof, this memory is only this process's.
    const processProof = unproven.filter((id) => PROCESS_PROOF_IDS.has(id))
    const unprovenRest = unproven.filter((id) => !PROCESS_PROOF_IDS.has(id))
    return {
      missing,
      unproven,
      processProof,
      unprovenRest,
      canRequestAuthorization: missing.length === 0,
      complete: missing.length === 0 && unproven.length === 0,
      completeForHeld: missing.length === 0 && unprovenRest.length === 0
    }
  }

  /** Every module directory this host ever bound or the durable record still holds. */
  function ledgerModuleDirs() {
    const dirs = []
    for (const grant of grants.values()) {
      if (dirs.some((dir) => pathKey(dir) === pathKey(grant.moduleDir))) continue
      dirs.push(grant.moduleDir)
    }
    for (const dir of restoredDirs) {
      if (dirs.some((known) => pathKey(known) === pathKey(dir))) continue
      dirs.push(dir)
    }
    return dirs
  }

  /**
   * The module directory of one scope this host knows locally or restored after a cold start, or ''.
   * It is used by the coordinator's synchronous pause guard to read the current module record; an
   * unknown directory stays empty and the guard is then fail-closed.
   * @param scope - `{ moduleRef, planGeneration }`
   * @returns the module directory, or ''
   */
  function moduleDirOf(scope) {
    const wanted = scopeOf(scope)
    if (wanted === null) return ''
    for (const grant of grants.values()) {
      const dir = textOf(grant?.moduleDir)
      if (dir !== '' && moduleRefOf(dir) === wanted.moduleRef) return dir
    }
    for (const dir of restoredDirs) {
      if (moduleRefOf(dir) === wanted.moduleRef) return dir
    }
    return ''
  }

  /** The controlled-dispatch adapter of this installation, built once and without any listener. */
  function ensureAdapter() {
    if (adapter !== null) return adapter
    if (disposed) return null
    const tools = serviceOf('tools')
    let definition = null
    try {
      definition = offers(tools, 'get') ? tools.get('subagent') : null
    } catch {
      definition = null
    }
    if (!isPlainObject(definition) || textOf(definition.name) !== 'subagent') return null
    try {
      adapter = createDeliveryPilotHost({
        modules: () => ledgerModuleDirs(),
        toolNames: ['subagent'],
        definitions: [definition],
        getSubagents: () => serviceOf('subagents'),
        getTools: () => serviceOf('tools'),
        getModelSelection: () => serviceOf('subagentModelSelection'),
        route: seams.route?.value ?? null,
        authorization,
        writerGate: seams.writerGate?.value ?? null,
        gateFactsOf,
        // The trusted write-boundary observation of one dispatch. It comes from the same composition that
        // wired the write-area authority; without it the module record alone decides, and a second writer
        // is refused instead of being admitted by a claim.
        writerEvidence: typeof seams.deliveryWriteEvidence?.value === 'function'
          ? seams.deliveryWriteEvidence.value
          : null,
        // The facts of one old-path native dispatch that writes a controlled area. Without it the old
        // path keeps its own behaviour and no old writer is ever registered with the authority.
        legacyWriterFactsOf: typeof seams.legacyWriterFactsOf?.value === 'function'
          ? seams.legacyWriterFactsOf.value
          : null,
        now: clock,
        logger: { warn }
      })
    } catch (error) {
      mountError = `受控派发适配器没有建成（${String(error?.message ?? error)}）`
      adapter = null
    }
    return adapter
  }

  /** Mount the one controlled group, or leave nothing behind when any subscription fails. */
  function mountGroup() {
    if (disposed) return { ok: false, problem: '宿主装配已经卸载' }
    if (group !== null) return { ok: true }
    const built = ensureAdapter()
    if (built === null) {
      return {
        ok: false,
        problem: mountError === '' ? '受控派发适配器没有建成（工具表里没有已注册的 subagent definition）' : mountError
      }
    }
    const disposers = []
    let failure = null
    const watch = (event, handler) => {
      if (failure !== null) return
      if (typeof ctx?.on !== 'function') {
        failure = { event, reason: '宿主没有提供事件订阅（ctx.on）' }
        return
      }
      let dispose
      try {
        dispose = ctx.on(event, handler)
      } catch (error) {
        failure = { event, reason: String(error?.message ?? error) }
        return
      }
      if (typeof dispose !== 'function') {
        failure = { event, reason: '宿主没有返回取消订阅的句柄' }
        return
      }
      disposers.push(dispose)
    }
    watch('tools/execute', (exec, next) => built.handleExecute(exec, next))
    watch('subagent/start', (info) => built.onSubagentStart(info))
    watch('subagent/end', (info) => built.onSubagentEnd(info))
    watch('session/event', (session, event) => built.onSessionEvent(session, event))
    // The inbox events reach the pairing coordinator through its own host subscription; this group only
    // forwards them to the controlled dispatch adapter.
    watch('agent/inbox/inserted', (payload) => built.onInboxInserted(payload))
    watch('agent/inbox/claimed', (payload) => built.onInboxClaimed(payload))
    watch('agent/inbox/discarded', () => {})
    if (failure !== null) {
      for (const dispose of disposers.splice(0, disposers.length).reverse()) {
        try {
          dispose()
        } catch {
          /* a failing disposer must not keep the others attached */
        }
      }
      built.dispose()
      adapter = null
      mountError = `订阅「${failure.event}」失败（${failure.reason}）`
      return { ok: false, problem: `受控事件组没有装成：${mountError}；已经订阅的监听已全部撤回` }
    }
    group = { disposers }
    mountError = ''
    releaseSeal()
    return { ok: true }
  }

  /** Mount the group only when this installation really has a controlled scope to serve. */
  function syncGroup() {
    if (disposed) return { ok: false, problem: '宿主装配已经卸载' }
    if (group !== null) return { ok: true }
    if (ledgerModuleDirs().length === 0) return { ok: true }
    return mountGroup()
  }

  /**
   * Rebuild this installation's controlled scope from the durable record after a cold restart.
   *
   * A restart may not turn a controlled request into an ordinary one, so the module directories the record
   * still holds go back into the controlled dispatch boundary and the event group is mounted again before
   * anybody acts. Nothing is re-approved and nothing is re-dispatched: every binding stays unproven until
   * it is re-read by its own identity, and an answer that cannot be read keeps the scope sealed.
   */
  async function restoreFromRecord() {
    if (disposed) return
    restore = { attempted: true, ok: false, problem: '', scopes: 0 }
    const port = seams.holdAuthority?.value
    if (!offers(port, 'entries')) {
      restore.problem = '没有接入受信持久记录端口的 entries：冷启动读不到在途范围，状态未知'
      return
    }
    // One installation-wide read of the record this installation owns; a port that only answers per scope
    // cannot prove what is still in flight, and that is reported instead of being assumed empty.
    const answer = await portCall('entries', { all: true })
    if (answer.ok !== true) {
      restore.problem = `${textOf(answer.problem) || '持久记录端口没有回答在途范围'}；冷启动读不到在途范围，状态未知`
      return
    }
    const wanted = []
    const damaged = []
    const remember = (value) => {
      const scope = scopeOf(value)
      // An entry whose scope cannot be read is damaged data, never an absent scope.
      if (scope === null) {
        damaged.push(value)
        return
      }
      if (wanted.some((item) => sameScope(item, scope))) return
      wanted.push(scope)
    }
    // An omitted field is compatible as long as the other list is explicit and the read is declared
    // whole; a field that is present with another shape (including null) is damaged, never absent.
    const listFieldOf = (value) => {
      if (value === undefined) return { present: false, list: null, damaged: false }
      return Array.isArray(value)
        ? { present: true, list: value, damaged: false }
        : { present: true, list: null, damaged: true }
    }
    const scopesField = listFieldOf(answer.scopes)
    const entriesField = listFieldOf(answer.entries)
    if (scopesField.damaged || entriesField.damaged) {
      restore.problem = '持久记录返回的范围列表形状损坏（提供的 scopes / entries 不是数组）：原范围保持封闭'
      return
    }
    if (!scopesField.present && !entriesField.present) {
      restore.problem = '持久记录没有给出任何范围列表（scopes / entries 都未提供）：原范围保持封闭'
      return
    }
    // Only an explicit statement proves a whole read, and an explicit contradiction always wins: a
    // non-empty list may be one scope of many, and neither may open a scope that was not looked at.
    const declared = (answer.all === true || answer.complete === true) && answer.all !== false && answer.complete !== false
    if (!declared) {
      restore.problem = '持久记录没有声明这次读取覆盖了全部范围（all / complete）：原范围保持封闭'
      return
    }
    for (const item of scopesField.list ?? []) remember(item)
    for (const item of entriesField.list ?? []) {
      // A list element that is not a record is damaged data and is never filtered away.
      if (!isPlainObject(item)) {
        damaged.push(item)
        continue
      }
      remember(item.scope ?? item)
    }
    if (damaged.length > 0) {
      restore.problem = `持久记录返回的 ${damaged.length} 条范围读不出来（数据损坏）：原范围保持封闭`
      return
    }
    const sealed = []
    for (const scope of wanted) {
      const held = await portCall('current', { scope })
      if (held.ok !== true) {
        restore.problem = `${textOf(held.problem) || '持久记录端口没有回答这个范围的现状'}；冷启动不能确认这个范围的在途状态，原范围保持封闭`
        return
      }
      const heldList = held.held
      if (!Array.isArray(heldList)) {
        restore.problem = '持久记录端口没有给出可核对的持有列表（held）：冷启动不能确认在途状态，原范围保持封闭'
        return
      }
      if (heldList.some((item) => !isPlainObject(item) || scopeOf(item.scope) === null)) {
        restore.problem = '持久记录返回的持有记录里有读不出来的条目（数据损坏）：原范围保持封闭'
        return
      }
      // A held record of another scope inside this scope's answer is a contradiction, never an absent
      // hold: nothing of this answer may be counted as an empty scope.
      if (heldList.some((item) => !sameScope(item.scope, scope))) {
        restore.problem = '持久记录返回的持有记录里有不属于所查范围的条目（答复矛盾）：原范围保持封闭'
        return
      }
      const records = heldList
      for (const record of records) {
        const dir = textOf(record?.moduleDir)
        const dirRef = moduleRefOf(dir)
        // A held record whose module directory cannot be read, or names another module than the scope it
        // is filed under, cannot rebuild the controlled boundary: that is damaged or contradictory data and
        // must never restore a wrong directory, never an installation without a held scope.
        if (dirRef === '' || dirRef !== scope.moduleRef) {
          restore.problem = '持久记录返回的持有记录缺了可读且与范围一致的模块目录（moduleDir / moduleRef）：冷启动不能重建受控范围，原范围保持封闭'
          return
        }
        restoredDirs.add(dir)
      }
      // Every per-slice start confirmation may carry its own execution-root association; bind all of
      // them now so the synchronous gate facts of any confirmed Slice answer after a cold restart.
      for (const record of records) {
        if (textOf(record?.kind) === 'start-confirmation') await executionRootOf(record, scope)
      }
      if (heldStartOf(records) !== null) sealed.push(scopeKeyOf(scope))
    }
    if (restoredDirs.size > 0) {
      const mounted = mountGroup()
      if (!mounted.ok) {
        restore.problem = mounted.problem
        return
      }
    } else if (sealed.length > 0) {
      // A held start confirmation without any restorable module directory is a contradiction: the seal
      // must not open while the record still says work is held.
      restore.problem = '持久记录持有开工记录，但没有可重建的受控模块目录：原范围保持封闭'
      return
    } else {
      // The record answered and really holds no controlled scope: nothing of this installation is
      // controlled, so the seal lets ordinary dispatches through again.
      releaseSeal()
    }
    restore = { attempted: true, ok: true, problem: '', scopes: sealed.length }
  }

  /** The cold-start restore of this host; every entry that can act waits for it, and a failed read is retried. */
  function ensureRestored() {
    if (restoreRun === null || restoreSettled) {
      restoreSettled = false
      restoreRun = restoreFromRecord()
        .catch((error) => {
          restore = { attempted: true, ok: false, problem: `冷启动恢复没有完成（${String(error?.message ?? error)}）`, scopes: 0 }
        })
        .finally(() => {
          restoreSettled = true
        })
    }
    return restoreRun
  }

  /** Remove the one controlled group in reverse order. */
  function unmountGroup() {
    if (group === null) return
    for (const dispose of [...group.disposers].reverse()) {
      try {
        dispose()
      } catch {
        /* a failing disposer must not keep the others attached */
      }
    }
    group = null
    try {
      adapter?.dispose()
    } catch {
      /* the adapter's own tables are best-effort on unload */
    }
    adapter = null
  }

  /**
   * The execution root and version one held record is bound to in this process.
   *
   * A binding this process sealed itself wins; after a cold restart the binding is re-read from the
   * durable association record instead of being assumed, and a record without one stays unbound.
   */
  function bindingOf(record) {
    const id = textOf(record?.id)
    const local = grants.get(id)
    if (local !== undefined) {
      return {
        rootId: textOf(local.executionRootId),
        version: Number.isSafeInteger(local.version) ? local.version : null
      }
    }
    const rebound = reboundRoots.get(id)
    return {
      rootId: rebound === undefined ? '' : rebound,
      version: Number.isSafeInteger(record?.version) ? record.version : null
    }
  }

  /**
   * The execution root one held start confirmation is bound to, re-read from the durable record when
   * this process holds no binding itself.
   * @param record - the held start confirmation
   * @param scope - the scope it belongs to
   * @returns the execution root id, or an empty string when no durable association says so
   */
  async function executionRootOf(record, scope) {
    const local = grants.get(textOf(record?.id))
    if (local !== undefined) return textOf(local.executionRootId)
    const cached = reboundRoots.get(textOf(record?.id))
    if (cached !== undefined) return cached
    const answer = await portCall('entries', { scope })
    if (answer.ok !== true || !Array.isArray(answer.entries)) return ''
    const entries = answer.entries.filter(isPlainObject)
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      if (textOf(entry.kind) !== 'execution-root') continue
      if (textOf(entry.operation?.id) !== textOf(record?.id)) continue
      if (textOf(entry.subject?.rootId) !== textOf(record?.subject?.rootId)) continue
      const rootId = textOf(entry.executionRootId)
      if (rootId === '') continue
      reboundRoots.set(textOf(record?.id), rootId)
      return rootId
    }
    return ''
  }

  /**
   * The synchronous project judgement every controlled write asks again inside its own lock.
   *
   * It re-reads the durable record at this very moment; a port without a synchronous read, a version
   * that no longer matches the binding this process knows, or a root that is not live all answer
   * `unknown`, which never authorizes a write.
   */
  function authorization(judged) {
    if (disposed || !isPlainObject(judged)) return 'unknown'
    const callerId = textOf(judged.caller?.id)
    const rootId = textOf(judged.root?.id)
    if (callerId === '' || rootId === '') return 'unknown'
    if (callerId !== rootId) return 'unauthorized'
    const moduleRef = moduleRefOf(judged.moduleDir)
    const planGeneration = judged.planGeneration === undefined || judged.planGeneration === null
      ? moduleGenerationOf(judged.module)
      : (Number.isSafeInteger(judged.planGeneration) && judged.planGeneration >= 1 ? judged.planGeneration : null)
    if (moduleRef === '' || planGeneration === null) return 'unknown'
    if (isDenied({ moduleRef, planGeneration })) return 'unauthorized'
    const held = holdStateSync({ moduleRef, planGeneration })
    if (held === null) return 'unknown'
    const sliceId = textOf(judged.sliceId)
    const record = held.records.find((item) => textOf(item.kind) === 'start-confirmation'
      && (textOf(item.sliceId) === '' || sliceId === '' || textOf(item.sliceId) === sliceId))
    if (record === undefined) return 'unauthorized'
    const bound = bindingOf(record)
    if (bound.rootId === '' || bound.rootId !== rootId) return 'unauthorized'
    if (Number.isSafeInteger(record.version) && bound.version !== record.version) return 'unknown'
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

  /**
   * The synchronous judgement of one own confirmation: a design confirmation or an acceptance.
   *
   * It is asked again inside the lock with the record the write is about to publish, so a confirmation
   * that was taken back, or one that belongs to another module version, stops that write. It answers for
   * these two kinds only and can never be reused by another business.
   */
  function ownConfirmationAuthorization(judged) {
    if (disposed || !isPlainObject(judged)) return 'unknown'
    const kind = textOf(judged.kind)
    if (kind !== 'design-confirmation' && kind !== 'acceptance') return 'unauthorized'
    const callerId = textOf(judged.caller?.id)
    const rootId = textOf(judged.root?.id)
    if (callerId === '' || rootId === '' || callerId !== rootId) return 'unauthorized'
    const moduleRef = moduleRefOf(judged.moduleDir)
    const planGeneration = judged.planGeneration === undefined || judged.planGeneration === null
      ? moduleGenerationOf(judged.module)
      : (Number.isSafeInteger(judged.planGeneration) && judged.planGeneration >= 1 ? judged.planGeneration : null)
    if (moduleRef === '' || planGeneration === null) return 'unknown'
    if (isDenied({ moduleRef, planGeneration })) return 'unauthorized'
    const held = holdStateSync({ moduleRef, planGeneration })
    if (held === null) return 'unknown'
    const sliceId = textOf(judged.sliceId)
    const revision = Number.isSafeInteger(judged.revision) ? judged.revision : null
    // The record has to name this very Slice, and it has to come from a root of this pairing: the caller
    // itself, the bound execution root, or a technical root that holds an upgrade grant of this scope.
    // A record another root obtained is never consumed, whatever the caller is.
    const start = held.records.find((item) => textOf(item.kind) === 'start-confirmation'
      && (textOf(item.sliceId) === '' || sliceId === '' || textOf(item.sliceId) === sliceId))
    const bound = start === undefined ? null : bindingOf(start)
    const executionRootId = bound === null ? '' : bound.rootId
    const technicalRoots = new Set(held.records
      .filter((item) => textOf(item.kind) === 'upgrade')
      .map((item) => textOf(item.subject?.rootId))
      .filter((id) => id !== ''))
    const originOk = (item) => {
      const origin = textOf(item.subject?.rootId)
      if (origin === '') return false
      if (origin === rootId) return true
      return rootId === executionRootId && executionRootId !== ''
        && (origin === executionRootId || technicalRoots.has(origin))
    }
    const record = sliceId === '' ? undefined : held.records.find((item) => textOf(item.kind) === kind
      && textOf(item.sliceId) === sliceId
      && originOk(item)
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

  /**
   * The installation and authorization facts one write-area admission is judged against.
   *
   * Only a held start confirmation of this module, this generation and this Slice, bound to the
   * execution root that really registered the write, matches; an upgrade grant, another generation or
   * a missing execution root never becomes this write's authorization. A rollback needs its own record,
   * and the old path gets nothing but the host's own fact that this session is a live root.
   */
  function writerGateFactsOf(input = {}) {
    const moduleRef = moduleRefOf(input.moduleDir)
    const planGeneration = input.planGeneration === undefined || input.planGeneration === null
      ? moduleGenerationOf(input.module)
      : (Number.isSafeInteger(input.planGeneration) && input.planGeneration >= 1 ? input.planGeneration : null)
    const wanted = textOf(input.sliceId) || textOf(input.slice?.id)
    const executionRootId = textOf(input.session)
    const phase = textOf(input.phase)
    const intent = textOf(input.intent) !== ''
      ? textOf(input.intent)
      : (phase === 'candidate' ? 'candidate' : (phase === 'revert' ? 'revert' : 'write'))
    const protocol = textOf(input.protocol) !== ''
      ? textOf(input.protocol)
      : (isTeamDelivery(input.slice) ? 'team-v2' : 'legacy')
    const scope = moduleRef === '' || planGeneration === null ? null : { moduleRef, planGeneration }
    const facts = {
      installation: installation === null ? null : { ...installation },
      authorization: null,
      phase,
      intent,
      protocol,
      moduleRef,
      planGeneration,
      sliceId: wanted,
      attemptId: textOf(input.attemptId),
      taskId: textOf(input.taskId),
      requestId: textOf(input.requestId),
      sessionId: executionRootId
    }
    // The optional isolation port is asked only after the authorization facts are settled: its proof
    // binds the same module, generation, Slice, task, attempt, request, session and authorization. A
    // throw, a thenable or a non-object answer is an invalid proof, never a normal writer.
    const finish = (value) => {
      const port = trustedSeamOf('deliveryIsolation')
      if (port === undefined || port === null) return value
      let factsOf = null
      if (isPlainObject(port) && typeof port.factsOf === 'function') factsOf = port.factsOf
      else if (typeof port === 'function') factsOf = port
      if (factsOf === null) {
        value.isolation = { invalid: true, problem: '受信隔离端口没有 factsOf 方法：这一笔不能按普通写者降级' }
        return value
      }
      const context = {
        ...input,
        moduleDir: textOf(input.moduleDir),
        moduleRef,
        planGeneration,
        sliceId: wanted,
        session: executionRootId,
        taskId: textOf(input.taskId),
        attemptId: textOf(input.attemptId),
        requestId: textOf(input.requestId),
        phase,
        intent,
        protocol,
        authorization: value.authorization,
        installation: value.installation,
        facts: value
      }
      let proof = null
      try {
        proof = factsOf.call(port, context)
      } catch (error) {
        value.isolation = { invalid: true, problem: `隔离观察失败：${String(error?.message ?? error)}` }
        return value
      }
      if (isThenable(proof)) {
        value.isolation = { invalid: true, problem: '隔离观察必须同步返回；异步结果不能作为证明' }
        return value
      }
      if (proof === null || proof === undefined) return value
      if (!isPlainObject(proof)) {
        value.isolation = { invalid: true, problem: '隔离观察没有返回对象证明' }
        return value
      }
      value.isolation = proof
      return value
    }
    if (scope !== null && isDenied(scope) && intent !== 'revert') return finish(facts)
    // The old path holds no delivery grant. What the authority may judge is the host's own fact that this
    // very session is a live root of this installation, for this module and this generation; anything the
    // host cannot answer right now stays null, and the authority then refuses.
    if (protocol === 'legacy') {
      if (executionRootId === '') return finish(facts)
      const module = isPlainObject(input.module) ? input.module : null
      if (module === null || (typeof module.closedAt === 'string' && module.closedAt !== '')) return finish(facts)
      const agents = serviceOf('agents')
      let live = null
      try {
        live = offers(agents, 'get') ? agents.get(executionRootId) : null
      } catch {
        live = null
      }
      if (!isPlainObject(live) || textOf(live.id) !== executionRootId) return finish(facts)
      const subagents = serviceOf('subagents')
      if (!offers(subagents, 'rootOf')) return finish(facts)
      let root = null
      try {
        root = subagents.rootOf(live)
      } catch {
        return finish(facts)
      }
      // A root check that cannot be answered synchronously is unknown, never a root.
      if (isThenable(root)) return finish(facts)
      const rootId = textOf(root?.id) || textOf(root?.session?.id)
      if (rootId === '' || rootId !== executionRootId) return finish(facts)
      return finish({
        ...facts,
        authorization: {
          kind: 'legacy-root-session',
          protocol: 'legacy',
          installId: installation === null ? '' : installation.installId,
          hostId: installation === null ? '' : installation.hostId,
          moduleRef,
          planGeneration,
          sessionId: executionRootId
        }
      })
    }
    const held = scope === null ? null : holdStateSync(scope)
    if (held === null) return finish(facts)
    // A rollback never rides on the start confirmation: it needs its own record for this caller, and
    // without one the authority is handed nothing it could accept.
    if (intent === 'revert') {
      const rollback = held.records.find((item) => textOf(item.kind) === 'rollback'
        && (textOf(item.sliceId) === '' || wanted === '' || textOf(item.sliceId) === wanted)
        && textOf(item.subject?.rootId) !== ''
        && textOf(item.subject?.rootId) === executionRootId)
      return finish(rollback === undefined ? facts : { ...facts, authorization: authorizationRecordOf(rollback, null) })
    }
    const record = held.records.find((item) => textOf(item.kind) === 'start-confirmation'
      && (textOf(item.sliceId) === '' || wanted === '' || textOf(item.sliceId) === wanted))
    const bound = record === undefined ? null : bindingOf(record)
    const matched = record !== undefined
      && bound !== null
      && bound.rootId !== ''
      && executionRootId !== ''
      && bound.rootId === executionRootId
    return finish(matched
      ? { ...facts, authorization: authorizationRecordOf(record, { executionRootId: bound.rootId }) }
      : facts)
  }

  /**
   * The same facts for the adapter's own start and handover admissions.
   *
   * A built-in attempt binds its own session and attempt reference, and nothing else may replace them.
   * An old-path hold has no attempt: its session, phase, intent and protocol are host facts the legacy
   * adapter forwarded from the trusted writer observation, never a model parameter. Only when no
   * attempt object is present are those legacy fields read.
   */
  function gateFactsOf(input = {}) {
    const {
      moduleDir, module, slice, attempt, action,
      sliceId, planGeneration, session, taskId, attemptId, requestId, phase, intent, protocol
    } = isPlainObject(input) ? input : {}
    const fromAttempt = isPlainObject(attempt)
    // The bindings an isolation observation cross-checks: a built-in attempt carries its own task,
    // request and attempt identity, and its admission is a write of the new protocol. Leaving them
    // empty made the gate facts unable to bind any per-writer isolation proof.
    const protocolOf = textOf(protocol) !== ''
      ? textOf(protocol)
      : (isTeamDelivery(slice) ? 'team-v2' : 'legacy')
    const phaseOf = textOf(phase) || textOf(action) || (fromAttempt ? 'start' : 'register')
    const intentOf = textOf(intent) !== ''
      ? textOf(intent)
      : (phaseOf === 'candidate' ? 'candidate' : (phaseOf === 'revert' ? 'revert' : 'write'))
    return writerGateFactsOf({
      moduleDir,
      module,
      slice,
      planGeneration: fromAttempt
        ? moduleGenerationOf(module)
        : (Number.isSafeInteger(planGeneration) && planGeneration >= 1 ? planGeneration : moduleGenerationOf(module)),
      sliceId: fromAttempt ? textOf(slice?.id) : (textOf(sliceId) || textOf(slice?.id)),
      session: fromAttempt ? textOf(attempt?.session) : textOf(session),
      attemptId: fromAttempt ? (textOf(attempt?.attemptId) || textOf(attemptId)) : textOf(attemptId),
      taskId: fromAttempt ? (textOf(attempt?.taskId) || textOf(taskId)) : textOf(taskId),
      requestId: fromAttempt ? (textOf(attempt?.requestId) || textOf(requestId)) : textOf(requestId),
      phase: phaseOf,
      intent: intentOf,
      protocol: protocolOf
    })
  }

  /** The real root session behind one claimed caller, judged only by the host's own services. */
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
      return { ok: false, problem: '这次调用不是根会话发起的：子智能体或委派调用不能替根会话发起人工操作' }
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
  async function askHuman({ subject, signal, question, kind, scope = null, version = null, moduleDir = '' }) {
    const userQuestions = serviceOf('userQuestions')
    if (!offers(userQuestions, 'ask')) {
      return {
        ok: false,
        code: 'NO_ENTRY',
        problem: '宿主没有问答入口（userQuestions.ask）；approval.request 的 allowed-once 没有答复主体，不能单独授权'
      }
    }
    const verifier = seams.personVerifier?.value
    if (!offers(verifier, 'verify')) {
      return {
        ok: false,
        code: 'NO_VERIFIER',
        problem: '没有独立复核本人、审批原件、范围、版本与即时性的可信提供方；普通问答和根登记不构成授权'
      }
    }
    if (signal?.aborted === true) return { ok: false, code: 'ASK_ABORTED', problem: '这次调用在发起人工确认前已经中断' }
    let answer = null
    try {
      answer = await userQuestions.ask({ agent: subject.agent, signal, questions: [question] })
    } catch (error) {
      return { ok: false, code: textOf(error?.code) || 'ASK_FAILED', problem: consentAskFailureOf(error) }
    }
    if (signal?.aborted === true) return { ok: false, code: 'ASK_ABORTED', problem: '人工确认过程中这次调用被中断；答复作废' }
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
        moduleDir,
        scope,
        version,
        at: clock(),
        signal
      })
    } catch (error) {
      return { ok: false, code: 'VERIFY_FAILED', problem: `独立复核没有完成（${String(error?.message ?? error)}）；不写任何授予` }
    }
    // A cancelled call is not a valid approval: the answer that came back while the request was already
    // aborted never reaches the durable record, whatever the verifier says about it.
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

  /** The grants of one project scope this process knows, newest last. */
  function grantsInScope(scope) {
    const wanted = scopeOf(scope)
    if (wanted === null) return []
    return [...grants.values()].filter((item) => sameScope(item.scope, wanted))
  }

  /**
   * The operations of one scope whose durable state is not settled yet, re-read from the record itself.
   * @param scope - `{ moduleRef, planGeneration }`
   * @returns `{ known, operations, problem }`; a record that cannot be read is never an empty list
   */
  async function pendingOperationsOf(scope) {
    const answer = await portCall('entries', { scope })
    if (answer.ok !== true || !Array.isArray(answer.entries)) {
      return { known: false, operations: [], problem: textOf(answer.problem) || '持久记录没有返回条目列表' }
    }
    const entries = answer.entries.filter(isPlainObject)
    const resolved = new Set(entries
      .filter((entry) => textOf(entry.kind) === 'operation-resolved')
      .map((entry) => textOf(entry.operation?.id))
      .filter((id) => id !== ''))
    const operations = []
    for (let index = entries.length - 1; index >= 0; index -= 1) {
      const entry = entries[index]
      if (textOf(entry.kind) !== 'operation-pending') continue
      const id = textOf(entry.operation?.id)
      if (id === '' || resolved.has(id)) continue
      if (operations.some((item) => item.id === id)) continue
      operations.push({ id, kind: textOf(entry.operation?.kind), stage: textOf(entry.stage), problem: textOf(entry.problem) })
    }
    return { known: true, operations, problem: '' }
  }

  /** Whether the durable record really binds one held operation to an execution root. */
  async function associationOf(scope, operationId) {
    const answer = await portCall('entries', { scope })
    if (answer.ok !== true || !Array.isArray(answer.entries)) {
      return { known: false, bound: false, problem: textOf(answer.problem) || '持久记录没有返回条目列表' }
    }
    const bound = answer.entries.filter(isPlainObject).some((entry) => textOf(entry.kind) === 'execution-root'
      && textOf(entry.operation?.id) === operationId
      && textOf(entry.executionRootId) !== '')
    return { known: true, bound, problem: '' }
  }

  /** Record one operation as unsettled, seal the write side of its scope and keep its own reference. */
  async function markPending(grant, problem, stage) {
    const at = clock()
    pendingOperations.set(grant.id, {
      id: grant.id,
      kind: grant.kind,
      scope: { ...grant.scope },
      subject: { ...grant.subject },
      problem,
      stage,
      at
    })
    // Nothing of this scope may write until the very operation is settled: the durable grant may still
    // stand, and an unproven pairing must never become a working start state.
    deniedScopes.add(scopeKeyOf(grant.scope))
    await journalAppend(grant.scope, {
      kind: 'operation-pending',
      operation: { id: grant.id, kind: grant.kind },
      scope: grant.scope,
      subject: grant.subject,
      at,
      stage,
      problem
    })
    return {
      ok: false,
      unknown: true,
      operationId: grant.id,
      problem: `${problem}；这次操作按原编号 ${grant.id} 保留为未决，写入面已经封住：`
        + '先按原操作编号核对或续办，不要用新的操作重新发起'
    }
  }

  /** Settle one pending operation in the record, so a later request stops resuming it. */
  async function resolvePending(scope, operationId, how) {
    pendingOperations.delete(operationId)
    await journalAppend(scope, {
      kind: 'operation-resolved',
      operation: { id: operationId },
      scope,
      at: clock(),
      how
    })
  }

  /** Whether one module registered a root another module's held start confirmation also covers. */
  async function overlapsHeldRoot(module, ownRef) {
    const roots = workspaceRootKeysOf(module)
    if (roots.length === 0) return false
    for (const grant of grants.values()) {
      if (grant.kind !== 'start-confirmation' || grant.state !== 'active') continue
      if (pathKey(grant.moduleDir) === ownRef) continue
      for (const root of Array.isArray(grant.project?.roots) ? grant.project.roots : []) {
        const key = textOf(root?.root)
        if (key === '') continue
        try {
          if (roots.includes(pathKey(key))) return true
        } catch {
          /* an unreadable root is simply not a key */
        }
      }
    }
    return false
  }

  /**
   * The project binding an already held grant stored, when a fresh ownership probe cannot run.
   *
   * This is only for the two stop-loss operations (revoke and rollback): qualification of a P4/mixed
   * project may be unreadable right now, and taking a grant back must still be possible. The record must
    * be of this very module directory, module name and plan generation, so a stored binding never
    * becomes authority for this project at another plan generation or for another project.
   * @param scope - `{ moduleRef, planGeneration }`
   * @param module - current module document
   * @param moduleDir - current module directory
   * @returns the stored binding, or null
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
   * The project binding of one human operation: a fresh ownership probe when it can run, or for the
   * stop-loss kinds the binding the already held grant stored when P4/mixed qualification is unreadable.
   *
   * A `revoke` that already has a held grant of this same module and plan generation uses that stored
   * binding first: taking the grant back is the stop-loss and must not wait on P4 at all. A revoke with
   * no such binding, and every other operation (including rollback), still probes the current ownership
   * first; the stored binding remains only a fallback for those stop-loss kinds.
   * @param options - `{ module, moduleDir, scope, stopLoss, kind, p4Context }`
   * @returns `{ ok, binding?, stored?, problem? }`
   */
  async function operationBindingOf({ module, moduleDir, scope, stopLoss, kind = '', p4Context }) {
    if (stopLoss === true && kind === 'revoke') {
      const stored = await storedBindingOf(scope, module, moduleDir)
      if (stored !== null) return { ok: true, binding: stored, stored: true }
    }
    const fresh = await assessProjectOwnership({ module, moduleDir, context: p4Context })
    if (fresh.ok) return { ok: true, binding: fresh.binding }
    if (stopLoss) {
      const stored = await storedBindingOf(scope, module, moduleDir)
      if (stored !== null) return { ok: true, binding: stored, stored: true }
    }
    return { ok: false, problem: fresh.problem }
  }

  /** One seam call that never throws a business error into the host. */
  async function callSeam(fn, facts, owner = null) {
    if (typeof fn !== 'function') return { ok: false, problem: '接入提供方没有这个方法' }
    try {
      const answer = await fn.call(owner, facts)
      return isPlainObject(answer) ? answer : { ok: false, problem: '接入提供方没有返回结构化结果' }
    } catch (error) {
      return { ok: false, problem: String(error?.message ?? error) }
    }
  }

  /**
   * Ask a person for one operation and re-read everything that must still hold before it counts.
   * @param request - `{ agent, moduleDir, sliceId, expectedRevision, signal }`
   * @param kind - one of `upgrade`, `start-confirmation`, `revoke`, `rollback`
   * @returns `{ ok, problem }` or the prepared operation
   */
  async function requestOperation(request, kind) {
    if (disposed) return { ok: false, problem: '宿主装配已经卸载' }
    // A cold restart re-reads what the record still holds before any person is asked again.
    await ensureRestored()
    const items = probe()
    const state = summary(items)
    const identityReady = items.every((item) => !['human-approval', 'session-identity', 'person-verification'].includes(item.id)
      || item.state !== 'missing')
    // Stopping and taking back stay possible when the main chain is incomplete; starting may not.
    if (kind === 'revoke' || kind === 'rollback') {
      if (!identityReady) return { ok: false, problem: '宿主没有问答入口、会话身份服务或独立本人复核，撤权与止损也无法发起' }
    } else if (!state.canRequestAuthorization) {
      return { ok: false, problem: `宿主能力不齐，不能发起人工操作：${state.missing.join('、')}` }
    } else if (restore.attempted && !restore.ok) {
      // A cold start whose record could not be read as a whole proves nothing about what is still in
      // flight: asking a person for a new grant on top of that could turn a partial read into an ordinary
      // installation. Taking grants back and the independent stop-loss stay open in the branch above.
      return {
        ok: false,
        problem: `${restore.problem || '冷启动恢复没有完成'}；在按持久记录核对完在途范围之前，不能发起 ${kind}`
      }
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
    // Pause rules bind a human operation at the host itself, not only at the tool entry: a stop-loss
    // revoke always passes, while a stopping or suspended scope only admits the interrupting Slice's own
    // start / design / acceptance confirmation. Upgrade and rollback stay refused while suspended, and a
    // cross-root relay never takes this path (the relay entry refuses it before resolving the caller).
    const suspensionBlock = suspensionProblemOf(module, {
      action: 'host-operation',
      sliceId,
      params: { leadOperation: kind }
    })
    if (suspensionBlock !== null && suspensionBlock !== undefined && String(suspensionBlock) !== '') {
      return { ok: false, problem: suspensionBlock }
    }
    const scope = { moduleRef, planGeneration: generationOf(module) }
    const slice = sliceOf(module, sliceId)
    if (sliceId !== '' && slice === null) {
      return { ok: false, problem: `模块里没有 ${sliceId} 这一片；没有发起人工确认` }
    }
    // Stop-loss operations (revoke, rollback) never wait on P4 qualification: taking a grant back must stay
    // available even when the P4 server or its trusted port cannot answer. Every other operation on a
    // module that is not pure Git re-proves per-area eligibility before a person is asked; a missing seam
    // keeps it unqualified without starting a P4 process or re-labelling the module as pure Git.
    const stopLoss = kind === 'revoke' || kind === 'rollback'
    const p4Context = p4ExecutionContextOf().context
    if (!stopLoss) {
      const gate = await mixedWorkspaceGateOf({
        module, slice: sliceId === '' ? null : slice, context: p4Context, moduleDir, phase: kind
      })
      if (gate?.required === true && gate.ok !== true) {
        const reasons = Array.isArray(gate.problems) && gate.problems.length > 0
          ? gate.problems.join('；')
          : '逐区资格没有通过'
        return {
          ok: false,
          problem: `含 P4 的${gate.mixed ? '混合' : ''}项目逐区资格不足，不按纯 Git 放行：${reasons}；没有发起人工确认`
        }
      }
    }
    // The capabilities are read again for this very scope, and the synchronous final check really answers
    // for it, before a person is asked and before anything is written.
    if (!stopLoss) {
      const scoped = summary(probe(scope))
      if (!scoped.canRequestAuthorization) {
        return { ok: false, problem: `宿主能力不齐，不能发起人工操作：${scoped.missing.join('、')}` }
      }
    }
    // Revoke and rollback are stop-loss: when the P4/mixed project cannot be probed right now, the
    // binding the already held grant stored still lets a person be asked to take the grant back.
    const ownership = await operationBindingOf({ module, moduleDir, scope, stopLoss, kind, p4Context })
    if (!ownership.ok) return { ok: false, problem: `${ownership.problem}；没有发起人工确认` }
    const binding = ownership.binding
    const consent = consentStateOf(module)
    if (consent.state === 'broken') {
      return { ok: false, problem: `这个模块的项目试用授权记录读不出来（${consent.problem}）；没有发起人工确认` }
    }
    if ((kind === 'design-confirmation' || kind === 'acceptance') && sliceId === '') {
      return { ok: false, problem: '设计确认和验收确认必须指明是哪一片；没有发起人工确认' }
    }
    if (kind === 'start-confirmation' && consent.state !== 'enabled') {
      return { ok: false, problem: '这个模块的项目试用没有处于启用状态（停用或从未启用），不能再做正式开工确认' }
    }
    if (kind === 'upgrade' && consent.state === 'disabled') {
      return { ok: false, problem: '这个模块的项目试用已经停用，不再升级新的技术根会话' }
    }
    // A pairing that already left a side effect keeps its own reference: the next request of the same kind
    // resumes it instead of minting a second identity for a root or a reservation that already exists.
    let resume = null
    if (kind === 'upgrade' || kind === 'start-confirmation') {
      const pending = await pendingOperationsOf(scope)
      if (!pending.known) {
        return {
          ok: false,
          unknown: true,
          problem: `${pending.problem}；不能假定这个范围没有未决的配对操作，也不换新的操作编号`
        }
      }
      resume = pending.operations.find((item) => item.kind === kind) ?? null
      if (resume !== null) {
        // The person is not asked again for a reference that no longer stands in the record.
        const stillHeld = await holdState(scope)
        const record = stillHeld.known ? stillHeld.records.find((item) => textOf(item.id) === resume.id) : undefined
        if (!stillHeld.known) {
          return { ok: false, unknown: true, problem: `${stillHeld.problem}；不能确认原操作 ${resume.id} 是否仍然有效` }
        }
        if (record === undefined) {
          return {
            ok: false,
            unknown: true,
            operationId: resume.id,
            problem: `原操作 ${resume.id} 在持久记录里已经不在了；先核对原操作和它的执行根现场，再决定是续办还是重新发起`
          }
        }
      }
    }
    if (kind === 'start-confirmation') {
      const held = await holdState(scope)
      if (!held.known) return { ok: false, problem: `${held.problem}；不能假定这个范围还没有开工确认` }
      // A start confirmation covers the Slice it names, or every Slice when it names none. Several
      // explicit per-slice confirmations may coexist on the one paired execution root; a scope-level
      // request is covered by any existing grant and would widen a per-slice one, so it is refused.
      const starts = held.records.filter((item) => textOf(item.kind) === 'start-confirmation')
      const covers = (item) => {
        const recorded = textOf(item.sliceId)
        if (sliceId === '') return true
        return recorded === '' || recorded === sliceId
      }
      const inspected = []
      for (const item of starts) {
        const association = await associationOf(scope, textOf(item.id))
        if (!association.known) {
          return {
            ok: false,
            unknown: true,
            problem: `${association.problem}；不能确认这个范围的开工确认是否已经绑定执行根，不换新的操作编号`
          }
        }
        inspected.push({ item, bound: association.bound })
      }
      const covering = inspected.filter(({ item }) => covers(item))
      if (covering.some(({ bound }) => bound)) {
        return {
          ok: false,
          problem: sliceId === ''
            ? '这个项目范围已经有生效的开工确认；同一范围只认一次，也不能用整模块确认扩大原来的按片授权'
            : '这一片或整个范围已经有生效的开工确认；同一片只认一次，不会重复批准'
        }
      }
      const unboundCovering = covering.find(({ bound }) => !bound) ?? null
      if (unboundCovering !== null) {
        // A held confirmation the record never bound to an execution root is the unsettled pairing
        // itself: the same reference may still finish it.
        resume = { id: textOf(unboundCovering.item.id), kind, stage: 'unassociated', problem: '' }
      } else if (inspected.some(({ bound }) => !bound)) {
        return {
          ok: false,
          problem: '另一片的开工确认还没有绑定执行根；先按原操作续办或核对，不能另开一份开工确认'
        }
      }
    }
    // Stopping the project trial only stops new starts: a Slice that already runs the new protocol can
    // still obtain its own design confirmation and its own acceptance, each judged on its own record.
    if (kind === 'design-confirmation' || kind === 'acceptance') {
      const held = await holdState(scope)
      if (!held.known) return { ok: false, problem: `${held.problem}；不能假定这个范围已经开工` }
      const start = heldStartOf(held.records)
      if (start === null) {
        return { ok: false, problem: '这个项目范围还没有生效的开工确认：设计确认和验收确认只给已经开工的片' }
      }
      // Only a root of this pairing may ask the person for it: the technical root that holds an upgrade
      // grant of this scope, or the execution root that start confirmation is bound to. An unrelated root
      // obtains nothing, so it can never turn such a record into a permission of its own.
      const technical = held.records.some((item) => textOf(item.kind) === 'upgrade'
        && textOf(item.subject?.rootId) === subject.rootId)
      const boundRoot = await executionRootOf(start, scope)
      if (!technical && (boundRoot === '' || boundRoot !== subject.rootId)) {
        return {
          ok: false,
          problem: '只有这个配对的技术根或已绑定的执行根能发起这类确认；没有发起人工确认'
        }
      }
    }
    if (kind === 'revoke') {
      const held = await holdState(scope)
      if (!held.known) return { ok: false, problem: `${held.problem}；不能假定这个范围没有可撤销的授予` }
      if (held.records.length === 0) return { ok: false, problem: '这个项目范围现在没有生效的授予，没有可撤销的' }
    }
    const operationId = resume === null ? `op-${randomUUID()}` : resume.id
    const question = leadOperationQuestionOf({ kind, operationId, binding, moduleDir, module, sliceId, revision: module.revision })
    if (question === null) return { ok: false, problem: '这个操作没有可用的审批问题' }
    const asked = await askHuman({
      subject, signal, question, kind, scope, version: module.revision, moduleDir
    })
    if (!asked.ok) return { ok: false, problem: `${asked.problem}；没有写任何授予` }

    // Last gate before anything counts: the request itself, the answering session, the version, the real
    // project, the ledger and the durable record must all still be what the question was asked about.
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
    const liveOwnership = await operationBindingOf({ module: live, moduleDir, scope, stopLoss, kind, p4Context })
    if (!liveOwnership.ok || bindingProblemOf(binding, liveOwnership.binding) !== '') {
      return { ok: false, problem: '确认期间项目归属变了；这次答复作废' }
    }
    const liveConsent = consentStateOf(live)
    if (liveConsent.state !== consent.state || liveConsent.decisionId !== consent.decisionId) {
      return { ok: false, problem: '确认期间项目试用授权状态变了；这次答复作废' }
    }
    if (kind === 'start-confirmation') {
      const held = await holdState(scope)
      if (!held.known) return { ok: false, problem: '确认期间读不到开工确认的现状；这次答复作废' }
      const covers = (item) => {
        const recorded = textOf(item.sliceId)
        if (sliceId === '') return true
        return recorded === '' || recorded === sliceId
      }
      const covering = held.records.filter((item) => textOf(item.kind) === 'start-confirmation' && covers(item))
      const unchanged = resume === null
        ? covering.length === 0
        : (covering.length > 0 && covering.every((item) => textOf(item.id) === resume.id))
      if (!unchanged) {
        return { ok: false, problem: '确认期间这个范围的开工确认状态变了；这次答复作废' }
      }
    }
    facts.verifiedAsk = { at: clock(), rootId: subject.rootId }
    return {
      ok: true,
      operationId,
      kind,
      signal,
      resuming: resume !== null,
      scope,
      moduleDir: resolveAbsolute(moduleDir),
      sliceId: sliceId === '' ? null : sliceId,
      slice,
      binding,
      module: live,
      subject,
      question,
      answer: asked.answer
    }
  }

  /** Seal one approved operation into the durable record and mount the group it authorizes. */
  async function sealOperation(prepared) {
    const { operationId, kind, scope, moduleDir, sliceId, binding, module, subject, question, answer } = prepared
    const at = clock()
    const grant = {
      id: operationId,
      kind,
      scope: { ...scope },
      moduleDir,
      sliceId,
      subject: { rootId: subject.rootId, sessionId: subject.sessionId },
      executionRootId: null,
      version: module.revision,
      at,
      state: 'active',
      project: {
        moduleName: textOf(binding.moduleName),
        moduleDir: textOf(binding.moduleDir),
        planGeneration: binding.planGeneration,
        workspace: { ...binding.workspace },
        roots: Array.isArray(binding.roots) ? binding.roots.map((root) => ({ ...root })) : []
      },
      approval: {
        questionId: textOf(question.id),
        questionSha256: createHash('sha256').update(JSON.stringify(question)).digest('hex'),
        selected: Array.isArray(answer?.answers?.[0]?.selected) ? [...answer.answers[0].selected] : [],
        at
      }
    }
    const coordinator = seamOf('coordinator')?.value
    const operation = { id: operationId, kind }
    const slice = prepared.slice ?? null
    const seamFacts = {
      scope,
      operation,
      callerId: subject.rootId,
      installation,
      version: grant.version,
      sliceId,
      paths: Array.isArray(slice?.scope) ? [...slice.scope] : [],
      design: isPlainObject(slice?.design) ? { ...slice.design } : null
    }
    // The operation is in the durable record before the pairing seams run, so they can re-check the
    // very reference they were handed; nothing can act on it yet, because no execution root is bound.
    // Nothing is published before the whole controlled group is provably mountable: a subscription that
    // fails afterwards would leave a changed session model or a created execution root behind a refusal.
    // Only the two operations that really publish a pairing need that proof; the other records are
    // written and taken back as before.
    const publishes = kind === 'upgrade' || kind === 'start-confirmation'
    if (!requestAlive(prepared.signal)) {
      return { ok: false, problem: '这次调用已经中止：确认作废，没有写任何授予' }
    }
    if (publishes) {
      const listeners = mountGroup()
      if (!listeners.ok) return { ok: false, problem: listeners.problem }
    }
    let acquired = null
    if (prepared.resuming === true) {
      // The reference already stands in the record: prove it is still there instead of acquiring twice.
      const held = await holdState(scope)
      const record = held.known ? held.records.find((item) => textOf(item.id) === operationId) : undefined
      if (!held.known || record === undefined) {
        return {
          ok: false,
          unknown: true,
          operationId,
          problem: `原操作 ${operationId} 在持久记录里已经不在了（${held.known ? '记录里没有这个操作' : held.problem}）；`
            + '状态未知，先按原操作编号核对，不要换编号重发'
        }
      }
      acquired = { ok: true, held: true }
    } else {
      acquired = await portCall('acquire', {
        scope,
        operation,
        kind,
        version: grant.version,
        subject: grant.subject,
        moduleDir,
        sliceId,
        project: grant.project
      })
    }
    if (acquired.ok !== true || acquired.held !== true) {
      return {
        ok: false,
        problem: `持久记录没有给这次操作落账（${textOf(acquired.problem) || (acquired.duplicate === true ? '同一操作已经持有' : '结果不明')}）；没有写任何授予`
      }
    }
    grants.set(grant.id, grant)
    // From here on a step may already have left a side effect, so a compensation that cannot be proven
    // is reported as unknown under the original reference instead of as "nothing was written".
    const unseal = async (problem, reason) => {
      grants.delete(grant.id)
      const revoked = await portCall('revoke', { scope, operations: [grant.id] })
      if (revoked.ok !== true) {
        return markPending(grant, `${problem}；补偿撤销没有落账（${textOf(revoked.problem) || '结果不明'}）`, reason)
      }
      await journalAppend(scope, { kind: reason, operation, scope, subject: grant.subject, at, problem })
      return { ok: false, problem: `${problem}；没有写任何授予`, operationId: grant.id }
    }
    if (kind === 'upgrade') {
      if (!requestAlive(prepared.signal)) return unseal('这次调用已经中止：技术根升级作废', 'seal-failed')
      const upgraded = await callSeam(coordinator?.upgrade, seamFacts, coordinator)
      if (upgraded.ok !== true) {
        return unseal(`技术根升级没有登记成功（${textOf(upgraded.problem) || textOf(upgraded.reason) || '接入提供方拒绝'}）`, 'seal-failed')
      }
    }
    if (kind === 'start-confirmation') {
      if (!requestAlive(prepared.signal)) return unseal('这次调用已经中止：开工确认作废', 'seal-failed')
      const confirmed = await callSeam(coordinator?.confirm, seamFacts, coordinator)
      if (confirmed.ok !== true) {
        return unseal(`开工确认没有登记成功（${textOf(confirmed.problem) || textOf(confirmed.reason) || '接入提供方拒绝'}）`, 'seal-failed')
      }
      if (!requestAlive(prepared.signal)) return unseal('这次调用已经中止：执行根不再创建', 'seal-failed')
      const opened = await callSeam(coordinator?.openExecution, seamFacts, coordinator)
      const executionRootId = textOf(opened.executionRootId)
      if (opened.ok !== true || executionRootId === '') {
        if (opened.unknown === true) {
          // The host could not say whether the root exists, so the record keeps this very operation, the
          // write side stays sealed and only this reference may check or finish it later.
          grants.delete(grant.id)
          return markPending(
            grant,
            `执行根的结果不明（${textOf(opened.problem) || textOf(opened.reason) || '结果不明'}）`,
            'root-unknown'
          )
        }
        return unseal(
          `执行根没有确证建立（${textOf(opened.problem) || textOf(opened.reason) || '结果不明'}）；这次身份保留待查，不再创建第二个根`,
          'seal-failed'
        )
      }
      grant.executionRootId = executionRootId
      // The binding between this operation and its execution root is written to the durable record too:
      // after a cold restart the host re-reads it instead of trusting this process's memory, and an
      // association that cannot be recorded leaves no usable grant behind.
      const associated = await journalAppend(scope, {
        kind: 'execution-root', operation, scope, subject: grant.subject, executionRootId, at
      })
      if (!associated) {
        // The root really exists: what is missing is the durable association. Dropping the record here
        // would leave a live root behind a new operation id, so this reference stays and may finish it.
        grants.delete(grant.id)
        return markPending(
          grant,
          '执行根已经建立，但这次操作和执行根的持久关联没有落账',
          'association-failed'
        )
      }
    }
    await journalAppend(scope, { kind: `grant:${kind}`, operation, scope, subject: grant.subject, at })
    // Only a new start confirmation re-establishes the write authority of this scope, and it can only be
    // granted when the durable record holds none: any other confirmation - a rollback, an upgrade, a
    // design confirmation or an acceptance - never clears the revocation mark.
    if (kind === 'start-confirmation') deniedScopes.delete(scopeKeyOf(scope))
    if (prepared.resuming === true) {
      // The very operation that sealed this scope is settled again, so its own mark stops denying.
      await resolvePending(scope, operationId, 'sealed')
      deniedScopes.delete(scopeKeyOf(scope))
    }
    const mounted = syncGroup()
    if (!mounted.ok) {
      if (!publishes) return unseal(mounted.problem, 'mount-failed')
      // The group was proven before anything was published, so losing it now says nothing about the
      // record: the operation stays as it is and is reported as unknown instead of being taken back.
      grants.delete(grant.id)
      return markPending(grant, `${mounted.problem}；这次操作已经落账，但受控事件组没有保持挂载`, 'mount-lost')
    }
    return {
      ok: true,
      operation: {
        id: grant.id,
        kind,
        scope: { ...scope },
        subject: { rootId: subject.rootId },
        version: grant.version,
        at,
        ...(grant.executionRootId === null ? {} : { executionRootId: grant.executionRootId })
      }
    }
  }

  /**
   * Ask a person for one human operation on one project.
   * @param request - `{ kind, agent, moduleDir, sliceId, expectedRevision, signal }`
   * @returns `{ ok, operation }` with the host reference only, or `{ ok: false, problem }`
   */
  async function requestLeadOperation(request = {}) {
    const kind = textOf(request?.kind)
    if (!['upgrade', 'start-confirmation', 'revoke', 'design-confirmation', 'acceptance'].includes(kind)) {
      return {
        ok: false,
        problem: `kind 只收 upgrade / start-confirmation / revoke / design-confirmation / acceptance；收到的是「${kind}」`
      }
    }
    const prepared = await requestOperation(request, kind)
    if (!prepared.ok) return prepared
    if (kind !== 'revoke') return sealOperation(prepared)
    if (!requestAlive(prepared.signal)) {
      return { ok: false, problem: '这次调用已经中止：撤权没有发起，持久记录和写区占用都保持原样' }
    }
    const at = clock()
    const scope = prepared.scope
    // The person asked to take the grants back: this process stops authorizing the scope before the
    // durable record is touched, so nothing that runs while the port answers can still write. This mark
    // only ever denies; it is never a grant.
    deniedScopes.add(scopeKeyOf(scope))
    // The durable revocation comes first: a revocation only this process remembers is not one.
    const held = await holdState(scope)
    const released = await portCall('revoke', {
      scope,
      operations: held.known ? held.records.map((item) => textOf(item.id)) : [],
      at
    })
    const holdProblem = released.ok === true ? '' : (textOf(released.problem) || '持久记录没有确认这次撤销')
    if (holdProblem === '') {
      // A pending operation of this scope is settled by the revocation itself: its reference no longer
      // stands in the record, so no later request may resume it.
      const pending = await pendingOperationsOf(scope)
      for (const item of pending.known ? pending.operations : []) {
        await resolvePending(scope, item.id, 'revoked')
      }
    }
    const revoked = grantsInScope(scope).filter((item) => item.state === 'active')
    for (const grant of revoked) {
      grant.state = 'revoked'
      grant.revokedAt = at
    }
    // The stop request is built from what the durable record really held before the revocation, not from
    // this process's cache: a cold restart has no local grants and still has to seal and notify.
    const gate = seamOf('writerGate')?.value
    const primary = held.known
      ? (held.records.find((item) => textOf(item.kind) === 'start-confirmation')
        ?? held.records[held.records.length - 1] ?? null)
      : null
    let stopProblem = ''
    if (primary === null || !offers(gate, 'requestStop')) {
      stopProblem = primary === null
        ? '持久记录里没有这个范围在用的授予：没有可请求停写的写区占用'
        : '没有接入写区占用权威：撤权只封住了本宿主的新动作，写区占用与历史保持原样'
    } else {
      const bound = bindingOf(primary)
      const stopped = await callSeam(gate.requestStop, {
        intent: 'write',
        protocol: 'team-v2',
        installation,
        authorization: authorizationRecordOf(primary, { executionRootId: bound.rootId === '' ? null : bound.rootId }),
        scope: { ...scope },
        operationId: textOf(primary.id),
        moduleDir: resolveAbsolute(textOf(request?.moduleDir)),
        ...(textOf(primary.sliceId) === '' ? {} : { sliceId: textOf(primary.sliceId) }),
        actor: {
          rootId: textOf(primary.subject?.rootId),
          sessionId: textOf(primary.subject?.sessionId),
          executionId: bound.rootId
        }
      }, gate)
      if (stopped.ok !== true) stopProblem = textOf(stopped.problem) || '写区占用权威没有确认这次停写请求'
    }
    await journalAppend(scope, {
      kind: holdProblem === '' ? 'revoke' : 'revoke-unpersisted',
      operation: { id: prepared.operationId, kind },
      scope,
      subject: { rootId: prepared.subject.rootId },
      at,
      ...(holdProblem === '' ? {} : { problem: holdProblem })
    })
    if (holdProblem !== '') {
      return {
        ok: false,
        unknown: true,
        problem: `持久撤销没有落账（${holdProblem}）；本进程已经停止为这个范围授权并请求停写，`
          + '但重启后不能假定撤销仍然有效，状态未知，请重试'
      }
    }
    return {
      ok: true,
      operation: {
        id: prepared.operationId,
        kind,
        scope: { ...scope },
        subject: { rootId: prepared.subject.rootId },
        version: prepared.module.revision,
        at
      },
      stopRequested: stopProblem === '',
      ...(stopProblem === '' ? {} : { stopProblem })
    }
  }

  /**
   * Ask a person for the separate authorization one rollback needs; it never rides on an earlier grant.
   * @param request - `{ agent, moduleDir, sliceId, expectedRevision, signal }`
   * @returns `{ ok, operation }` with the host reference only, or `{ ok: false, problem }`
   */
  async function requestRollbackAuthorization(request = {}) {
    const prepared = await requestOperation(request, 'rollback')
    if (!prepared.ok) return prepared
    return sealOperation(prepared)
  }

  /**
   * Relay one already-sent host message to the other root of a project, by its real identity.
   *
   * The caller has to be the live ordinary root this action belongs to right now: a technical root for a
   * decision or an answer, the execution root of a held start confirmation for a question or a task book.
   * Every source has to be a message that very root really sent. A closed module, a scope whose grants
   * were taken back and a caller that is not that root are refused before anything is delivered. The
   * coordinator then re-reads the host's own records for the target root, the sender, the message id and
   * the payload; no body and no task binding is accepted here, and the answer never carries message
   * content.
   * @param request - `{ agent, moduleDir, action, sources }`; `sources` is `[{ rootId, messageId }]`
   * @returns `{ ok: true }` when the host accepted the delivery, or `{ ok: false, problem }`
   */
  async function relayRequest(request = {}) {
    if (disposed) return { ok: false, problem: '宿主装配已经卸载' }
    await ensureRestored()
    const coordinator = seamOf('coordinator')?.value
    if (!offers(coordinator, 'relay')) return { ok: false, problem: '没有接入双根配对协调器：不能跨根中继' }
    const moduleDir = textOf(request?.moduleDir)
    const moduleRef = moduleRefOf(moduleDir)
    if (moduleRef === '') return { ok: false, problem: 'moduleDir 必须是显式的绝对模块目录' }
    const action = textOf(request?.action)
    const sources = (Array.isArray(request?.sources) ? request.sources : [])
      .filter(isPlainObject)
      .map((item) => ({ rootId: textOf(item.rootId), messageId: textOf(item.messageId) }))
    if (action === '' || sources.length === 0) {
      return { ok: false, problem: '中继需要动作和至少一条宿主消息来源（rootId / messageId）' }
    }
    let module = null
    try {
      module = await readModule(moduleDir)
    } catch (error) {
      return { ok: false, problem: `读不到模块记录（${String(error?.message ?? error)}）；没有中继` }
    }
    if (typeof module?.closedAt === 'string' && module.closedAt !== '') {
      return { ok: false, problem: '这个模块已经结束：不再中继任何消息' }
    }
    // A stopping or suspended module takes no cross-root relay or wake at all: that is checked before
    // the caller is resolved, so a revoked or delegated caller never even gets that far.
    const suspensionBlock = relayBlockedBySuspensionOf(module)
    if (suspensionBlock !== null && suspensionBlock !== undefined && String(suspensionBlock) !== '') {
      return { ok: false, problem: String(suspensionBlock) }
    }
    const subject = await resolveSubject(request?.agent)
    if (!subject.ok) return { ok: false, problem: `${subject.problem}；没有中继任何消息` }
    // Every source has to be a message this very root really sent: nobody may relay another root's
    // message on its behalf, whatever the action is.
    if (sources.some((item) => item.rootId !== subject.rootId)) {
      return { ok: false, problem: '中继来源里有不是当前会话自己发出的消息：不能替另一条根代发；没有中继任何消息' }
    }
    const scope = { moduleRef, planGeneration: generationOf(module) }
    if (isDenied(scope)) {
      return { ok: false, problem: '这个项目范围的人工授予已经被撤销：在重新确认之前，不能中继任何消息' }
    }
    const held = await holdState(scope)
    if (!held.known) return { ok: false, problem: `${held.problem}；不能凭本进程记忆中继` }
    const upgrade = held.records.find((item) => textOf(item.kind) === 'upgrade'
      && textOf(item.subject?.rootId) === subject.rootId)
    const start = held.records.find((item) => textOf(item.kind) === 'start-confirmation')
    const executionRootId = start === null ? '' : await executionRootOf(start, scope)
    // A decision and an answer go from the technical root to the execution root; a question and a task
    // book go from the execution root to the technical root.
    const fromTechnical = ['decision', 'technical-answer'].includes(action)
    const fromExecution = ['technical-question', 'task-book'].includes(action)
    const allowed = fromTechnical
      ? upgrade !== undefined
      : (fromExecution && executionRootId !== '' && executionRootId === subject.rootId)
    if (!allowed) {
      return {
        ok: false,
        problem: fromTechnical
          ? '这个项目范围没有给当前会话的技术根授予：不能把这条消息当作已确认的决定或答复中继'
          : '这个项目范围没有给当前会话的执行根开工授予：不能向技术根中继提问或任务书'
      }
    }
    const answered = await callSeam(coordinator.relay, { kind: 'request', scope, action, sources }, coordinator)
    if (answered.ok !== true) {
      return { ok: false, problem: textOf(answered.problem) || textOf(answered.reason) || '宿主没有接受这次中继' }
    }
    return { ok: true }
  }

  /**
   * The per-action gate a tool instance asks before it runs one action.
   *
   * It only reads. A module nothing associates with the protocol, and every read, passes unchanged;
   * an authorization record alone never turns the old path into the new protocol. A controlled
   * module is judged by what the action does, always against the durable record as it is right now.
   * @param call - `{ action, exec, params, moduleDir, sliceId }`
   * @returns `{ ok: true, protocol }` or `{ ok: false, problem }`
   */
  async function admit(call = {}) {
    // The controlled boundary of a cold restart is rebuilt before any action is judged.
    await ensureRestored()
    const action = textOf(call?.action)
    if (action === '' || action === 'init') return { ok: true, protocol: 'none' }
    const moduleDir = textOf(call?.moduleDir)
    const moduleRef = moduleRefOf(moduleDir)
    if (moduleRef === '') return { ok: true, protocol: 'none' }
    let module = null
    try {
      module = await readModule(moduleDir)
    } catch {
      return { ok: true, protocol: 'none' }
    }
    const planGeneration = generationOf(module)
    const sliceId = textOf(call?.sliceId)
    const slice = sliceOf(module, sliceId)
    // A module with a stopping or suspended Slice is frozen for every action except the suspend and
    // resume records themselves, a read, the stop-loss revoke and the controlled wrap-up the suspension
    // module allows. The tool entry applies the same rule; this keeps a direct host call from bypassing it.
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
    const generation = slice === null ? 'none' : sliceProtocolGenerationOf(slice)
    if (generation === 'broken') {
      return { ok: false, problem: '这一片的交付标记读不出来（不是第 1 版或记录已经损坏）：先核对 module.json，不要按旧流程继续' }
    }
    const requested = deliveryModeParamOf(isPlainObject(call?.params) ? call.params : {}, action)
    const explicit = requested.present === true && requested.mode === 'team-v2'
    const cls = actionClassOf(action)
    const scope = { moduleRef, planGeneration }
    // A scope whose grants a person just took back stops here: nothing is admitted, written or relayed
    // until a new start confirmation of this scope clears the mark. Reading stays possible, and so does a
    // revert that runs on its own independent rollback authorization - that one is a stop-loss.
    const denied = isDenied(scope)
    if (denied && cls !== 'read' && action !== 'revert') {
      return { ok: false, problem: `这个项目范围的人工授予已经被撤销：在重新确认之前，${action} 不能执行` }
    }
    const held = await holdState(scope)
    // A start confirmation belongs to the Slice it was given for: another Slice's confirmation never
    // turns this call into a controlled one, and a call that names no Slice is not narrowed at all.
    const matches = (item) => textOf(item.sliceId) === '' || sliceId === '' || textOf(item.sliceId) === sliceId
    const heldStart = held.known
      ? (held.records.find((item) => textOf(item.kind) === 'start-confirmation' && matches(item)) ?? null)
      : null
    // A call that names no Slice is about the whole module: any Slice of it that runs the new protocol
    // makes it controlled, so a module-level read stays a read after the grants were taken back.
    const moduleHasV2 = sliceId === '' && (Array.isArray(module?.slices) ? module.slices : [])
      .some((item) => sliceProtocolGenerationOf(item) === 'v2')
    const controlled = generation === 'v2' || explicit || heldStart !== null || moduleHasV2
    // A cold start whose record could not be read as a whole keeps its controlled scope sealed: showing
    // the gap is not enough, nothing of a controlled module advances on it.
    if (!restore.ok && controlled && cls !== 'read') {
      return {
        ok: false,
        problem: `${restore.problem || '冷启动恢复没有完成'}；受控片上的 ${action} 在范围核对完成前不能执行`
      }
    }
    if (cls === 'read') {
      // A scope that already has a technical root never advances on that root's read, and a controlled
      // module only advances for the execution root a start confirmation is bound to. Everybody else
      // reads: the technical root, a delegated caller, and every caller before the pair exists. A caller
      // that cannot be resolved at all is not the execution root either.
      const reader = await resolveSubject(call?.exec?.agent)
      const executionRootId = heldStart === null ? '' : await executionRootOf(heldStart, scope)
      const isExecutionRoot = reader.ok && executionRootId !== '' && reader.rootId === executionRootId
      const isTechnicalRoot = reader.ok && held.known && held.records.some((item) => textOf(item.kind) === 'upgrade'
        && textOf(item.subject?.rootId) === reader.rootId)
      if (!controlled && !isTechnicalRoot) return { ok: true, protocol: 'legacy' }
      return {
        ok: true,
        protocol: controlled ? 'team-v2' : 'legacy',
        readOnly: denied || isTechnicalRoot || !isExecutionRoot,
        ...(executionRootId === '' ? {} : { executionRootId })
      }
    }
    if (!controlled) {
      if (cls === 'advance' || cls === 'rollback') {
        if (await overlapsHeldRoot(module, moduleRef)) {
          return {
            ok: false,
            problem: `这个模块的登记工作区和另一个已开工确认的模块共用同一真实根（写区已被占用）：${action} 不能按旧路执行`
          }
        }
        // The old path writes the same physical area. An installed write-area authority has to confirm
        // that no new-protocol occupation still holds it, and an answer it cannot give is not a free area.
        const gate = seamOf('writerGate')?.value
        if (offers(gate, 'verify')) {
          const area = moduleWriteAreaOf(module)
          if (area.complete !== true || area.roots.length === 0) {
            return {
              ok: false,
              problem: `这个模块的写区读不出来（${textOf(area.problem) || '没有可核对的登记工作区'}）：${action} 不能按旧路执行`
            }
          }
          const seen = await callSeam(gate.verify, { areas: area.roots }, gate)
          if (seen.ok !== true || textOf(seen.state) !== 'clear') {
            const why = Array.isArray(seen.problems) && seen.problems.length > 0
              ? seen.problems.join('；')
              : '写区权威没有确认这里已经空了'
            return {
              ok: false,
              problem: `这个写区现在不能按旧路写入：${why}；先确认没有新协议的写者占用，再继续`
            }
          }
        }
      }
      return { ok: true, protocol: 'legacy' }
    }
    if (!held.known) {
      return { ok: false, problem: `${held.problem}；受控片上的 ${action} 不能凭本进程记忆执行` }
    }
    const items = probe(scope)
    const state = summary(items)
    const identityReady = items.every((item) => !['human-approval', 'session-identity', 'person-verification'].includes(item.id)
      || item.state !== 'missing')
    // Every controlled write or record on a module that is not pure Git re-proves per-area eligibility
    // before it may run: a mixed module is never treated as pure Git, and a missing P4 seam keeps it
    // unqualified without running any P4 command. `suspend` stays available as a stop-loss hold; `revert`
    // rides on its own rollback authorization and the per-item trusted recheck, so neither waits on P4.
    if ((cls === 'advance' || cls === 'record') && action !== 'suspend') {
      const p4Exec = p4ExecutionContextOf()
      const gateContext = p4Exec.context
      // `submitted` is the one controlled action that must still work after the user really submitted the
      // pre-registered CL: the module-wide P4 qualification demands that CL is still `pending`, which is
      // exactly what a real submit ends. So for `submitted` only the pending qualification is skipped -
      // and only for a supported module with a P4 area while the trusted per-area port is connected. The
      // submitted handler proves each controlled P4 Slice against its own frozen check record and the
      // same pre-registered CL; the remaining admission checks below (capabilities, execution root,
      // revocation, binding version) stay unchanged.
      const areas = workspaceAreasOf(module)
      const submittedAfterSubmit = action === 'submitted' && (areas.kind === 'p4-only' || areas.kind === 'mixed')
      if (submittedAfterSubmit) {
        if (p4Exec.connected !== true) {
          const reasons = Array.isArray(p4Exec.info?.reasons) && p4Exec.info.reasons.length > 0
            ? p4Exec.info.reasons.join('；')
            : '受信 P4 逐区端口没有接通（deliveryWorkspaces / p4Trusted）'
          return {
            ok: false,
            problem: `含 P4 的${areas.mixed ? '混合' : ''}项目逐区资格不足，不按纯 Git 放行（submitted）：${reasons}；`
              + '受控提交登记仍需受信逐区端口，补齐后重新核对再继续'
          }
        }
      } else {
        const gate = action === 'resume'
          ? await resumeWorkspaceGateOf({ module, sliceId, context: gateContext, moduleDir })
          : await mixedWorkspaceGateOf({ module, slice, context: gateContext, moduleDir, phase: action })
        if (gate?.required === true && gate.ok !== true) {
          // One narrow exception: an explicit team-v2 enable on a legacy module may reach the original
          // registration branch when the single missing static piece is the explicit pre-registration
          // binding of P4 areas that all have a trusted candidate. This is not a grant and not a start:
          // every other action, an ordinary decide, an explicit disable and any other missing
          // qualification keep the full refusal below.
          const mayReachRegistration = action === 'decide'
            && requested.present === true && requested.mode === 'team-v2'
            && generation !== 'v2' && heldStart === null
            && preregistrationOnlyGateFailureOf(module, gate, p4Exec)
          if (!mayReachRegistration) {
            const reasons = Array.isArray(gate.problems) && gate.problems.length > 0
              ? gate.problems.join('；')
              : '逐区资格没有通过'
            return {
              ok: false,
              problem: `含 P4 的${gate.mixed ? '混合' : ''}项目逐区资格不足，不按纯 Git 放行（${action}）：${reasons}；`
                + '补齐受信隔离端口、显式锚点与预登记 CL，并重新核对后再继续'
            }
          }
        }
      }
    }
    // Asking a person to enable or stop the project trial is the request itself: nothing is held yet,
    // so it may not be judged against a grant. It still needs every capability a request depends on,
    // a live ordinary root session, and a durable record that answers.
    if (action === 'decide' && requested.present === true && generation !== 'v2' && heldStart === null) {
      if (!state.canRequestAuthorization) {
        return {
          ok: false,
          problem: `宿主能力不齐，不能发起项目试用的启用或停用请求：${state.missing.join('、')}`
        }
      }
      const asker = await resolveSubject(call?.exec?.agent)
      if (!asker.ok) {
        return { ok: false, problem: `${asker.problem}；项目试用的启用或停用请求只能由活的普通根会话发起` }
      }
      return { ok: true, protocol: 'legacy', consentRequest: true }
    }
    // A rollback was authorized on its own; unrelated main-chain capabilities may not block it.
    // An action that rides on a record the durable authority already holds needs every capability that
    // serves it right now, but not this process's memory of the human answer that produced the record.
    const needs = held.known && held.records.length > 0 ? state.completeForHeld : state.complete
    if (cls === 'rollback' ? !identityReady : !needs) {
      return {
        ok: false,
        problem: cls === 'rollback'
          ? '宿主没有问答入口、会话身份服务或独立本人复核，退回授权无法核对'
          : `宿主能力没有齐备（${[...state.missing, ...(needs === state.complete ? state.unproven : state.unprovenRest)].join('、')}），受控片上的 ${action} 不能执行`
      }
    }
    const subject = await resolveSubject(call?.exec?.agent)
    if (!subject.ok) return { ok: false, problem: `${subject.problem}；受控片上的 ${action} 不能执行` }
    if (cls === 'record') {
      // Recording a person's own decision rides on the pairing operations only: an upgrade grant of the
      // technical root, or the start confirmation the execution root is bound to. An independent design
      // confirmation, acceptance or rollback is never a general record permission.
      const boundRoot = heldStart === null ? '' : await executionRootOf(heldStart, scope)
      const record = held.records.find((item) => {
        const kind = textOf(item.kind)
        if (kind !== 'upgrade' && kind !== 'start-confirmation') return false
        if (!matches(item)) return false
        if (textOf(item.subject?.rootId) === subject.rootId) return true
        return kind === 'start-confirmation' && boundRoot !== '' && boundRoot === subject.rootId
      })
      if (record === undefined) {
        return { ok: false, problem: `这个项目范围没有给 ${subject.rootId} 的记录授予，${action} 不能执行` }
      }
      return {
        ok: true,
        protocol: 'team-v2',
        operation: textOf(record.id),
        ...(boundRoot === '' ? {} : { executionRootId: boundRoot })
      }
    }
    if (cls === 'rollback') {
      const record = held.records.find((item) => textOf(item.kind) === 'rollback'
        && matches(item)
        && textOf(item.subject?.rootId) === subject.rootId
        && Number.isSafeInteger(item.version) && item.version === module.revision)
      if (record === undefined) {
        return { ok: false, problem: `这个项目范围没有给 ${subject.rootId}、针对当前版本的独立退回授权，${action} 不能执行` }
      }
      return { ok: true, protocol: 'team-v2', operation: textOf(record.id) }
    }
    const executionRootId = heldStart === null ? '' : await executionRootOf(heldStart, scope)
    if (heldStart === null || executionRootId === '' || executionRootId !== subject.rootId) {
      return { ok: false, problem: `这个项目范围没有给 ${subject.rootId} 的执行根开工授予，${action} 不能执行` }
    }
    // A design confirmation and an acceptance are their own human operations: the execution root may not
    // sign either on the strength of the start confirmation it already holds, and the confirmation has to
    // be for the module version this call is about to write.
    const ownKind = action === 'design-confirm' ? 'design-confirmation' : (action === 'accept' ? 'acceptance' : '')
    if (ownKind !== '') {
      // The person confirms on a root of this pairing and the bound execution root consumes that record at
      // the version this call is about to write. A record another root obtained, a record without its own
      // Slice and a record of another module version are refused here and again inside the lock.
      const technicalRoots = new Set(held.records
        .filter((item) => textOf(item.kind) === 'upgrade')
        .map((item) => textOf(item.subject?.rootId))
        .filter((id) => id !== ''))
      const originOk = (item) => {
        const origin = textOf(item.subject?.rootId)
        if (origin === '') return false
        if (origin === subject.rootId) return true
        return subject.rootId === executionRootId && executionRootId !== ''
          && (origin === executionRootId || technicalRoots.has(origin))
      }
      const record = sliceId === '' ? undefined : held.records.find((item) => textOf(item.kind) === ownKind
        && textOf(item.sliceId) === sliceId
        && Number.isSafeInteger(item.version) && item.version === module.revision
        && originOk(item))
      if (record === undefined) {
        return {
          ok: false,
          problem: `受控片上的 ${action} 需要本人单独确认（${ownKind}）并针对当前版本和这一片；`
            + `现在没有 ${subject.rootId} 可消费的、由本配对的技术根或执行根取得的这一份，${action} 不能执行`
        }
      }
      return { ok: true, protocol: 'team-v2', operation: textOf(record.id) }
    }
    return {
      ok: true,
      protocol: 'team-v2',
      operation: textOf(heldStart.id),
      executionRootId
    }
  }

  /**
   * What this installation can prove and what it may do for one scope. Pure read: no listener is
   * subscribed, no record is written.
   * @param scope - `{ moduleDir }` (optional) and `planGeneration`
   * @returns the capability, gap, authorization and ledger report
   */
  async function diagnose(scope = {}) {
    // What the record still holds after a restart is read before the report says anything.
    await ensureRestored()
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
    // Read-only per-area eligibility: the static check never runs git or p4 and never touches disk, so a
    // `status` diagnosis cannot implicitly send a P4 command. P4 is only static-eligible when the isolated
    // trusted entry really wired its parser and absolute command; the default installation wires neither.
    const p4Exec = p4ExecutionContextOf()
    const p4Info = p4Exec.info
    const workspaceReport = module === null
      ? { workspaces: [], summary: null }
      : workspaceReportOf(module, {
        // A static area is eligible only when the whole executable context is connected: a partial
        // command/parser pair is not a capability. The refusal reasons stay in `p4.problems` below.
        p4Trusted: p4Exec.connected,
        p4Command: p4Exec.connected,
        p4Port: p4Exec.connected ? 'connected-simulation' : 'missing',
        p4RealRequested: p4Info.realAsked
      })
    const workspaces = workspaceReport.workspaces
    const workspaceSummary = workspaceReport.summary
    // A module with a P4 area (or an unsupported area) may not start while any area is unqualified; in
    // particular a mixed module is never re-labelled as pure Git because only its Git area qualified.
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
    const completeForHeld = state.completeForHeld && !workspacesBlocked
    const local = scopeKey === null ? [...grants.values()] : grantsInScope(scopeKey)
    const held = scopeKey === null ? { known: false, records: [], problem: '' } : await holdState(scopeKey)
    const heldStart = held.known ? heldStartOf(held.records) : null
    const consent = module === null ? null : (() => {
      const ledger = consentStateOf(module)
      return {
        state: ledger.state,
        mode: ledger.mode,
        decisionId: ledger.decisionId,
        approvedRevision: ledger.record?.approvedRevision ?? null
      }
    })()
    // An operation that is still pending keeps its scope from being reported as startable: its reference
    // may stand in the record, but nothing of it has been proven to work yet.
    const pending = scopeKey === null ? { known: true, operations: [] } : await pendingOperationsOf(scopeKey)
    // A cold start whose record could not be read as a whole is never reported as ready to start.
    const canStartV2 = restore.ok
      && (heldStart !== null ? completeForHeld : complete)
      && held.known
      && heldStart !== null
      && consent !== null
      && consent.state === 'enabled'
      && group !== null
      && pending.known
      && pending.operations.length === 0
    const gaps = []
    for (const item of items) {
      for (const gap of item.gaps) gaps.push({ id: item.id, missing: gap })
    }
    if (mountError !== '') gaps.push({ id: 'listeners', missing: mountError })
    if (restore.attempted && !restore.ok) gaps.push({ id: 'cold-start-restore', missing: restore.problem })
    if (syncReadProblem !== '') gaps.push({ id: 'sync-permission-read', missing: syncReadProblem })
    if (readProblem !== '') gaps.push({ id: 'module', missing: readProblem })
    if (scopeKey !== null && !held.known) gaps.push({ id: 'persistent-record', missing: held.problem })
    if (scopeKey !== null && !pending.known) gaps.push({ id: 'pending-operations', missing: pending.problem })
    for (const item of pending.operations) {
      gaps.push({ id: 'pending-operations', missing: `原操作 ${item.id}（${item.kind}）还没有结清：${item.problem || '状态未知'}` })
    }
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
    // The pairing coordinator's own view of the cross-root messages of this scope. It only reads: no
    // message is delivered, voided or re-booked by a diagnostics call.
    const coordinator = seamOf('coordinator')?.value
    const relayState = scopeKey !== null && offers(coordinator, 'reconcile')
      ? await callSeam(coordinator.reconcile, scopeKey, coordinator)
      : null
    if (state.missing.length > 0) nextSteps.push(`先补齐或接入这些能力，再重新装载：${state.missing.join('、')}`)
    if (state.unproven.length > 0) nextSteps.push(`这些能力只有签名、还没有事实：${state.unproven.join('、')}`)
    if (workspacesBlocked) {
      nextSteps.push(`含 P4 的${workspaceSummary.mixed ? '混合' : ''}项目还缺逐区资格（`
        + `${workspaces.filter((area) => area.eligible !== true).map((area) => area.name).join('、')}）：`
        + '不按纯 Git 放行，补齐受信隔离端口、锚点与预登记 CL 并重新核对后再继续')
    }
    if (restore.ok && state.canRequestAuthorization && held.known && held.records.length === 0) {
      nextSteps.push('由一个活的普通根会话发起 requestLeadOperation，让本人确认这个项目范围的操作')
    }
    if (heldStart !== null && consent !== null && consent.state !== 'enabled') {
      nextSteps.push('项目试用已经停用：已有授予仍然有效，但不再接纳新的开工确认')
    }
    if (restore.attempted && !restore.ok) {
      nextSteps.push('冷启动恢复没有完成：先按原操作和持久记录核对现场，不要重新批准，也不要盲目补发')
    }
    if (pending.operations.length > 0) {
      nextSteps.push(`这些操作还没有结清，先按原操作编号核对或续办，不要换编号重发：${pending.operations.map((item) => item.id).join('、')}`)
    }
    return {
      ok: true,
      readOnly: true,
      canRequestAuthorization,
      canStartV2,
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
        eventGroupMounted: group !== null,
        eventGroupEvents: group === null ? [] : [...GROUP_EVENTS],
        verifiedApproval: facts.verifiedAsk === null ? null : { at: facts.verifiedAsk.at, subject: facts.verifiedAsk.rootId },
        durableRecordReadable: held.known,
        // What the durable record proves and what this process can really serve are told apart.
        coldStartRestore: { attempted: restore.attempted, ok: restore.ok, scopes: restore.scopes },
        restoredModuleDirs: [...restoredDirs],
        syncPermissionRead: syncReadProblem === '' ? 'answered' : 'problem',
        pendingOperations: [...pendingOperations.values()].map((item) => ({
          id: item.id,
          kind: item.kind,
          scope: { ...item.scope },
          stage: item.stage,
          problem: item.problem,
          at: item.at
        }))
      },
      gaps,
      experimental: items
        .filter((item) => item.state === 'experimental')
        .map((item) => ({
          id: item.id,
          source: textOf(seams[SEAM_SPECS.find((spec) => spec.id === item.id)?.name]?.source),
          reason: item.gaps[0] ?? ''
        })),
      authorizations: local.map(publicGrantOf),
      heldOperations: held.known ? held.records.map((item) => ({
        id: textOf(item.id), kind: textOf(item.kind), version: item.version ?? null, scope: scopeOf(item.scope)
      })) : [],
      consent,
      relay: relayState,
      generations: module === null ? null : generationCountsOf(module),
      workspaces,
      workspaceSummary,
      p4: {
        port: p4Exec.connected ? 'connected-simulation' : 'missing',
        realP4Enabled: false,
        realP4Allowed: false,
        mode: 'isolated-simulation',
        trustedEntry: p4Exec.connected,
        problems: [...p4Info.reasons]
      },
      listeners: { mounted: group !== null, events: group === null ? [] : [...GROUP_EVENTS], mountError },
      nextSteps
    }
  }

  /** The project-trial consent seam: the host's own entry, the independent re-check and the answer. */
  const consentSeam = {
    async ask({ agent, signal, questions } = {}) {
      const list = Array.isArray(questions) ? questions.filter(isPlainObject) : []
      if (list.length !== 1) throw seamError('这次审批必须只有一道问题', 'BAD_QUESTION')
      const subject = await resolveSubject(agent)
      if (!subject.ok) {
        throw seamError(subject.problem, subject.problem.includes('子智能体') ? 'DELEGATED_CALLER' : 'CALLER_NOT_LIVE')
      }
      const asked = await askHuman({ subject, signal, question: list[0], kind: 'project-consent' })
      if (!asked.ok) throw seamError(asked.problem, asked.code)
      const after = await resolveSubject(agent)
      if (!after.ok || after.agent !== subject.agent) {
        throw seamError('审批期间答复会话变了（不再是同一个活根会话）；这次答复作废', 'CALLER_NOT_LIVE')
      }
      facts.verifiedAsk = { at: clock(), rootId: subject.rootId }
      facts.resolvedSubject = { rootId: subject.rootId, sessionId: subject.sessionId }
      return asked.answer
    }
  }

  /**
   * The schedule-confirmation seam: one non-timed approval question asked through the host's own
   * question entry from the live ordinary root session that made this call.
   *
   * It is not a delivery grant and it never records one: the action reads the strict answer itself and
   * re-reads the module under its own write lock. A delegated caller, a non-live session or a caller
   * that changes while the person is answering gets no answer to act on. No wait or timeout is passed.
   */
  const scheduleApprovalSeam = {
    async ask({ agent, signal, callId, questions } = {}) {
      const list = Array.isArray(questions) ? questions.filter(isPlainObject) : []
      if (list.length !== 1) throw seamError('这次排期确认必须只有一道问题', 'BAD_QUESTION')
      const question = list[0]
      const questionId = textOf(question.id)
      if (questionId === '' || (textOf(callId) !== '' && questionId !== textOf(callId))) {
        throw seamError('排期确认问题的编号和这次调用对不上；没有发起确认', 'BAD_QUESTION')
      }
      if (!isPlainObject(question.intent) || textOf(question.intent.kind) !== 'approval') {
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
      let answer = null
      try {
        answer = await userQuestions.ask({ agent: subject.agent, signal, questions: [question] })
      } catch (error) {
        throw seamError(consentAskFailureOf(error), textOf(error?.code) || 'ASK_FAILED')
      }
      if (signal?.aborted === true) throw seamError('排期确认过程中这次调用被中断；答复作废', 'ASK_ABORTED')
      const after = await resolveSubject(agent)
      if (!after.ok || after.agent !== subject.agent) {
        throw seamError('确认期间答复会话变了（不再是同一个活根会话）；这次答复作废', 'CALLER_NOT_LIVE')
      }
      facts.resolvedSubject = { rootId: subject.rootId, sessionId: subject.sessionId }
      return answer
    },
    /**
     * The synchronous last check of a schedule confirmation, run inside the module write's select tick.
     *
     * No await happens between this read and the rename that publishes the new plan: the caller's
     * request must still be alive, the answering root instance must still be the live one, a revoked
     * scope stays revoked, and a controlled module has to still be authorized by its held start
     * confirmation bound to this very root. A legacy module only needs the live root and the signal.
     * @param request - `{ agent, signal, moduleDir, sliceId }`
     * @returns `{ ok: true }` or `{ ok: false, problem }`
     */
    finalCheck({ agent, signal, moduleDir, sliceId } = {}) {
      if (signal?.aborted === true) {
        return { ok: false, problem: '排期确认期间这次调用已经中断；这次答复作废' }
      }
      if (!isPlainObject(agent) || textOf(agent.id) === '') {
        return { ok: false, problem: '拿不到这次排期确认的调用者身份，不能做同步末核' }
      }
      const agents = serviceOf('agents')
      let live = null
      try {
        live = offers(agents, 'get') ? agents.get(agent.id) : null
      } catch {
        live = null
      }
      if (!isPlainObject(live) || live !== agent) {
        return { ok: false, problem: '排期确认期间答复会话不再存活或已更换；这次答复作废' }
      }
      const dir = textOf(moduleDir)
      if (dir === '') return { ok: false, problem: '这次排期确认没有指明确切的模块目录，不能做同步末核' }
      let module = null
      try {
        module = JSON.parse(readFileSync(join(resolveAbsolute(dir), 'module.json'), 'utf8'))
      } catch (error) {
        return { ok: false, problem: `同步末核读不到模块记录（${String(error?.message ?? error)}）；这次排期作废` }
      }
      const wanted = textOf(sliceId)
      const slices = Array.isArray(module?.slices) ? module.slices : []
      const moduleHasV2 = slices.some((item) => sliceProtocolGenerationOf(item) === 'v2')
      const moduleRef = moduleRefOf(dir)
      const planGeneration = generationOf(module)
      const scope = moduleRef === '' ? null : { moduleRef, planGeneration }
      let held = null
      if (scope !== null && seams.holdAuthority !== undefined) held = holdStateSync(scope)
      const controlled = moduleHasV2
        || (held !== null && held.records.some((item) => textOf(item.kind) === 'start-confirmation'))
      if (scope !== null && isDenied(scope)) {
        return { ok: false, problem: '这个项目范围的人工授予已经被撤销；这次排期作废' }
      }
      if (!controlled) return { ok: true }
      if (scope === null) return { ok: false, problem: '受控模块的目录读不出范围，不能确认授权仍然有效' }
      if (held === null) {
        return { ok: false, problem: '同步读不到受信持久记录，不能确认这次排期仍有授权；这次排期作废' }
      }
      const start = heldStartOf(held.records)
      if (start === null) {
        return { ok: false, problem: '这个项目范围没有生效的开工确认，受控片不能确认排期' }
      }
      const bound = bindingOf(start)
      if (bound.rootId === '' || bound.rootId !== textOf(agent.id)) {
        return { ok: false, problem: '当前会话不是这份开工确认绑定的执行根（或绑定读不出来），不能确认受控片的排期' }
      }
      return { ok: true }
    }
  }

  /* ------------------------------------------------------------------------------------------------
   * Resume re-verification: the asynchronous qualification runs before the hand-over is registered and
   * the synchronous conclusion inside the module lock re-checks the very same scene. The trusted
   * suspension port is wrapped here; delivery-suspension.js stays untouched.
   * ---------------------------------------------------------------------------------------------- */

  /** The last async resume qualification of one scene, keyed by module + Slice + suspension. */
  const resumeChecks = new Map()

  function resumeSceneKeyOf(request = {}) {
    return [
      moduleRefOf(textOf(request?.moduleDir)),
      textOf(request?.sliceId),
      textOf(request?.suspensionId)
    ].join('\u0000')
  }

  /** A stable digest of the authorization records and the revocation mark, for sync comparison. */
  function holdDigestOf(scope, held) {
    try {
      return createHash('sha256').update(JSON.stringify({
        denied: scope === null ? true : isDenied(scope),
        records: (Array.isArray(held?.records) ? held.records : []).map((item) => [
          textOf(item.id), textOf(item.kind),
          Number.isSafeInteger(item.version) ? item.version : null,
          textOf(item.sliceId),
          textOf(item.subject?.rootId),
          textOf(item.state)
        ]).sort((left, right) => String(left[0]).localeCompare(String(right[0])))
      })).digest('hex')
    } catch {
      return ''
    }
  }

  /** A cheap synchronous digest of the registered workspace bindings a resume must not change. */
  function workspaceFingerprintOf(module, sliceId) {
    try {
      const slice = sliceOf(module, sliceId)
      const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
      const cls = isPlainObject(module?.cls) ? module.cls : {}
      const slices = Array.isArray(module?.slices) ? module.slices : []
      return createHash('sha256').update(JSON.stringify({
        planGeneration: generationOf(module),
        sliceWorkspace: textOf(slice?.workspace),
        bindings: slices
          .filter(isPlainObject)
          .map((item) => ({ id: textOf(item.id), workspace: textOf(item.workspace) }))
          .sort((left, right) => left.id.localeCompare(right.id)),
        preRegistered: Object.entries(cls)
          .filter(([, value]) => isPlainObject(value))
          .map(([name, value]) => ({
            name,
            number: Number.isInteger(value.number) ? value.number : null,
            preRegisteredNumber: Number.isInteger(value.preRegistered?.number) ? value.preRegistered.number : null,
            mappingDigest: textOf(value.preRegistered?.mappingDigest)
          }))
          .sort((left, right) => left.name.localeCompare(right.name)),
        areas: Object.entries(workspaces)
          .filter(([, value]) => isPlainObject(value))
          .map(([name, value]) => ({
            name,
            vcs: textOf(value.vcs),
            root: textOf(value.root),
            p4: isPlainObject(value.p4) ? {
              client: textOf(value.p4.client),
              port: textOf(value.p4.port),
              user: textOf(value.p4.user),
              charset: textOf(value.p4.charset)
            } : null
          }))
          .sort((left, right) => left.name.localeCompare(right.name))
      })).digest('hex')
    } catch {
      return ''
    }
  }

  /** Whether the original start confirmation of a V2 Slice still covers it. */
  function coversOriginalStart(records, sliceId) {
    return (Array.isArray(records) ? records : []).some((item) => textOf(item.kind) === 'start-confirmation'
      && textOf(item.state) !== 'revoked'
      && (textOf(item.sliceId) === '' || textOf(item.sliceId) === textOf(sliceId)))
  }

  /**
   * Wrap the trusted suspension port: async re-qualification before hand-over, and a fresh in-lock
   * re-verification of the released hand-over inside the final publish's `beforeSelect` before the
   * synchronous last check runs.
   *
   * The port's own `verifyResume` still has to answer every required item. This adds the host facts the
   * port cannot know: per-area eligibility of a P4/mixed project (the same gate every other action passes)
   * and that the original authorization of a V2 Slice is still held, unchanged and not revoked. The
   * conclusion is remembered for the synchronous last check of the same scene only; a missing or stale
   * conclusion is refused, never guessed. The final in-lock refresh re-verifies the exact locked
   * revision on the durable released hand-over (same operation id, Slice and seal) and compares it with
   * the pre-hand-over conclusion: authorization/revocation, workspace/P4 bindings, plan generation and
   * the qualified area digest (including the P4 View mapping and opened table) must still match.
   */
  function guardedSuspensionPortOf(base) {
    if (!isPlainObject(base)) return base
    return {
      ...base,
      async verifyResume(request = {}) {
        const key = resumeSceneKeyOf(request)
        const prior = resumeChecks.get(key) ?? null
        resumeChecks.delete(key)
        const refreshHandover = isPlainObject(request?.handover) ? request.handover : null
        const isRefresh = refreshHandover !== null || textOf(request?.phase) === 'resume-final'
        let baseAnswer = null
        try {
          baseAnswer = await base.verifyResume(request)
        } catch (error) {
          baseAnswer = { ok: false, conflict: true, problems: [`宿主恢复核对失败（${String(error?.message ?? error)}）`] }
        }
        const moduleDir = textOf(request?.moduleDir)
        const sliceId = textOf(request?.sliceId)
        const problems = []
        const baseProblems = !isPlainObject(baseAnswer) || baseAnswer.ok !== true
          ? (Array.isArray(baseAnswer?.problems)
            ? baseAnswer.problems.map(String)
            : [textOf(baseAnswer?.problem) || '宿主没有确认恢复现场与授权未变'])
          : []
        let module = null
        try {
          module = await readModule(moduleDir)
        } catch (error) {
          problems.push(`恢复前读不到模块记录（${String(error?.message ?? error)}）：不能完成同版重核`)
        }
        const p4Exec = p4ExecutionContextOf()
        let staticInfo = null
        let gate = null
        if (module !== null) {
          try {
            staticInfo = workspaceStaticEligibilityOf(module, {
              p4Trusted: p4Exec.connected,
              p4Command: p4Exec.connected
            })
          } catch (error) {
            problems.push(`恢复前静态逐区资格读不出来（${String(error?.message ?? error)}）`)
          }
          try {
            gate = await resumeWorkspaceGateOf({
              module,
              sliceId,
              context: p4Exec.context,
              moduleDir
            })
          } catch (error) {
            gate = { required: true, ok: false, problems: [`恢复前逐区资格核验失败（${String(error?.message ?? error)}）`] }
          }
          if (gate?.required === true && gate.ok !== true) {
            const reasons = Array.isArray(gate.problems) && gate.problems.length > 0
              ? gate.problems.join('；')
              : '未资格'
            problems.push(`含 P4 的${gate.mixed ? '混合' : ''}项目逐区资格不足，不按纯 Git 放行：${reasons}`)
          }
        }
        const slice = module === null ? null : sliceOf(module, sliceId)
        const controlledSlice = slice !== null && sliceProtocolGenerationOf(slice) === 'v2'
        const moduleRef = moduleRefOf(moduleDir)
        const scope = module === null || moduleRef === '' ? null : { moduleRef, planGeneration: generationOf(module) }
        let held = { known: false, records: [], problem: '' }
        if (scope !== null) held = await holdState(scope)
        const freshHoldDigest = holdDigestOf(scope, held)
        const freshWorkspaceDigest = module === null ? '' : workspaceFingerprintOf(module, sliceId)
        const workspaceRequired = staticInfo !== null
          && (staticInfo.hasP4 === true
            || (Array.isArray(staticInfo.areas) && staticInfo.areas.some((area) => area.state === 'unsupported')))
        const gateDigest = textOf(gate?.digest)
        if (controlledSlice) {
          if (scope !== null && isDenied(scope)) {
            problems.push('这一片的人工授予已经被撤销：不能恢复，先重新取得授权')
          }
          if (!held.known) {
            problems.push(`恢复前读不到受信持久记录（${held.problem || '状态未知'}）：不能沿用原授权`)
          } else if (!coversOriginalStart(held.records, sliceId)) {
            problems.push('恢复前找不到覆盖这一片的原开工确认：不能沿用原授权恢复')
          }
        }
        let baseline = null
        if (isRefresh) {
          // The in-lock refresh must re-verify the very released hand-over on the locked original
          // revision, and compare the scene with the conclusion taken before the hand-over.
          if (refreshHandover === null) {
            problems.push('恢复前在锁内重做核验缺少已释放的交权信息：拒绝恢复，保持挂起')
          }
          if (module !== null) {
            if (module.revision !== request?.revision) {
              problems.push(`恢复前在锁内读到的模块版本（${String(module.revision)}）不是本次锁内版本（${String(request?.revision)}）：现场已变，不能沿用这次重核`)
            }
            const liveRecord = isPlainObject(slice?.suspension) ? slice.suspension : null
            const liveHandover = isPlainObject(liveRecord?.handover) ? liveRecord.handover : null
            if (liveRecord === null || textOf(liveRecord.id) !== textOf(request?.suspensionId)
              || refreshHandover === null || textOf(refreshHandover.state) !== 'released'
              || liveHandover === null || textOf(liveHandover.state) !== 'released'
              || textOf(liveHandover.operationId) === '' || textOf(liveHandover.sealId) === ''
              || textOf(liveHandover.operationId) !== textOf(refreshHandover.operationId)
              || textOf(liveHandover.sealId) !== textOf(refreshHandover.sealId)) {
              problems.push('恢复前锁内的已释放交权与本次重核的操作号/封条/片对不上：拒绝恢复，保持挂起')
            }
          }
          if (prior === null) {
            problems.push('恢复前缺少交权前的异步核验结论：不能在锁内单独补核，拒绝恢复并保持挂起')
          } else if (prior.finalRefresh === true) {
            baseline = isPlainObject(prior.baseline) ? prior.baseline : null
            if (baseline === null
              || textOf(prior.handoverOperationId) !== textOf(refreshHandover?.operationId)
              || textOf(prior.handoverSealId) !== textOf(refreshHandover?.sealId)) {
              problems.push('恢复前上一次锁内重核的基线或交权操作号/封条和本次对不上：拒绝恢复，保持挂起')
            }
          } else {
            baseline = {
              revision: prior.revision,
              planGeneration: prior.planGeneration,
              controlledSlice: prior.controlledSlice,
              holdDigest: prior.holdDigest,
              workspaceDigest: prior.workspaceDigest,
              workspaceRequired: prior.workspaceRequired,
              workspaceGateDigest: textOf(prior.workspaceGateDigest)
            }
          }
          if (baseline !== null && module !== null) {
            if (baseline.planGeneration !== generationOf(module)) {
              problems.push('恢复前计划代次和交权前核验时不一样：拒绝恢复，保持挂起')
            }
            if (baseline.controlledSlice !== controlledSlice) {
              problems.push('恢复前受控片的协议代次和交权前核验时不一样：拒绝恢复，保持挂起')
            }
            if (baseline.holdDigest !== freshHoldDigest) {
              problems.push('恢复前原授权记录或撤权状态和交权前核验时不一样：拒绝恢复，保持挂起')
            }
            if (baseline.workspaceDigest !== freshWorkspaceDigest) {
              problems.push('恢复前登记的工作区或 P4 绑定和交权前核验时不一样：拒绝恢复，保持挂起')
            }
            if (baseline.workspaceRequired !== workspaceRequired) {
              problems.push('恢复前逐区资格需求（是否含 P4）和交权前核验时不一样：拒绝恢复，保持挂起')
            }
            if (baseline.workspaceGateDigest !== gateDigest) {
              problems.push('恢复前逐区现场（含 P4 View 映射与打开表）和交权前核验时不一样：拒绝恢复，保持挂起')
            }
          }
        }
        if (problems.length > 0 || baseProblems.length > 0) {
          return { ok: false, conflict: true, problems: [...new Set([...baseProblems, ...problems])] }
        }
        const conclusion = {
          at: clock(),
          moduleRef,
          sliceId,
          suspensionId: textOf(request?.suspensionId),
          planGeneration: module === null ? null : generationOf(module),
          revision: module === null ? null : module.revision,
          controlledSlice,
          holdKnown: held.known,
          holdDigest: freshHoldDigest,
          workspaceRequired,
          workspaceOk: workspaceRequired ? gate?.ok === true : true,
          workspaceDigest: freshWorkspaceDigest,
          workspaceGateDigest: gateDigest,
          p4Connected: p4Exec.connected,
          finalRefresh: isRefresh
        }
        if (isRefresh) {
          conclusion.handoverOperationId = textOf(refreshHandover?.operationId)
          conclusion.handoverSealId = textOf(refreshHandover?.sealId)
          conclusion.baseline = baseline
        }
        resumeChecks.set(key, conclusion)
        return baseAnswer
      },
      finalCheck(request = {}) {
        let baseAnswer = null
        try {
          baseAnswer = base.finalCheck(request)
        } catch (error) {
          return { ok: false, problem: `同步末核调用失败（${String(error?.message ?? error)}）` }
        }
        const phase = textOf(request?.phase)
        if (phase !== 'resume-handover' && phase !== 'resume') return baseAnswer
        if (!isPlainObject(baseAnswer) || baseAnswer.ok !== true) return baseAnswer
        const problem = resumeFinalCheckProblemOf(request)
        if (problem !== null) return { ok: false, problem }
        return baseAnswer
      }
    }
  }

  /** Why the synchronous resume last check may not publish, or null when the same-scene facts still hold. */
  function resumeFinalCheckProblemOf(request = {}) {
    const nextModule = isPlainObject(request?.nextModule) ? request.nextModule : null
    if (nextModule === null) return '恢复最终生效前拿不到下一版模块记录：不能做同步末核'
    const key = resumeSceneKeyOf(request)
    const pre = resumeChecks.get(key) ?? null
    if (pre === null) {
      return '恢复最终生效前缺少与当前现场一致的异步重核结论（未做交权前重核或现场已变）：拒绝恢复，保持挂起'
    }
    const phase = textOf(request?.phase)
    const p4Exec = p4ExecutionContextOf()
    let staticInfo = null
    try {
      staticInfo = workspaceStaticEligibilityOf(nextModule, {
        p4Trusted: p4Exec.connected,
        p4Command: p4Exec.connected
      })
    } catch {
      staticInfo = null
    }
    const workspaceRequired = staticInfo !== null
      && (staticInfo.hasP4 === true
        || (Array.isArray(staticInfo.areas) && staticInfo.areas.some((area) => area.state === 'unsupported')))
    const nextSlice = isPlainObject(request?.nextSlice) ? request.nextSlice : sliceOf(nextModule, request?.sliceId)
    const controlledSlice = nextSlice !== null && sliceProtocolGenerationOf(nextSlice) === 'v2'
    if (pre.planGeneration !== generationOf(nextModule)) {
      return '恢复最终生效前计划代次变了：交权前的核验结论不再适用于这个现场，拒绝恢复'
    }
    if (phase === 'resume') {
      // The final publish must have refreshed the conclusion inside the lock, on the released hand-over
      // of the locked original revision. The old +1 tolerance belonged to the pre-hand-over check and
      // is gone: only the exact revision just re-verified may pass.
      const reqHandover = isPlainObject(request?.handover) ? request.handover : null
      if (pre.finalRefresh !== true) {
        return '恢复最终生效前缺少在锁内对已释放交权的重新核验：不能只沿用交权前的结论，拒绝恢复并保持挂起'
      }
      if (reqHandover === null || textOf(reqHandover.state) !== 'released'
        || textOf(reqHandover.operationId) === '' || textOf(reqHandover.sealId) === ''
        || textOf(reqHandover.operationId) !== textOf(pre.handoverOperationId)
        || textOf(reqHandover.sealId) !== textOf(pre.handoverSealId)) {
        return '恢复最终生效前的已释放交权和锁内刚核验的操作号/封条对不上：拒绝恢复，保持挂起'
      }
    }
    if (request?.revision !== pre.revision) {
      const label = phase === 'resume' ? '锁内刚核验的版本' : '交权前异步核验的版本'
      return `恢复最终生效前模块版本（${String(request?.revision)}）和${label}（${String(pre.revision)}）对不上：`
        + '现场已变，缺少同版同步结论，拒绝恢复并保持挂起'
    }
    if (!Number.isSafeInteger(request?.nextRevision) || request.nextRevision !== request.revision + 1) {
      return '恢复最终生效前下一版版本不是当前版本加一：缺少可核对的同版同步结论，拒绝恢复'
    }
    if (workspaceFingerprintOf(nextModule, textOf(request?.sliceId)) !== pre.workspaceDigest) {
      return '恢复最终生效前登记的工作区或 P4 绑定和交权前核验时不一样：拒绝恢复，保持挂起'
    }
    if (workspaceRequired) {
      if (pre.workspaceRequired !== true || pre.workspaceOk !== true || p4Exec.connected !== true) {
        return '恢复最终生效前缺少通过的逐区资格结论（P4/混合项目按缺证拒绝，不按纯 Git 放行）：保持挂起'
      }
    }
    if (controlledSlice || workspaceRequired) {
      const moduleRef = moduleRefOf(textOf(request?.moduleDir))
      const scope = moduleRef === '' ? null : { moduleRef, planGeneration: generationOf(nextModule) }
      if (scope === null) return '恢复最终生效前读不出项目范围：不能确认原授权仍然有效，保持挂起'
      if (isDenied(scope)) return '这一片的人工授予已经被撤销：不能恢复'
      const held = holdStateSync(scope)
      if (held === null || held.known !== true) {
        return '恢复最终生效前同步读不到原授权记录（holdAuthority.currentSync 没有回答）：缺同步事实，拒绝恢复'
      }
      if (holdDigestOf(scope, held) !== pre.holdDigest) {
        return '恢复最终生效前原授权记录或撤权状态和交权前核验时不一样：拒绝恢复，保持挂起'
      }
      if (controlledSlice && !coversOriginalStart(held.records, textOf(request?.sliceId))) {
        return '恢复最终生效前找不到覆盖这一片的原开工确认：不能沿用原授权恢复'
      }
    }
    return null
  }

  /** The tool options of this installation; an installation that cannot request anything gets none. */
  function toolOptionsOf() {
    const items = probe()
    const state = summary(items)
    // A schedule confirmation of a legacy (non-controlled) module only needs the host's own question
    // entry and a live ordinary root session; it does not depend on the whole V2 delivery chain.
    const canAskSchedule = offers(serviceOf('userQuestions'), 'ask')
      && offers(serviceOf('agents'), 'get')
      && offers(serviceOf('subagents'), 'rootOf')
      && offers(serviceOf('sessionQuery'), 'readSession')
    const scheduleOption = canAskSchedule ? { scheduleApproval: scheduleApprovalSeam } : {}
    // Strict P4 / mixed-workspace seams travel together with their command override and trusted parser:
    // only an explicit isolated trusted entry that passes every strict precondition reaches the tool. A
    // port claiming real P4 or missing its parser is refused above, so nothing of it is handed through.
    // They are safe to offer even when the main chain is incomplete: they never authorize anything by
    // themselves, the default installation has none of them, and the tool's own strict P4 checks still
    // run before a single command. The per-item revert recheck and measurement registration follow the
    // same rule.
    const trustedExtras = {}
    {
      const p4Exec = p4ExecutionContextOf()
      if (p4Exec.connected) {
        trustedExtras.deliveryWorkspaces = p4Exec.deliveryWorkspaces
        trustedExtras.p4 = p4Exec.p4
        trustedExtras.p4Trusted = p4Exec.p4Trusted
      }
    }
    {
      const revertPort = trustedSeamOf('deliveryRevert')
      if (isPlainObject(revertPort) && typeof revertPort.authorizeItem === 'function') {
        trustedExtras.deliveryRevert = revertPort
      }
    }
    {
      const measurementPort = trustedSeamOf('deliveryMeasurement')
      if (typeof measurementPort === 'function') trustedExtras.deliveryMeasurement = measurementPort
    }
    {
      // The trusted minimum-guidance seam travels the same explicit route. `trustedSeamOf` drops a port
      // that self-reports an untrusted source, so a fixture/model/request value can never fill the
      // structured fields; the existing guidance check then refuses on the missing fields.
      const guidancePort = trustedSeamOf('deliveryGuidance')
      if (typeof guidancePort === 'function') trustedExtras.deliveryGuidance = guidancePort
    }
    if (!state.canRequestAuthorization) {
      // The independent rollback seam is a stop-loss entry: an installation that can still ask a person
      // and resolve the caller offers it even when unrelated main-chain capabilities are missing.
      const identityReady = items.every((item) => !['human-approval', 'session-identity', 'person-verification'].includes(item.id)
        || item.state !== 'missing')
      return identityReady
        ? Object.freeze({ deliveryRollbackAuthorization: rollbackAuthorization, ...scheduleOption, ...trustedExtras })
        : Object.freeze({ ...scheduleOption, ...trustedExtras })
    }
    const options = {
      deliveryConsent: consentSeam,
      scheduleApproval: scheduleApprovalSeam,
      deliveryAuthorization: authorization,
      deliveryRollbackAuthorization: rollbackAuthorization,
      deliveryOwnConfirmation: ownConfirmationAuthorization,
      deliveryWriterGateFactsOf: writerGateFactsOf,
      ...trustedExtras
    }
    // Optional trusted ports are handed through only when the trusted composition wired them; a
    // missing port stays missing and the dependent action is refused rather than filled with a stand-in.
    if (typeof trustedSeamOf('deliveryIntegrationEvidence') === 'function') {
      options.deliveryIntegrationEvidence = trustedSeamOf('deliveryIntegrationEvidence')
    }
    if (trustedSeamOf('deliverySuspension') !== undefined) {
      // The trusted suspension port is wrapped so a resume re-proves per-area eligibility and the original
      // authorization before hand-over and again synchronously before it takes effect.
      options.deliverySuspension = guardedSuspensionPortOf(trustedSeamOf('deliverySuspension'))
    }
    if (trustedSeamOf('deliveryIsolation') !== undefined) {
      options.deliveryIsolation = trustedSeamOf('deliveryIsolation')
    }
    if (typeof seams.deliveryWriteEvidence?.value === 'function') {
      options.deliveryWriteEvidence = seams.deliveryWriteEvidence.value
    }
    // Who really handed one result in is a host fact: the seam answers only for a submitter the host
    // itself verified for that exact original. Without it no round carries an attested reviewer.
    if (typeof seams.submissionIdentity?.value === 'function') {
      options.submissionIdentity = seams.submissionIdentity.value
    }
    const built = ensureAdapter()
    if (built !== null) {
      // The pilot switch and the consent seam always travel together: a tool with the switch and no
      // consent seam would activate the protocol on an omitted parameter.
      options.deliveryPilot = true
      options.deliveryRoute = built.routeSeam
      options.deliveryAttemptStart = (request) => (group === null ? 'unknown' : built.answerStart(request))
      options.deliveryArtifactProvenance = (request) => (group === null ? 'unknown' : built.answerArtifactProvenance(request))
      if (seams.writerGate !== undefined) options.deliveryWriterGate = seams.writerGate.value
      if (typeof seams.deliveryStrongReview?.value === 'function') {
        options.deliveryStrongReview = seams.deliveryStrongReview.value
      }
      if (typeof seams.deliveryOriginalEvidence?.value === 'function') {
        options.deliveryOriginalEvidence = seams.deliveryOriginalEvidence.value
      }
    }
    return Object.freeze(options)
  }

  /** The authority view other seams read; every answer is re-read from the durable record. */
  const authority = {
    async current(scope = {}) {
      const wanted = scopeOf(scope)
      if (wanted === null) return { ok: false, problem: '这个范围没有写明模块和代次' }
      const held = await holdState(wanted)
      if (!held.known) return { ok: false, problem: held.problem }
      const local = grantsInScope(wanted)
      const starts = held.records.filter((item) => textOf(item.kind) === 'start-confirmation')
      let start = starts.length === 1 ? starts[0] : null
      if (starts.length > 1) {
        // Several explicit per-slice confirmations may share the one paired execution root. The current
        // one is the grant of the newest confirmation in the durable ledger (append order); when the
        // ledger cannot be read, choose by version then id, never by the order a port listed held grants.
        const ledger = await portCall('entries', { scope: wanted })
        const entries = ledger.ok === true && Array.isArray(ledger.entries)
          ? ledger.entries.filter(isPlainObject)
          : null
        if (entries !== null) {
          for (let index = entries.length - 1; index >= 0 && start === null; index -= 1) {
            if (textOf(entries[index].kind) !== 'confirmation') continue
            const operationId = textOf(entries[index].operationId)
            if (operationId === '') continue
            start = starts.find((item) => textOf(item.id) === operationId) ?? null
          }
        }
        if (start === null) {
          start = [...starts].sort((left, right) => {
            const leftVersion = Number.isSafeInteger(left.version) ? left.version : -1
            const rightVersion = Number.isSafeInteger(right.version) ? right.version : -1
            if (rightVersion !== leftVersion) return rightVersion - leftVersion
            return textOf(left.id).localeCompare(textOf(right.id))
          })[0] ?? null
        }
      }
      const latest = held.records[held.records.length - 1] ?? null
      const chosen = start ?? latest
      let state = 'absent'
      if (held.records.length > 0) state = 'granted'
      else if (local.some((item) => item.state === 'revoked')) state = 'revoked'
      else if (local.length > 0) state = 'closed'
      return {
        ok: true,
        state,
        version: chosen === null ? null : (Number.isSafeInteger(chosen.version) ? chosen.version : null),
        subject: chosen === null || !isPlainObject(chosen.subject) ? null : { ...chosen.subject },
        scope: { ...wanted }
      }
    },
    async operation({ scope, operationId, kind, callerId } = {}) {
      const wanted = scopeOf(scope)
      if (wanted === null) return { ok: false, problem: '这个范围没有写明模块和代次' }
      const held = await holdState(wanted)
      if (!held.known) return { ok: false, problem: held.problem }
      const record = held.records.find((item) => textOf(item.id) === textOf(operationId))
      const valid = record !== undefined
        && textOf(record.kind) === textOf(kind)
        && textOf(record.subject?.rootId) === textOf(callerId)
      return {
        ok: true,
        valid,
        state: valid ? 'granted' : (record === undefined ? 'absent' : 'mismatch'),
        version: record === undefined || !Number.isSafeInteger(record.version) ? null : record.version,
        subject: record === undefined || !isPlainObject(record.subject) ? null : { ...record.subject },
        at: record === undefined ? '' : textOf(record.at),
        scope: { ...wanted }
      }
    }
  }

  /** The host-controlled association record: the trusted persistent port, never this process. */
  const journalPort = {
    async append(entry = {}) {
      const scope = scopeOf(entry.scope) ?? scopeOf(entry)
      if (scope === null) return { ok: false, problem: '这条记录没有写明模块和代次' }
      const answer = await portCall('append', { scope, entry: { ...entry, scope } })
      return answer.ok === true ? { ok: true, scope: { ...scope } } : { ok: false, problem: textOf(answer.problem) }
    },
    async entries(scope = {}) {
      const wanted = scopeOf(scope)
      if (wanted === null) return { ok: false, problem: '这个范围没有写明模块和代次' }
      const answer = await portCall('entries', { scope: wanted })
      if (answer.ok !== true || !Array.isArray(answer.entries)) {
        return { ok: false, problem: textOf(answer.problem) || '持久记录没有返回条目列表' }
      }
      return { ok: true, entries: answer.entries, scope: { ...wanted } }
    },
    async reserve({ scope, key, value } = {}) {
      const wanted = scopeOf(scope)
      if (wanted === null || textOf(key) === '') return { ok: false, problem: '预留需要范围和键' }
      const answer = await portCall('reserve', { scope: wanted, key: textOf(key), value })
      if (answer.ok !== true) return { ok: false, problem: textOf(answer.problem) }
      return {
        ok: true,
        reserved: answer.reserved === true,
        existing: isPlainObject(answer.existing) ? answer.existing : (answer.existing ?? null),
        atomic: textOf(answer.atomic),
        scope: { ...wanted }
      }
    }
  }

  /**
   * Attach the pairing coordinator a trusted composition built from this host's own ports.
   *
   * The coordinator needs this host's authority and journal, so it cannot be handed in with the
   * provider. Nothing is granted by attaching it: it only becomes the seam the human operations ask.
   * @param value - an object offering `upgrade`, `confirm` and `openExecution`
   * @returns `{ ok: true }` or `{ ok: false, problem }`
   */
  function attachCoordinator(value) {
    if (disposed) return { ok: false, problem: '宿主装配已经卸载' }
    if (!isPlainObject(value) || !['upgrade', 'confirm', 'openExecution'].every((method) => typeof value[method] === 'function')) {
      return { ok: false, problem: '接上的双根配对协调器形状不完整（upgrade / confirm / openExecution）' }
    }
    attachedCoordinator = value
    return { ok: true }
  }

  /**
   * The read-only module summary a trusted host or a future progress view may consume.
   *
   * Reads the module record, reuses the same read-only diagnosis and hands both to the pure summary
   * projection. It returns only sanitized data: no raw report, no session or root id, no approval
   * original, no relay record, no installation identity and no original path. It writes nothing,
   * subscribes nothing, starts no model or session navigation and never runs a P4 command.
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
      // No raw error text (it can carry paths) and no fallback to the raw diagnostic report.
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

  /**
   * Pure pass-through of the read-only workspace module grouping projection.
   *
   * The caller hands in already permission-filtered host facts; this method reads no session, opens no
   * conversation and changes no row or unread mark.
   * @param input - `{ contributions, workspaces, claimedBy? }`
   * @returns the projection from `workspaceModuleGroupsOf`
   */
  function readWorkspaceGroups(input = {}) {
    try {
      return workspaceModuleGroupsOf(isPlainObject(input) ? input : {})
    } catch (error) {
      return {
        readOnly: true,
        workspaces: [],
        foldedSessionIds: [],
        keptNativeSessionIds: [],
        refusedContributions: [],
        createdSessionIds: [],
        error: String(error?.message ?? error)
      }
    }
  }

  /** Hand the index and the one mounted group to the host that reloads on this context. */
  function takeover() {
    if (disposed) return null
    disposed = true
    // A seal belongs to the process that installed it; the host that reloads installs its own at once.
    releaseSeal()
    const handed = {
      grants, listeners, facts, adapter, group, mountError, syncReadProblem, coordinator: attachedCoordinator,
      reboundRoots, restoredDirs, restore, pendingOperations, deniedScopes
    }
    group = null
    adapter = null
    return handed
  }

  /** Unload: stop adding, then release everything this host owns, in reverse order. */
  function dispose() {
    if (disposed) return
    disposed = true
    releaseSeal()
    unmountGroup()
    listeners.clear()
    try {
      attachedCoordinator?.dispose?.()
    } catch {
      /* a coordinator that cannot release must not keep the rest of the unload from happening */
    }
    attachedCoordinator = null
    reboundRoots.clear()
    if (ctxObject && LIVE_HOSTS.get(ctx) === host) LIVE_HOSTS.delete(ctx)
  }

  const host = {
    diagnose,
    moduleDirOf,
    requestLeadOperation,
    requestRollbackAuthorization,
    admit,
    attachCoordinator,
    relayRequest,
    readSummary,
    readWorkspaceGroups,
    // The installation identity this host was built with; a replacement of another installation never
    // takes this host's bindings over.
    get installation() {
      return installation === null ? null : { ...installation }
    },
    // Read on every access: the pairing coordinator is attached after the host exists, and a host that
    // was replaced must never keep publishing the options of the one before it.
    get toolOptions() {
      return toolOptionsOf()
    },
    sessions: seams.sessions?.value ?? null,
    authority,
    journal: journalPort,
    takeover,
    dispose
  }
  if (ctxObject) LIVE_HOSTS.set(ctx, host)
  // A cold start seals the dispatch boundary before anything can arrive; an inherited group is already
  // the real boundary and needs no seal.
  if (ctxObject && group === null) installSeal()
  return host
}
