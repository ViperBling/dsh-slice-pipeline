// dsh-slice-pipeline: host entry for the DeepSeek Harness.
//
// Host half:
//   - registers one skill provider into the HOST layer of `ctx.skills`;
//   - registers the `slice_module` and `external_agent_run` tools;
//   - serves the `claude-*` web routes used by the settings page and the
//     Claude progress tab, plus the external CLI discovery route;
//   - registers the dsh-tui settings section when that seam is present.
//
// The browser half lives in ./client.js and registers a web/desktop settings
// tab that reads the same plugin config and the DSH model catalog.
//
// @module dsh-slice-pipeline
import { fileURLToPath } from 'node:url'
import { dirname, join } from 'node:path'
import { readFileSync } from 'node:fs'
import { Config, readConfig } from './config.js'
import { createSkillProvider } from './skills.js'
import { registerSliceModuleTool } from './slice-module/tool.js'
import { deliveryEntryOf, deliveryHostOf, disposeDeliveryHost, installedDeliveryEntryOf } from './slice-module/delivery-install.js'
import { disposeLiveDeliveryHost, installLiveDeliveryHost, refreshLiveDeliveryHost, watchLiveDeliveryHost } from './slice-module/live-host.js'
import { registerExternalAgentTool, getExternalEventFile, listExternalEventFiles, deleteExternalEventFiles, adoptLegacyEvents, sessionDirOf } from './external-agent.js'
import { readClaudeModelOptions } from './claude-sdk.js'
import { createExternalCliDiscoveryRoute, discoverExternalClis } from './external-cli-discovery.js'
import { registerTuiSettings } from './tui.js'
import { registerSliceMetricsRoutes } from './slice-metrics/index.js'
import { createMetricsCollector } from './slice-metrics/collector.js'

const name = 'dsh-slice-pipeline'
const inject = ['skills', 'llm']

/**
 * Discovery source for the terminal settings section: a host-provided
 * `externalCliDiscovery` service when present, otherwise this plugin's own
 * request-driven probe. Nothing is probed at load time.
 * @param ctx - Cordis context.
 */
function discoverForTui(ctx) {
  let provided
  try {
    provided = typeof ctx.get === 'function' ? ctx.get('externalCliDiscovery') : undefined
  } catch {
    provided = undefined
  }
  return typeof provided === 'function' ? provided : () => discoverExternalClis()
}

/**
 * Host plugin entry.
 * @param ctx - Cordis context.
 * @param rawConfig - Loader-resolved plugin config.
 */
async function apply(ctx, rawConfig) {
  const homeService = typeof ctx.get === 'function' ? ctx.get('dshHomePath') : undefined
  const dshHome = (typeof homeService === 'function' ? homeService() : homeService) || process.env.DSH_HOME || join(process.env.USERPROFILE || process.env.HOME || '.', '.dsh')
  const pluginRoot = join(dirname(fileURLToPath(import.meta.url)), '..')
  const currentConfig = () => readConfig(rawConfig)
  const metricsCollector = createMetricsCollector({ dshHome })
  let invalidate

  // The regular load builds the live trusted host from this installation's own facts and the running
  // DSH services: the capabilities can be non-zero, but the authorization set always starts empty,
  // nothing is mounted and nothing is granted. A missing live part only leaves that capability absent
  // (reported as a gap and refused by the dependent action); the ordinary load and old paths keep
  // working on the zero-provider host.
  try {
    await installLiveDeliveryHost(ctx, { getConfig: currentConfig, pluginRoot, dshHome })
  } catch {
    // An unexpected assembly failure never breaks the plugin load: keep the zero-provider host.
    deliveryEntryOf(ctx)
  }
  // Host services may start after this plugin: Cordis' injection lifecycle rebuilds the live assembly
  // and re-publishes the tool schema when they are all ready, without timers or polling.
  const stopLiveWatch = watchLiveDeliveryHost(ctx, { getConfig: currentConfig, pluginRoot, dshHome })

  ctx.skills.registerProvider((control) => {
    invalidate = control.invalidate
    return createSkillProvider({ name, pluginRoot, getConfig: currentConfig })
  })
  ctx.on('loader/volatile-update', () => {
    invalidate()
    // A changed dedicated P4 client path rebuilds the live assembly (the old approval is bound to the
    // old binary identity and cannot be reused); any other config change keeps the current assembly.
    void refreshLiveDeliveryHost(ctx, { getConfig: currentConfig, pluginRoot, dshHome }).catch(() => {})
  })
  ctx.on('dispose', () => {
    metricsCollector.dispose()
    // Unload: stop adding first, then release what this installation owns.
    stopLiveWatch()
    disposeLiveDeliveryHost(ctx)
    disposeDeliveryHost(ctx)
  })

  // Observation of the built-in roles. The host publishes the subagent lifecycle, the accepted task
  // input and the assistant model attempts; this plugin only listens, never calls a tool or a model.
  // A host without one of these events simply leaves that evidence a gap: development is unchanged.
  {
    const observer = metricsCollector.observer
    const watch = (name, handler) => {
      try {
        ctx.on(name, (first, second) => {
          try {
            handler(first, second)
          } catch {
            /* observation errors never disturb development */
          }
        }, { global: true })
      } catch {
        /* an unknown event name on an older host is not a failure */
      }
    }
    watch('subagent/start', (info) => observer.onSubagentStart?.(info))
    watch('subagent/end', (info) => observer.onSubagentEnd?.(info))
    watch('agent/inbox/claimed', (payload) => observer.onInboxClaimed?.(payload))
    watch('agent/assistant-stream', (payload) => observer.onAssistantStream?.(payload))
    watch('session/event', (session, event) => observer.onSessionEvent?.(session, event))
  }

  ctx.inject(['tools'], (child) => {
    child.effect(() => {
      let disposeTool = () => {}
      const register = () => {
        disposeTool()
        disposeTool = registerSliceModuleTool(child, {
          pluginRoot,
          getConfig: currentConfig,
          metrics: metricsCollector.observer,
          // Read on every call, so an installed or unloaded host is picked up without a plugin reload.
          getDeliveryHost: () => deliveryHostOf(ctx)
        })
      }
      register()
      // A composition that installs or unloads a trusted host re-registers the tool here, so the cached
      // definition never advertises more than the host that is really installed.
      deliveryEntryOf(ctx).rewire = register
      return () => {
        const current = installedDeliveryEntryOf(ctx)
        if (current !== null && current.rewire === register) current.rewire = null
        disposeTool()
        disposeTool = () => {}
      }
    }, 'dsh-slice-pipeline: slice module tool')
  })

  ctx.inject(['tools'], (child) => {
    child.effect(
      () => registerExternalAgentTool(child, {
        pluginRoot,
        getConfig: currentConfig,
        metrics: metricsCollector.observer
      }),
      'dsh-slice-pipeline: external agent tool'
    )
  })

  // Settings page reads this route to offer the native Claude Code model
  // choices (aliases + resolved ids); only model names are exposed.
  ctx.inject(['webServer'], (child) => {
    child.effect(() => child.webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-slice-pipeline/claude-models',
      handler: (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' })
          res.end()
          return
        }
        let payload
        try {
          // The legacy route keeps serializing its original whitelist; the new
          // settings-state field belongs to the discovery route only.
          const catalog = readClaudeModelOptions()
          payload = JSON.stringify({ options: catalog.options, current: catalog.current })
        } catch (error) {
          payload = JSON.stringify({ options: [], error: String(error?.message ?? error) })
        }
        res.writeHead(200, {
          'content-type': 'application/json; charset=utf-8',
          'cache-control': 'no-store'
        })
        if (req.method === 'HEAD') res.end()
        else res.end(payload)
      }
    }), 'dsh-slice-pipeline: claude model options route')
    // Settings page reads both installed CLIs and their model choices here.
    // Discovery runs per request and the handler projects the payload again, so
    // no native setting, path or error text can reach the browser.
    child.effect(() => child.webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-slice-pipeline/external-cli-discovery',
      handler: createExternalCliDiscoveryRoute()
    }), 'dsh-slice-pipeline: external cli discovery route')
    // Diagnostics fallback: the Claude tab can read the same NDJSON from
    // disk even if its jobs.observe generation never attached. Events are
    // scoped to the requesting Session, so one Session cannot read another's.
    child.effect(() => child.webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-slice-pipeline/claude-events',
      handler: async (req, res) => {
        let jobId = ''
        let sessionId = ''
        try {
          const url = new URL(req.url || '/', 'http://localhost')
          jobId = url.searchParams.get('jobId') || ''
          sessionId = url.searchParams.get('sessionId') || ''
        } catch { /* malformed URL */ }
        const sessionDir = await sessionDirOf(ctx.get('sessionPersistence'), sessionId)
        if (req.method === 'DELETE') {
          const removed = (jobId === '' || sessionId === '')
            ? 0
            : deleteExternalEventFiles(jobId, { home: dshHome, sessionId, sessionDir })
          res.writeHead(removed > 0 ? 200 : 404, { 'content-type': 'application/json; charset=utf-8' })
          res.end(JSON.stringify({ ok: removed > 0, jobId, removed }))
          return
        }
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD, DELETE' })
          res.end()
          return
        }
        const file = (jobId === '' || sessionId === '')
          ? undefined
          : getExternalEventFile(jobId, { home: dshHome, sessionId, sessionDir })
        if (file === undefined) {
          res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(req.method === 'HEAD' ? undefined : 'unknown job\n')
          return
        }
        let text
        try { text = readFileSync(file, 'utf8') } catch (error) {
          res.writeHead(500, { 'content-type': 'text/plain; charset=utf-8' })
          res.end(req.method === 'HEAD' ? undefined : String(error?.message ?? error))
          return
        }
        res.writeHead(200, {
          'content-type': 'application/x-ndjson; charset=utf-8',
          'cache-control': 'no-store'
        })
        if (req.method === 'HEAD') res.end()
        else res.end(text)
      }
    }), 'dsh-slice-pipeline: claude event file route')
    child.effect(() => child.webServer.register({
      kind: 'exact',
      path: '/plugins/dsh-slice-pipeline/claude-events-list',
      handler: async (req, res) => {
        if (req.method !== 'GET' && req.method !== 'HEAD') {
          res.writeHead(405, { allow: 'GET, HEAD' })
          res.end()
          return
        }
        let sessionId = ''
        try { sessionId = new URL(req.url || '/', 'http://localhost').searchParams.get('sessionId') || '' } catch { /* malformed URL */ }
        let jobs = []
        if (sessionId !== '') {
          const sessionDir = await sessionDirOf(ctx.get('sessionPersistence'), sessionId)
          // Pre-isolation archives have no sessionId; adopt the ones this
          // session's own log recorded, once, so its history is not lost.
          await adoptLegacyEvents({
            home: dshHome,
            sessionId,
            sessionDir,
            readSessionInfo: async (id) => {
              const query = ctx.get('sessionQuery')
              if (typeof query?.readSession !== 'function') return undefined
              const snapshot = await query.readSession(id)
              const events = snapshot?.events ?? []
              // Only external_agent_run results may attribute a job id; a
              // generic tool result that merely lists the archive must not.
              const callNames = new Map()
              for (const event of events) {
                if (event?.type === 'tool/call') callNames.set(String(event.data?.callId ?? ''), String(event.data?.name ?? ''))
              }
              const texts = []
              for (const event of events) {
                if (event?.type !== 'tool/result') continue
                const callId = String(event.data?.message?.source?.callId ?? '')
                if (callNames.get(callId) !== 'external_agent_run') continue
                texts.push(JSON.stringify(event.data))
              }
              return { cwd: snapshot?.session?.cwd, text: texts.join('\n') }
            }
          }).catch(() => 0)
          jobs = listExternalEventFiles({ home: dshHome, sessionId, sessionDir })
            .map(({ path: _path, ...meta }) => meta)
        }
        const payload = JSON.stringify({ jobs })
        res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'cache-control': 'no-store' })
        if (req.method === 'HEAD') res.end()
        else res.end(payload)
      }
    }), 'dsh-slice-pipeline: claude event list route')
  })

  // Development statistics: two read-only queries on the DSH protected shared channel. The
  // capability is optional — a host without the exact-route registry simply gets no route, and the
  // existing tools, settings and progress tab keep working.
  ctx.inject(['connection'], (child) => {
    child.effect(
      () => registerSliceMetricsRoutes(child, { getConfig: currentConfig, dshHome }),
      'dsh-slice-pipeline: slice metrics routes'
    )
  })

  ctx.inject(['tuiSettingsSections'], (child) => {
    child.effect(
      () => registerTuiSettings(ctx, child.tuiSettingsSections, currentConfig, { discover: discoverForTui(ctx) }),
      'dsh-slice-pipeline: tui settings section'
    )
  })
}

export { Config } from './config.js'
export { apply, inject, name }
// The isolated delivery pilot is installed only by a trusted composition that calls one of these with
// the modules it selected; the default `apply` above subscribes nothing for either channel and never
// opens the external read-only channel by itself.
export { installDeliveryPilotHost, installExternalDeliveryPilot } from './slice-module/delivery-host.js'
export default { Config, apply, inject, name }
