const clientUrl = new URL('../../lib/client.js', import.meta.url).href
let loadSeq = 0
let stateWrites = []

function flatten(items) {
  return items.flat(Infinity)
}

function createReact() {
  // Effects queued during a render; `mount` returns a `flushEffects` hook that
  // runs them once, so a component's first read can really be observed.
  const effects = []
  return {
    effects,
    createElement(type, props, ...children) {
      return { type, props: props || {}, children: flatten(children) }
    },
    useSyncExternalStore(_subscribe, getSnapshot) {
      return getSnapshot()
    },
    useState(initial) {
      return [initial, (value) => { stateWrites.push(value) }]
    },
    useCallback(fn) {
      return fn
    },
    useMemo(fn) {
      return fn()
    },
    useRef(initial) {
      return { current: initial }
    },
    useEffect(fn) {
      effects.push(fn)
    }
  }
}

function render(node) {
  if (Array.isArray(node)) return node.flatMap(render)
  if (node === null || node === undefined || typeof node !== 'object') return node
  if (typeof node.type === 'function') return render(node.type(node.props || {}))
  return {
    type: node.type,
    props: node.props || {},
    children: flatten((node.children || []).map(render))
  }
}

function findField(node, id) {
  if (!node || typeof node !== 'object') return null
  if (Array.isArray(node)) {
    for (const child of node) {
      const found = findField(child, id)
      if (found) return found
    }
    return null
  }
  if (node.props && node.props['data-field'] === id) return node
  return findField(node.children || [], id)
}

function collectText(node, out) {
  if (node === null || node === undefined || node === false) return
  if (typeof node === 'string' || typeof node === 'number') {
    out.push(String(node))
    return
  }
  if (Array.isArray(node)) {
    for (const child of node) collectText(child, out)
    return
  }
  if (typeof node === 'object') collectText(node.children || [], out)
}

function collectByProp(node, prop, out = []) {
  if (!node || typeof node !== 'object') return out
  if (Array.isArray(node)) {
    for (const child of node) collectByProp(child, prop, out)
    return out
  }
  if (node.props && node.props[prop] !== undefined) out.push(node.props[prop])
  if (node.children) collectByProp(node.children, prop, out)
  return out
}

export async function loadClientHarness() {
  let captured
  globalThis.window = {
    __ModuleLoader__: {
      load(definition) { captured = definition }
    }
  }
  const url = clientUrl + '?t=' + Date.now() + '&n=' + (loadSeq++)
  await import(url)
  if (!captured) throw new Error('client.js did not register a ModuleLoader definition')
  const react = createReact()
  const exports = captured.factory((id) => {
    if (id === 'react') return react
    throw new Error('unexpected require: ' + id)
  })

  /**
   * Render a settings registration against a fixed config snapshot.
   *
   * `slot` picks which registration to render (the global section by default).
   * All registrations and slot injections are returned so a test can assert
   * which entries the client registered and under which key. Render effects do
   * not run on their own; a test that needs the page's first reads calls the
   * returned `flushEffects`, which also runs their cleanup.
   * @param value - the config value the snapshot holds.
   * @param revision - the snapshot revision.
   * @param options - `{ catalog, slot, props }` overrides the fake
   *   `remote.models.catalog`, picks the registration to render and passes the
   *   props the host would pass to it (for example `{ view: 'page' }`).
   */
  function mount(value, revision = 1, {
    catalog = async () => ({ ok: true, value: { groups: [] } }),
    slot = 'settings.section',
    props = {}
  } = {}) {
    const writes = stateWrites = []
    react.effects.length = 0
    const mutations = []
    const injections = []
    const registrations = []
    const form = {
      getSnapshot: () => ({ status: 'ready', value, revision }),
      subscribe: () => () => {},
      mutate: async (ops) => { mutations.push(ops); return true }
    }
    const ctx = {
      configForms: { get: () => form },
      slots: {
        inject(name, fn) { injections.push(name); return fn() },
        register(def, Component) {
          registrations.push({ def, Component })
          return () => {}
        }
      },
      remote: {
        models: { catalog },
        $on: () => () => {}
      },
      on: () => () => {}
    }
    exports.apply(ctx)
    const registration = registrations.find((entry) => entry.def?.name === slot)
    if (typeof registration?.Component !== 'function') {
      throw new Error('client.js registered no ' + slot)
    }
    const tree = render({ type: registration.Component, props, children: [] })
    /** Run the rendered component's effects once, await their first async work, then clean up. */
    async function flushEffects() {
      const cleanups = []
      for (const effect of react.effects) {
        const cleanup = effect()
        if (typeof cleanup === 'function') cleanups.push(cleanup)
      }
      await new Promise((resolve) => setImmediate(resolve))
      for (const cleanup of cleanups) cleanup()
    }
    return {
      tree,
      registration,
      registrations,
      injections,
      mutations,
      stateWrites: writes,
      flushEffects,
      byField: (id) => findField(tree, id),
      text: () => {
        const out = []
        collectText(tree, out)
        return out.join('')
      }
    }
  }

  /**
   * Render the progress tab against a fixed jobs snapshot.
   *
   * Render effects are not flushed here, so the component is rendered once from
   * the snapshot alone: no polling timer, no observation and no fetch is ever
   * started, and there is nothing left running after the call.
   * @param options - `{ value, sessionId, rows, observed }`.
   */
  function mountProgressTab({ value = {}, sessionId = 'session-1', rows = [], observed = {} } = {}) {
    const snapshot = { rows: { [sessionId]: rows }, observed }
    const jobs = {
      state: { subscribe: () => () => {}, getSnapshot: () => snapshot },
      watchRows: () => () => {},
      observe: () => () => {},
      kill: async () => {}
    }
    let tabDefinition = null
    const registration = {}
    const form = {
      getSnapshot: () => ({ status: 'ready', value, revision: 1 }),
      subscribe: () => () => {},
      mutate: async () => true
    }
    const ctx = {
      get: (name) => (name === 'jobs' ? jobs : undefined),
      configForms: { get: () => form },
      slots: {
        inject(name, fn) { registration.slot = name; return fn() },
        register(def, Component) { registration.def = def; registration.Component = Component; return () => {} }
      },
      remote: {
        models: { catalog: async () => ({ ok: true, value: { groups: [] } }) },
        $on: () => () => {}
      },
      on: () => () => {},
      inject(services, callback) {
        return callback({
          betterSidebar: {
            registerTab(definition) { tabDefinition = definition; return () => {} },
            getSnapshot: () => ({ sessionId }),
            subscribeState: () => () => {},
            openTab: () => {}
          },
          jobs,
          effect(create) { return create() }
        })
      }
    }
    exports.apply(ctx)
    if (tabDefinition === null) throw new Error('client.js registered no progress tab')
    const tree = render({ type: tabDefinition.component, props: { ctx, scope: { sessionId }, visible: true }, children: [] })
    return {
      tree,
      byProp: (prop) => collectByProp(tree, prop),
      text: () => {
        const out = []
        collectText(tree, out)
        return out.join('')
      }
    }
  }

  return { exports, mount, mountProgressTab }
}
