const clientUrl = new URL('../../lib/client.js', import.meta.url).href
let loadSeq = 0
let stateWrites = []

function flatten(items) {
  return items.flat(Infinity)
}

function createReact() {
  return {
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
    useEffect() {}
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

  function mount(value, revision = 1) {
    const writes = stateWrites = []
    const mutations = []
    const registration = {}
    const form = {
      getSnapshot: () => ({ status: 'ready', value, revision }),
      subscribe: () => () => {},
      mutate: async (ops) => { mutations.push(ops); return true }
    }
    const ctx = {
      configForms: { get: () => form },
      slots: {
        inject(name, fn) { registration.slot = name; return fn() },
        register(def, Component) { registration.def = def; registration.Component = Component; return () => {} }
      },
      remote: {
        session: { modelCatalog: async () => {} },
        $on: () => () => {}
      },
      on: () => () => {}
    }
    exports.apply(ctx)
    const tree = render({ type: registration.Component, props: {}, children: [] })
    return {
      tree,
      registration,
      mutations,
      stateWrites: writes,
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
   * React effects do not run in this harness, so the component is rendered once
   * from the snapshot alone: no polling timer, no observation and no fetch is
   * ever started, and there is nothing left running after the call.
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
        session: { modelCatalog: async () => {} },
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
