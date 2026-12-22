/**
 * The installation entry of the trusted product host.
 *
 * A context this plugin was loaded into always has one host: the regular `apply` builds it from the
 * real context with no trusted port at all, so an ordinary installation proves nothing, grants nothing
 * and can still say exactly what it lacks. A trusted composition replaces it through
 * `installDeliveryProductHost`, which is callable only from inside the same trusted process: it is not
 * a setting, not an environment variable and not a request parameter.
 *
 * The single-root native team has no separate execution root and no pairing coordinator: the host is
 * built from the product host alone, and the ordinary entry never creates, upgrades or pairs a root.
 *
 * @module dsh-slice-pipeline/slice-module/delivery-install
 */

import { createDeliveryProductHost } from './delivery-product-host.js'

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
 * Install the trusted product host of one context.
 *
 * This is the only way a trusted port reaches the product host. The host keeps proving nothing on its
 * own: every human operation still needs the host's own question entry and an independent re-check of
 * the answering person.
 * @param ctx - Cordis context of this plugin
 * @param options - `{ provider, now }` from `createDeliveryHostProvider`; `holds` / `models` are
 *   accepted for compatibility with older compositions and ignored (there is no coordinator)
 * @returns `{ host, dispose }`; disposing puts a zero-authorization host back and re-registers the
 *   tool, so an unloaded host never leaves a published entry behind
 */
export function installDeliveryProductHost(ctx, { provider = null, now = null } = {}) {
  const previous = DELIVERY_HOSTS.get(ctx)
  const host = createDeliveryProductHost(ctx, { provider, now })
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
