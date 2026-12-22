/**
 * The live trusted assembly of the ordinary plugin entry.
 *
 * The regular `apply` builds the delivery host from this installation's own facts: the sibling live
 * modules read the running DSH services and build the trusted seams (installation identity, durable
 * human grants, write-area authority, suspension safety, trusted routes and originals, read-only P4
 * protection). Nothing here grants anything by itself: a connected installation still starts with an
 * empty authorization set and every human operation needs the person's own confirmed answer.
 *
 * The ordinary entry no longer pairs a second Lead root, registers a private isolation write domain or
 * merges branch deliveries: those modules and seams are not part of this assembly.
 *
 * The assembly is deliberately fail-closed per part: a missing module, a missing host service or a
 * throwing factory only leaves that capability absent, which the product host reports as a precise gap
 * and refuses the dependent actions on. The old path is never blocked by an unrelated missing part.
 * @module dsh-slice-pipeline/slice-module/live-host
 */

import { createTrustedDeliveryComposition } from './delivery-composition.js'
import { deliveryEntryOf, deliveryHostOf, installedDeliveryEntryOf } from './delivery-install.js'

/**
 * The sibling factories of one live installation, in creation order. Authority goes first: it mints
 * the opaque installation identity and the storage directory the other parts bind their records to.
 */
export const LIVE_MODULES = Object.freeze([
  Object.freeze({ name: 'authority', file: './live-authority.js', factory: 'createLiveAuthority' }),
  // Guidance approval seam: built right after authority so the ordinary V2 slice-start can ask the
  // person to approve a structured task-guidance suggestion. Its `deliveryGuidance` function keeps its
  // `.approve` property unchanged through the flat options merge (never copied or re-wrapped here).
  Object.freeze({ name: 'guidance', file: './live-guidance.js', factory: 'createLiveGuidance' }),
  Object.freeze({ name: 'writer', file: './live-writer.js', factory: 'createLiveWriter' }),
  Object.freeze({ name: 'suspension', file: './live-suspension.js', factory: 'createLiveSuspension' }),
  Object.freeze({ name: 'evidence', file: './live-evidence.js', factory: 'createLiveEvidence' }),
  Object.freeze({ name: 'runRecords', file: './live-run-records.js', factory: 'createLiveRunRecords' }),
  Object.freeze({ name: 'p4', file: './live-p4.js', factory: 'createLiveP4' })
])

/**
 * The host services a connected installation needs before the tool schema may advertise the project
 * trial switch and the human-operation request. They are watched through Cordis' own injection
 * lifecycle: when they are all ready, the live host is (re)built and the tool registration is asked
 * to re-publish the schema; when one disappears, the live assembly is released.
 */
const LIVE_SERVICES = Object.freeze([
  'userQuestions', 'agents', 'subagents', 'sessionQuery', 'agentTeams', 'tools', 'subagentModelSelection'
])

/** One context's live assembly, so a reload releases what the previous one created. */
const LIVE_ASSEMBLIES = new WeakMap()

/**
 * Per-context install queue and newest-request epoch. Concurrent installs are serialised per context,
 * and an assembly whose request was superseded while it was still building is disposed before it may
 * land: a losing build can never overwrite and leak the winner's listeners or writer guard.
 */
const LIVE_INSTALL_STATE = new WeakMap()

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Release every live part, in reverse creation order; a failing part never skips the rest. */
function disposeParts(disposers) {
  for (const entry of [...disposers].reverse()) {
    try {
      entry.dispose()
    } catch {
      /* releasing one part must not keep the others attached */
    }
  }
}

/** Whether every host service the connected installation needs is present right now. */
function servicesReady(ctx) {
  for (const name of LIVE_SERVICES) {
    try {
      const value = typeof ctx?.get === 'function' ? ctx.get(name) : undefined
      if (value === undefined || value === null) return false
    } catch {
      return false
    }
  }
  return true
}

/**
 * Load one sibling live module and pick the single factory it exports.
 * @param spec - `{ name, file, factory }`
 * @returns `{ ok, factory }` or `{ ok: false, problem }`
 */
async function loadLiveFactory(spec) {
  let namespace = null
  try {
    namespace = await import(new URL(spec.file, import.meta.url).href)
  } catch (error) {
    return { ok: false, problem: `没有载入 ${spec.file}（${String(error?.message ?? error)}）` }
  }
  const factory = namespace?.[spec.factory]
  if (typeof factory !== 'function') {
    return { ok: false, problem: `${spec.file} 没有导出 ${spec.factory}()` }
  }
  return { ok: true, factory }
}

/**
 * Run the live factories in order and collect their flat composition options.
 *
 * Every factory is synchronous and returns its own composition option keys plus an optional `dispose()`.
 * Authority's `installation` and `storageDir` are fed into the environment of the following factories.
 * @param ctx - Cordis context of this plugin
 * @param env - `{ getConfig, pluginRoot, dshHome, getHost }`, enriched in place with `installation` and
 *   `storageDir` once authority answered
 * @returns `{ options, disposers, parts, problems }`
 */
export async function assembleLiveOptions(ctx, env) {
  const options = {}
  const disposers = []
  const parts = []
  const problems = []
  const diagnostics = {}
  for (const spec of LIVE_MODULES) {
    const loaded = await loadLiveFactory(spec)
    if (!loaded.ok) {
      problems.push(loaded.problem)
      continue
    }
    let produced = null
    try {
      produced = loaded.factory(ctx, env)
    } catch (error) {
      problems.push(`${spec.factory} 没有建成（${String(error?.message ?? error)}）`)
      continue
    }
    if (!isPlainObject(produced)) {
      problems.push(`${spec.factory} 没有返回结构化选项`)
      continue
    }
    const { dispose, ...rest } = produced
    if (spec.name === 'authority') {
      if (isPlainObject(rest.installation)) env.installation = rest.installation
      const storageDir = textOf(rest.storageDir)
      if (storageDir !== '') env.storageDir = storageDir
      // The independent P4 read approval port and the user's dedicated client path are handed to the
      // live P4 port only; the path is a preference, never an authorization.
      const approval = isPlainObject(rest.p4Authorization) ? rest.p4Authorization
        : (isPlainObject(rest.authorization) ? rest.authorization : null)
      if (approval !== null) env.authorization = approval
      let binary = ''
      try {
        const config = typeof env.getConfig === 'function' ? env.getConfig() : {}
        binary = isPlainObject(config) ? textOf(config.p4ClientPath) : ''
      } catch {
        binary = ''
      }
      env.binary = binary
      // The trusted ports the later live parts build on are handed over explicitly through the
      // environment only (never through a request): suspension and write revocation use the same
      // authority and person verifier.
      if (isPlainObject(rest.holdAuthority)) env.holdAuthority = rest.holdAuthority
      if (isPlainObject(rest.personVerifier)) env.personVerifier = rest.personVerifier
    }
    if (spec.name === 'writer') {
      if (isPlainObject(rest.writerObservation)) env.writerObservation = rest.writerObservation
    }
    if (spec.name === 'p4') {
      // The P4 port is one branded product seam of its own; it is never merged into the simulation
      // `deliveryWorkspaces` options.
      options.liveP4 = produced
      if (typeof dispose === 'function') disposers.push({ name: spec.name, dispose })
      parts.push(spec.name)
      continue
    }
    // Diagnostics of each live part stay attributed to it: a later part never overwrites an earlier
    // part's diagnostics in the merged options.
    if (Object.hasOwn(rest, 'diagnostics')) {
      diagnostics[spec.name] = rest.diagnostics
      delete rest.diagnostics
    }
    Object.assign(options, rest)
    if (typeof dispose === 'function') disposers.push({ name: spec.name, dispose })
    parts.push(spec.name)
  }
  return { options, disposers, parts, problems, diagnostics }
}

/**
 * Install the live trusted host of one context on the ordinary entry.
 *
 * When no live part can be assembled, or the composition cannot be installed, the context keeps (or
 * gets back) the zero-provider host: the plugin still loads and the old paths still work, while every
 * controlled action refuses with the precise missing capability. Calling it again replaces the
 * previous live assembly after releasing its parts and host.
 * @param ctx - Cordis context of this plugin
 * @param options - `{ getConfig, pluginRoot, dshHome }`
 * @returns `{ ok, fallback, host, parts, blockers, problems, dispose }`
 */
export function installLiveDeliveryHost(ctx, options = {}) {
  if (ctx === null || typeof ctx !== 'object') return installLiveDeliveryHostNow(ctx, options, () => false)
  let state = LIVE_INSTALL_STATE.get(ctx)
  if (state === undefined) {
    state = { epoch: 0, tail: Promise.resolve() }
    LIVE_INSTALL_STATE.set(ctx, state)
  }
  const epoch = ++state.epoch
  const stale = () => state.epoch !== epoch
  const run = state.tail.then(() => installLiveDeliveryHostNow(ctx, options, stale))
  state.tail = run.then(() => undefined, () => undefined)
  return run
}

async function installLiveDeliveryHostNow(ctx, options = {}, stale = () => false) {
  const staleAssembly = () => {
    let host = null
    try {
      host = ctx !== null && typeof ctx === 'object' ? (deliveryHostOf(ctx) ?? null) : null
    } catch {
      host = null
    }
    return {
      ok: false,
      stale: true,
      fallback: true,
      host,
      parts: [],
      blockers: [],
      problems: ['这次装配已经被更新的装配请求取代，没有落地'],
      dispose() {}
    }
  }
  if (stale()) return staleAssembly()
  const getConfig = typeof options?.getConfig === 'function' ? options.getConfig : () => ({})
  const pluginRoot = textOf(options?.pluginRoot)
  const dshHome = textOf(options?.dshHome)
  let p4ClientPath = ''
  try {
    const config = getConfig()
    p4ClientPath = isPlainObject(config) ? textOf(config.p4ClientPath) : ''
  } catch {
    p4ClientPath = ''
  }

  const previous = LIVE_ASSEMBLIES.get(ctx)
  if (previous !== undefined) {
    LIVE_ASSEMBLIES.delete(ctx)
    try {
      previous.dispose()
    } catch {
      /* a failing previous assembly must not keep the new one from installing */
    }
  }

  // A context without a service reader cannot prove any host fact: nothing is fabricated for it, and
  // the ordinary zero-provider host reports the missing capabilities instead.
  if (ctx === null || typeof ctx !== 'object') {
    return {
      ok: false,
      fallback: true,
      host: null,
      parts: [],
      blockers: [],
      problems: ['宿主上下文不可用：不装配任何受信服务'],
      dispose() {}
    }
  }
  if (typeof ctx.get !== 'function') {
    const entry = deliveryEntryOf(ctx)
    const fallback = {
      ok: false,
      fallback: true,
      host: entry.host,
      parts: [],
      blockers: [],
      problems: ['宿主上下文没有服务读取入口（ctx.get）：不装配任何受信服务'],
      dispose() {}
    }
    LIVE_ASSEMBLIES.set(ctx, fallback)
    return fallback
  }

  const env = {
    getConfig,
    pluginRoot,
    dshHome,
    getHost: () => deliveryHostOf(ctx)
  }
  const assembled = await assembleLiveOptions(ctx, env)
  if (stale()) {
    // A newer install request arrived while this one was awaiting dynamic imports: dispose every part
    // built for the superseded request before it can touch anything or register listeners.
    disposeParts(assembled.disposers)
    return staleAssembly()
  }
  const problems = [...assembled.problems]
  const ready = servicesReady(ctx)

  let composition = null
  try {
    composition = createTrustedDeliveryComposition(ctx, assembled.options)
  } catch (error) {
    problems.push(`受信组合没有建成（${String(error?.message ?? error)}）`)
  }

  let installed = null
  if (composition !== null && Array.isArray(composition.problems) && composition.problems.length === 0) {
    try {
      installed = composition.install()
    } catch (error) {
      problems.push(`受信组合没有安装（${String(error?.message ?? error)}）`)
    }
  } else if (composition !== null && Array.isArray(composition.problems)) {
    problems.push(...composition.problems)
  }

  if (installed === null || installed.ok !== true) {
    if (isPlainObject(installed) && Array.isArray(installed.problems)) problems.push(...installed.problems)
    disposeParts(assembled.disposers)
    // Zero-provider fallback: the ordinary load keeps working, and the host says exactly what is absent.
    const entry = deliveryEntryOf(ctx)
    const fallback = {
      ok: false,
      fallback: true,
      host: entry.host,
      parts: assembled.parts,
      blockers: composition?.blockers ?? [],
      problems,
      servicesReady: ready,
      p4ClientPath,
      diagnostics: assembled.diagnostics,
      dispose() {}
    }
    LIVE_ASSEMBLIES.set(ctx, fallback)
    return fallback
  }

  let disposed = false
  // The live P4 port is the only seam a pure P4 preference change may replace: the writer gate,
  // evidence observer and every in-flight authorization stay mounted and keep observing.
  const p4Slot = isPlainObject(composition?.provider?.seams?.liveP4) ? composition.provider.seams.liveP4 : null
  const unqualifiedP4 = (problem) => ({
    ok: false, connected: false, mode: 'unqualified', problems: [problem],
    p4: null, p4Trusted: null, pendingChanges: null
  })
  async function refreshP4(nextPath) {
    if (disposed || p4Slot === null) return false
    const wanted = textOf(nextPath)
    if (wanted === textOf(p4ClientPath)) return true
    const p4Spec = LIVE_MODULES.find((spec) => spec.name === 'p4')
    let produced = null
    try {
      const loaded = await loadLiveFactory(p4Spec)
      if (!loaded.ok) {
        produced = unqualifiedP4(loaded.problem)
      } else {
        env.binary = wanted
        produced = loaded.factory(ctx, env)
      }
    } catch (error) {
      produced = unqualifiedP4(`P4 客户端偏好改变后新端口没有建成（${String(error?.message ?? error)}）`)
    }
    if (!isPlainObject(produced)) {
      produced = unqualifiedP4('P4 客户端偏好改变后新端口没有返回结构化对象')
    }
    p4Slot.value = produced
    p4ClientPath = wanted
    assembly.p4ClientPath = wanted
    return true
  }
  const assembly = {
    ok: true,
    fallback: false,
    host: installed.host,
    parts: assembled.parts,
    blockers: [...(Array.isArray(composition.blockers) ? composition.blockers : [])],
    problems,
    servicesReady: ready,
    p4ClientPath,
    diagnostics: assembled.diagnostics,
    refreshP4,
    dispose() {
      if (disposed) return
      disposed = true
      if (LIVE_ASSEMBLIES.get(ctx) === assembly) LIVE_ASSEMBLIES.delete(ctx)
      try {
        installed.dispose()
      } catch {
        /* an unload failure never keeps the removed host attached */
      }
      disposeParts(assembled.disposers)
    }
  }
  LIVE_ASSEMBLIES.set(ctx, assembly)
  return assembly
}

/**
 * Re-read the user's dedicated P4 client preference and rebuild the live assembly when it changed.
 *
 * A changed path is a new preference: the previous port's approval is bound to the old binary identity
 * and cannot be reused. Rebuilding hands the new path to a fresh live P4 port (which still needs a new
 * personal read-scope approval); when the path did not change nothing is rebuilt.
 * @param ctx - Cordis context of this plugin
 * @param options - `{ getConfig, pluginRoot, dshHome }`
 * @returns the current (or rebuilt) assembly, or null when none exists
 */
export async function refreshLiveDeliveryHost(ctx, options = {}) {
  const current = LIVE_ASSEMBLIES.get(ctx)
  if (current === undefined) return null
  let next = ''
  try {
    const config = typeof options?.getConfig === 'function' ? options.getConfig() : {}
    next = isPlainObject(config) ? textOf(config.p4ClientPath) : ''
  } catch {
    next = ''
  }
  if (next === textOf(current.p4ClientPath)) return current
  // A pure preference change replaces only the P4 port on a working live assembly. Rebuilding the whole
  // composition here would dispose the writer gate and evidence observer under concurrent work and
  // leave a window with no protection or observation. Only when no working port slot exists (fallback)
  // does the full install path run.
  if (current.ok === true && typeof current.refreshP4 === 'function') {
    let refreshed = false
    try {
      refreshed = await current.refreshP4(next)
    } catch {
      refreshed = false
    }
    if (refreshed === true) return current
  }
  return installLiveDeliveryHost(ctx, options)
}

/**
 * Watch the late host services through Cordis' injection lifecycle and re-attach the live host.
 *
 * The ordinary load installs what it can immediately. If a host service (userQuestions, agents,
 * subagents, sessionQuery, agentTeams, tools, subagentModelSelection) starts after `apply`, this
 * watcher rebuilds the live assembly once they are all ready and asks the tool registration to
 * re-publish its schema, so the project-trial switch and the human-operation request are not
 * permanently missing. When a watched service goes away the assembly is released — including the
 * assembly this watcher found already live and merely reused (it takes ownership of releasing it) —
 * and a later re-appearance rebuilds it again. A late or removed `webServer` (the owner-witness
 * channel) only triggers `rewire()`, so the tool schema follows the channel availability without
 * tearing down the live assembly. No timer or polling is involved: each effect run installs at most
 * once, and the previous assembly is disposed before the next one is built.
 * @param ctx - Cordis context of this plugin
 * @param options - `{ getConfig, pluginRoot, dshHome }`
 * @returns a disposer that stops watching and releases the assembly this watcher owns
 */
export function watchLiveDeliveryHost(ctx, options = {}) {
  if (ctx === null || typeof ctx !== 'object' || typeof ctx.inject !== 'function') return () => {}
  let stopping = false
  const rewire = () => {
    try {
      installedDeliveryEntryOf(ctx)?.rewire?.()
    } catch {
      /* a registration failure is reported by the tool registration itself */
    }
  }
  // A service/route availability change is settled asynchronously by the injections that also own the
  // owner witness channel; rewiring in a microtask lets all synchronous cleanups/setup finish first.
  const rewireSoon = () => {
    if (stopping) return
    try {
      queueMicrotask(rewire)
    } catch {
      rewire()
    }
  }
  const disposerOf = (injected) => {
    if (typeof injected === 'function') return injected
    if (typeof injected?.dispose === 'function') return () => injected.dispose()
    return null
  }
  let stopServices = null
  let stopWebServer = null
  try {
    const injected = ctx.inject([...LIVE_SERVICES], (child) => {
      if (typeof child?.effect !== 'function') return
      child.effect(() => {
        let cancelled = false
        let owned = null
        const current = LIVE_ASSEMBLIES.get(ctx)
        // This effect is also responsible for releasing an assembly it found already live and only
        // reused (normal startup: services were ready during apply, so `owned` stays null): when any
        // watched service goes away (or the watcher stops), that assembly must be disposed too.
        const watched = current ?? null
        let configuredPath = ''
        try {
          const config = typeof options?.getConfig === 'function' ? options.getConfig() : {}
          configuredPath = isPlainObject(config) ? textOf(config.p4ClientPath) : ''
        } catch {
          configuredPath = ''
        }
        const p4Changed = current !== undefined && textOf(current.p4ClientPath) !== configuredPath
        const installFresh = () => {
          installLiveDeliveryHost(ctx, options).then((assembly) => {
            if (cancelled || assembly?.stale === true) {
              try {
                assembly?.dispose?.()
              } catch {
                /* a released assembly never keeps a cancelled watcher attached */
              }
              return
            }
            owned = assembly
            rewire()
          }).catch(() => {
            rewire()
          })
        }
        if (p4Changed && current?.ok === true && typeof current.refreshP4 === 'function') {
          // A pure P4 preference change replaces only that port on the working live assembly: the writer
          // gate and evidence observer stay mounted for concurrent work instead of being torn down and
          // rebuilt (which would lose observations and open an unprotected window).
          current.refreshP4(configuredPath).then((done) => {
            if (cancelled) return
            if (done === true) {
              rewire()
              return
            }
            installFresh()
          }).catch(() => {
            if (!cancelled) installFresh()
          })
        } else if (!p4Changed && servicesReady(ctx) && current !== undefined && current.ok === true
          && current.servicesReady === true) {
          // Already assembled with every required service present: only re-publish the tool schema.
          rewire()
        } else {
          installFresh()
        }
        return () => {
          cancelled = true
          const release = owned ?? watched
          owned = null
          if (release !== null) {
            try {
              release.dispose()
            } catch {
              /* releasing the watched assembly must not keep the effect from finishing */
            }
          }
        }
      }, 'dsh-slice-pipeline: live delivery services')
    })
    stopServices = disposerOf(injected)
  } catch {
    stopServices = null
  }
  // The host WebServer is the owner-witness channel for schedule confirmations and the other live
  // approvals. A late arrival or removal changes which approval entries the tool schema may publish,
  // so only the tool registration is rewired; the live assembly and its observation stay mounted.
  try {
    const webInjected = ctx.inject(['webServer'], (child) => {
      if (typeof child?.effect !== 'function') return
      child.effect(() => {
        rewireSoon()
        return rewireSoon
      }, 'dsh-slice-pipeline: live owner-witness channel')
    })
    stopWebServer = disposerOf(webInjected)
  } catch {
    stopWebServer = null
  }
  return () => {
    stopping = true
    try {
      stopWebServer?.()
    } catch {
      /* stopping the watcher must not fail the plugin unload */
    }
    try {
      stopServices?.()
    } catch {
      /* stopping the watcher must not fail the plugin unload */
    }
  }
}

/**
 * Release the live assembly of one context, if any. Idempotent; a context without one is left alone.
 * @param ctx - Cordis context of this plugin
 */
export function disposeLiveDeliveryHost(ctx) {
  // An install still in flight is superseded by this unload and must not land after it.
  if (ctx !== null && typeof ctx === 'object') {
    const state = LIVE_INSTALL_STATE.get(ctx)
    if (state !== undefined) state.epoch += 1
  }
  const current = LIVE_ASSEMBLIES.get(ctx)
  if (current === undefined) return
  LIVE_ASSEMBLIES.delete(ctx)
  try {
    current.dispose()
  } catch {
    /* an unload failure never keeps the plugin attached */
  }
}
