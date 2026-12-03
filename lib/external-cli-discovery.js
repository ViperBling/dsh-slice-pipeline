/**
 * Auto-discovery of the external coding agents installed on this machine.
 *
 * The two channels are probed and reported independently: a missing, broken or
 * unreadable installation on one side can neither reject the promise nor hide
 * the other side's result. Everything returned by this module is projected onto
 * a fixed whitelist, so native settings objects, environment variables,
 * absolute paths and raw error texts can never reach a browser.
 *
 * Discovery is request-driven only: importing this module starts nothing.
 */
import { antiGravityModelLabel, readAntiGravityModelOptions, resolveAntiGravityBinary } from './antigravity-cli.js'
import { summarizeAntiGravityFamilies } from './antigravity-model-map.js'
import { readClaudeModelOptions, resolveClaudeBinary } from './claude-sdk.js'
import { EXTERNAL_CLI_KEYS } from './config.js'

/** Stable machine codes a channel may report; the UI owns the wording. */
export const EXTERNAL_CLI_PROBLEM_CODES = ['config-missing', 'config-invalid', 'models-unavailable', 'discovery-failed']

const DEFAULT_MODEL_LABELS = {
  claude: 'Claude Code 默认模型',
  antigravity: 'AntiGravity 默认模型'
}

const CURRENT_FIELDS = {
  claude: ['model', 'envModel'],
  antigravity: ['model']
}

const ALIAS_FIELDS = ['sonnet', 'opus', 'haiku']

/** Empty channel skeleton; every whitelisted field starts with a safe value. */
function emptyChannel() {
  return { installed: false, options: [], current: {}, problems: [] }
}

function asText(value) {
  return typeof value === 'string' ? value : ''
}

/**
 * Keep `{ value, label }` only, put the native-default entry first.
 * The AntiGravity display name comes from the model line's own second column
 * and is sanitized here as well; an unusable one falls back to that line's id.
 * The other channel keeps the label its own adapter built.
 */
function projectOptions(key, source) {
  const cleanup = key === 'antigravity' ? antiGravityModelLabel : (text, fallback) => asText(text) || fallback
  const rest = []
  const seen = new Set([''])
  let defaultLabel = DEFAULT_MODEL_LABELS[key]
  for (const item of Array.isArray(source) ? source : []) {
    if (item === null || typeof item !== 'object' || typeof item.value !== 'string') continue
    const value = item.value
    if (value === '') {
      if (key !== 'antigravity') defaultLabel = asText(item.label) || defaultLabel
      continue
    }
    if (seen.has(value)) continue
    seen.add(value)
    rest.push({ value, label: cleanup(item.label, value) })
  }
  return [{ value: '', label: defaultLabel }].concat(rest)
}

/** Keep only the model fields confirmed for that channel. */
function projectCurrent(key, source) {
  const input = (source !== null && typeof source === 'object') ? source : {}
  const projected = {}
  for (const field of CURRENT_FIELDS[key]) projected[field] = asText(input[field])
  if (key === 'claude') {
    const aliases = (input.aliases !== null && typeof input.aliases === 'object') ? input.aliases : {}
    projected.aliases = Object.fromEntries(ALIAS_FIELDS.map((field) => [field, asText(aliases[field])]))
  }
  return projected
}

/**
 * Model families derived from the projected model ids.
 * The derivation itself lives in `antigravity-model-map.js`, so the settings
 * page and the terminal section read the same rules; here the result is
 * projected again onto strings so a dependency cannot smuggle extra keys.
 */
function projectFamilies(options) {
  const families = summarizeAntiGravityFamilies(
    (Array.isArray(options) ? options : []).filter((item) => item.value !== '')
  )
  return families.map((family) => ({
    id: asText(family.id),
    label: asText(family.label) || asText(family.id),
    defaultModelId: family.defaultModelId === null ? '' : asText(family.defaultModelId),
    tiers: (Array.isArray(family.tiers) ? family.tiers : []).map((tier) => ({
      id: asText(tier.id),
      label: asText(tier.label) || asText(tier.id),
      value: asText(tier.value)
    }))
  }))
}

/** Drop unknown codes and duplicates while keeping the reported order. */
function projectProblems(source) {
  const out = []
  for (const code of Array.isArray(source) ? source : []) {
    if (typeof code !== 'string' || !EXTERNAL_CLI_PROBLEM_CODES.includes(code) || out.includes(code)) continue
    out.push(code)
  }
  return out
}

/**
 * Project any discovery-shaped input onto the whitelisted payload.
 * Used by both the discovery entry point and the HTTP route, so a dependency
 * that leaks extra keys still cannot reach the wire.
 * @param raw - candidate payload; every missing or malformed field is replaced.
 */
export function projectExternalCliDiscovery(raw) {
  const source = (raw !== null && typeof raw === 'object') ? raw : {}
  return Object.fromEntries(EXTERNAL_CLI_KEYS.map((key) => {
    const channel = (source[key] !== null && typeof source[key] === 'object') ? source[key] : {}
    const options = projectOptions(key, channel.options)
    const projected = {
      installed: channel.installed === true,
      options,
      current: projectCurrent(key, channel.current),
      problems: projectProblems(channel.problems)
    }
    // The AntiGravity channel also carries the family/tier view of the same
    // option list, so the settings surfaces never have to re-derive it.
    if (key === 'antigravity') projected.families = projectFamilies(options)
    return [key, projected]
  }))
}

/** Map a native settings state onto the stable problem codes. */
function statusProblems(status) {
  if (status === 'missing') return ['config-missing']
  if (status === 'invalid') return ['config-invalid']
  return []
}

async function gatherClaudeChannel({ env, findBinary, readModels }) {
  const channel = emptyChannel()
  try {
    channel.installed = Boolean(await findBinary(env))
  } catch {
    channel.problems.push('discovery-failed')
  }
  try {
    const catalog = await readModels(env)
    channel.options = Array.isArray(catalog?.options) ? catalog.options : []
    channel.current = (catalog?.current !== null && typeof catalog?.current === 'object') ? catalog.current : {}
    channel.problems.push(...statusProblems(catalog?.status))
  } catch {
    channel.problems.push('discovery-failed')
  }
  return channel
}

async function gatherAntiGravityChannel({ env, findBinary, readModels }) {
  const channel = emptyChannel()
  let binary = null
  try {
    binary = await findBinary(env)
    channel.installed = Boolean(binary)
  } catch {
    channel.problems.push('discovery-failed')
  }
  try {
    const catalog = await readModels({ env, binary })
    channel.options = Array.isArray(catalog?.options) ? catalog.options : []
    channel.current = (catalog?.current !== null && typeof catalog?.current === 'object') ? catalog.current : {}
    channel.problems.push(...statusProblems(catalog?.status))
    if (channel.installed && catalog?.modelsReady !== true) channel.problems.push('models-unavailable')
  } catch {
    channel.problems.push('discovery-failed')
  }
  return channel
}

const CHANNEL_GATHERERS = {
  claude: gatherClaudeChannel,
  antigravity: gatherAntiGravityChannel
}

/**
 * Discover both CLIs once.
 * @param dependencies - injectable seams for tests: `env`, the binary resolvers,
 * the model readers, and whole per-channel discovery functions.
 * @returns the whitelisted `{ claude, antigravity }` payload.
 */
export async function discoverExternalClis({
  env = process.env,
  findClaudeBinary = resolveClaudeBinary,
  readClaudeModels = (targetEnv) => readClaudeModelOptions(targetEnv),
  findAntiGravityBinary = resolveAntiGravityBinary,
  readAntiGravityModels = (options) => readAntiGravityModelOptions(options),
  discoverClaudeChannel,
  discoverAntiGravityChannel
} = {}) {
  const overrides = { claude: discoverClaudeChannel, antigravity: discoverAntiGravityChannel }
  const sources = {
    claude: { findBinary: findClaudeBinary, readModels: readClaudeModels },
    antigravity: { findBinary: findAntiGravityBinary, readModels: readAntiGravityModels }
  }
  const channels = await Promise.all(EXTERNAL_CLI_KEYS.map(async (key) => {
    const override = overrides[key]
    try {
      const channel = override
        ? await override({ env })
        : await CHANNEL_GATHERERS[key]({ env, ...sources[key] })
      return [key, channel]
    } catch {
      return [key, { ...emptyChannel(), problems: ['discovery-failed'] }]
    }
  }))
  return projectExternalCliDiscovery(Object.fromEntries(channels))
}

/**
 * Build the discovery route handler. The payload is projected again here and
 * an unexpected failure still answers a well-formed payload; nothing about the
 * failure itself is serialized.
 * @param dependencies - `{ discover }` override for tests.
 * @returns a `(req, res)` handler supporting GET and HEAD only.
 */
export function createExternalCliDiscoveryRoute({ discover = discoverExternalClis } = {}) {
  return async function externalCliDiscoveryRoute(req, res) {
    if (req.method !== 'GET' && req.method !== 'HEAD') {
      res.writeHead(405, { allow: 'GET, HEAD' })
      res.end()
      return
    }
    let raw
    try {
      raw = await discover()
    } catch {
      raw = {
        claude: { problems: ['discovery-failed'] },
        antigravity: { problems: ['discovery-failed'] }
      }
    }
    const payload = JSON.stringify(projectExternalCliDiscovery(raw))
    res.writeHead(200, {
      'content-type': 'application/json; charset=utf-8',
      'cache-control': 'no-store'
    })
    if (req.method === 'HEAD') res.end()
    else res.end(payload)
  }
}
