/**
 * Pure resolution of the effective delivery policy of one Slice.
 *
 * The caller has already done every side effect and every verification: it read the files, hashed the
 * matched rule contents, checked the workspace command table, obtained the effective decisions and the
 * host authorization. This module only composes those trusted facts into one frozen `policy` value; it
 * reads no disk, no live config, no host permission and no free-form text.
 *
 * Composition order (higher wins when authority is compared):
 *   1. `constraints` - host permissions and non-relaxable hard requirements (rank 5)
 *   2. `decisions`   - effective decisions of this Slice, as `effectiveDecisionsOf` returns them (rank 4)
 *   3. `rules`       - matched project rules with trusted SHA-256 content versions (rank 3)
 *   4. `defaults`    - plugin defaults such as the configured allowance and protocol evidence (rank 2)
 *   5. `preferences` - Lead optional suggestions (rank 1)
 *
 * Required checks, required rules and required evidence are unioned across sources; allowed write areas
 * are intersected; risk only rises. Only effective decisions may relax a non-hard requirement; nothing
 * may relax an item required by a hard constraint, a hard rule (including every claim and attached rule
 * it carries) or the protocol evidence floor, and every relax target must resolve through the verified
 * command table / evidence keys. Commands are resolved from the verified workspace `build` / `tests`
 * table by trimmed `name` across both stages; `external: true` entries are bound as independent required
 * evidence and never treated as locally runnable checks. Required command definitions are frozen in the
 * policy id so a substantive change under the same name yields a new policy.
 *
 * The frozen provenance (`sources`, `relaxations`, `commands`) is part of the returned policy and of
 * `policyId`, so a changed requirement source, rule version, command, risk, budget or write area produces
 * a new policy id, while reordering an unordered set or changing a display field does not. The caller's
 * authorization reference is preserved separately and is never derived from free text.
 */

import { createHash } from 'node:crypto'
import { DEFAULT_BUDGET } from '../config.js'
import { DELIVERY_REQUIRED_EVIDENCE } from './delivery-contract.js'
import { MEASUREMENT_CATEGORY } from './delivery-measurement-bridge.js'

const RISK_LEVELS = ['low', 'medium', 'high']
const RISK_RANK = { low: 0, medium: 1, high: 2 }
const LEVEL_RANK = { hard: 5, decision: 4, rule: 3, default: 2, preference: 1 }
const LEVEL_ORDER = ['hard', 'decision', 'rule', 'default', 'preference']
const BUDGET_KEYS = ['fixRounds', 'dispatches', 'arbitrations']
const SHA256_PATTERN = /^(?:sha256:)?([0-9a-fA-F]{64})$/
const EXTERNAL_PREFIX = 'external:'
const DEFAULT_TIMEOUT_MINUTES = 30
const MAX_TIMEOUT_MINUTES = 1440

const DEFAULT_REF = Object.freeze({ level: 'default', source: 'plugin-default' })
const PREFERENCE_REF = Object.freeze({ level: 'preference', source: 'lead' })
const PROTOCOL_REF = Object.freeze({ level: 'hard', id: 'delivery-protocol', source: 'protocol' })
const PROTOCOL_ENTRY = Object.freeze({
  rank: LEVEL_RANK.hard,
  ref: PROTOCOL_REF,
  key: 'protocol',
  protected: true
})

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function cloneOf(value) {
  return value === undefined ? undefined : JSON.parse(JSON.stringify(value))
}

/** Recursively sort object keys; arrays keep their order. */
function stableValueOf(value) {
  if (Array.isArray(value)) return value.map(stableValueOf)
  if (isPlainObject(value)) {
    const result = {}
    for (const key of Object.keys(value).sort()) result[key] = stableValueOf(value[key])
    return result
  }
  return value
}

/** Stable JSON text of one value: object key order never leaks into an identity. */
function canonicalKeyOf(value) {
  return JSON.stringify(stableValueOf(value))
}

/** Stable SHA-256 digest of one JSON-serializable value. */
function digestOf(value) {
  return createHash('sha256').update(canonicalKeyOf(value)).digest('hex')
}

/** Normalize a trusted rule content version; empty string means it is missing or unusable. */
function normalizedVersionOf(value) {
  if (typeof value !== 'string') return ''
  const match = SHA256_PATTERN.exec(value.trim())
  return match === null ? '' : match[1].toLowerCase()
}

function stageLabelOf(kind) {
  if (kind === 'build') return '编译'
  if (kind === 'test') return '测试'
  return kind
}

/** One provenance label for a source reference, used only in the Chinese conflict sentences. */
function sourceLabelOf(ref) {
  if (ref === null || typeof ref !== 'object') return '未知来源'
  if (ref.level === 'hard') {
    if (ref.id === 'delivery-protocol' && ref.source === 'protocol') return '交付协议最低要求'
    if (textOf(ref.id) !== '') return `硬要求「${textOf(ref.id)}」`
    if (textOf(ref.source) !== '' && textOf(ref.source) !== 'hard') return `硬要求（${textOf(ref.source)}）`
    return '硬要求'
  }
  if (ref.level === 'decision') {
    const kind = textOf(ref.kind)
    return kind === '' ? `决定 ${textOf(ref.id)}` : `决定 ${textOf(ref.id)}（${kind}）`
  }
  if (ref.level === 'rule') return `规则「${textOf(ref.id)}」`
  if (ref.level === 'default') return '插件默认'
  if (ref.level === 'preference') return 'Lead 可选建议'
  return '未知来源'
}

function uniqueLabelsOf(entries) {
  const labels = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const label = entry?.ref === undefined ? sourceLabelOf(entry) : sourceLabelOf(entry.ref)
    if (!labels.includes(label)) labels.push(label)
  }
  return labels.join('、')
}

function emptyClaims() {
  return {
    checks: [],
    rules: [],
    evidence: [],
    risk: '',
    writeAreas: null,
    budget: null,
    relax: { checks: [], rules: [], evidence: [] }
  }
}

function newState() {
  return {
    problems: [],
    conflicts: [],
    seen: new Set(),
    observed: new Map()
  }
}

function addConflict(state, kind, message, detail = {}) {
  const key = `${kind}\u0000${message}`
  if (state.seen.has(key)) return
  state.seen.add(key)
  state.conflicts.push({ ...cloneOf(detail), kind, message })
  state.problems.push(message)
}

function observeRef(state, ref) {
  const key = canonicalKeyOf(ref)
  if (!state.observed.has(key)) state.observed.set(key, cloneOf(ref))
}

function toSlashOf(value) {
  return String(value ?? '').replaceAll('\\', '/')
}

function sourceEntryOf(rank, ref, suffix = '', protectedFlag = false) {
  const cloned = cloneOf(ref)
  return {
    rank,
    ref: cloned,
    key: `${protectedFlag ? 'protected' : rank}:${canonicalKeyOf(cloned)}${suffix}`,
    protected: protectedFlag === true
  }
}

/** Requirement provenance: hard rules and hard constraints protect every item they require. */
function requirementEntryOf(source) {
  const hard = source.protected === true
  return sourceEntryOf(hard ? LEVEL_RANK.hard : source.rank, source.ref, '', hard)
}

/** Relaxation provenance: a source keeps only its natural level, even when it is a hard rule. */
function relaxerEntryOf(source) {
  return sourceEntryOf(source.rank, source.ref, ':relax', false)
}

function requireItem(map, key, item, entry) {
  const existing = map.get(key)
  if (existing === undefined) {
    map.set(key, { item: cloneOf(item), sources: [entry] })
    return
  }
  if (!existing.sources.some((source) => source.key === entry.key)) existing.sources.push(entry)
}

function dedupeStrings(values) {
  const seen = new Set()
  const result = []
  for (const value of values) {
    if (seen.has(value)) continue
    seen.add(value)
    result.push(value)
  }
  return result
}

function sortedStrings(values) {
  return dedupeStrings(values).sort((left, right) => (left < right ? -1 : (left > right ? 1 : 0)))
}

function sortSourceRefs(refs) {
  const map = new Map()
  for (const ref of refs) map.set(canonicalKeyOf(ref), cloneOf(ref))
  return [...map.values()].sort((left, right) => {
    const order = LEVEL_ORDER.indexOf(left.level) - LEVEL_ORDER.indexOf(right.level)
    if (order !== 0) return order
    const a = canonicalKeyOf(left)
    const b = canonicalKeyOf(right)
    return a < b ? -1 : (a > b ? 1 : 0)
  })
}

function sortRelaxations(list) {
  const unique = new Map()
  for (const entry of list) unique.set(canonicalKeyOf(entry), cloneOf(entry))
  return [...unique.values()].sort((left, right) => {
    const a = canonicalKeyOf(left)
    const b = canonicalKeyOf(right)
    return a < b ? -1 : (a > b ? 1 : 0)
  })
}

/**
 * Parse one command requirement list (`checks`) from any source or relaxation.
 * @param raw - the value handed in as `checks`
 * @param state - validation state collecting conflicts
 * @param label - Chinese source label for messages
 * @returns normalized `{ kind, name }` claims; `kind` may be empty when the caller left it open
 */
function parseCheckClaims(raw, state, label) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    addConflict(state, 'input', `${label} 的 checks 必须是数组`)
    return []
  }
  const claims = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const name = item.trim()
      if (name === '') {
        addConflict(state, 'command-name-missing', `${label} 的命令要求里有空名称`)
        continue
      }
      claims.push({ kind: '', name })
      continue
    }
    if (!isPlainObject(item)) {
      addConflict(state, 'input', `${label} 的命令要求必须是名称字符串或 { kind, name } 对象`)
      continue
    }
    const name = textOf(item.name)
    if (name === '') {
      addConflict(state, 'command-name-missing', `${label} 的命令要求缺少非空 name`)
      continue
    }
    const kindValue = item.kind
    let kind = ''
    if (kindValue !== undefined && kindValue !== null && kindValue !== '') {
      if (kindValue !== 'build' && kindValue !== 'test') {
        addConflict(state, 'command-invalid', `${label} 的命令要求里 kind 只能是 build 或 test：${String(kindValue)}`)
        continue
      }
      kind = kindValue
    }
    claims.push({ kind, name })
  }
  return claims
}

/**
 * Parse one rule requirement list (`rules`) from any source or relaxation.
 * @param raw - the value handed in as `rules`
 * @param state - validation state collecting conflicts
 * @param label - Chinese source label for messages
 * @returns normalized `{ id, version }` claims; an empty version means "any matched version"
 */
function parseRuleClaims(raw, state, label) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    addConflict(state, 'input', `${label} 的 rules 必须是数组`)
    return []
  }
  const claims = []
  for (const item of raw) {
    if (typeof item === 'string') {
      const id = item.trim()
      if (id === '') {
        addConflict(state, 'rule-invalid', `${label} 的规则要求里有空编号`)
        continue
      }
      claims.push({ id, version: '' })
      continue
    }
    if (!isPlainObject(item)) {
      addConflict(state, 'input', `${label} 的规则要求必须是编号字符串或 { id, version } 对象`)
      continue
    }
    const id = textOf(item.id)
    if (id === '') {
      addConflict(state, 'rule-invalid', `${label} 的规则要求缺少非空 id`)
      continue
    }
    let version = ''
    if (item.version !== undefined && item.version !== null && item.version !== '') {
      version = normalizedVersionOf(item.version)
      if (version === '') {
        addConflict(state, 'rule-version-missing', `${label} 要求的规则「${id}」版本不是可信的 SHA-256`)
        continue
      }
    }
    claims.push({ id, version })
  }
  return claims
}

function parseEvidenceClaims(raw, state, label) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    addConflict(state, 'input', `${label} 的 evidence 必须是字符串数组`)
    return []
  }
  const evidence = []
  for (const item of raw) {
    if (typeof item !== 'string') {
      addConflict(state, 'input', `${label} 的 evidence 里每一项都必须是非空字符串`)
      continue
    }
    const category = item.trim()
    if (category === '') {
      addConflict(state, 'input', `${label} 的 evidence 里每一项都必须是非空字符串`)
      continue
    }
    evidence.push(category)
  }
  return evidence
}

function parseRiskClaim(raw, state, label) {
  if (raw === undefined || raw === null || raw === '') return ''
  if (typeof raw !== 'string' || !RISK_LEVELS.includes(raw)) {
    addConflict(state, 'risk-invalid', `${label} 的 risk 只能是 low、medium 或 high`)
    return ''
  }
  return raw
}

/**
 * Validate and normalize one workspace-relative write area token. Interior `.` segments are safely
 * dropped; `..`, drive-relative/absolute paths, UNC paths and home paths are refused, and a trailing
 * `/` (or `/.`) keeps the directory/file boundary instead of guessing it.
 */
function normalizeAreaToken(raw) {
  if (typeof raw !== 'string') return { area: '', problem: '写区必须是工作区相对路径字符串' }
  let text = raw.replaceAll('\\', '/').trim()
  if (text === '') return { area: '', problem: '写区不能为空' }
  while (text.startsWith('./')) text = text.slice(2)
  if (text === '') return { area: '', problem: '写区不能为空' }
  if (text.startsWith('/') || text.startsWith('~') || /^[A-Za-z]:/.test(text)) {
    return { area: '', problem: `写区必须是工作区相对路径：${raw}` }
  }
  const directory = text.endsWith('/') || text.endsWith('/.')
  const segments = text.split('/')
  if (segments.some((part) => part === '..')) {
    return { area: '', problem: `写区不能越出工作区：${raw}` }
  }
  const kept = segments.filter((part) => part !== '' && part !== '.')
  if (kept.length === 0) return { area: '', problem: '写区不能为空或工作区根' }
  return { area: `${kept.join('/')}${directory ? '/' : ''}`, problem: '' }
}

/**
 * Canonical form of one area set: unique, without areas already covered by a broader area in the same
 * set, sorted. `src/` plus `src/a.js` is therefore equivalent to `src/` alone.
 */
function canonicalAreasOf(areas) {
  const unique = dedupeStrings(areas)
  return unique
    .filter((area) => !unique.some((other) => other !== area && areaCovers(other, area)))
    .sort((left, right) => (left < right ? -1 : (left > right ? 1 : 0)))
}

function parseWriteAreaClaims(raw, state, label) {
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw)) {
    addConflict(state, 'write-area-invalid', `${label} 的 writeAreas 必须是数组`)
    return null
  }
  const areas = []
  for (const item of raw) {
    const normalized = normalizeAreaToken(item)
    if (normalized.problem !== '') {
      addConflict(state, 'write-area-invalid', `${label} 的写区无效：${normalized.problem}`)
      continue
    }
    areas.push(normalized.area)
  }
  return canonicalAreasOf(areas)
}

function parseBudgetClaims(raw, state, label) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) {
    addConflict(state, 'budget-invalid', `${label} 的 budget 必须是对象`)
    return null
  }
  const budget = {}
  let any = false
  for (const key of BUDGET_KEYS) {
    if (!Object.hasOwn(raw, key) || raw[key] === undefined) continue
    const value = raw[key]
    if (!Number.isSafeInteger(value) || value < 0) {
      addConflict(state, 'budget-invalid', `${label} 的 budget.${key} 必须是非负安全整数`)
      continue
    }
    budget[key] = value
    any = true
  }
  return any ? budget : null
}

function parseRelaxClaims(raw, state, label) {
  if (raw === undefined || raw === null) return { checks: [], rules: [], evidence: [] }
  if (!isPlainObject(raw)) {
    addConflict(state, 'input', `${label} 的 relax 必须是对象`)
    return { checks: [], rules: [], evidence: [] }
  }
  return {
    checks: parseCheckClaims(raw.checks, state, `${label}.relax`),
    rules: parseRuleClaims(raw.rules, state, `${label}.relax`),
    evidence: parseEvidenceClaims(raw.evidence, state, `${label}.relax`)
  }
}

function parseClaimsOf(raw, state, label) {
  if (!isPlainObject(raw)) return emptyClaims()
  return {
    checks: parseCheckClaims(raw.checks, state, label),
    rules: parseRuleClaims(raw.rules, state, label),
    evidence: parseEvidenceClaims(raw.evidence, state, label),
    risk: parseRiskClaim(raw.risk, state, label),
    writeAreas: parseWriteAreaClaims(raw.writeAreas, state, label),
    budget: parseBudgetClaims(raw.budget, state, label),
    relax: parseRelaxClaims(raw.relax, state, label)
  }
}

/**
 * Normalize the hard constraints. A single object and a list are both accepted; a constraint id may
 * appear only once with one meaning.
 * @param raw - `constraints` input
 * @param state - validation state
 * @returns normalized hard sources in input order
 */
function collectConstraints(raw, state) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw) && !isPlainObject(raw)) {
    addConflict(state, 'input', 'constraints 必须是对象或对象数组')
    return []
  }
  const entries = Array.isArray(raw) ? raw : [raw]
  const sources = []
  const seenIds = new Map()
  entries.forEach((entry, index) => {
    if (!isPlainObject(entry)) {
      addConflict(state, 'input', `constraints 第 ${index + 1} 项必须是对象`)
      return
    }
    const id = textOf(entry.id)
    const source = textOf(entry.source) || 'hard'
    const label = id !== '' ? `硬要求「${id}」` : (source !== 'hard' ? `硬要求（${source}）` : '硬要求')
    const claims = parseClaimsOf(entry, state, label)
    const ref = { level: 'hard', id, source }
    observeRef(state, ref)
    const key = canonicalKeyOf(claims)
    if (id !== '') {
      const previous = seenIds.get(id)
      if (previous !== undefined) {
        if (previous.key !== key || previous.source !== source) {
          addConflict(state, 'source-conflict', `硬约束「${id}」出现了多次且内容或来源不一致，无法同时满足；先核对约束来源`, { source: cloneOf(ref) })
        }
        return
      }
      seenIds.set(id, { key, source })
    }
    sources.push({ rank: LEVEL_RANK.hard, level: 'hard', ref, key: sourceEntryOf(LEVEL_RANK.hard, ref).key, claims, protected: true })
  })
  return sources
}

/**
 * Normalize the effective decisions. The caller passes only currently effective decisions; free-form
 * `text`, `reason`, `userQuote` and other display fields are ignored and never parsed as requirements.
 * @param raw - `decisions` input
 * @param state - validation state
 * @returns normalized decision sources in input order
 */
function collectDecisions(raw, state) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    addConflict(state, 'input', 'decisions 必须是数组')
    return []
  }
  const sources = []
  const seenIds = new Map()
  raw.forEach((entry, index) => {
    let id = ''
    let kind = ''
    let claims = emptyClaims()
    if (typeof entry === 'string') {
      id = entry.trim()
      if (id === '') {
        addConflict(state, 'decision-invalid', `decisions 第 ${index + 1} 项是空的决定编号`)
        return
      }
    } else if (isPlainObject(entry)) {
      id = textOf(entry.id)
      if (id === '') {
        addConflict(state, 'decision-invalid', `decisions 第 ${index + 1} 项缺少非空 id`)
        return
      }
      kind = textOf(entry.kind)
      claims = parseClaimsOf(entry, state, `决定 ${id}`)
    } else {
      addConflict(state, 'input', `decisions 第 ${index + 1} 项必须是决定对象或决定编号`)
      return
    }
    const ref = { level: 'decision', id, kind }
    observeRef(state, ref)
    const key = canonicalKeyOf({ kind, claims })
    if (seenIds.has(id)) {
      if (seenIds.get(id) !== key) {
        addConflict(state, 'decision-conflict', `决定 ${id} 出现了多次且分类或结构化要求不一致，无法确定它是否生效`, { source: cloneOf(ref) })
      }
      return
    }
    seenIds.set(id, key)
    sources.push({ rank: LEVEL_RANK.decision, level: 'decision', ref, key: sourceEntryOf(LEVEL_RANK.decision, ref).key, claims, protected: false })
  })
  return sources
}

/**
 * Normalize matched project rules. Every matched rule needs a trusted SHA-256 content version; an
 * optional (`matched: false`) rule is ignored unless something requires it, so an unmatched optional
 * standard never blocks ordinary work. A hard rule that did not match is refused.
 * @param raw - `rules` input
 * @param state - validation state
 * @returns normalized matched rules in input order
 */
function collectRules(raw, state) {
  if (raw === undefined || raw === null) return []
  if (!Array.isArray(raw)) {
    addConflict(state, 'input', 'rules 必须是数组')
    return []
  }
  const matched = []
  const byId = new Map()
  raw.forEach((entry, index) => {
    if (!isPlainObject(entry)) {
      addConflict(state, 'rule-invalid', `rules 第 ${index + 1} 项必须是对象`)
      return
    }
    const id = textOf(entry.id)
    if (id === '') {
      addConflict(state, 'rule-invalid', `rules 第 ${index + 1} 项缺少非空规则编号`)
      return
    }
    const matchedFlag = entry.matched
    if (matchedFlag !== undefined && typeof matchedFlag !== 'boolean') {
      addConflict(state, 'rule-invalid', `规则「${id}」的 matched 必须是布尔值`)
      return
    }
    const hardFlag = entry.hard
    if (hardFlag !== undefined && typeof hardFlag !== 'boolean') {
      addConflict(state, 'rule-invalid', `规则「${id}」的 hard 必须是布尔值`)
      return
    }
    if (matchedFlag === false) {
      if (hardFlag === true) {
        const ref = { level: 'rule', id, version: '' }
        observeRef(state, ref)
        addConflict(state, 'rule-missing', `必读硬规则「${id}」没有命中，不能生成新政策；先核对规则文件和路径`, { ruleId: id })
      }
      return
    }
    const version = normalizedVersionOf(entry.version)
    if (version === '') {
      const rawVersion = textOf(entry.version)
      observeRef(state, { level: 'rule', id, version: rawVersion })
      addConflict(state, 'rule-version-missing', `命中规则「${id}」缺少可信的 SHA-256 内容版本，不能生成新政策；先读取规则文件并核对摘要`, { ruleId: id })
      return
    }
    const claims = parseClaimsOf(entry, state, `规则「${id}」`)
    const hard = hardFlag === true
    const ref = { level: 'rule', id, version, ...(hard ? { hard: true } : {}) }
    observeRef(state, ref)
    const claimsKey = canonicalKeyOf({ hard, version, claims })
    if (byId.has(id)) {
      const previous = byId.get(id)
      if (previous.claimsKey !== claimsKey) {
        addConflict(state, 'rule-conflict', `同一规则「${id}」出现了不同版本或不同要求（${previous.version} 与 ${version}），无法同时满足；先核对规则来源`, { ruleId: id })
      }
      return
    }
    byId.set(id, { version, claimsKey })
    matched.push({ id, version, hard, claims, ref })
  })
  return matched
}

function collectDefaults(raw, state) {
  observeRef(state, DEFAULT_REF)
  if (raw === undefined || raw === null) {
    return { rank: LEVEL_RANK.default, level: 'default', ref: cloneOf(DEFAULT_REF), key: sourceEntryOf(LEVEL_RANK.default, DEFAULT_REF).key, claims: emptyClaims(), present: false, protected: false }
  }
  if (!isPlainObject(raw)) {
    addConflict(state, 'input', 'defaults 必须是对象')
    return { rank: LEVEL_RANK.default, level: 'default', ref: cloneOf(DEFAULT_REF), key: sourceEntryOf(LEVEL_RANK.default, DEFAULT_REF).key, claims: emptyClaims(), present: false, protected: false }
  }
  const claims = parseClaimsOf(raw, state, '插件默认')
  const rawBudget = raw.budget
  if (isPlainObject(rawBudget) && Object.hasOwn(rawBudget, 'arbitrations')
    && rawBudget.arbitrations !== undefined && rawBudget.arbitrations !== null) {
    addConflict(state, 'arbitration-unauthorized', '插件默认值不能给出裁决上限：独立裁决上限只能来自受信政策来源或既有冻结政策，不能从默认配置或旧模式额度借用')
    if (claims.budget !== null) {
      delete claims.budget.arbitrations
      if (Object.keys(claims.budget).length === 0) claims.budget = null
    }
  }
  return { rank: LEVEL_RANK.default, level: 'default', ref: cloneOf(DEFAULT_REF), key: sourceEntryOf(LEVEL_RANK.default, DEFAULT_REF).key, claims, present: true, protected: false }
}

function collectPreferences(raw, state) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) {
    addConflict(state, 'input', 'preferences 必须是对象')
    return null
  }
  observeRef(state, PREFERENCE_REF)
  const claims = parseClaimsOf(raw, state, 'Lead 可选建议')
  const rawBudget = raw.budget
  if (rawBudget !== undefined && rawBudget !== null) {
    if (isPlainObject(rawBudget)) {
      const hasArbitrations = Object.hasOwn(rawBudget, 'arbitrations')
        && rawBudget.arbitrations !== undefined && rawBudget.arbitrations !== null
      const hasBoundary = ['fixRounds', 'dispatches'].some((key) => (
        Object.hasOwn(rawBudget, key) && rawBudget[key] !== undefined && rawBudget[key] !== null
      ))
      if (hasArbitrations) {
        addConflict(state, 'arbitration-unauthorized', 'Lead 可选建议不能给出或增加裁决上限：没有受信政策依据时不自动给额度')
      }
      if (hasBoundary) {
        addConflict(state, 'budget-unauthorized', 'Lead 可选建议不能改动支出边界：fixRounds 和 dispatches 只能沿用已有冻结额度或配置值')
      }
    }
    claims.budget = null
  }
  return { rank: LEVEL_RANK.preference, level: 'preference', ref: cloneOf(PREFERENCE_REF), key: sourceEntryOf(LEVEL_RANK.preference, PREFERENCE_REF).key, claims, protected: false }
}

/**
 * Normalize the previously frozen policy in its real shape (`{ policyId, risk, requirements, budget,
 * authorization }`). A frozen policy carries its authorization, risk floor and two complete spending
 * counts; missing counts are never filled from defaults, and display/extra budget keys are dropped.
 * @param raw - `existing` input (a real policy object)
 * @param state - validation state
 * @returns frozen pieces that the new resolution must preserve, plus whether one was supplied
 */
function parseExisting(raw, state) {
  const empty = { provided: false, authorization: null, budget: null, risk: '', measurement: null }
  if (raw === undefined || raw === null) return empty
  const out = { provided: true, authorization: null, budget: null, risk: '', measurement: null }
  if (!isPlainObject(raw)) {
    addConflict(state, 'existing-invalid', 'existing 必须是既有政策对象（真实 policy 形状）')
    return out
  }
  out.measurement = parseMeasurementOf(raw.measurement, state, '既有政策')
  if (raw.authorization !== undefined && raw.authorization !== null) {
    if (!isPlainObject(raw.authorization)) addConflict(state, 'existing-invalid', '既有授权引用必须是对象')
    else out.authorization = cloneOf(raw.authorization)
  }
  if (raw.risk !== undefined && raw.risk !== null && raw.risk !== '') {
    if (typeof raw.risk !== 'string' || !RISK_LEVELS.includes(raw.risk)) {
      addConflict(state, 'risk-invalid', '既有政策的 risk 只能是 low、medium 或 high')
    } else {
      out.risk = raw.risk
    }
  }
  const budget = raw.budget
  if (!isPlainObject(budget)) {
    addConflict(state, 'budget-invalid', '既有政策缺少完整的 budget（fixRounds 和 dispatches 都必须是非负安全整数）；不能从默认值补齐旧额度，也不接受包装层形状')
    return out
  }
  let valid = true
  for (const key of ['fixRounds', 'dispatches']) {
    if (!Object.hasOwn(budget, key) || !Number.isSafeInteger(budget[key]) || budget[key] < 0) {
      addConflict(state, 'budget-invalid', `既有政策的 budget.${key} 必须是完整的非负安全整数；不能从默认值补齐旧额度`)
      valid = false
    }
  }
  if (Object.hasOwn(budget, 'arbitrations') && budget.arbitrations !== undefined
    && (!Number.isSafeInteger(budget.arbitrations) || budget.arbitrations < 0)) {
    addConflict(state, 'budget-invalid', '既有政策的 budget.arbitrations 必须是非负安全整数；选配上限明确给出就要合法')
    valid = false
  }
  if (valid) {
    out.budget = { fixRounds: budget.fixRounds, dispatches: budget.dispatches }
    if (Object.hasOwn(budget, 'arbitrations') && budget.arbitrations !== undefined) {
      out.budget.arbitrations = budget.arbitrations
    }
  }
  return out
}

/**
 * Normalize one frozen measurement rule identity. Only the identity is frozen: the rule bytes stay
 * with the trusted host and are checked against this digest when a measurement is judged.
 * @param raw - `{ ruleId, ruleVersion, sha256 }` from the trusted host or from a frozen policy
 * @param state - validation state
 * @param label - who supplied it, for the refusal sentence
 * @returns the normalized identity, or null
 */
function parseMeasurementOf(raw, state, label) {
  if (raw === undefined || raw === null) return null
  if (!isPlainObject(raw)) {
    addConflict(state, 'measurement-invalid', `${label}的测量规则身份必须是对象`)
    return null
  }
  const ruleId = textOf(raw.ruleId)
  const ruleVersion = textOf(raw.ruleVersion)
  const sha256 = textOf(raw.sha256).toLowerCase()
  if (ruleId === '' || ruleVersion === '' || !/^[0-9a-f]{64}$/.test(sha256)) {
    addConflict(state, 'measurement-invalid', `${label}的测量规则身份不完整（ruleId、ruleVersion 和 64 位 sha256 都要有）`)
    return null
  }
  return { ruleId, ruleVersion, sha256 }
}

/** A command path/input collection as a sorted set; order and duplicates never change the identity. */
function commandPathSetOf(value) {
  if (!Array.isArray(value)) return null
  return sortedStrings(value.filter((item) => typeof item === 'string' && item !== ''))
}

/**
 * Normalize one command entry against the shape `normalizeCommand` stores. Upstream already validates
 * path/input/timeout contents; this only rejects the mutually exclusive shapes that would otherwise
 * pass silently and freezes the real definition used by the policy id and by exact callers.
 * @param entry - one workspace command entry
 * @param kind - `'build'` or `'test'`
 * @param field - `'build'` or `'tests'` for messages
 * @param index - position in that list
 * @returns `{ ok: true, record }` or `{ ok: false, message }`
 */
function normalizeCommandEntryOf(entry, kind, field, index) {
  const at = `workspace.${field}[${index}]`
  const name = textOf(entry.name)
  if (name === '') return { ok: false, message: `${at} 缺少非空命令名` }
  const externalFlag = entry.external
  if (externalFlag !== undefined && typeof externalFlag !== 'boolean') {
    return { ok: false, message: `${at}（${name}）的 external 必须是布尔值` }
  }
  const external = externalFlag === true
  if (entry.observations === true && (kind !== 'test' || external)) {
    return { ok: false, message: `${at}（${name}）的 observations 只能标在插件真正执行的测试命令上` }
  }
  if (external) {
    if (entry.command !== undefined && entry.command !== null) {
      return { ok: false, message: `${at}（${name}）标了 external: true，就不要再给 command` }
    }
  } else if (typeof entry.command !== 'string' || entry.command.trim() === '') {
    return { ok: false, message: `${at}（${name}）缺少 command` }
  }
  for (const key of ['paths', 'inputs']) {
    if (entry[key] !== undefined && entry[key] !== null && !Array.isArray(entry[key])) {
      return { ok: false, message: `${at}（${name}）的 ${key} 必须是数组` }
    }
  }
  const paths = commandPathSetOf(entry.paths)
  const inputs = commandPathSetOf(entry.inputs)
  const parallel = entry.parallel === true
  const reuse = entry.reuse === true
  const observations = entry.observations === true
  let definition
  if (external) {
    definition = {
      external: true,
      command: null,
      cwd: null,
      timeoutMinutes: null,
      paths,
      parallel,
      reuse,
      inputs,
      observations: false
    }
  } else {
    const timeout = Number.isSafeInteger(entry.timeoutMinutes)
      && entry.timeoutMinutes >= 1 && entry.timeoutMinutes <= MAX_TIMEOUT_MINUTES
      ? entry.timeoutMinutes
      : DEFAULT_TIMEOUT_MINUTES
    const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() !== '' ? toSlashOf(entry.cwd) : null
    definition = {
      external: false,
      command: entry.command,
      cwd,
      timeoutMinutes: timeout,
      paths,
      parallel,
      reuse,
      inputs,
      observations
    }
  }
  return {
    ok: true,
    record: {
      kind,
      name,
      rawName: entry.name,
      external,
      definition,
      entry: cloneOf(entry),
      index
    }
  }
}

/**
 * Parse the verified workspace command table. Command names are trimmed and must be globally unique
 * across `build` and `tests`; `external: true` entries share the same name space but never become local
 * checks. Each valid entry keeps its original name/entry and its canonical semantic definition.
 * @param raw - `workspace` input (`{ build, tests }`)
 * @param state - validation state
 * @returns normalized table and per-name lookup
 */
function parseWorkspace(raw, state) {
  const build = []
  const tests = []
  if (raw !== undefined && raw !== null) {
    if (!isPlainObject(raw)) {
      addConflict(state, 'command-invalid', 'workspace 必须是包含 build / tests 的对象')
    } else {
      for (const field of ['build', 'tests']) {
        const list = raw[field]
        if (list === undefined || list === null) continue
        if (!Array.isArray(list)) {
          addConflict(state, 'command-invalid', `workspace.${field} 必须是数组`)
          continue
        }
        const kind = field === 'build' ? 'build' : 'test'
        list.forEach((entry, index) => {
          if (!isPlainObject(entry)) {
            addConflict(state, 'command-invalid', `workspace.${field}[${index}] 必须是命令对象`)
            return
          }
          const normalized = normalizeCommandEntryOf(entry, kind, field, index)
          if (!normalized.ok) {
            if (normalized.message.includes('缺少非空命令名')) {
              addConflict(state, 'command-name-missing', normalized.message)
            } else {
              addConflict(state, 'command-invalid', normalized.message)
            }
            return
          }
          if (kind === 'build') build.push(normalized.record)
          else tests.push(normalized.record)
        })
      }
    }
  }
  const entries = [...build, ...tests]
  const byName = new Map()
  const ambiguous = new Set()
  const duplicates = new Map()
  for (const entry of entries) {
    if (byName.has(entry.name)) {
      if (!duplicates.has(entry.name)) duplicates.set(entry.name, [byName.get(entry.name)])
      duplicates.get(entry.name).push(entry)
      ambiguous.add(entry.name)
      continue
    }
    byName.set(entry.name, entry)
  }
  for (const [name, group] of duplicates) {
    const places = group.map((entry) => `${entry.kind}[${entry.index}]`).join('、')
    addConflict(state, 'command-duplicate', `工作区 build / tests 里去首尾空白后出现重名命令「${name}」（${places}），无法唯一确定要跑哪一项；先改名或删掉重复项`, { item: name })
  }
  return { entries, byName, ambiguous }
}

/** Resolve one required command claim against the verified command table. */
function requireCommandClaim(claim, { table, checkItems, evidenceItems }, state, sourceEntry) {
  const label = sourceLabelOf(sourceEntry.ref)
  const entry = table.byName.get(claim.name)
  if (entry === undefined || table.ambiguous.has(claim.name)) {
    if (!table.ambiguous.has(claim.name)) {
      addConflict(state, 'command-missing', `${label} 要求运行命令「${claim.name}」，但工作区 build / tests 里没有这一项；不能删掉这条要求，也不能临时猜命令或换一条路径`, {
        source: cloneOf(sourceEntry.ref),
        item: claim.name
      })
    }
    return
  }
  if (claim.kind !== '' && entry.kind !== claim.kind) {
    addConflict(state, 'command-kind-mismatch', `${label} 要求${stageLabelOf(claim.kind)}命令「${claim.name}」，但命令表里它是${stageLabelOf(entry.kind)}项：阶段不符，不能当成已批准命令执行`, {
      source: cloneOf(sourceEntry.ref),
      item: { kind: claim.kind, name: claim.name }
    })
    return
  }
  if (entry.external) {
    const category = `${EXTERNAL_PREFIX}${entry.kind}:${entry.name}`
    requireItem(evidenceItems, category, category, sourceEntry)
    return
  }
  requireItem(checkItems, `${entry.kind}\u0000${entry.name}`, { kind: entry.kind, name: entry.name }, sourceEntry)
}

/**
 * Whether one relaxer is allowed to waive one requirement. Only a trusted effective decision may relax
 * a non-hard item; nothing may relax a requirement coming from a hard constraint, a hard rule or the
 * protocol evidence floor; a decision and another decision requiring the same item conflict.
 * @param record - the required-item record with its requirement sources
 * @param relaxer - the relaxer source entry (natural level, never protected)
 * @param itemText - the item named in the sentence
 * @param state - validation state
 * @param detail - extra structured conflict detail
 * @param itemRef - the item value recorded in conflict detail
 * @returns true only when this relaxer is authorized
 */
function relaxAuthorizationOf(record, relaxer, itemText, state, detail, itemRef) {
  const hard = record.sources.filter((source) => source.protected === true)
  if (hard.length > 0) {
    addConflict(state, 'relax-unauthorized', `${sourceLabelOf(relaxer.ref)} 不能放宽${itemText}：它由不可放宽的 ${uniqueLabelsOf(hard)} 要求；硬要求、硬规则的要求和协议最低证据不能被任何来源放宽`, {
      ...detail,
      source: cloneOf(relaxer.ref),
      item: cloneOf(itemRef)
    })
    return false
  }
  if (relaxer.ref?.level !== 'decision') {
    addConflict(state, 'relax-unauthorized', `${sourceLabelOf(relaxer.ref)} 不能放宽${itemText}：只有真实受信的有效决定可以放宽非硬要求（当前要求来源：${uniqueLabelsOf(record.sources)}）；规则、默认值、约束和 Lead 可选建议都没有放宽权限`, {
      ...detail,
      source: cloneOf(relaxer.ref),
      item: cloneOf(itemRef)
    })
    return false
  }
  const requiringDecisions = record.sources.filter((source) => source.ref?.level === 'decision')
  if (requiringDecisions.length > 0) {
    addConflict(state, 'relax-conflict', `${itemText}同时被 ${uniqueLabelsOf(requiringDecisions)} 要求，又被 ${sourceLabelOf(relaxer.ref)} 放宽：同级的有效决定互相冲突，先撤掉其中一条`, {
      ...detail,
      source: cloneOf(relaxer.ref),
      item: cloneOf(itemRef)
    })
    return false
  }
  return true
}

/**
 * Resolve one `relax.checks` claim through the verified command table, exactly like a requirement: the
 * name must be unique, the stage must match and an external entry maps to the same external evidence
 * key it was required under. Missing, ambiguous or wrong-stage targets are conflicts, never no-ops.
 * @returns `{ type, key, record, item, text, ref }`, or null after recording a conflict
 */
function resolveRelaxCheckOf(claim, table, checkItems, evidenceItems, state, relaxer) {
  const label = sourceLabelOf(relaxer.ref)
  const entry = table.byName.get(claim.name)
  if (entry === undefined || table.ambiguous.has(claim.name)) {
    if (!table.ambiguous.has(claim.name)) {
      addConflict(state, 'command-missing', `${label} 要放宽的命令「${claim.name}」不在工作区 build / tests 里；不能猜测或忽略这条放宽`, {
        source: cloneOf(relaxer.ref),
        item: { kind: claim.kind, name: claim.name }
      })
    }
    return null
  }
  if (claim.kind !== '' && entry.kind !== claim.kind) {
    addConflict(state, 'command-kind-mismatch', `${label} 要以${stageLabelOf(claim.kind)}放宽命令「${claim.name}」，但命令表里它是${stageLabelOf(entry.kind)}项：阶段不符，不能把这条放宽当成另一项命令执行`, {
      source: cloneOf(relaxer.ref),
      item: { kind: claim.kind, name: claim.name }
    })
    return null
  }
  if (entry.external) {
    const category = `${EXTERNAL_PREFIX}${entry.kind}:${entry.name}`
    const record = evidenceItems.get(category)
    if (record === undefined) {
      addConflict(state, 'relax-missing', `${label} 要放宽的外部验证「${category}」不在必需证据里，不能把外部命令当成本机检查或静默忽略`, {
        source: cloneOf(relaxer.ref),
        item: category
      })
      return null
    }
    return {
      type: 'evidence',
      key: category,
      record,
      item: category,
      text: `外部验证证据「${category}」`,
      ref: category
    }
  }
  const record = checkItems.get(`${entry.kind}\u0000${entry.name}`)
  if (record === undefined) {
    addConflict(state, 'relax-missing', `${label} 要放宽的${stageLabelOf(entry.kind)}命令「${entry.name}」不在必需命令里`, {
      source: cloneOf(relaxer.ref),
      item: { kind: entry.kind, name: entry.name }
    })
    return null
  }
  return {
    type: 'check',
    key: `${entry.kind}\u0000${entry.name}`,
    record,
    item: { kind: entry.kind, name: entry.name },
    text: `${stageLabelOf(entry.kind)}命令「${entry.name}」`,
    ref: { kind: entry.kind, name: entry.name }
  }
}

function evidenceItemTextOf(category) {
  if (category === 'independent-review') return '独立审查证据'
  if (category.startsWith(EXTERNAL_PREFIX)) return `外部验证证据「${category}」`
  return `证据「${category}」`
}

function areaCovers(outer, inner) {
  if (outer === inner) return true
  return outer.endsWith('/') && inner.startsWith(outer)
}

function intersectAreas(left, right) {
  const result = []
  for (const area of left) {
    if (right.some((candidate) => areaCovers(candidate, area))) result.push(area)
  }
  for (const area of right) {
    if (left.some((candidate) => areaCovers(candidate, area))) result.push(area)
  }
  return canonicalAreasOf(result)
}

/**
 * Resolve the effective delivery policy of one Slice from already-verified server-side facts.
 *
 * The input is trusted caller context, never model input: reading files, hashing matched rule contents,
 * checking the command table, loading effective decisions and verifying authorization all happen in the
 * caller. Free text is never parsed; structured claims are taken only from the fields named below.
 *
 * @param input - trusted context:
 *   - `constraints`: `{ id?, source?, risk?, checks?, rules?, evidence?, writeAreas?, budget?, relax? }`
 *     or an array of them; hard requirements (rank 5)
 *   - `decisions`: array of effective decisions (`{ id, kind?, checks?, rules?, evidence?, risk?,
 *     writeAreas?, budget?, relax? }` or a bare decision id string); rank 4
 *   - `rules`: array of matched project rules (`{ id, version, matched?, hard?, checks?, ... }`); rank 3;
 *     a `hard: true` rule protects every requirement and attached rule it declares
 *   - `defaults`: plugin defaults (`{ risk?, checks?, rules?, evidence?, writeAreas?, budget? }`); rank 2
 *   - `preferences`: Lead optional suggestions (`{ risk?, checks?, rules?, evidence?, writeAreas?, relax? }`);
 *     rank 1; cannot relax anything, move spending boundaries or grant write areas or an arbitration cap
 *   - `workspace`: verified workspace command table `{ build: [{ name, external?, ... }], tests: [...] }`;
 *     command names are trimmed and globally unique; local entries need a command, external entries
 *     must not carry one, and `observations` is for locally run commands only
 *   - `existing`: a previous frozen policy object (`{ policyId, risk, requirements, budget,
 *     authorization }`); its `budget` must carry both `fixRounds` and `dispatches` as non-negative safe
 *     integers (an explicitly given `arbitrations` included if present), never filled from defaults
 *   - `authorization`: verified authorization reference for a first start; a previous policy's
 *     authorization is never replaced silently
 *   - claim fields: `checks` (`string | { kind?, name }`), `rules` (`string | { id, version? }`),
 *     `evidence` (string categories), `risk` (`low|medium|high`), `writeAreas` (workspace-relative path
 *     prefixes; a trailing `/` marks a directory), `budget` (`fixRounds?`, `dispatches?`,
 *     `arbitrations?`), `relax` (`{ checks?, rules?, evidence? }`)
 * @returns `{ ok: true, policyId, risk, requirements, budget, writeAreas, commands, sources, relaxations,
 *   authorization, problems, conflicts }` on success, or `{ ok: false, policyId: null, risk: null,
 *   requirements: null, budget: null, writeAreas: null, commands: [], authorization: null, sources,
 *   relaxations: [], conflicts, problems }` on refusal. `requirements` is `{ checks: [{kind,name}],
 *   rules: [{id,version}], evidence: string[] }`; `commands` binds every required command to its
 *   original `rawName`/`entry` and canonical `definition` for exact callers; `sources` freezes
 *   provenance; `relaxations` freezes authorized relaxations (only decisions, deduplicated and sorted);
 *   `authorization` is the preserved verified reference (or null) and is not hashed into `policyId`.
 */
export function resolveDeliveryPolicy(input) {
  const state = newState()
  if (!isPlainObject(input)) {
    addConflict(state, 'input', '政策解析的输入必须是可信上下文对象；不能从空值或字符串猜要求')
    return failureOf(state)
  }
  const existing = parseExisting(input.existing, state)
  const inputMeasurement = parseMeasurementOf(input.measurement, state, '这次传入')
  if (existing.measurement !== null && inputMeasurement !== null
    && canonicalKeyOf(existing.measurement) !== canonicalKeyOf(inputMeasurement)) {
    addConflict(state, 'measurement-conflict', '既有冻结的测量规则和这次传入的不一致：已冻结的测量规则必须原样保留，'
      + '换版要走单独确认，不能在这里静默替换')
  }
  const measurement = cloneOf(existing.measurement ?? inputMeasurement ?? null)
  let inputAuthorization = null
  if (input.authorization !== undefined && input.authorization !== null) {
    if (!isPlainObject(input.authorization)) {
      addConflict(state, 'existing-invalid', 'authorization 必须是已核授权引用对象')
    } else {
      inputAuthorization = cloneOf(input.authorization)
    }
  }
  if (existing.authorization !== null && inputAuthorization !== null
    && canonicalKeyOf(existing.authorization) !== canonicalKeyOf(inputAuthorization)) {
    addConflict(state, 'authorization-conflict', '原有授权与这次传入的授权不一致：已有授权必须原样保留，授权更新要有可信依据并走单独确认，不能在这里静默替换')
  }
  const authorization = cloneOf(existing.authorization ?? inputAuthorization ?? null)

  const hardSources = collectConstraints(input.constraints, state)
  const decisionSources = collectDecisions(input.decisions, state)
  const matchedRules = collectRules(input.rules, state)
  const defaults = collectDefaults(input.defaults, state)
  const preference = collectPreferences(input.preferences, state)
  const table = parseWorkspace(input.workspace, state)

  // Rule presence: every matched rule is required; a hard rule protects its own entry and every claim
  // attached to it. Claims naming a rule must find a matched rule with a readable trusted version.
  const matchedById = new Map(matchedRules.map((rule) => [rule.id, rule]))
  const ruleSourceOf = (rule) => ({
    rank: LEVEL_RANK.rule,
    level: 'rule',
    ref: rule.ref,
    claims: rule.claims,
    protected: rule.hard === true
  })
  const ruleRequirements = new Map()
  for (const rule of matchedRules) {
    requireItem(ruleRequirements, rule.id, { id: rule.id, version: rule.version }, requirementEntryOf(ruleSourceOf(rule)))
  }
  const ruleClaimSources = [
    ...hardSources,
    ...decisionSources,
    ...matchedRules.map(ruleSourceOf),
    defaults,
    ...(preference === null ? [] : [preference])
  ]
  for (const source of ruleClaimSources) {
    for (const claim of source.claims.rules) {
      const rule = matchedById.get(claim.id)
      const label = sourceLabelOf(source.ref)
      if (rule === undefined) {
        addConflict(state, 'rule-missing', `${label} 要求生效规则「${claim.id}」，但命中规则里没有它或读不到可信版本；不能猜规则内容，也不能删掉这条要求`, {
          source: cloneOf(source.ref),
          ruleId: claim.id
        })
        continue
      }
      if (claim.version !== '' && claim.version !== rule.version) {
        addConflict(state, 'rule-version-conflict', `${label} 要求规则「${claim.id}」的版本是 ${claim.version}，但命中版本是 ${rule.version}：同一条规则的两个版本无法同时满足；先核对规则来源`, {
          source: cloneOf(source.ref),
          ruleId: claim.id
        })
        continue
      }
      requireItem(ruleRequirements, claim.id, { id: rule.id, version: rule.version }, requirementEntryOf(source))
    }
  }

  const relaxations = []
  const relaxerSources = [
    ...hardSources,
    ...decisionSources,
    ...matchedRules.map(ruleSourceOf),
    defaults,
    ...(preference === null ? [] : [preference])
  ]

  // Rules waived by an authorized relaxer. Every relaxer is judged against the original requirement
  // sources, so an earlier removal never hides a later missing, conflicting or unauthorized claim.
  const removedRules = new Set()
  for (const source of relaxerSources) {
    const relaxer = relaxerEntryOf(source)
    for (const claim of source.claims.relax.rules) {
      const rule = matchedById.get(claim.id)
      if (rule === undefined) {
        addConflict(state, 'rule-missing', `${sourceLabelOf(relaxer.ref)} 要放宽的规则「${claim.id}」不在命中规则里；不能放宽一个不存在或读不到可信版本的规则`, {
          source: cloneOf(relaxer.ref),
          ruleId: claim.id
        })
        continue
      }
      if (claim.version !== '' && claim.version !== rule.version) {
        addConflict(state, 'rule-version-conflict', `${sourceLabelOf(relaxer.ref)} 要放宽规则「${claim.id}」的版本 ${claim.version}，但命中版本是 ${rule.version}：版本不符，不能当成同一条规则放过`, {
          source: cloneOf(relaxer.ref),
          ruleId: claim.id
        })
        continue
      }
      const record = ruleRequirements.get(rule.id)
      if (record === undefined) continue
      const authorized = relaxAuthorizationOf(
        record,
        relaxer,
        `规则「${rule.id}」`,
        state,
        { ruleId: rule.id },
        { id: rule.id, version: rule.version }
      )
      if (!authorized) continue
      removedRules.add(rule.id)
      relaxations.push({ by: cloneOf(relaxer.ref), kind: 'rule', item: { id: rule.id, version: rule.version } })
    }
  }
  const activeRules = matchedRules.filter((rule) => !removedRules.has(rule.id))
  const activeRuleSources = activeRules.map(ruleSourceOf)
  const activeSources = [
    ...hardSources,
    ...decisionSources,
    ...activeRuleSources,
    defaults,
    ...(preference === null ? [] : [preference])
  ]

  // Default-level requirements: every locally runnable workspace command is due, and every external
  // item is bound as its own required evidence category instead of a local check. The protocol's own
  // evidence minimum is a hard floor and can never be relaxed.
  const checkItems = new Map()
  const evidenceItems = new Map()
  const defaultEntry = requirementEntryOf(defaults)
  for (const entry of table.entries) {
    if (table.ambiguous.has(entry.name)) continue
    if (entry.external) {
      const category = `${EXTERNAL_PREFIX}${entry.kind}:${entry.name}`
      requireItem(evidenceItems, category, category, defaultEntry)
    } else {
      requireItem(checkItems, `${entry.kind}\u0000${entry.name}`, { kind: entry.kind, name: entry.name }, defaultEntry)
    }
  }
  for (const category of DELIVERY_REQUIRED_EVIDENCE) {
    requireItem(evidenceItems, category, category, PROTOCOL_ENTRY)
  }
  // A frozen measurement rule is a protocol floor of its own: it is required from the first freeze and
  // can never be relaxed away, so a later source cannot quietly drop the performance gate.
  if (measurement !== null) {
    requireItem(evidenceItems, MEASUREMENT_CATEGORY, MEASUREMENT_CATEGORY, PROTOCOL_ENTRY)
  }

  // Apply structured requirement claims in precedence order. Preferences are applied last so their real
  // effect can be compared with the policy resolved before them.
  const preferenceEvidenceAdded = new Set()
  let preferenceRiskRaised = false
  let preferenceWriteAreasChanged = false

  for (const source of activeSources) {
    const entry = requirementEntryOf(source)
    const isPreference = source.level === 'preference'
    for (const claim of source.claims.checks) {
      requireCommandClaim(claim, { table, checkItems, evidenceItems }, state, entry)
    }
    for (const category of source.claims.evidence) {
      const existed = evidenceItems.has(category)
      requireItem(evidenceItems, category, category, entry)
      if (isPreference && !existed) preferenceEvidenceAdded.add(category)
    }
  }

  // Every check and evidence relaxer is resolved through the verified table / evidence keys and judged
  // against the original requirement sources. All authorized decisions are recorded, de-duplicated and
  // sorted, so input order never decides which decision is credited and no earlier removal hides an error.
  const authorizedKeys = new Set()
  for (const source of relaxerSources) {
    const relaxer = relaxerEntryOf(source)
    for (const claim of source.claims.relax.checks) {
      const target = resolveRelaxCheckOf(claim, table, checkItems, evidenceItems, state, relaxer)
      if (target === null) continue
      const authorized = relaxAuthorizationOf(target.record, relaxer, target.text, state, {}, target.ref)
      if (!authorized) continue
      authorizedKeys.add(target.type === 'check' ? `check:${target.key}` : `evidence:${target.key}`)
      relaxations.push({ by: cloneOf(relaxer.ref), kind: target.type, item: cloneOf(target.item) })
    }
    for (const category of source.claims.relax.evidence) {
      const record = evidenceItems.get(category)
      if (record === undefined) {
        addConflict(state, 'relax-missing', `${sourceLabelOf(relaxer.ref)} 要放宽的证据「${category}」不在必需证据里；不能从证据键绕过命令或静默忽略`, {
          source: cloneOf(relaxer.ref),
          item: category
        })
        continue
      }
      const authorized = relaxAuthorizationOf(record, relaxer, evidenceItemTextOf(category), state, {}, category)
      if (!authorized) continue
      authorizedKeys.add(`evidence:${category}`)
      relaxations.push({ by: cloneOf(relaxer.ref), kind: 'evidence', item: category })
    }
  }
  for (const [key, record] of checkItems) {
    if (authorizedKeys.has(`check:${key}`)) record.removed = true
  }
  for (const [category, record] of evidenceItems) {
    if (authorizedKeys.has(`evidence:${category}`)) record.removed = true
  }

  const checks = [...checkItems.values()]
    .filter((record) => record.removed !== true)
    .map((record) => cloneOf(record.item))
    .sort((left, right) => {
      if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1
      if (left.name === right.name) return 0
      return left.name < right.name ? -1 : 1
    })
  const evidence = sortedStrings([...evidenceItems.values()]
    .filter((record) => record.removed !== true)
    .map((record) => record.item))
  if (measurement !== null && !evidence.includes(MEASUREMENT_CATEGORY)) {
    addConflict(state, 'measurement-relax', '配对性能测量是冻结要求，不能被放宽或删除：'
      + '只有重新开工并换一版冻结规则才能改变它')
  }
  const rules = activeRules.map((rule) => ({ id: rule.id, version: rule.version }))
  const requiredCommands = []
  const requiredKeys = new Set()
  for (const item of checks) {
    const entry = table.byName.get(item.name)
    if (entry === undefined || requiredKeys.has(`${entry.kind}\u0000${entry.name}`)) continue
    requiredKeys.add(`${entry.kind}\u0000${entry.name}`)
    requiredCommands.push(entry)
  }
  const requiredEvidence = new Set(evidence)
  for (const entry of table.entries) {
    if (table.ambiguous.has(entry.name) || !entry.external) continue
    if (!requiredEvidence.has(`${EXTERNAL_PREFIX}${entry.kind}:${entry.name}`)) continue
    if (requiredKeys.has(`${entry.kind}\u0000${entry.name}`)) continue
    requiredKeys.add(`${entry.kind}\u0000${entry.name}`)
    requiredCommands.push(entry)
  }
  const commands = requiredCommands
    .map((entry) => ({
      kind: entry.kind,
      name: entry.name,
      rawName: entry.rawName,
      entry: cloneOf(entry.entry),
      definition: cloneOf(entry.definition)
    }))
    .sort((left, right) => {
      if (left.kind !== right.kind) return left.kind < right.kind ? -1 : 1
      if (left.name === right.name) return 0
      return left.name < right.name ? -1 : 1
    })
  const commandIdentities = commands.map((entry) => ({
    kind: entry.kind,
    name: entry.name,
    definition: entry.definition
  }))

  // Risk: trusted explicit risk sources take the maximum; defaults are a fallback only. Lead preferences
  // may raise the risk but can never lower it below the trusted floor.
  const trustedRisks = []
  if (existing.risk !== '') trustedRisks.push(existing.risk)
  for (const source of [...hardSources, ...decisionSources, ...activeRuleSources]) {
    if (source.claims.risk !== '') trustedRisks.push(source.claims.risk)
  }
  const maxRiskOf = (values, fallback) => values.reduce((best, value) => (
    RISK_RANK[value] > RISK_RANK[best] ? value : best
  ), fallback)
  const baseRisk = trustedRisks.length > 0
    ? maxRiskOf(trustedRisks, trustedRisks[0])
    : (defaults.claims.risk !== '' ? defaults.claims.risk : 'medium')
  const preferenceRisk = preference === null ? '' : preference.claims.risk
  const risk = preferenceRisk !== '' && RISK_RANK[preferenceRisk] > RISK_RANK[baseRisk]
    ? preferenceRisk
    : baseRisk
  preferenceRiskRaised = preferenceRisk !== '' && RISK_RANK[preferenceRisk] > RISK_RANK[baseRisk]

  // Spending boundaries: a previously frozen budget is kept byte-for-byte and no source may move it;
  // defaults apply only on a first freeze. `arbitrations` is optional and comes only from a frozen
  // policy or an explicit trusted source.
  const budget = resolveBudgetOf({
    existing,
    defaultsBudget: defaults.claims.budget,
    trustedSources: [...hardSources, ...decisionSources, ...activeRuleSources],
    state
  })

  // Write areas: approved sources intersect; Lead preferences may only narrow approved areas. Approved
  // write areas cannot come from a Lead preference alone.
  const approvedAreaSources = []
  let approvedAreas = null
  for (const source of [...hardSources, ...decisionSources, ...activeRuleSources, defaults]) {
    if (source.claims.writeAreas === null) continue
    approvedAreaSources.push({ ref: source.ref })
    approvedAreas = approvedAreas === null
      ? canonicalAreasOf(source.claims.writeAreas)
      : intersectAreas(approvedAreas, source.claims.writeAreas)
  }
  const approvedResult = approvedAreas === null ? null : canonicalAreasOf(approvedAreas)
  let finalAreas = approvedResult
  if (preference !== null && preference.claims.writeAreas !== null) {
    if (approvedAreas === null) {
      addConflict(state, 'write-area-unauthorized', 'Lead 可选建议不能单独批准写区：批准写区只能来自硬要求、有效决定、项目规则或默认范围；批准范围无可用安全写区时不能生成新政策')
    } else {
      const narrowed = intersectAreas(approvedAreas, preference.claims.writeAreas)
      if (narrowed.length === 0) {
        addConflict(state, 'write-area', `${uniqueLabelsOf([...approvedAreaSources, { ref: preference.ref }])} 的写区没有交集：批准范围内没有可用的安全写区，不能生成新 policy`, {
          source: cloneOf(preference.ref)
        })
      } else {
        finalAreas = canonicalAreasOf(narrowed)
      }
    }
  }
  if (approvedAreas !== null && approvedAreas.length === 0) {
    const refs = approvedAreaSources.map((item) => ({ ref: item.ref }))
    addConflict(state, 'write-area', `${uniqueLabelsOf(refs)} 的批准写区没有交集或范围为空：批准范围内没有可用的安全写区，不能生成新 policy`)
  }
  preferenceWriteAreasChanged = canonicalKeyOf(approvedResult) !== canonicalKeyOf(finalAreas)

  if (state.conflicts.length > 0) return failureOf(state)

  // Preference provenance is frozen only when the preference really changed the policy.
  const preferenceEvidenceApplied = preferenceEvidenceAdded.size > 0
  const preferenceApplied = preferenceRiskRaised || preferenceEvidenceApplied || preferenceWriteAreasChanged
  const sourceRefs = [
    ...hardSources.map((source) => source.ref),
    ...decisionSources.map((source) => source.ref),
    ...activeRules.map((rule) => rule.ref),
    DEFAULT_REF,
    ...(preferenceApplied ? [PREFERENCE_REF] : [])
  ]
  const sources = sortSourceRefs(sourceRefs)
  const frozenRelaxations = sortRelaxations(relaxations)
  const requirements = { checks, rules, evidence }
  const policyId = policyIdDigestOf({
    risk,
    requirements,
    budget,
    writeAreas: finalAreas,
    sources,
    relaxations: frozenRelaxations,
    commands: commandIdentities,
    measurement
  })
  return {
    ok: true,
    policyId,
    risk,
    requirements,
    budget,
    writeAreas: finalAreas,
    commands,
    sources,
    relaxations: frozenRelaxations,
    authorization,
    measurement,
    problems: [],
    conflicts: []
  }
}

/**
 * The one composition every frozen policy id is digested from.
 *
 * Both the resolution that freezes a policy and a re-freeze that only moves the risk go through this
 * one function, so a re-frozen policy id is by construction the id a later resolution of the same
 * inputs computes. A policy that requires no measurement keeps the exact identity it had before the
 * measurement requirement existed: an absent requirement is not a new field carrying null, so no
 * frozen policy id of an old Slice moves. A policy that freezes a measurement rule is a different
 * policy on purpose.
 * @param parts - `{ risk, requirements, budget, writeAreas, sources, relaxations, commands, measurement }`
 *   in the shapes the resolution produces
 * @returns the lowercase hex digest
 */
function policyIdDigestOf({ risk, requirements, budget, writeAreas, sources, relaxations, commands, measurement }) {
  return digestOf({
    version: 2,
    risk,
    requirements,
    budget,
    writeAreas,
    sources,
    relaxations,
    commands,
    ...(measurement === null || measurement === undefined ? {} : { measurement })
  })
}

/**
 * The policy id this resolver computes for one frozen policy body at one risk level.
 *
 * A re-freeze that only changes the risk has to land on exactly the id a later resolution of the same
 * inputs would compute, or the next real check would read a policy change that never happened. The
 * frozen policy is mapped into the shapes the resolution digests - including the frozen measurement
 * rule identity, which is part of the policy id - and digested by the very same composition.
 * @param policy - one frozen policy (`risk`, `requirements`, `budget`, `writeAreas`, `sources`,
 *   `relaxations`, `commands`, `measurement`)
 * @param risk - the risk level the re-frozen policy carries
 * @returns the lowercase hex digest
 */
export function resolvedPolicyIdOf(policy, risk) {
  const requirements = isPlainObject(policy?.requirements) ? policy.requirements : {}
  return policyIdDigestOf({
    risk: textOf(risk),
    requirements: {
      checks: Array.isArray(requirements.checks) ? cloneOf(requirements.checks) : [],
      rules: Array.isArray(requirements.rules) ? cloneOf(requirements.rules) : [],
      evidence: Array.isArray(requirements.evidence) ? cloneOf(requirements.evidence) : []
    },
    // A frozen policy that carries no usable budget is the one a later resolution refuses; `null` is
    // the shape that resolution digests for it.
    budget: isPlainObject(policy?.budget) ? cloneOf(policy.budget) : null,
    writeAreas: policy?.writeAreas === undefined ? null : cloneOf(policy.writeAreas),
    sources: Array.isArray(policy?.sources) ? cloneOf(policy.sources) : [],
    relaxations: Array.isArray(policy?.relaxations) ? cloneOf(policy.relaxations) : [],
    // The resolution digests the command identity only: kind, name and definition, exactly as
    // `commandIdentities` builds it.
    commands: (Array.isArray(policy?.commands) ? policy.commands : []).map((entry) => ({
      kind: entry?.kind,
      name: entry?.name,
      definition: entry?.definition
    })),
    measurement: isPlainObject(policy?.measurement) ? cloneOf(policy.measurement) : null
  })
}

/**
 * Resolve the spending boundary. A first freeze takes `fixRounds` / `dispatches` from the configured
 * defaults and keeps only the supported budget fields; a frozen policy must already carry both complete
 * counts and keeps them exactly, never filling a missing old count from defaults. `arbitrations` is
 * taken only when the frozen policy already has it or trusted sources explicitly set it (tightest cap).
 * @param options - `{ existing, defaultsBudget, trustedSources, state }`
 * @returns the frozen budget object
 */
function resolveBudgetOf({ existing, defaultsBudget, trustedSources, state }) {
  const claims = []
  for (const source of trustedSources) {
    if (source.claims.budget !== null) claims.push({ ref: source.ref, budget: source.claims.budget })
  }
  const caps = []
  for (const claim of claims) {
    if (claim.budget.arbitrations !== undefined) caps.push(claim.budget.arbitrations)
  }
  if (existing.provided) {
    // parseExisting already recorded the conflict for a missing or incomplete frozen budget; never fall
    // back to defaults or fill a missing old count.
    if (existing.budget === null) return null
    const base = { fixRounds: existing.budget.fixRounds, dispatches: existing.budget.dispatches }
    const frozenCap = existing.budget.arbitrations
    for (const claim of claims) {
      for (const key of ['fixRounds', 'dispatches']) {
        if (claim.budget[key] === undefined) continue
        if (claim.budget[key] !== base[key]) {
          addConflict(state, 'budget-conflict', `${sourceLabelOf(claim.ref)} 要把支出边界 ${key} 设为 ${claim.budget[key]}，但既有冻结政策的 ${key} 是 ${base[key]}：既有额度必须保留，不能自动加额或改写`, {
            source: cloneOf(claim.ref),
            item: key
          })
        }
      }
      if (claim.budget.arbitrations !== undefined && frozenCap !== undefined
        && claim.budget.arbitrations !== frozenCap) {
        addConflict(state, 'budget-conflict', `${sourceLabelOf(claim.ref)} 要把裁决上限设为 ${claim.budget.arbitrations}，但既有冻结政策是 ${frozenCap}：既有额度必须保留`, {
          source: cloneOf(claim.ref),
          item: 'arbitrations'
        })
      }
    }
    const budget = { ...base }
    if (frozenCap !== undefined) budget.arbitrations = frozenCap
    else if (caps.length > 0) budget.arbitrations = Math.min(...caps)
    return budget
  }
  const base = {
    fixRounds: defaultsBudget?.fixRounds ?? DEFAULT_BUDGET.fixRounds,
    dispatches: defaultsBudget?.dispatches ?? DEFAULT_BUDGET.dispatches
  }
  for (const claim of claims) {
    for (const key of ['fixRounds', 'dispatches']) {
      if (claim.budget[key] === undefined) continue
      if (claim.budget[key] !== base[key]) {
        addConflict(state, 'budget-conflict', `${sourceLabelOf(claim.ref)} 要把支出边界 ${key} 设为 ${claim.budget[key]}，但现行的 ${key} 额度是 ${base[key]}：fixRounds 和 dispatches 只能沿用配置额度，不能改额`, {
          source: cloneOf(claim.ref),
          item: key
        })
      }
    }
  }
  const budget = { ...base }
  if (caps.length > 0) budget.arbitrations = Math.min(...caps)
  return budget
}

function failureOf(state) {
  const refs = [...state.observed.values(), cloneOf(DEFAULT_REF)]
  return {
    ok: false,
    policyId: null,
    risk: null,
    requirements: null,
    budget: null,
    writeAreas: null,
    commands: [],
    authorization: null,
    sources: sortSourceRefs(refs),
    relaxations: [],
    conflicts: state.conflicts.map((item) => cloneOf(item)),
    problems: [...state.problems]
  }
}
