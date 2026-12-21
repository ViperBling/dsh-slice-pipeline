/**
 * The installation entry of the trusted product host.
 *
 * A context this plugin was loaded into always has one host: the regular `apply` builds it from the real
 * context with no trusted port at all, so an ordinary installation proves nothing, grants nothing and can
 * still say exactly what it lacks. A trusted composition replaces it through `installDeliveryProductHost`,
 * which is callable only from inside the same trusted process: it is not a setting, not an environment
 * variable and not a request parameter.
 *
 * @module dsh-slice-pipeline/slice-module/delivery-install
 */

import { createDeliveryProductHost } from './delivery-product-host.js'
import { createDshSessionsAdapter, createDualLeadCoordinator } from './delivery-dual-lead.js'
import { relayBlockedBySuspensionOf } from './delivery-suspension.js'
import { readModule } from './store.js'

/** The entry of every context: its host and the re-registration the tool registration exposes. */
const DELIVERY_HOSTS = new WeakMap()

/**
 * The entry of one context, built with no trusted port when it has none yet.
 * @param ctx - Cordis context of this plugin
 * @returns `{ host, rewire }`
 */
export function deliveryEntryOf(ctx) {
  let entry = DELIVERY_HOSTS.get(ctx)
  if (entry === undefined) {
    // A host that is not this entry's own is never inherited: whatever an earlier installation left on
    // this context releases its listeners and its local bindings first.
    entry = { host: createDeliveryProductHost(ctx, { provider: null, inherit: false }), rewire: null }
    DELIVERY_HOSTS.set(ctx, entry)
  }
  return entry
}

/**
 * The entry of one context as it is installed right now, or null.
 *
 * Reading never builds one: an unloaded host leaves no entry behind.
 * @param ctx - Cordis context of this plugin
 * @returns `{ host, rewire }` or null
 */
export function installedDeliveryEntryOf(ctx) {
  return DELIVERY_HOSTS.get(ctx) ?? null
}

/**
 * The host of one context as it is installed right now, or null.
 *
 * Reading never builds one: an unloaded host leaves no entry behind.
 * @param ctx - Cordis context of this plugin
 * @returns the installed host, or null
 */
export function deliveryHostOf(ctx) {
  return DELIVERY_HOSTS.get(ctx)?.host ?? null
}

/**
 * Unload the host of one context: stop adding first, then release what it owns.
 * @param ctx - Cordis context of this plugin
 */
export function disposeDeliveryHost(ctx) {
  const entry = DELIVERY_HOSTS.get(ctx)
  if (entry === undefined) return
  DELIVERY_HOSTS.delete(ctx)
  try {
    entry.host.dispose()
  } catch {
    /* a failing unload must not keep the plugin attached */
  }
}

/**
 * The pairing coordinator of one installation, or null when this host cannot have one.
 *
 * The coordinator is the real caller of the cross-root relay: it is built from this host's own authority
 * and journal ports and from the host's session adapter, so nothing here is a test double. Without a
 * durable record port it produces no effect at all, which is what the host then reports.
 * @param ctx - Cordis context
 * @param host - the product host of this context
 * @param provider - the normalized provider a composition handed in
 * @param options - `{ holds, models, now }` ports a composition wires for the coordinator
 * @returns the coordinator, or null
 */
function coordinatorOf(ctx, host, provider, options = {}) {
  const provided = provider?.seams?.coordinator?.value
  if (provided !== null && typeof provided === 'object') return provided
  try {
    const sessions = host.sessions ?? createDshSessionsAdapter(ctx)
    return createDualLeadCoordinator({
      sessions,
      authority: host.authority,
      journal: host.journal,
      holds: options.holds ?? null,
      models: options.models ?? null,
      // The last pause guard before a cross-root message wakes the other root: it reads the current
      // module record of the scope and stays fail-closed when the directory or the record cannot be read.
      suspensionFacts: async (scope) => {
        const moduleDir = typeof host.moduleDirOf === 'function' ? host.moduleDirOf(scope) : ''
        if (moduleDir === '') {
          return { blocked: true, problem: '找不到这个范围的模块目录，读不到停写状态：挂起期间不能中继或唤醒' }
        }
        try {
          const module = await readModule(moduleDir)
          const problem = relayBlockedBySuspensionOf(module)
          return problem === null || problem === undefined || String(problem) === ''
            ? { blocked: false, problem: '' }
            : { blocked: true, problem: String(problem) }
        } catch (error) {
          return {
            blocked: true,
            problem: `读不到模块记录，不能确认没有挂起（${String(error?.message ?? error)}）：不能中继或唤醒`
          }
        }
      },
      ...(typeof options.now === 'function' ? { now: options.now } : {})
    })
  } catch {
    // Without a usable session adapter there is no trusted caller for the relay, so there is no
    // coordinator either; the host reports root pairing as a gap instead of pretending otherwise.
    return null
  }
}

/**
 * Install the trusted product host of one context.
 *
 * This is the only way a trusted port reaches the delivery protocol. The host keeps proving nothing on
 * its own: every human operation still needs the host's own question entry and an independent re-check
 * of the answering person.
 * @param ctx - Cordis context of this plugin
 * @param options - `{ provider }` from `createDeliveryHostProvider`, plus the optional `holds`, `models`
 *   and `now` ports of the pairing coordinator
 * @returns `{ host, dispose }`; disposing puts a zero-authorization host back and re-registers the tool,
 *   so an unloaded host never leaves a published entry behind
 */
export function installDeliveryProductHost(ctx, { provider = null, holds = null, models = null, now = null } = {}) {
  const previous = DELIVERY_HOSTS.get(ctx)
  const host = createDeliveryProductHost(ctx, { provider })
  const coordinator = coordinatorOf(ctx, host, provider, { holds, models, now })
  if (coordinator !== null) host.attachCoordinator(coordinator)
  const entry = { host, rewire: previous?.rewire ?? null }
  DELIVERY_HOSTS.set(ctx, entry)
  if (previous !== undefined && previous.host !== host) {
    try {
      previous.host.dispose()
    } catch {
      /* a host that cannot release must not keep the new one from being installed */
    }
  }
  // The published definition follows the host that is really installed: a registration that could not
  // ask a person publishes neither the project-trial switch nor the human-operation request.
  entry.rewire?.()
  return {
    host,
    dispose() {
      const current = DELIVERY_HOSTS.get(ctx)
      if (current === undefined || current.host !== host) return
      const fallback = { host: createDeliveryProductHost(ctx, { provider: null }), rewire: current.rewire }
      DELIVERY_HOSTS.set(ctx, fallback)
      try {
        host.dispose()
      } catch {
        /* an unload failure never keeps a removed host in place */
      }
      fallback.rewire?.()
    }
  }
}
