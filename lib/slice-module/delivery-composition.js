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
 *    `holdAuthority`, `personVerifier`, `deliveryStrongReview`, `deliveryOriginalEvidence` and
 *    `submissionIdentity`. A host that cannot prove a required port gets a blocker, never a stand-in.
 * 2. Optional trusted ports are passed through only when handed in here:
 *    `deliveryWriteEvidence`, `deliverySuspension` (the seven-method port of suspend / resume),
 *    `deliveryWorkspaces` (strict P4 / mixed-workspace qualification), `deliveryRevert` (per-item
 *    revert recheck), `deliveryMeasurement`, `deliveryGuidance` and `liveP4` (the user-approved
 *    read-only P4 port). Their absence is reported as a gap and the dependent action refuses; no
 *    request parameter, setting or environment variable fills them.
 * 3. `composition.install()` publishes the tool options (including `scheduleApproval` and the optional
 *    trusted ports) on the same context and returns `{ ok, host, dispose, blockers }`.
 * 4. The subpath also re-exports the pure read-only progress projections a trusted host may consume:
 *    `moduleProgressSummaryOf` and `hostSummaryFactsOf`. They only project the sanitized data the
 *    `status` answer carries; they read no session, write nothing and never run a P4 command.
 * 5. For public-subpath compatibility the pure calculations and pre-flight checks stay re-exported:
 *    `baselineTreeDigestOf`, `branchChangesDigestOf`, `authorizationDigestOf`, `parallelWorkersOf`,
 *    `readOnlyExecutionOf`, `possibleWriterOf` and `takeoverOf`. They only compute or judge facts the
 *    caller already holds; a positive answer is never an authorization, a stop-write proof or a
 *    takeover proof, and the composition wires none of them into a port or an ordinary-entry path.
 *    `workspaceModuleGroupsOf`, `integrateBranchDeliveries` and `createDeliveryIntegrationEvidence`
 *    are no longer exported from this subpath (they remain in their own modules for isolated tests).
 *
 * The dual-root pairing coordinator, the private isolation write domain and the branch-merge evidence
 * ports are not part of this composition any more: an ordinary installation never pairs a second root,
 * registers a private write domain or merges branches. The isolated delivery exercise keeps its own
 * modules and constructor seams unchanged.
 *
 * @module dsh-slice-pipeline/slice-module/delivery-composition
 */

import { createDeliveryHostProvider } from './delivery-product-host.js'
import { installDeliveryProductHost } from './delivery-install.js'

// The read-only module summary projections are pure: they read no session, write nothing and never run
// a P4 command. They are re-exported here so a trusted host can consume the same sanitized data the
// `status` answer carries, without adding a root export.
export { moduleProgressSummaryOf, hostSummaryFactsOf } from './delivery-progress.js'

// Pure calculations / pre-flight checks kept for public-subpath compatibility only. None of them
// authorizes anything or is wired into the composition's ports; see the module header.
export { baselineTreeDigestOf, branchChangesDigestOf } from './delivery-merge.js'
export { authorizationDigestOf } from './delivery-isolation.js'
export { parallelWorkersOf, readOnlyExecutionOf, possibleWriterOf, takeoverOf } from './delivery-boundary-evidence.js'

/** An installation identity is an opaque token of the trusted authority, never a path or a host name. */
const OPAQUE_ID = /^[A-Za-z0-9_-]{8,64}$/

/**
 * The ports only a trusted environment can supply, with what each one has to answer.
 *
 * `optional` marks the ones whose absence is reported as a gap by the host itself; the others are part
 * of the start contract and their absence keeps every human operation refused.
 */
const TRUSTED_PORTS = [
  { name: 'holdAuthority', id: 'persistent-record', optional: false, needs: 'acquire / revoke / current / currentSync / append / entries / verifyConsent' },
  { name: 'personVerifier', id: 'person-verification', optional: false, needs: 'verify' },
  { name: 'deliveryStrongReview', id: 'trusted-reads', optional: false, needs: '一个可调用方法' },
  { name: 'deliveryOriginalEvidence', id: 'trusted-originals', optional: false, needs: '一个可调用方法' },
  { name: 'submissionIdentity', id: 'submission-identity', optional: false, needs: '一个可调用方法' },
  { name: 'deliveryWriteEvidence', id: 'writer-evidence', optional: true, needs: '一个可调用方法' },
  // Optional trusted ports: their absence never stops the old paths, and every dependent action stays
  // refused until the trusted environment really wires one; a request, setting or report cannot fill it.
  {
    name: 'deliverySuspension',
    id: 'delivery-suspension',
    optional: true,
    needs: '受信挂起恢复端口对象（approve / seal / quiesce / proveInterruptArea / verifyResume / finalCheck / release）'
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
  },
  {
    // The product-mode strict P4 port is an additive seam of its own: the isolated simulation entry
    // keeps its own refusal of `realP4Enabled: true`, and a live port never travels through it.
    name: 'liveP4',
    id: 'live-p4-product',
    optional: true,
    needs: '真实宿主与本人批准下构建的受信 P4 端口（createLiveP4 返回的品牌对象）'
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
 * The provider only forwards the trusted ports the single-root product host really consumes; a missing
 * required port is reported as a blocker instead of being filled with a stand-in. No writer gate, route
 * classifier, legacy-writer fact source or root-pairing coordinator is assembled here any more.
 * @param ctx - Cordis context of this plugin
 * @param options - `{ installation, holdAuthority, personVerifier, deliveryStrongReview,
 *   deliveryOriginalEvidence, submissionIdentity, deliveryWriteEvidence, deliverySuspension,
 *   deliveryWorkspaces, deliveryRevert, deliveryMeasurement, deliveryGuidance, liveP4, now, logger }` —
 *   the installation identity and the listed ports are handed in by the trusted environment and never
 *   filled from a request, a setting or an environment variable.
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

  const provider = createDeliveryHostProvider({
    installation,
    ...ports,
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
        now: typeof options?.now === 'function' ? options.now : null
      })
      return { ok: true, host: installed.host, dispose: installed.dispose, blockers }
    }
  }
}
