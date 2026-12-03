/**
 * Pure model-family and reasoning-tier mapping for the AntiGravity catalog.
 *
 * The CLI prints one `<model id><TAB><display name>` line per model and carries
 * the reasoning depth inside the id itself (`gemini-4-neon-high`). The families
 * and the tiers of each family are derived from whatever ids the CLI returns
 * right now: no model id is ever invented, and a family or tier the CLI did not
 * list is reported as unavailable instead of being silently replaced by another
 * model or another tier.
 *
 * This module has no Node.js or browser API in it, so the host route, the
 * terminal settings section and the web settings page all read the same rules.
 */

/** Reasoning-depth words the CLI's own `--effort` help lists, shallowest first. */
export const REASONING_TIER_WORDS = ['low', 'medium', 'high', 'xhigh', 'max']

/** Native-default placeholder id keeps its own entry and never becomes a family. */
const MODEL_ID_MIN_LENGTH = 1

function asText(value) {
  return typeof value === 'string' ? value : ''
}

/** Trailing `(Label)` of a display name, or an empty string. */
function parenthetical(text) {
  const match = /\(([^()]*)\)\s*$/.exec(asText(text))
  return match === null ? '' : match[1].trim()
}

/** Display name without a trailing parenthetical that only repeats the tier. */
function withoutTierParenthetical(text, tier) {
  const match = /^(.*?)\s*\(([^()]*)\)\s*$/.exec(asText(text))
  if (match === null) return ''
  if (match[2].trim().toLowerCase() !== asText(tier).toLowerCase()) return ''
  return match[1].trim()
}

/**
 * Split a model id into a family base and a trailing reasoning tier.
 * Only the last dash-separated segment counts, and only when that segment is one
 * of the words the CLI itself uses for reasoning depth, so an id such as
 * `gemini-pro-orchestrator-neon` stays a model of its own.
 * @param modelId - one model id from the CLI.
 * @param tierWords - accepted depth words, shallowest first.
 * @returns `{ base, tier }`, or null when the id carries no depth suffix.
 */
export function splitTierSuffix(modelId, tierWords = REASONING_TIER_WORDS) {
  const text = asText(modelId)
  const index = text.lastIndexOf('-')
  if (index < MODEL_ID_MIN_LENGTH) return null
  const tier = text.slice(index + 1)
  const base = text.slice(0, index)
  if (base === '' || tier === '') return null
  if (!tierWords.includes(tier)) return null
  return { base, tier }
}

/**
 * Group the model list into families and the depth options each family really has.
 * A family exists only when the base id is itself listed or when at least two
 * listed ids share that base; a lone `something-high` therefore stays the model
 * it was listed as. Families keep the CLI's own order, tiers run shallowest
 * first, and a family without any depth variant reports an empty tier list.
 * @param options - `{ value, label }[]` built from the CLI output.
 * @param config - `{ tierWords }` override for the accepted depth words.
 * @returns `{ id, label, defaultModelId, tiers: [{ id, label, value }] }[]`.
 */
export function summarizeAntiGravityFamilies(options, { tierWords = REASONING_TIER_WORDS } = {}) {
  const labels = new Map()
  const order = []
  for (const option of Array.isArray(options) ? options : []) {
    if (option === null || typeof option !== 'object') continue
    const value = asText(option.value).trim()
    if (value === '' || labels.has(value)) continue
    labels.set(value, asText(option.label))
    order.push(value)
  }
  const split = new Map(order.map((value) => [value, splitTierSuffix(value, tierWords)]))
  const sharedBase = new Map()
  for (const value of order) {
    const parts = split.get(value)
    if (parts === null) continue
    sharedBase.set(parts.base, (sharedBase.get(parts.base) ?? 0) + 1)
  }
  const families = []
  const byId = new Map()
  const familyOf = (id) => {
    let family = byId.get(id)
    if (family !== undefined) return family
    family = { id, label: '', defaultModelId: null, tiers: [] }
    byId.set(id, family)
    families.push(family)
    return family
  }
  for (const value of order) {
    const parts = split.get(value)
    const tiered = parts !== null && (labels.has(parts.base) || (sharedBase.get(parts.base) ?? 0) > 1)
    const family = familyOf(tiered ? parts.base : value)
    if (!tiered) {
      family.defaultModelId = value
      continue
    }
    const inside = parenthetical(labels.get(value))
    const tierLabel = inside !== '' && inside.toLowerCase() === parts.tier.toLowerCase() ? inside : parts.tier
    family.tiers.push({ id: parts.tier, label: tierLabel, value })
  }
  for (const family of families) {
    family.tiers.sort((left, right) => tierWords.indexOf(left.id) - tierWords.indexOf(right.id))
    family.label = familyLabel(family, labels)
  }
  return families
}

/** Family label: the base model's own display name, else the members' shared one. */
function familyLabel(family, labels) {
  if (family.defaultModelId !== null) return asText(labels.get(family.defaultModelId)) || family.id
  const first = family.tiers[0]
  if (first === undefined) return family.id
  return withoutTierParenthetical(labels.get(first.value), first.id) || family.id
}

/**
 * Turn one family and depth choice into the exact model id the CLI listed.
 * @param families - output of `summarizeAntiGravityFamilies`.
 * @param selection - `{ familyId, tier }`; an empty tier means "no depth".
 * @returns `{ ok: true, value, label }` or `{ ok: false, problem, message }`.
 */
export function mapAntiGravityModelSelection(families, { familyId = '', tier = '' } = {}) {
  const list = Array.isArray(families) ? families : []
  const wanted = asText(familyId)
  const family = list.find((item) => item !== null && typeof item === 'object' && item.id === wanted)
  if (family === undefined) {
    return {
      ok: false,
      problem: 'family-unavailable',
      message: '模型族“' + (wanted === '' ? '未选择' : wanted) + '”不在当前 CLI 模型清单里，请重新选择。'
    }
  }
  const tierId = asText(tier)
  const tiers = Array.isArray(family.tiers) ? family.tiers : []
  const hasDefault = asText(family.defaultModelId) !== ''
  if (tiers.length === 0) {
    if (tierId !== '') {
      return {
        ok: false,
        problem: 'tier-unavailable',
        message: '“' + family.id + '”没有可选的推理档位，请把推理档位留空。'
      }
    }
    const value = hasDefault ? family.defaultModelId : family.id
    return { ok: true, value, label: asText(family.label) || value }
  }
  if (tierId === '') {
    if (hasDefault) return { ok: true, value: family.defaultModelId, label: asText(family.label) || family.defaultModelId }
    return {
      ok: false,
      problem: 'tier-required',
      message: '“' + family.id + '”没有不带推理档位的模型，必须选一个推理档位。'
    }
  }
  const match = tiers.find((item) => item.id === tierId)
  if (match === undefined) {
    return {
      ok: false,
      problem: 'tier-unavailable',
      message: '“' + family.id + '”没有“' + tierId + '”档位；该族可用档位：'
        + tiers.map((item) => item.id).join('、') + '。'
    }
  }
  return { ok: true, value: match.value, label: asText(match.label) || match.value }
}

/**
 * Reverse lookup: which family and depth a saved model id belongs to.
 * @param families - output of `summarizeAntiGravityFamilies`.
 * @param value - the saved model id.
 * @returns `{ familyId, tier, label }`, or null when the id is unknown or empty.
 */
export function describeAntiGravityModelSelection(families, value) {
  const wanted = asText(value)
  if (wanted === '') return null
  for (const family of Array.isArray(families) ? families : []) {
    if (family === null || typeof family !== 'object') continue
    if (asText(family.defaultModelId) !== '' && family.defaultModelId === wanted) {
      return { familyId: family.id, tier: '', label: asText(family.label) }
    }
    for (const tier of Array.isArray(family.tiers) ? family.tiers : []) {
      if (tier.value === wanted) return { familyId: family.id, tier: tier.id, label: asText(tier.label) }
    }
  }
  return null
}

/**
 * Flatten the families into one select list, for a settings surface that only
 * has a single model control.
 * @param families - output of `summarizeAntiGravityFamilies`.
 * @returns `{ value, label }[]` where a family without depth only lists itself.
 */
export function antiGravityModelChoices(families) {
  const choices = []
  for (const family of Array.isArray(families) ? families : []) {
    if (family === null || typeof family !== 'object') continue
    const label = asText(family.label) || family.id
    if (asText(family.defaultModelId) !== '') {
      choices.push({
        value: family.defaultModelId,
        label: Array.isArray(family.tiers) && family.tiers.length > 0 ? label + '（不带档位）' : label
      })
    }
    for (const tier of Array.isArray(family.tiers) ? family.tiers : []) {
      choices.push({ value: tier.value, label: label + ' · ' + (asText(tier.label) || tier.id) })
    }
  }
  return choices
}
