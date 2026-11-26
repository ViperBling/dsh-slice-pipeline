/** Deep-clone plain JSON values so canonicalization never aliases the input. */
function cloneValue(value) {
  if (Array.isArray(value)) return value.map(cloneValue)
  if (value !== null && typeof value === 'object') {
    return Object.fromEntries(Object.entries(value).map(([key, item]) => [key, cloneValue(item)]))
  }
  return value
}

function convertProperties(properties) {
  const required = []
  const converted = {}
  for (const [key, spec] of Object.entries(properties ?? {})) {
    if (spec === null || typeof spec !== 'object' || Array.isArray(spec)) {
      converted[key] = canonicalizeSchema(spec)
      continue
    }
    const rest = { ...spec }
    if (rest.required === true) {
      required.push(key)
      delete rest.required
    } else if (rest.required === false) {
      delete rest.required
    }
    converted[key] = canonicalizeSchema(rest)
  }
  return { properties: converted, required }
}

/** Convert the author-facing schema dialect into canonical JSON Schema. */
function canonicalizeSchema(node) {
  if (node === null || typeof node !== 'object') return node
  if (Array.isArray(node)) return node.map(canonicalizeSchema)
  if (node.type === 'json' && Object.keys(node).length === 1) return {}

  const converted = {}
  let declaredRequired
  let flaggedRequired = []
  for (const [key, value] of Object.entries(node)) {
    if (key === 'type' && value === 'json') continue
    if (key === 'required') {
      if (typeof value === 'boolean') continue
      if (Array.isArray(value)) declaredRequired = [...value]
      else converted.required = cloneValue(value)
      continue
    }
    if (key === 'properties') {
      const nested = convertProperties(value)
      converted.properties = nested.properties
      flaggedRequired = nested.required
      continue
    }
    if (key === 'items' || key === 'oneOf') {
      converted[key] = Array.isArray(value)
        ? value.map(canonicalizeSchema)
        : canonicalizeSchema(value)
      continue
    }
    converted[key] = cloneValue(value)
  }

  const required = declaredRequired ?? []
  for (const key of flaggedRequired) {
    if (!required.includes(key)) required.push(key)
  }
  if (required.length > 0) converted.required = required
  return converted
}

export function toCanonicalDefinition(definition) {
  const parameters = convertProperties(definition.parameters)
  return {
    name: definition.name,
    description: definition.description,
    parameters: {
      type: 'object',
      properties: parameters.properties,
      ...(parameters.required.length > 0 ? { required: parameters.required } : {}),
      additionalProperties: false
    },
    output: {
      schema: canonicalizeSchema(definition.output?.schema),
      render: definition.output?.render
    },
    execute: withCoercedArguments(definition.parameters, definition.execute)
  }
}

// ---------------------------------------------------------------------------
// Argument coercion: every registered tool must work with any model protocol.
//
// Protocols hand tool arguments to the host differently:
//   - OpenAI-style function calling (DeepSeek, GPT, ...): the model writes the whole argument
//     object as JSON, so nested objects arrive as objects;
//   - Anthropic Messages: each argument is decoded against its own schema, so a property
//     without a declared `type` (this dialect's `type: 'json'`) arrives as a string;
//   - some OpenAI-compatible models double-encode objects as JSON strings, or send
//     integers / booleans as "3" / "true".
// toCanonicalDefinition therefore wraps every tool so execute() always receives the declared
// JSON types. Values that cannot be converted losslessly are passed through unchanged, so the
// tool's own validation still reports them; nothing is swallowed and no intent is guessed.
// ---------------------------------------------------------------------------

// Decode at most two string layers, which covers double-encoded objects.
const MAX_DECODE_DEPTH = 2
// Bound recursion through declared properties / items / oneOf (guards odd self-referencing specs).
const MAX_COERCE_NESTING = 8
const INTEGER_TEXT = /^\s*-?\d+\s*$/
const NUMBER_TEXT = /^\s*-?(?:\d+\.?\d*|\.\d+)(?:[eE][+-]?\d+)?\s*$/
const BOOLEAN_TEXT = /^\s*(?:true|false)\s*$/i

const isPlainObjectValue = (value) => value !== null && typeof value === 'object' && !Array.isArray(value)

/** Wrap execute: the host's frozen arguments stay untouched; the coerced copy goes to the tool. */
function withCoercedArguments(parameters, execute) {
  if (typeof execute !== 'function') return execute
  return function executeWithCoercedArguments(args, exec) {
    return execute.call(this, coerceArguments(parameters, args), exec)
  }
}

/**
 * Coerce model-supplied arguments to the JSON types declared in the author-facing
 * `parameters` map. Only values that mismatch their declaration and convert losslessly
 * change; when nothing changes the very same object is returned.
 */
export function coerceArguments(parameters, args) {
  if (!isPlainObjectValue(parameters) || !isPlainObjectValue(args)) return args
  return coerceProperties(parameters, args, 0)
}

function coerceProperties(properties, value, nesting) {
  let next = value
  for (const [key, spec] of Object.entries(properties)) {
    if (!Object.hasOwn(value, key)) continue
    const coerced = coerceValue(spec, value[key], nesting)
    if (Object.is(coerced, value[key])) continue
    if (next === value) next = { ...value }
    next[key] = coerced
  }
  return next
}

/** Declared JSON kinds: `type` may be a string or an array; oneOf / anyOf contribute their union. */
function declaredKinds(spec, nesting = 0) {
  const kinds = new Set()
  const types = Array.isArray(spec.type) ? spec.type : spec.type === undefined ? [] : [spec.type]
  for (const type of types) {
    if (typeof type === 'string') kinds.add(type)
  }
  if (nesting < MAX_COERCE_NESTING) {
    for (const branches of [spec.oneOf, spec.anyOf]) {
      if (!Array.isArray(branches)) continue
      for (const branch of branches) {
        if (!isPlainObjectValue(branch)) continue
        for (const kind of declaredKinds(branch, nesting + 1)) kinds.add(kind)
      }
    }
  }
  return kinds
}

/** String → JSON container (object or array); undefined when it is not one or fails to parse. */
function decodeJsonContainer(text) {
  let current = text
  for (let depth = 0; depth < MAX_DECODE_DEPTH; depth += 1) {
    const trimmed = current.trim()
    const first = trimmed.charAt(0)
    if (first !== '{' && first !== '[' && first !== '"') return undefined
    let parsed
    try {
      parsed = JSON.parse(trimmed)
    } catch {
      return undefined
    }
    if (parsed !== null && typeof parsed === 'object') return parsed
    if (typeof parsed !== 'string') return undefined
    current = parsed
  }
  return undefined
}

function coerceValue(spec, value, nesting) {
  if (!isPlainObjectValue(spec)) return value
  const kinds = declaredKinds(spec)
  const anyJson = kinds.size === 0 || kinds.has('json')
  let next = value
  // A string-only declaration that received a number / boolean (some models write "4" as 4):
  // convert back to the string losslessly.
  if ((typeof next === 'number' || typeof next === 'boolean') && kinds.has('string') && !anyJson
    && !kinds.has('number') && !kinds.has('integer') && !kinds.has('boolean')) {
    return typeof next === 'boolean' || Number.isFinite(next) ? String(next) : next
  }
  // Never parse a string where a string is allowed: it is already a valid value, and parsing
  // it would change what the caller meant.
  if (typeof next === 'string' && !kinds.has('string')) {
    // `type: 'json'` and untyped properties accept any JSON: only object / array looking text is
    // decoded; plain text stays as it is.
    const wantsObject = anyJson || kinds.has('object')
    const wantsArray = anyJson || kinds.has('array')
    if (wantsObject || wantsArray) {
      const decoded = decodeJsonContainer(next)
      if (decoded !== undefined && (Array.isArray(decoded) ? wantsArray : wantsObject)) next = decoded
    }
    if (typeof next === 'string') {
      if (kinds.has('integer') && INTEGER_TEXT.test(next) && Number.isSafeInteger(Number(next))) return Number(next)
      if (kinds.has('number') && NUMBER_TEXT.test(next) && Number.isFinite(Number(next))) return Number(next)
      if (kinds.has('boolean') && BOOLEAN_TEXT.test(next)) return next.trim().toLowerCase() === 'true'
      return next
    }
  }
  // Recurse only into declared structure; undeclared keys are never touched.
  if (nesting < MAX_COERCE_NESTING) {
    if (isPlainObjectValue(next) && isPlainObjectValue(spec.properties)) {
      next = coerceProperties(spec.properties, next, nesting + 1)
    } else if (Array.isArray(next) && isPlainObjectValue(spec.items)) {
      let changed = false
      const items = next.map((item) => {
        const coerced = coerceValue(spec.items, item, nesting + 1)
        if (!Object.is(coerced, item)) changed = true
        return coerced
      })
      if (changed) next = items
    }
  }
  return next
}
