/**
 * The loadable trusted composition of the delivery protocol.
 *
 * The regular plugin entry stays zero-authorization: it proves what this installation lacks and grants
 * nothing. This module is what an authorized environment loads inside the same process to connect the
 * trusted ports for real. It is not a setting, not an environment variable and not a request parameter,
 * and it never invents a port: everything it cannot build from this package's own factories and the
 * host's own services has to be handed in by the trusted environment, and everything the real host cannot
 * prove is reported as a blocker instead of being filled with a stand-in.
 *
 * Usage for an authorized environment (the package root export stays unchanged):
 *
 * 1. Build the host's own facts and hand them in: `installation` (opaque `{ installId, hostId }`),
 *    `holdAuthority`, `personVerifier`, `route`, `deliveryStrongReview`, `deliveryOriginalEvidence`,
 *    `submissionIdentity`, `legacyWriterFactsOf`, `writerRegistryDir` and `writerObservation`
 *    (`processesOf / permission / coverage / stop / operationOf`). The composition builds the same
 *    `writerGate` and `writerGateFactsOf` the tool uses; a host that cannot prove them gets a blocker,
 *    never a stand-in.
 * 2. Optional trusted ports are passed through only when handed in here:
 *    `deliveryWriteEvidence`, `deliverySuspension` (the seven-method port of suspend / resume),
 *    `deliveryIsolation` (`{ factsOf(input) }`, synchronous, returning a proof or null) and
 *    `deliveryIntegrationEvidence` (the async check port). Their absence is reported as a gap and the
 *    dependent action refuses; no request parameter, setting or environment variable fills them.
 * 3. For several same-step branches, the independent integrator Tasker first hands in its integration
 *    checklist original and has it formally received through `delivery-attempt`; the trusted
 *    environment then calls `integrateBranchDeliveries({ moduleDir, module, sliceId, attemptId, plan,
 *    context })` from this subpath with the shared writer gate and trusted plan, and hands
 *    `createDeliveryIntegrationEvidence({ hostId, ... })` to `deliveryIntegrationEvidence` of this
 *    composition (or to `installDeliveryPilotHost`'s `integrationEvidence` seam). The following `check`
 *    re-verifies the integration record, branch originals, baseline and the check snapshot and freezes
 *    a new candidate; branches still never count as a whole-Slice acceptance on their own, and the new
 *    candidate still owes its own whole-Slice strong review.
 * 4. `composition.install()` publishes the tool options (including `scheduleApproval`, the optional
 *    trusted ports, the write-area gate and the integration evidence port) on the same context and
 *    returns `{ ok, host, dispose, blockers }`.
 * 5. The subpath also re-exports pure calculations and pre-flight checks a trusted environment needs
 *    before it builds its own integration plan or raw host observations: `baselineTreeDigestOf`,
 *    `branchChangesDigestOf`, `authorizationDigestOf`, `parallelWorkersOf`, `readOnlyExecutionOf`,
 *    `possibleWriterOf` and `takeoverOf`. They only compute or judge facts the environment already
 *    holds; a positive answer is never authorization, a stop-write proof or a takeover proof. The
 *    existing occupation gate, held approval records and synchronous final checks stay the only
 *    authority, no tool action or request parameter is added, and the default plugin entry keeps its
 *    zero-authorization behavior.
 *
 * @module dsh-slice-pipeline/slice-module/delivery-composition
 */

import { createDeliveryHostProvider } from './delivery-product-host.js'
import { installDeliveryProductHost } from './delivery-install.js'
import { createFileWriterRegistry, createGitWriterGate, createHostWriterObserver } from './delivery-git-writer.js'

// The read-only module summary / workspace grouping projections are pure: they read no session, write
// nothing and never run a P4 command. They are re-exported here so a trusted host or a future progress
// view can consume the same sanitized data the `status` answer carries, without adding a root export.
export {
  moduleProgressSummaryOf, hostSummaryFactsOf, workspaceModuleGroupsOf
} from './delivery-progress.js'

// The authorized environment may call the single candidate-integration entry through this public
// subpath as well: it builds the trusted integration record and evidence port from the same package,
// without another tool action or a request parameter.
export { integrateBranchDeliveries, createDeliveryIntegrationEvidence } from './delivery-merge.js'

// Pure calculations and pre-flight checks for the trusted environment. They only judge facts the
// environment already holds before it builds an integration plan or raw host observations; none of
// them authorizes a write, proves a stop or decides a takeover, and none adds a tool action, a request
// parameter or a permission to the default entry. The real gates are the existing write-area
// occupation gate, the held approval records and the synchronous final checks.

/**
 * The verifiable content digest of one Git baseline tree, from its complete sorted
 * `(path, mode, object)` listing. The trusted environment computes it before building an integration
 * plan; `integrateBranchDeliveries` recomputes the same value from the target root's baseline commit.
 * Calculation only: it grants nothing.
 * @param options - `{ root, commit }`: a Git work tree that can reach the baseline commit
 * @returns `Promise<{ ok, digest, problem }>`
 */
export { baselineTreeDigestOf } from './delivery-merge.js'

/**
 * The verifiable digest of one branch's declared changes (`path`, `status`, resulting content sha256).
 * A host snapshots the branch area beforehand and passes the value to the integration plan.
 * Calculation only: it grants nothing.
 * @param changes - `[{ path, status, branchSha256 }]`
 * @returns lowercase sha256 hex digest
 */
export { branchChangesDigestOf } from './delivery-merge.js'

/**
 * The stable sha256 of one authorization record: the gate and the isolation proof use this same
 * digest to bind an observation to the grant it names. Calculation only: a matching digest does not
 * make the record valid or authorized; the real approval record and the gate still decide.
 * @param authorization - the authorization record to digest
 * @returns lowercase sha256 hex digest, or '' for a value that is not a plain object
 */
export { authorizationDigestOf } from './delivery-isolation.js'

/**
 * Pre-flight judgement over two raw host observations: whether proven read-only observers may run
 * together, whether one proven read-only observer may run beside one writer, or whether two writers
 * present complete disjoint isolation evidence. It is a pure check of the supplied facts, never an
 * authorization, a stop-write proof or a takeover proof; the real gate keeps its own refusal.
 * @param pair - `{ left, right }`
 * @returns `{ ok, mode?, problems }`
 */
export { parallelWorkersOf } from './delivery-boundary-evidence.js'

/**
 * Pre-flight judgement whether one host observation is proven read-only: a complete tool table whose
 * every channel reads and which names its host. It is not an authorization, a stop-write proof or a
 * takeover proof: it only judges the observation supplied, and the real gate keeps its own refusal.
 * @param observation - `{ host, tools: { coverage, channels: [{ name, access }] } }`
 * @returns `{ ok, problems }`
 */
export { readOnlyExecutionOf } from './delivery-boundary-evidence.js'

/**
 * Pre-flight judgement whether any attempt of the supplied raw records and host settlements may still
 * write. `possible: true` means an old occupation must not be handed over or released; it is not a
 * formal authorization, stop-write proof or takeover proof, and the real gate still decides.
 * @param options - `{ attempts, settlements, host? }`
 * @returns `{ possible, problems }`
 */
export { possibleWriterOf } from './delivery-boundary-evidence.js'

/**
 * Pre-flight judgement whether one original area may be taken over after the old attempt has stopped:
 * trustworthy start record, closed status, matching scope, complete host exit settlement and a matched
 * area. A positive answer only clears this pre-flight; it is not an authorization, a stop-write proof
 * or a takeover proof, and the real occupation gate keeps the authority and may still refuse.
 * @param options - `{ attempt, scope: { sliceId, planGeneration }, settlements, area: { host, expected, current } }`
 * @returns `{ ok, problems }`
 */
export { takeoverOf } from './delivery-boundary-evidence.js'

/** An installation identity is an opaque token of the trusted authority, never a path or a host name. */
const OPAQUE_ID = /^[A-Za-z0-9_-]{8,64}$/

/** The host observations the write-area authority needs; none of them has a default. */
const WRITER_OBSERVATIONS = ['processesOf', 'permission', 'coverage', 'stop', 'operationOf']

/**
 * The ports only a trusted environment can supply, with what each one has to answer.
 *
 * `optional` marks the ones whose absence is reported as a gap by the host itself; the others are part
 * of the start contract and their absence keeps every human operation refused.
 */
const TRUSTED_PORTS = [
  { name: 'holdAuthority', id: 'persistent-record', optional: false, needs: 'acquire / revoke / current / currentSync / append / entries / reserve' },
  { name: 'personVerifier', id: 'person-verification', optional: false, needs: 'verify' },
  { name: 'route', id: 'route-classification', optional: false, needs: 'capabilities' },
  { name: 'deliveryStrongReview', id: 'trusted-reads', optional: false, needs: '一个可调用方法' },
  { name: 'deliveryOriginalEvidence', id: 'trusted-originals', optional: false, needs: '一个可调用方法' },
  { name: 'submissionIdentity', id: 'submission-identity', optional: false, needs: '一个可调用方法' },
  { name: 'legacyWriterFactsOf', id: 'legacy-writer-facts', optional: false, needs: '一个可调用方法：哪一次旧路派发会写受控写区' },
  { name: 'deliveryWriteEvidence', id: 'writer-evidence', optional: true, needs: '一个可调用方法' },
  // Optional trusted ports: their absence never stops the old paths, and every dependent action stays
  // refused until the trusted environment really wires one; a request, setting or report cannot fill it.
  {
    name: 'deliverySuspension',
    id: 'delivery-suspension',
    optional: true,
    needs: '受信挂起恢复端口对象（approve / seal / quiesce / proveInterruptArea / verifyResume / finalCheck / release）'
  },
  {
    name: 'deliveryIntegrationEvidence',
    id: 'integration-evidence',
    optional: true,
    needs: '一个可调用方法：按本次整合核对请求回答可信观察（同一段轮的支线整合凭证）'
  },
  {
    name: 'deliveryIsolation',
    id: 'isolation-facts',
    optional: true,
    needs: '受信隔离写域证明端口：为写区门提供 gateFacts.isolation（每路独立写域的绑定与实测事实）'
  },
  // V2.1 remaining: strict P4 / mixed-workspace seams, the per-item revert recheck and the matched
  // measurement seam. They are optional to load and required only for what depends on them: a P4 or
  // mixed module stays unqualified without them, strict per-item revert is refused without its port,
  // and no request parameter, setting or environment value ever fills one of them.
  {
    name: 'deliveryWorkspaces',
    id: 'workspace-areas',
    optional: true,
    needs: '受信逐区核验与严格 P4 缝对象：{ p4?: 注入的绝对 P4 命令, p4Trusted?: { identity, openedOwners, emptyOpened, noHave } }'
  },
  {
    name: 'deliveryRevert',
    id: 'strict-revert',
    optional: true,
    needs: '受信逐件回退复核对象（authorizeItem）：隔离显式入口才安装，缺失时严格退回拒绝'
  },
  {
    name: 'deliveryMeasurement',
    id: 'measurement',
    optional: true,
    needs: '一个可调用方法：冻结测量规则与登记当次测量样本'
  },
  {
    // The trusted minimum-guidance seam of one Tasker dispatch. It is the only way the structured
    // guidance fields reach the existing guidance check through the formal composition entry; without
    // it the check keeps its risk-based refusal, and an untrusted source is never handed through.
    name: 'deliveryGuidance',
    id: 'delivery-guidance',
    optional: true,
    needs: '一个受信可调用方法：按派发定位返回 { guidance?, facts? }（结构化最低指导与已核实停/重试事实）'
  }
]

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The per-area seam as the caller handed it in, with a top-level `p4` / `p4Trusted` folded in.
 *
 * Both spellings reach the same seam: `deliveryWorkspaces: { p4, p4Trusted }` and the shorthand
 * `p4` / `p4Trusted` next to it. Only explicit trusted callers pass these; a request, a setting or
 * an environment variable never does.
 * @param options - the trusted composition options
 * @returns the normalized seam value, or undefined when nothing was wired
 */
function workspacesPortOf(options) {
  const raw = isPlainObject(options?.deliveryWorkspaces) ? options.deliveryWorkspaces : null
  const p4 = isPlainObject(raw?.p4) ? raw.p4 : (isPlainObject(options?.p4) ? options.p4 : undefined)
  const p4Trusted = isPlainObject(raw?.p4Trusted)
    ? raw.p4Trusted
    : (isPlainObject(options?.p4Trusted) ? options.p4Trusted : undefined)
  if (raw === null && p4 === undefined && p4Trusted === undefined) return undefined
  if (raw !== null) {
    // Nothing to fold in: keep the very object the trusted caller handed in, so the seam is identical.
    const p4Changed = p4 !== undefined && raw.p4 !== p4
    const trustedChanged = p4Trusted !== undefined && raw.p4Trusted !== p4Trusted
    if (!p4Changed && !trustedChanged) return raw
  }
  return {
    ...(raw ?? {}),
    ...(p4 === undefined ? {} : { p4 }),
    ...(p4Trusted === undefined ? {} : { p4Trusted })
  }
}

/**
 * Build the trusted composition of one installation.
 *
 * The write-area authority is assembled from this package's own file-backed registry and host observer,
 * so the same authority serves the old path, the new protocol, the candidate freeze and the rollback. The
 * five observations that observer needs are facts about real processes, real write channels and the real
 * end of one operation: they come from the trusted environment, and without them the gate answers unknown
 * and never opens a write area.
 * @param ctx - Cordis context of this plugin
 * @param options - `{ installation, writerRegistryDir, writerObservation, holdAuthority, personVerifier,
 *   route, deliveryStrongReview, deliveryOriginalEvidence, submissionIdentity, legacyWriterFactsOf,
 *   deliveryWriteEvidence, deliverySuspension, deliveryIntegrationEvidence, deliveryIsolation, holds,
 *   models, now, logger }` — the installation identity and the five host observations build the
 *   write-area authority; the listed ports are handed in by the trusted environment and never filled
 *   from a request, a setting or an environment variable.
 * @returns `{ provider, blockers, problems, install }`
 */
export function createTrustedDeliveryComposition(ctx, options = {}) {
  const blockers = []
  const problems = []
  // Normalize the two spellings of the strict P4 / per-area seam before the optional-port loop reads it.
  const effectiveOptions = { ...(isPlainObject(options) ? options : {}) }
  const workspacesPort = workspacesPortOf(options)
  if (workspacesPort === undefined) delete effectiveOptions.deliveryWorkspaces
  else effectiveOptions.deliveryWorkspaces = workspacesPort

  const installId = textOf(options?.installation?.installId)
  const hostId = textOf(options?.installation?.hostId)
  const installation = OPAQUE_ID.test(installId) && OPAQUE_ID.test(hostId) ? { installId, hostId } : null
  if (installation === null) {
    problems.push('没有给出受信权威自己的安装身份（installId / hostId）；本插件不自己铸造身份')
    blockers.push({ id: 'installation-identity', reason: '安装身份只能由受信权威给出，缺它时这个组合不能安装' })
  }

  const ports = {}
  for (const port of TRUSTED_PORTS) {
    const value = effectiveOptions?.[port.name]
    if (value === undefined || value === null) {
      const reason = `受信环境没有给出 ${port.name}（${port.needs}）`
      if (!port.optional) blockers.push({ id: port.id, reason })
      continue
    }
    ports[port.name] = value
  }

  const registryDir = textOf(options?.writerRegistryDir)
  const observation = isPlainObject(options?.writerObservation) ? options.writerObservation : null
  const observationComplete = observation !== null
    && WRITER_OBSERVATIONS.every((method) => typeof observation[method] === 'function')
  let writerGate = null
  if (installation !== null && registryDir !== '' && observationComplete) {
    const now = typeof options?.now === 'function' ? options.now : null
    writerGate = createGitWriterGate({
      registry: createFileWriterRegistry({ dir: registryDir, authority: installation }),
      observe: createHostWriterObserver({
        hostId: installation.hostId,
        installId: installation.installId,
        processesOf: observation.processesOf,
        permission: observation.permission,
        coverage: observation.coverage,
        stop: observation.stop,
        operationOf: observation.operationOf,
        ...(now === null ? {} : { now })
      }),
      ...(now === null ? {} : { now })
    })
  } else {
    blockers.push({
      id: 'write-boundary',
      reason: '写区占用权威没有接成：需要写区权威目录和宿主对真实进程、写通道与操作终结的五项观察（'
        + `${WRITER_OBSERVATIONS.join(' / ')}）；缺任何一项，权威只会答未知，不开放写区`
    })
  }

  const provider = createDeliveryHostProvider({
    installation,
    ...ports,
    ...(writerGate === null ? {} : { writerGate }),
    ...(typeof options?.now === 'function' ? { now: options.now } : {}),
    ...(isPlainObject(options?.logger) ? { logger: options.logger } : {})
  })

  return {
    provider,
    blockers,
    problems,
    /**
     * Install this composition into the running plugin context.
     * @returns `{ ok, host, dispose, blockers }`; an installation without its own identity is refused
     */
    install() {
      if (problems.length > 0) return { ok: false, problems, blockers }
      const installed = installDeliveryProductHost(ctx, {
        provider,
        holds: options?.holds ?? null,
        models: options?.models ?? null,
        now: typeof options?.now === 'function' ? options.now : null
      })
      return { ok: true, host: installed.host, dispose: installed.dispose, blockers }
    }
  }
}
