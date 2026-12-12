// dsh-slice-pipeline: web/desktop settings tab.
//
// Registers one `settings.plugins.tab` page. The page reads the plugin's own
// Host config through `ctx.configForms` and the DSH model catalog through
// `ctx.remote.session.modelCatalog()`, so provider/model choices are the same
// routes the rest of DSH exposes instead of a hardcoded list.
//
// This file is a browser module-loader bundle; it intentionally does not use
// Node APIs.
const PLUGIN_ID = 'dsh-slice-pipeline'
const ROLE_KEYS = ['default', 'designer', 'task', 'reviewer']
// Roles that can be mapped onto a registered subagent tool instance.
const SUBAGENT_TOOL_ROLES = ['designer', 'task', 'reviewer']

const REVIEW_TIER_KEYS = ['high', 'standard', 'light']
const REVIEW_EFFORT_LEVELS = ['low', 'medium', 'high', 'xhigh', 'max']
// Flow modes and the shipped designer depths: kept in sync with `lib/config.js`, which this browser
// bundle cannot import because it reads no Node config.
const WORKFLOW_MODES = ['auto', 'A1', 'A2', 'B', 'C']
const DEFAULT_WORKFLOW = 'auto'
const DESIGNER_EFFORT_MODES = ['A2', 'B', 'C']
const DEFAULT_DESIGNER_EFFORTS = { A2: 'medium', B: 'high', C: 'xhigh' }
const WORKFLOW_MODE_LABELS = {
  auto: 'auto（自动判断：先派一次设计再定 A2 / B / C）',
  A1: 'A1（不派设计，给路径直接实现）',
  A2: 'A2（精简设计：只交 JSON，不收 md）',
  B: 'B（标准设计：JSON + 简短 md，要确认）',
  C: 'C（完整大纲，要确认后逐个 Slice 做）'
}
const WORKFLOW_MODE_HINT = 'init 里传的 workflow 优先，这里只在 init 没传时生效；未指定 workflow 的旧模块沿用原流程。'
const DESIGNER_EFFORT_HINT = 'Designer 派发时使用的 reasoning effort；模型默认 = 不额外传档位。出厂默认 A2 medium / B high / C xhigh，auto 的那一次设计按 B 档。'

const LEGACY_CONTENT_HINT = '检测到旧版内容型配置，已改用默认文件；请改为文件路径。'
const LEGACY_REVIEW_STANDARD_ALIASES = ['review-standard.md', './review-standard.md']
const REVIEW_STANDARD_ALIAS_NOTE = '旧路径，已自动映射到 docs/review/review-standard.md'
const PATH_HINT = '相对插件根目录，或填写绝对路径；内容请直接编辑文件'

const MODULES = [
  { key: 'sliceModule', title: '模块流程', role: null, docs: [] },
  { key: 'review', title: '单独审查', role: 'reviewer', docs: [
    { docKey: 'standard', label: '单独审查指南', defaultPath: 'docs/review/review-standard.md', configPath: ['reviewStandard'] }
  ] },
  { key: 'diagrams', title: '制图', role: 'designer', docs: [
    { docKey: 'standard', label: '规范文件', defaultPath: 'docs/diagrams/standard.md', configPath: ['modules', 'diagrams', 'standardPath'] }
  ] }
]

/**
 * One read-only line naming the tool instance a role's dispatch resolves to.
 * The renderer has no host tool table, so a blank setting can only state the
 * convention the host will look up, never whether that instance exists.
 * @param role - designer, task or reviewer.
 * @param configured - the saved `subagentTools[role]` value.
 */
function describeSubagentTool(role, configured) {
  const explicit = String(configured ?? '').trim()
  if (explicit !== '') return '实际派发：' + explicit + '（设置里指定）'
  return '实际派发：subagent_' + role + '（自动：按 subagent_<角色> 找，找不到就用普通 subagent）'
}

function toSlash(value) {
  return String(value).replaceAll('\\', '/')
}

function cleanPathInput(value) {
  if (typeof value !== 'string') return ''
  let text = value.trim()
  if (text.length >= 2 && (
    (text.startsWith('"') && text.endsWith('"')) ||
    (text.startsWith("'") && text.endsWith("'"))
  )) text = text.slice(1, -1)
  return text.trim()
}

function isContentLike(text) {
  return text.includes('\r') || text.includes('\n') || text.trimStart().startsWith('#') || text.length > 400
}

function pathWriteOps(configPath, text, previousDisplay, stored) {
  const raw = typeof text === 'string' ? text : ''
  const legacyContent = typeof stored === 'string' && isContentLike(stored)
  if (raw === previousDisplay && !(legacyContent && raw === '')) return { ok: true, ops: [] }
  if (raw.includes('\r') || raw.includes('\n')) {
    return { ok: false, error: '路径不能包含换行；规范内容请直接编辑文件。' }
  }
  const cleaned = cleanPathInput(raw)
  if (isContentLike(cleaned)) {
    return { ok: false, error: '路径不能包含换行；规范内容请直接编辑文件。' }
  }
  if (!cleaned) return { ok: true, ops: [{ op: 'unset', path: configPath }] }
  return { ok: true, ops: [{ op: 'set', path: configPath, value: cleaned }] }
}

function describeStoredPath(doc, stored) {
  if (typeof stored !== 'string' || stored === '') return { display: '', note: null }
  if (isContentLike(stored)) return { display: '', note: LEGACY_CONTENT_HINT }
  if (doc?.configPath?.join('.') === 'reviewStandard') {
    const normalized = toSlash(cleanPathInput(stored)).toLowerCase()
    if (LEGACY_REVIEW_STANDARD_ALIASES.some((alias) => toSlash(alias).toLowerCase() === normalized)) {
      return { display: stored, note: REVIEW_STANDARD_ALIAS_NOTE }
    }
  }
  return { display: stored, note: null }
}

function readConfigPath(config, path) {
  return path.reduce((value, key) => value?.[key], config)
}

// One focus key inside a code profile rule; empty means "this rule keeps the inherited focus".
const CODE_PROFILE_FOCUS_PATTERN = /^(?:[a-z][a-z0-9-]*)?$/
// Kept in sync with `DEFAULT_FOCUS_RULES` in `lib/config.js`: this bundle reads no Node config, and
// a config still on the shipped rules has nothing to migrate, so the old-setting hint stays hidden.
const DEFAULT_FOCUS_RULES = [
  '**/*.shader => shader', '**/*.hlsl => shader', '**/*.cginc => shader',
  '**/*.compute => shader', 'Assets/**/Editor/** => editor-tool', 'Editor/** => editor-tool', 'Runtime/** => engine-runtime'
]
// Kept in sync with `DEFAULT_CODE_PROFILES` in `lib/config.js`: the hint below has to tell a user
// who already moved the old rules into `codeProfiles` apart from one who has not migrated yet.
const DEFAULT_CODE_PROFILES = [
  { glob: 'Assets/**/Editor/**', focus: 'editor-tool', standard: '' },
  { glob: 'Editor/**', focus: 'editor-tool', standard: '' },
  { glob: 'Runtime/**', focus: 'engine-runtime', standard: '' },
  ...['shader', 'hlsl', 'cginc', 'compute'].map((ext) => ({ glob: '**/*.' + ext, focus: 'shader', standard: 'shader' })),
  ...['c', 'cc', 'cpp', 'cxx', 'mm', 'h', 'hh', 'hpp', 'hxx', 'inl']
    .map((ext) => ({ glob: '**/*.' + ext, focus: '', standard: 'cpp' })),
  { glob: '**/*.cs', focus: '', standard: 'csharp' }
]
const LEGACY_FOCUS_RULES_HINT = '旧 focusRules 仍在生效，建议迁到 codeProfiles'
const CODE_PROFILES_WINS_HINT = '已以 codeProfiles 为准；旧 focusRules 仍在配置里，可以在配置文件里删掉它'
const CODE_PROFILES_LABEL = '代码规则（glob => 侧重 | 标准，一行一条）'
const CODE_PROFILES_HINT = '路径规则优先于扩展名规则；标准是 cpp / csharp / shader 或文档路径；none 表示这条不套任何标准；侧重和标准都空着的规则会被拒绝。'
/** Placeholder for an empty slot in one rule line, e.g. `**\/*.cs => - | csharp`. */
const CODE_PROFILE_BLANK = '-'
/** Standard token that keeps a path rule from inheriting the extension standard below it. */
const CODE_PROFILE_NONE = 'none'

function splitLines(text) {
  return String(text ?? '').split(/\r?\n/).map((line) => line.trim()).filter(Boolean)
}

/** Split a rule text into lines; the terminal field is one line, so `;` separates there too. */
function splitRuleLines(text) {
  return String(text ?? '').split(/[;\r\n]+/).map((line) => line.trim()).filter(Boolean)
}

/** One rule as one editable line: `glob => focus | standard`, `-` standing for an empty slot. */
function formatCodeProfileLine(rule) {
  const glob = typeof rule?.glob === 'string' ? rule.glob.trim() : ''
  const focus = typeof rule?.focus === 'string' ? rule.focus.trim() : ''
  const standard = typeof rule?.standard === 'string' ? rule.standard.trim() : ''
  const head = glob + ' => ' + (focus === '' ? CODE_PROFILE_BLANK : focus)
  return standard === '' ? head : head + ' | ' + standard
}

/** The whole `codeProfiles` list as editable text, one rule per line. */
function formatCodeProfilesText(rules) {
  return Array.isArray(rules) ? rules.map(formatCodeProfileLine).join('\n') : ''
}

/**
 * Read one `glob => focus | standard` line and keep the reason when the line is refused.
 * A single token after `=>` is the focus, which keeps the old `glob => 侧重名` lines working;
 * `none` alone blocks the standard inheritance of a path rule. A line whose focus and standard
 * both end up empty selects nothing, so it is refused here instead of being saved for the run to skip.
 * @param line - one rule line.
 * @returns `{ ok: true, rule }`, or `{ ok: false, reason: 'empty' | 'syntax' }`.
 */
function readCodeProfileLine(line) {
  const text = String(line ?? '').trim()
  const arrow = text.indexOf('=>')
  if (arrow <= 0) return { ok: false, reason: 'syntax' }
  const glob = text.slice(0, arrow).trim()
  const rest = text.slice(arrow + 2).trim()
  if (glob === '' || /\s/.test(glob) || rest === '') return { ok: false, reason: 'syntax' }
  const parts = rest.split('|').map((part) => part.trim())
  if (parts.length > 2) return { ok: false, reason: 'syntax' }
  const focusToken = parts[0]
  const standardToken = parts.length === 2 ? parts[1] : ''
  const blocked = parts.length === 1 && focusToken === CODE_PROFILE_NONE
  const focus = focusToken === CODE_PROFILE_BLANK || focusToken === CODE_PROFILE_NONE ? '' : focusToken
  const standard = blocked ? CODE_PROFILE_NONE : (standardToken === CODE_PROFILE_BLANK ? '' : standardToken)
  if (!CODE_PROFILE_FOCUS_PATTERN.test(focus)) return { ok: false, reason: 'syntax' }
  if (standard !== '' && /\s/.test(standard)) return { ok: false, reason: 'syntax' }
  if (focus === '' && standard === '') return { ok: false, reason: 'empty' }
  return { ok: true, rule: { glob, focus, standard } }
}

/** One rule line, or null when the line is not a usable rule. */
function parseCodeProfileLine(line) {
  const read = readCodeProfileLine(line)
  return read.ok ? read.rule : null
}

/** Parse the whole text back into `codeProfiles` rules; every line has to be valid. */
function parseCodeProfilesText(text) {
  const rules = []
  for (const [index, line] of splitRuleLines(text).entries()) {
    const read = readCodeProfileLine(line)
    if (!read.ok) {
      return {
        ok: false,
        error: read.reason === 'empty'
          ? '第 ' + (index + 1) + ' 条的侧重和标准都是空的，这条不会生效；阻断扩展名标准请写 none'
          : '第 ' + (index + 1) + ' 条不是"glob => 侧重 | 标准"的写法'
      }
    }
    rules.push(read.rule)
  }
  return { ok: true, value: rules }
}

/** True when the old `focusRules` setting still holds something other than the shipped defaults. */
function hasLegacyFocusRules(rules) {
  if (!Array.isArray(rules) || rules.length === 0) return false
  const stored = rules.map(String)
  if (stored.length !== DEFAULT_FOCUS_RULES.length) return true
  return stored.some((rule, index) => rule !== DEFAULT_FOCUS_RULES[index])
}

/** True when the saved `codeProfiles` differs from the shipped defaults, i.e. the user edited it. */
function hasCustomCodeProfiles(profiles) {
  if (!Array.isArray(profiles)) return false
  if (profiles.length !== DEFAULT_CODE_PROFILES.length) return true
  const text = (value) => (typeof value === 'string' ? value.trim() : '')
  return profiles.some((rule, index) => {
    const shipped = DEFAULT_CODE_PROFILES[index]
    return text(rule?.glob) !== shipped.glob
      || text(rule?.focus) !== shipped.focus
      || text(rule?.standard) !== shipped.standard
  })
}

/**
 * The migration line for the old `focusRules` setting, or '' when there is nothing to migrate.
 * `codeProfiles` wins whenever both settings are customised, so the wording has to say which one
 * is in force instead of always asking for a migration.
 * @param legacyRules - the saved `focusRules` list.
 * @param customProfiles - whether `codeProfiles` was customised.
 * @returns the hint line, or '' when the old setting is still on the shipped rules.
 */
function codeProfilesLegacyHint(legacyRules, customProfiles) {
  if (!hasLegacyFocusRules(legacyRules)) return ''
  const legacy = legacyRules.map(String)
  if (customProfiles) return CODE_PROFILES_WINS_HINT
  return LEGACY_FOCUS_RULES_HINT + '（当前旧规则 ' + legacy.length + ' 条：' + legacy.join('；') + '）'
}

function parseExtensionsText(text) {
  const parts = String(text ?? '').split(/[\s,，、]+/).map((item) => item.trim()).filter(Boolean)
  const values = []
  for (const part of parts) {
    const value = part.startsWith('.') ? part : '.' + part
    if (!/^\.[A-Za-z0-9]+$/.test(value)) return { ok: false, error: '扩展名 ' + part + ' 不合法' }
    values.push(value)
  }
  return { ok: true, value: values }
}

const EXTERNAL_ROLES = ['designer', 'reviewer']
const EXTERNAL_CLI_LABELS = { claude: 'Claude Code', antigravity: 'AntiGravity' }
const CLI_BADGE_LABELS = { claude: 'Claude', antigravity: 'AntiGravity' }
const UNKNOWN_CLI_LABEL = '外部 Agent'
const ANTIGRAVITY_DEFAULT_LABEL = 'AntiGravity 默认模型'
const ANTI_GRAVITY_THOUGHT_LEVELS = ['low', 'medium', 'high', 'xhigh']
const ANTI_GRAVITY_REASONING_WORDS = ['low', 'medium', 'high', 'xhigh', 'max']
const SAVED_MODEL_SENTINEL = '__saved__'
const TIER_UNSET = '__unset__'
const DISCOVERY_PROBLEM_LABELS = {
  'config-missing': '未找到 CLI 配置文件',
  'config-invalid': 'CLI 配置文件损坏',
  'models-unavailable': '读不到模型清单',
  'discovery-failed': '发现失败'
}
const ANTI_GRAVITY_EFFORT_HINT = 'AntiGravity 的推理档位走 ACP thought_level，只接受 low / medium / high / xhigh；max 或未知值会被直接拒绝，不会降档'

/** One of the two CLIs this plugin can run, or an empty string when unknown. */
function normalizeCli(value) {
  return value === 'claude' || value === 'antigravity' ? value : ''
}

/** Short executor name for a progress/history row; missing data reads as unknown. */
function cliBadge(value) {
  const cli = normalizeCli(value)
  return cli === '' ? UNKNOWN_CLI_LABEL : CLI_BADGE_LABELS[cli]
}

/**
 * The CLI an event stream names, or an empty string.
 * Only the run's own `phase` event is evidence: a user-supplied job label is
 * never read here, so renaming a job cannot change which executor it reports.
 */
function extractCliFromEvents(text) {
  for (const raw of String(text ?? '').split('\n')) {
    const line = raw.trim()
    if (!line.startsWith('{')) continue
    let event
    try { event = JSON.parse(line) } catch { continue }
    if (!event || event.v !== 1 || event.t !== 'phase') continue
    const cli = normalizeCli(event.cli)
    if (cli !== '') return cli
    if (event.label === '启动 AntiGravity') return 'antigravity'
    if (event.label === '启动 Claude') return 'claude'
  }
  return ''
}

/**
 * Which CLI one row belongs to, from the first source that actually knows.
 * A live job row can lose the custom `cli` field, so the stream, the reduced
 * timeline and the archive are consulted before falling back to unknown.
 */
function resolveJobCli({ row, timelineCli, observedText, archiveEntry } = {}) {
  const candidates = [
    normalizeCli(row?.cli),
    normalizeCli(timelineCli),
    extractCliFromEvents(observedText),
    normalizeCli(archiveEntry?.cli)
  ]
  for (const value of candidates) if (value !== '') return value
  return ''
}

/** Trailing reasoning-depth word of a model id, same rule as the host mapping. */
function antiGravityModelSuffix(modelId) {
  const text = typeof modelId === 'string' ? modelId : ''
  const index = text.lastIndexOf('-')
  if (index < 1) return { base: text, tier: '' }
  const tier = text.slice(index + 1)
  const base = text.slice(0, index)
  if (base === '' || !ANTI_GRAVITY_REASONING_WORDS.includes(tier)) return { base: text, tier: '' }
  return { base, tier }
}

/**
 * What the saved AntiGravity model plus the global effort setting will actually
 * run as, and how sure that is.
 *
 * The same rules the runner applies are reported here so a setting cannot look
 * harmless in the page and fail at run time: an explicit effort wins over a
 * model suffix (the overridden suffix is named), a suffix is used when the
 * effort is empty, and a depth the ACP surface does not publish is an error
 * rather than a value to be downgraded.
 * @param savedModel - the saved anti-gravity model id.
 * @param effortLevel - the saved global external effort setting.
 * @returns `{ effective, source, supported, overriddenSuffix, note }`.
 */
function describeAntiGravityEffort(savedModel, effortLevel) {
  const model = typeof savedModel === 'string' ? savedModel.trim() : ''
  const effort = typeof effortLevel === 'string' ? effortLevel.trim() : ''
  const split = antiGravityModelSuffix(model)
  if (effort !== '') {
    if (!ANTI_GRAVITY_THOUGHT_LEVELS.includes(effort)) {
      return {
        effective: effort,
        source: 'effort',
        supported: false,
        overriddenSuffix: '',
        note: '全局 effortLevel 为“' + effort + '”，' + ANTI_GRAVITY_EFFORT_HINT + '。'
      }
    }
    const overridden = split.tier !== '' && split.tier !== effort ? split.tier : ''
    return {
      effective: effort,
      source: 'effort',
      supported: true,
      overriddenSuffix: overridden,
      note: '实际推理档位：' + effort + '（来自全局 effortLevel'
        + (overridden === '' ? '' : '，已覆盖模型后缀“' + overridden + '”') + '）'
    }
  }
  if (split.tier !== '') {
    const supported = ANTI_GRAVITY_THOUGHT_LEVELS.includes(split.tier)
    return {
      effective: split.tier,
      source: 'model-suffix',
      supported,
      overriddenSuffix: '',
      note: supported
        ? '实际推理档位：' + split.tier + '（来自模型后缀）'
        : '模型后缀“' + split.tier + '”不是 AntiGravity 支持的档位，' + ANTI_GRAVITY_EFFORT_HINT + '。'
    }
  }
  return {
    effective: '',
    source: 'native',
    supported: true,
    overriddenSuffix: '',
    note: '推理档位：沿用 ACP 原生当前档位（不改写 thought_level）'
  }
}

function externalChannel(discovery, cli) {
  const channel = discovery === null || discovery === undefined ? null : discovery[cli]
  return channel !== null && typeof channel === 'object' ? channel : null
}

/** Installed/unknown marker for one CLI option; a missing install hides nothing. */
function externalCliChoices(discovery) {
  return ['claude', 'antigravity'].map((cli) => {
    const channel = externalChannel(discovery, cli)
    const mark = channel === null ? '' : (channel.installed === true ? '（已安装）' : '（未安装）')
    return { value: cli, label: EXTERNAL_CLI_LABELS[cli] + mark }
  })
}

/** One line describing the discovery state of the CLI a role is set to. */
function describeExternalChannel(discovery, cli) {
  const channel = externalChannel(discovery, cli)
  if (channel === null) return '发现结果不可用：当前保存值原样保留，执行时按原值传递。'
  const problems = Array.isArray(channel.problems) ? channel.problems : []
  const parts = [channel.installed === true ? '已安装' : '未安装']
  for (const code of problems) parts.push(DISCOVERY_PROBLEM_LABELS[code] ?? code)
  const current = channel.current ?? {}
  if (cli === 'claude') {
    if (current.model) parts.push('本机 model=' + current.model)
    if (current.envModel) parts.push('ANTHROPIC_MODEL=' + current.envModel)
    if (current.aliases && current.aliases.opus) parts.push('opus → ' + current.aliases.opus)
  } else if (current.model) {
    parts.push('本机 model=' + current.model)
  }
  return parts.join('；')
}

/** Claude model choices, keeping a saved value that the probe did not list. */
function buildClaudeModelChoices(discovery, saved) {
  const channel = externalChannel(discovery, 'claude')
  const options = Array.isArray(channel?.options) ? channel.options : []
  const choices = options.map((option) => ({ value: option.value, label: option.label }))
  const wanted = typeof saved === 'string' ? saved : ''
  if (wanted !== '' && !choices.some((option) => option.value === wanted)) {
    choices.push({ value: wanted, label: wanted + '（当前保存值，未检测到）' })
  }
  if (choices.length === 0) choices.push({ value: '', label: 'Claude CLI 默认' })
  return choices
}

/** Families and the current family/tier of one saved AntiGravity model id. */
function buildAntiGravityModelState(discovery, saved) {
  const channel = externalChannel(discovery, 'antigravity')
  const families = Array.isArray(channel?.families) ? channel.families : []
  const wanted = typeof saved === 'string' ? saved : ''
  let found = null
  for (const family of families) {
    if (family === null || typeof family !== 'object') continue
    if (family.defaultModelId === wanted && wanted !== '') {
      found = { familyId: family.id, tier: '' }
      break
    }
    const tiers = Array.isArray(family.tiers) ? family.tiers : []
    const tier = tiers.find((item) => item.value === wanted)
    if (tier !== undefined) {
      found = { familyId: family.id, tier: tier.id }
      break
    }
  }
  const detected = wanted === '' ? true : found !== null
  const familyChoices = [{ value: '', label: ANTIGRAVITY_DEFAULT_LABEL }]
  for (const family of families) {
    familyChoices.push({ value: family.id, label: family.label || family.id })
  }
  if (!detected) familyChoices.push({ value: SAVED_MODEL_SENTINEL, label: wanted + '（当前保存值，未检测到）' })
  return {
    families,
    available: families.length > 0,
    detected,
    familyId: detected ? (found === null ? '' : found.familyId) : SAVED_MODEL_SENTINEL,
    tierId: found === null ? '' : found.tier,
    familyChoices,
    notice: detected
      ? ''
      : '保存的模型“' + wanted + '”不在当前模型清单里；原值不会被改写，选择新的模型族和推理档位才会写入。'
  }
}

/** Depth choices of one family; a family without depth only shows itself. */
function familyTierChoices(families, familyId) {
  const family = (Array.isArray(families) ? families : [])
    .find((item) => item !== null && typeof item === 'object' && item.id === familyId)
  if (family === undefined) return { exists: false, choices: [], allowDefault: false }
  const tiers = Array.isArray(family.tiers) ? family.tiers : []
  return {
    exists: true,
    choices: tiers.map((tier) => ({ value: tier.id, label: tier.label || tier.id })),
    allowDefault: typeof family.defaultModelId === 'string' && family.defaultModelId !== ''
  }
}

function antiGravityTierChoices(state, familyId) {
  return familyTierChoices(state.families, familyId)
}

/**
 * What switching to another model family may write: keep the chosen depth when
 * the target family really has it, write the whole model when the target family
 * has no depth, and otherwise write nothing so the saved value stays put.
 * @returns `{ write, tier, message }`; `write` is null when nothing may be saved.
 */
function nextAntiGravitySelection(families, currentTier, nextFamily) {
  if (nextFamily === SAVED_MODEL_SENTINEL) return { write: null, tier: null, message: '' }
  // null means "not chosen yet", '' means the user picked "no depth" on purpose.
  const tier = currentTier === null || currentTier === undefined ? null : String(currentTier)
  const target = familyTierChoices(families, nextFamily)
  if (target.choices.length === 0) {
    const selection = selectAntiGravityModelValue(families, nextFamily, '')
    return {
      write: selection.ok === true ? selection.value : null,
      tier: '',
      message: selection.ok === true ? '' : selection.message
    }
  }
  if (tier === '') {
    // An explicit "no depth" follows the target when that family really has a
    // base model of its own.
    if (target.allowDefault) {
      const selection = selectAntiGravityModelValue(families, nextFamily, '')
      return {
        write: selection.ok === true ? selection.value : null,
        tier: '',
        message: selection.ok === true ? '' : selection.message
      }
    }
    return {
      write: null,
      tier: null,
      message: '“' + nextFamily + '”没有不带档位的模型，请选择一个推理档位；当前保存值没有改动。'
    }
  }
  if (tier !== null && target.choices.some((choice) => choice.value === tier)) {
    const selection = selectAntiGravityModelValue(families, nextFamily, tier)
    return {
      write: selection.ok === true ? selection.value : null,
      tier,
      message: selection.ok === true ? '' : selection.message
    }
  }
  if (tier === null) {
    return { write: null, tier: null, message: '请先为该模型族选择推理档位；当前保存值没有改动。' }
  }
  return {
    write: null,
    tier: null,
    message: '“' + nextFamily + '”没有“' + tier + '”档位，请重新选择档位；当前保存值没有改动。'
  }
}

/**
 * Drop one edit draft. A commit consumes it, so a later blur reads the saved
 * value again instead of replaying what the user once typed.
 */
function consumeModelDraft(drafts, role) {
  if (drafts === null || typeof drafts !== 'object' || !(role in drafts)) return drafts
  const next = { ...drafts }
  delete next[role]
  return next
}

/** The value a hand-edited model field should save, or null when nothing changed. */
function pendingModelWrite(saved, draft) {
  if (typeof draft !== 'string') return null
  const previous = typeof saved === 'string' ? saved : ''
  // Unchanged text is not a reason to rewrite the stored value, not even to
  // strip its surrounding spaces.
  if (draft === previous) return null
  const next = draft.trim()
  return next === previous ? null : next
}

/**
 * Map a family + tier pair onto the exact model id the CLI listed.
 * Uses only the family records the host derived from the CLI output, so a
 * combination the CLI never offered can only fail, never be invented.
 */
function selectAntiGravityModelValue(families, familyId, tierId) {
  const list = Array.isArray(families) ? families : []
  if (familyId === '') return { ok: true, value: '' }
  if (familyId === SAVED_MODEL_SENTINEL) return { ok: false, message: '当前保存的模型不在清单里，请选择模型族与推理档位。' }
  const family = list.find((item) => item !== null && typeof item === 'object' && item.id === familyId)
  if (family === undefined) return { ok: false, message: '模型族“' + familyId + '”不在当前 CLI 模型清单里，请重新选择。' }
  const tiers = Array.isArray(family.tiers) ? family.tiers : []
  const wanted = typeof tierId === 'string' ? tierId : ''
  const defaultModelId = typeof family.defaultModelId === 'string' ? family.defaultModelId : ''
  if (tiers.length === 0) {
    if (wanted !== '') return { ok: false, message: '“' + family.id + '”没有可选的推理档位，请把推理档位留空。' }
    return { ok: true, value: defaultModelId !== '' ? defaultModelId : family.id }
  }
  if (wanted === '') {
    if (defaultModelId !== '') return { ok: true, value: defaultModelId }
    return { ok: false, message: '“' + family.id + '”没有不带推理档位的模型，必须选一个推理档位。' }
  }
  const tier = tiers.find((item) => item.id === wanted)
  if (tier === undefined) {
    return {
      ok: false,
      message: '“' + family.id + '”没有“' + wanted + '”档位；该族可用档位：' + tiers.map((item) => item.id).join('、') + '。'
    }
  }
  return { ok: true, value: tier.value }
}

window.__ModuleLoader__.load({
  id: PLUGIN_ID,
  factory: (require) => {
    const module = { exports: {} }
    const React = require('react')

    function h(tag, props, ...children) {
      return React.createElement(tag, props, ...children)
    }

    function splitRoute(route) {
      const text = typeof route === 'string' ? route : ''
      const index = text.indexOf('/')
      if (index <= 0) return { provider: text, model: '' }
      return { provider: text.slice(0, index), model: text.slice(index + 1) }
    }

    function joinRoute(provider, model) {
      return provider + (model ? '/' + model : '')
    }

    function providerOptions(groups, current) {
      const options = groups.map((group) => h('option', { key: group.id, value: group.id }, group.name || group.id))
      if (current && !groups.some((group) => group.id === current)) {
        options.unshift(h('option', { key: '__current_provider', value: current }, current))
      }
      if (options.length === 0) options.push(h('option', { key: '__empty_provider', value: '' }, '（未检测到 provider）'))
      return options
    }

    function modelOptions(models, current) {
      const options = models.map((model) => h('option', { key: model.id, value: model.id }, model.name || model.id))
      if (current && !models.some((model) => model.id === current)) {
        options.unshift(h('option', { key: '__current_model', value: current }, current))
      }
      if (options.length === 0) options.push(h('option', { key: '__empty_model', value: '' }, '（该 provider 没有可用模型）'))
      return options
    }

    const styles = {
      box: { padding: '16px', display: 'flex', flexDirection: 'column', gap: '12px', maxWidth: '820px', color: 'var(--dsw-alias-label-primary)' },
      title: { margin: 0, fontSize: '16px', fontWeight: 600 },
      intro: { margin: 0, fontSize: '13px', lineHeight: '20px', color: 'var(--dsw-alias-label-tertiary)' },
      muted: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' },
      error: { margin: 0, fontSize: '12px', color: 'var(--dsw-alias-state-error-primary)' },
      card: { border: '1px solid var(--dsw-alias-border-l3)', borderRadius: '8px', padding: '12px', display: 'flex', flexDirection: 'column', gap: '8px' },
      cardTitle: { fontWeight: 600, fontSize: '13px' },
      row: { display: 'flex', flexWrap: 'wrap', gap: '12px', alignItems: 'flex-end' },
      toggle: {
        display: 'flex', alignItems: 'center', gap: '8px',
        width: 'fit-content', minHeight: '22px',
        fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', cursor: 'pointer'
      },
      checkbox: {
        width: '15px', height: '15px', margin: 0, flex: '0 0 auto',
        accentColor: 'var(--dsw-alias-state-business-primary)', cursor: 'pointer'
      },
      label: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      select: { minWidth: '0', width: '100%', maxWidth: '100%', height: '32px', flexShrink: 0, background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l4)', borderRadius: '6px', padding: '0 8px' },
      input: { height: '32px', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l4)', borderRadius: '6px', padding: '0 8px' },
      textarea: { minHeight: '180px', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)', border: '1px solid var(--dsw-alias-border-l4)', borderRadius: '6px', padding: '8px', fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)', whiteSpace: 'pre-wrap' },
      effort: { fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)', paddingBottom: '8px' },
      sectionTitle: { margin: '8px 0 0', fontSize: '14px', fontWeight: 600 },
      field: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)' },
      claudeRoot: {
        display: 'flex', flexDirection: 'column', gap: '10px', padding: '12px',
        height: '100%', minHeight: 0, boxSizing: 'border-box', overflow: 'hidden',
        color: 'var(--dsw-alias-label-primary)'
      },
      claudeHeader: { display: 'flex', justifyContent: 'space-between', alignItems: 'flex-start', gap: '8px', flexShrink: 0 },
      claudeTitle: { margin: 0, fontSize: '13px', lineHeight: '18px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      claudeMeta: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      statusPill: {
        display: 'inline-flex', alignItems: 'center', gap: '4px', flexShrink: 0,
        fontSize: '10px', lineHeight: '14px', padding: '2px 8px', borderRadius: '999px',
        border: '1px solid var(--dsw-alias-border-l3)', background: 'transparent',
        color: 'var(--dsw-alias-label-secondary)'
      },
      statusDot: { width: '5px', height: '5px', borderRadius: '50%', background: 'var(--dsw-alias-label-tertiary)' },
      statusRunning: { background: 'var(--dsw-alias-state-business-primary)', borderColor: 'transparent', color: 'var(--dsw-alias-label-inverse, #fff)' },
      statusRunningDot: { background: 'currentColor' },
      stepRow: { display: 'flex', alignItems: 'flex-start', gap: 0, overflowX: 'auto', padding: '2px 0', flexShrink: 0 },
      step: { display: 'flex', alignItems: 'center', flex: '1 0 auto', minWidth: '50px' },
      stepDot: { width: '16px', height: '16px', borderRadius: '50%', display: 'inline-flex', alignItems: 'center', justifyContent: 'center', fontSize: '9px', border: '1px solid var(--dsw-alias-border-l4)', color: 'var(--dsw-alias-label-tertiary)', flex: '0 0 auto' },
      stepDotDone: { background: 'var(--dsw-alias-state-success-primary, #2f9e44)', borderColor: 'transparent', color: '#fff' },
      stepDotActive: { borderColor: 'var(--dsw-alias-state-business-primary)', color: 'var(--dsw-alias-state-business-primary)', boxShadow: '0 0 0 2px var(--dsw-alias-bg-layer-2)' },
      stepDotFailed: { background: 'var(--dsw-alias-state-error-primary)', borderColor: 'transparent', color: '#fff' },
      stepLabel: { fontSize: '10px', marginLeft: '4px', color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap' },
      stepLabelActive: { color: 'var(--dsw-alias-label-primary)' },
      stepLine: { flex: 1, height: '1px', background: 'var(--dsw-alias-border-l3)', margin: '0 3px' },
      progressTrack: { height: '4px', borderRadius: '999px', background: 'var(--dsw-alias-bg-layer-2)', overflow: 'hidden', flexShrink: 0 },
      progressFill: { height: '100%', borderRadius: '999px', background: 'var(--dsw-alias-state-business-primary)', transition: 'width 240ms ease' },
      progressIndeterminate: { backgroundImage: 'repeating-linear-gradient(45deg, rgba(255,255,255,.22) 0 6px, transparent 6px 12px)' },
      timeline: {
        display: 'flex', flexDirection: 'column', gap: '8px', overflowY: 'auto',
        flex: '1 1 auto', minHeight: 0, paddingRight: '2px'
      },
      timelineRow: { display: 'flex', gap: '8px', alignItems: 'flex-start' },
      timelineIcon: { width: '16px', flex: '0 0 auto', textAlign: 'center', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' },
      timelineBody: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: '2px' },
      mono: { fontSize: '11px', fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)', color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      jobSelect: { height: '28px', fontSize: '12px', borderColor: 'var(--dsw-alias-border-l3)', background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-secondary)', borderRadius: '6px' },
      toolGroup: { display: 'flex', flexDirection: 'column', gap: '2px', flexShrink: 0 },
      toolGroupHead: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, cursor: 'pointer', userSelect: 'none' },
      toolChevron: { width: '10px', flex: '0 0 auto', textAlign: 'center', fontSize: '9px', color: 'var(--dsw-alias-label-tertiary)' },
      toolGroupTitle: { flex: '0 0 auto', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', whiteSpace: 'nowrap' },
      toolGroupNames: { flex: '1 1 auto', minWidth: 0, fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', opacity: '.8', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      toolFail: { flex: '0 0 auto', fontSize: '10px', color: 'var(--dsw-alias-state-error-primary)', whiteSpace: 'nowrap' },
      toolGroupBody: {
        display: 'flex', flexDirection: 'column', gap: '1px', minWidth: 0,
        marginLeft: '5px', paddingLeft: '12px', borderLeft: '1px solid var(--dsw-alias-border-l2)'
      },
      toolRow: { display: 'flex', alignItems: 'center', gap: '6px', minWidth: 0, fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' },
      toolRowFailed: { color: 'var(--dsw-alias-state-error-primary)' },
      toolIcon: { flex: '0 0 auto', width: '10px', textAlign: 'center', fontSize: '9px', color: 'var(--dsw-alias-label-tertiary)', opacity: '.85' },
      toolName: { flex: '0 0 auto', color: 'inherit' },
      toolTarget: { flex: '1 1 auto', minWidth: 0, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap', fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)', color: 'inherit', opacity: '.85' },
      toolDuration: { flex: '0 0 auto', fontSize: '10px', color: 'var(--dsw-alias-label-tertiary)', opacity: '.8' },
      textBlock: { fontSize: '12px', whiteSpace: 'pre-wrap', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' },
      thinking: { borderLeft: '2px solid var(--dsw-alias-border-l3)', paddingLeft: '8px' },
      thinkingSummary: { cursor: 'pointer', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' },
      thinkingText: { fontSize: '12px', whiteSpace: 'pre-wrap', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)', marginTop: '4px' },
      usage: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' },
      raw: { marginTop: '2px', borderTop: '1px solid var(--dsw-alias-border-l2)', paddingTop: '6px', flexShrink: 0, maxHeight: '260px', overflow: 'auto' },
      rawSummary: { fontSize: '11px', cursor: 'pointer', color: 'var(--dsw-alias-label-tertiary)' },
      rawTextDetails: { borderLeft: '2px solid var(--dsw-alias-border-l3)', paddingLeft: '8px' },
      rawTextSummary: { cursor: 'pointer', fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)' },
      rawPre: {
        margin: '6px 0 0', padding: '8px', maxHeight: '220px', overflow: 'auto',
        borderRadius: '6px', background: 'var(--dsw-alias-bg-layer-2)',
        fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)',
        fontSize: '11px', lineHeight: '16px', whiteSpace: 'pre-wrap', wordBreak: 'break-word'
      },
      done: { fontSize: '12px', color: 'var(--dsw-alias-state-success-primary, #2f9e44)' },
      result: {
        display: 'flex', flexDirection: 'column', gap: '10px',
        border: '1px solid var(--dsw-alias-border-l2)', borderRadius: '8px',
        padding: '10px', background: 'var(--dsw-alias-bg-layer-1)'
      },
      resultHeading: { display: 'flex', alignItems: 'center', gap: '8px', flexWrap: 'wrap' },
      resultTitle: { fontSize: '13px', fontWeight: 600 },
      verdict: {
        fontSize: '11px', fontWeight: 600, padding: '2px 8px', borderRadius: '999px',
        background: 'var(--dsw-alias-bg-layer-2)'
      },
      badge: { fontSize: '10px', padding: '1px 6px', borderRadius: '999px', background: 'var(--dsw-alias-bg-layer-2)' },
      section: { display: 'flex', flexDirection: 'column', gap: '6px' },
      sectionTitle: { fontSize: '12px', fontWeight: 600 },
      finding: { borderLeft: '2px solid var(--dsw-alias-border-l3)', paddingLeft: '8px', display: 'flex', flexDirection: 'column', gap: '3px' },
      findingHead: { display: 'flex', gap: '6px', alignItems: 'center', flexWrap: 'wrap' },
      resultText: { fontSize: '12px', lineHeight: '18px', whiteSpace: 'pre-wrap', color: 'var(--dsw-alias-label-secondary)' },
      footer: {
        marginTop: 'auto', paddingTop: '8px', paddingBottom: '8px', flexShrink: 0,
        position: 'sticky', bottom: 0, zIndex: 1,
        background: 'var(--dsw-alias-bg-layer-1, var(--dsw-alias-bg-layer-2, transparent))'
      },
      archiveDelete: { alignSelf: 'flex-start', height: '22px', padding: '0 8px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l3)', background: 'transparent', color: 'var(--dsw-alias-label-tertiary)', fontSize: '11px', cursor: 'pointer', flexShrink: 0 },
      stop: { height: '28px', padding: '0 12px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l4)', background: 'transparent', color: 'var(--dsw-alias-state-error-primary)', cursor: 'pointer' }
    }

    const inject = ['slots', 'remote', 'remote.session', 'configForms']

    const CLAUDE_TAB_ID = 'slice-pipeline:claude'
    const CLAUDE_KIND = 'claude'

    const PHASES = [
      { key: 'starting', label: '启动' },
      { key: 'reading', label: '读取上下文' },
      { key: 'analyzing', label: '分析 / 生成' },
      { key: 'validating', label: '校验' },
      { key: 'done', label: '完成' }
    ]

    function parseResultDetail(value) {
      if (value === undefined || value === null) return undefined
      if (typeof value === 'object') return value
      let text = String(value).trim()
      if (text.startsWith('```')) text = text.replace(/^```(?:json)?\s*/i, '').replace(/\s*```$/, '').trim()
      try { return JSON.parse(text) } catch { return undefined }
    }

    /** Structured-output turns stream their JSON as assistant text; fold that instead of dumping it into the timeline. */
    function isRawTextItem(text) {
      const value = String(text || '').trim()
      const body = value.replace(/^```(?:json)?\s*/i, '')
      if (body.startsWith('{') || body.startsWith('[')) return true
      return value.length > 1200
    }

    function emptyTimeline() {
      return {
        items: [], tools: new Map(), usage: null, done: null, phase: '', cli: '',
        model: '', thoughtLevel: '', lastHeartbeat: null, thinkingDisabled: false
      }
    }

    function reduceTimeline(text) {
      const state = emptyTimeline()
      for (const raw of String(text || '').split('\n')) {
        const line = raw.trim()
        if (!line.startsWith('{')) continue
        let event
        try { event = JSON.parse(line) } catch { continue }
        if (!event || event.v !== 1) continue
        if (event.t === 'phase') {
          state.phase = event.phase || state.phase
          if (event.model) state.model = event.model
          if (event.thoughtLevel) state.thoughtLevel = event.thoughtLevel
          // The run records the CLI it really used; history and progress name
          // the executor from that, not from the user-supplied label.
          const cli = normalizeCli(event.cli)
          if (cli !== '') state.cli = cli
          else if (event.label === '启动 AntiGravity') state.cli = 'antigravity'
          else if (event.label === '启动 Claude') state.cli = 'claude'
          continue
        }
        if (event.t === 'tool') {
          const id = String(event.id || '')
          if (event.status === 'start') {
            const item = {
              kind: 'tool', id, name: event.name || 'tool', target: event.target || '',
              at: event.at || Date.now(), startAt: event.at || Date.now(), status: 'running'
            }
            state.items.push(item)
            state.tools.set(id, item)
          } else {
            const item = state.tools.get(id) || {
              kind: 'tool', id, name: event.name || 'tool', target: event.target || '',
              at: event.at || Date.now(), startAt: event.at || Date.now()
            }
            if (!state.tools.has(id)) { state.items.push(item); state.tools.set(id, item) }
            item.status = event.ok === false ? 'failed' : 'ok'
            item.endAt = event.at || Date.now()
            item.ms = event.ms
            // An end event without a name or target must not erase what the
            // start event (or a refusal) already said about the call.
            if (event.name) item.name = event.name
            if (event.target) item.target = event.target
            if (event.detail) item.detail = event.detail
            if (event.denialCategory) item.denialCategory = event.denialCategory
            if (event.denialMessage) item.denialMessage = event.denialMessage
          }
          continue
        }
        if (event.t === 'thinking') {
          const text = String(event.text || '')
          const last = state.items[state.items.length - 1]
          if (last !== undefined && last.kind === 'thinking') last.text += text
          else state.items.push({ kind: 'thinking', at: event.at || Date.now(), text })
          continue
        }
        if (event.t === 'text') {
          state.items.push({ kind: 'text', at: event.at || Date.now(), text: String(event.text || '') })
          continue
        }
        if (event.t === 'heartbeat') { state.lastHeartbeat = event; continue }
        if (event.t === 'thinking-disabled') { state.thinkingDisabled = true; continue }
        if (event.t === 'stderr') {
          state.items.push({ kind: 'stderr', at: event.at || Date.now(), text: String(event.text || '') })
          continue
        }
        if (event.t === 'usage') { state.usage = event; continue }
        if (event.t === 'done') { state.done = event; if (event.status === 'completed') state.phase = 'done' }
      }
      return state
    }

    function phaseIndex(state, job) {
      if (state.phase === 'done' || state.done?.status === 'completed') return 4
      if (state.usage) return 3
      if (state.items.some((item) => item.kind === 'tool' || item.kind === 'thinking' || item.kind === 'text')) return 2
      if (state.phase === 'starting') return 0
      if (job?.status === 'running') return 0
      return 4
    }

    function formatDuration(ms) {
      const total = Math.max(0, Math.round(Number(ms) || 0))
      const seconds = Math.floor(total / 1000)
      return String(Math.floor(seconds / 60)).padStart(2, '0') + ':' + String(seconds % 60).padStart(2, '0')
    }

    function useJobsSnapshot(jobs) {
      const subscribe = React.useMemo(
        () => (callback) => (jobs === undefined ? () => {} : jobs.state.subscribe(callback)),
        [jobs]
      )
      const read = React.useCallback(
        () => (jobs === undefined ? { rows: {}, observed: {} } : jobs.state.getSnapshot()),
        [jobs]
      )
      return React.useSyncExternalStore(subscribe, read)
    }

    function ClaudeProgressTab({ ctx, scope, visible }) {
      const jobs = ctx.get('jobs')
      const snapshot = useJobsSnapshot(jobs)
      const sessionId = scope?.sessionId
      const rows = (sessionId !== undefined && snapshot.rows) ? (snapshot.rows[sessionId] || []) : []
      const claudeRows = rows
        .filter((job) => job.kind === CLAUDE_KIND)
        .slice()
        .sort((left, right) => (right.startedAt || 0) - (left.startedAt || 0))
      const [picked, setPicked] = React.useState(null)
      const [history, setHistory] = React.useState([])
      const [fileText, setFileText] = React.useState('')
      const [now, setNow] = React.useState(() => Date.now())
      const [stopArmed, setStopArmed] = React.useState(false)
      const [deleteArmed, setDeleteArmed] = React.useState(false)
      const [openGroups, setOpenGroups] = React.useState({})
      const bottomRef = React.useRef(null)

      const matchedArchive = picked === null ? undefined : history.find((entry) => entry.jobId === picked)
      const archived = matchedArchive || (claudeRows.length === 0 ? history[0] : undefined)
      const archivedStart = archived === undefined ? Date.now()
        : (typeof archived.startedAt === 'string' ? Date.parse(archived.startedAt) : archived.startedAt) || Date.now()
      const pickedLive = claudeRows.find((candidate) => String(candidate.id) === picked)
      const selectedId = pickedLive !== undefined
        ? String(pickedLive.id)
        : (archived !== undefined ? String(archived.jobId) : (claudeRows[0] !== undefined ? String(claudeRows[0].id) : undefined))
      const observed = selectedId === undefined || !snapshot.observed ? undefined : snapshot.observed[selectedId]
      const streamText = (observed?.text !== undefined && observed.text !== '') ? observed.text : fileText
      const timeline = React.useMemo(() => reduceTimeline(streamText), [streamText])
      // Archived rows have no live job object: take the clock and the final
      // status from the event stream instead of pretending every historical
      // run took 00:00 and completed.
      let archivedLastAt = 0
      for (const item of timeline.items) if ((item.at || 0) > archivedLastAt) archivedLastAt = item.at || 0
      if ((timeline.done?.at || 0) > archivedLastAt) archivedLastAt = timeline.done.at
      const archivedFresh = archived !== undefined && timeline.done == null
        && archivedLastAt > 0 && (Date.now() - archivedLastAt) < 60_000
      const archivedStatus = archived === undefined ? undefined
        : (timeline.done?.status || archived.status || (archivedFresh ? 'running' : 'unknown'))
      const archivedFinished = Number(archived?.finishedAt) || archivedLastAt || archivedStart
      const job = pickedLive || (archived !== undefined ? {
        id: archived.jobId, label: archived.label, role: archived.role, cli: archived.cli, status: archivedStatus,
        startedAt: archivedStart,
        ...(archivedFresh ? {} : { finishedAt: archivedFinished }),
        progress: '', output: { total: 0 }
      } : claudeRows[0])
      const liveJob = job !== undefined && claudeRows.some((candidate) => String(candidate.id) === String(job.id))
      const historyById = React.useMemo(() => {
        const index = new Map()
        for (const entry of history) if (entry && entry.jobId !== undefined) index.set(String(entry.jobId), entry)
        return index
      }, [history])
      // The live rows lose the plugin's custom `cli` field, so the executor is
      // resolved from whatever actually knows it: the row, the reduced timeline,
      // the raw stream and finally the archived record.
      const selectedCli = resolveJobCli({
        row: pickedLive ?? (liveJob ? job : undefined),
        timelineCli: timeline.cli,
        observedText: streamText,
        archiveEntry: archived ?? (selectedId === undefined ? undefined : historyById.get(String(selectedId)))
      })
      const liveIdKey = claudeRows.map((candidate) => String(candidate.id)).join(',')

      React.useEffect(() => {
        if (jobs === undefined || sessionId === undefined) return
        return jobs.watchRows(sessionId)
      }, [jobs, sessionId])

      React.useEffect(() => {
        if (typeof fetch !== 'function' || sessionId === undefined) return
        let cancelled = false
        const load = async () => {
          try {
            const response = await fetch('/plugins/dsh-slice-pipeline/claude-events-list?sessionId='
              + encodeURIComponent(String(sessionId)), { cache: 'no-store' })
            if (!response.ok) return
            const payload = await response.json()
            if (!cancelled && Array.isArray(payload.jobs)) setHistory(payload.jobs)
          } catch { /* route unavailable */ }
        }
        load()
        // A new live row means a new archive on disk: loading again as soon as
        // the live id set changes keeps the switch list from waiting a poll.
        const timer = setInterval(load, 5000)
        return () => { cancelled = true; clearInterval(timer) }
      }, [sessionId, liveIdKey])

      React.useEffect(() => { setHistory([]) }, [sessionId])

      React.useEffect(() => { setPicked(null) }, [sessionId])

      React.useEffect(() => {
        // Archived jobs belong to the disk, not to this process's jobs
        // registry: following them always fails and would retry forever.
        if (!liveJob) return
        if (jobs === undefined || sessionId === undefined || job === undefined) return
        // Observe whenever mounted. BetterSidebar keeps parked tabs mounted,
        // and an extra observation is cheap; relying on `visible` here made the
        // panel miss its whole stream on hosts that omit/underspecify it.
        let release
        const connect = () => {
          try { release = jobs.observe(sessionId, job.id) } catch { release = undefined }
        }
        connect()
        // Some clients can lose the first observation while the tab is being
        // created. If we still have no text, reattach instead of showing an
        // empty panel forever.
        const retry = setInterval(() => {
          const view = jobs.state.getSnapshot().observed[String(job.id)]
          if (view !== undefined && typeof view.text === 'string' && view.text !== '') {
            clearInterval(retry)
            return
          }
          try { if (typeof release === 'function') release() } catch { /* ignore */ }
          connect()
        }, 2500)
        return () => {
          clearInterval(retry)
          try { if (typeof release === 'function') release() } catch { /* ignore */ }
        }
      }, [jobs, sessionId, job && job.id, liveJob])

      React.useEffect(() => {
        if (job === undefined || sessionId === undefined || typeof fetch !== 'function') return
        let cancelled = false
        setFileText('')
        const load = async () => {
          try {
            const response = await fetch('/plugins/dsh-slice-pipeline/claude-events?jobId='
              + encodeURIComponent(String(job.id))
              + '&sessionId=' + encodeURIComponent(String(sessionId)), { cache: 'no-store' })
            if (!response.ok) return
            const text = await response.text()
            if (!cancelled) setFileText(text)
          } catch { /* route unavailable or job file not created */ }
        }
        load()
        const timer = setInterval(load, 2000)
        return () => { cancelled = true; clearInterval(timer) }
      }, [job && job.id, sessionId])

      React.useEffect(() => {
        if (job === undefined || job.status !== 'running') return
        const timer = setInterval(() => setNow(Date.now()), 1000)
        return () => clearInterval(timer)
      }, [job && job.status])

      React.useEffect(() => {
        if (bottomRef.current && typeof bottomRef.current.scrollIntoView === 'function') {
          bottomRef.current.scrollIntoView({ block: 'end' })
        }
      }, [streamText])

      if (jobs === undefined) {

      return h('div', { style: styles.claudeRoot }, h('p', { style: styles.muted }, '当前 profile 没有 jobs 服务，无法显示外部 Agent 进度。'))
      }
      if (job === undefined) {
        const rawClaude = rows.find((candidate) => candidate.kind !== CLAUDE_KIND
          && typeof candidate.label === 'string' && /claude/i.test(candidate.label))

      return h('div', { style: styles.claudeRoot },
          h('h3', { style: styles.claudeTitle }, '外部 Agent'),
          rawClaude
            ? h('p', { style: styles.error }, '检测到 shell 后台任务「' + rawClaude.label
              + '」，它不是 external_agent_run 创建的 claude job；请停止它，并用 external_agent_run 重跑，侧边栏才会显示阶段条/时间线。')
            : h('p', { style: styles.muted }, '本会话暂无外部 agent 历史。Designer/Reviewer 启用外部 CLI 后，Claude Code 和 AntiGravity 的运行记录都会按会话保存在这里，重新打开这个 tab 也能回看。')
        )
      }

      const activeIndex = phaseIndex(timeline, job)
      const elapsed = (job.status === 'running' ? now : (job.finishedAt || now)) - job.startedAt
      const progress = Math.round((Math.min(activeIndex, 4) / 4) * 100)
      const stop = async () => {
        if (!stopArmed) { setStopArmed(true); return }
        setStopArmed(false)
        try { await jobs.kill(sessionId, job.id) } catch { /* controller state converges */ }
      }

      const deleteArchive = async () => {
        if (archived === undefined || sessionId === undefined) return
        if (!deleteArmed) { setDeleteArmed(true); return }
        setDeleteArmed(false)
        try {
          const response = await fetch('/plugins/dsh-slice-pipeline/claude-events?jobId='
            + encodeURIComponent(String(archived.jobId))
            + '&sessionId=' + encodeURIComponent(String(sessionId)), { method: 'DELETE' })
          if (response.ok) {
            setHistory((current) => current.filter((entry) => entry.jobId !== archived.jobId))
            setPicked(null)
          }
        } catch { /* route unavailable */ }
      }
      const stepper = PHASES.map((phase, index) => {
        const done = index < activeIndex || (index === 4 && timeline.done?.status === 'completed')
        const active = index === activeIndex && job.status === 'running'
        return h('div', { key: phase.key, style: styles.step },
          h('span', {
            style: {
              ...styles.stepDot,
              ...(done ? styles.stepDotDone : {}),
              ...(active ? styles.stepDotActive : {}),
              ...(timeline.done?.status === 'failed' && index === 4 ? styles.stepDotFailed : {})
            }
          }, done ? '✓' : String(index + 1)),
          h('span', { style: { ...styles.stepLabel, ...(active ? styles.stepLabelActive : {}) } }, phase.label),
          index < PHASES.length - 1 ? h('span', { style: styles.stepLine }) : null
        )
      })

      // Group consecutive tool calls into one folded line, so long runs do not
      // bury the thinking / result content. Failures stay visible by default.
      const timelineRows = []
      let group = null
      timeline.items.forEach((item, index) => {
        if (item.kind === 'tool') {
          if (group === null) {
            group = { kind: 'tools', key: 'tools-' + index, entries: [] }
            timelineRows.push(group)
          }
          group.entries.push({ item, index })
          return
        }
        group = null
        timelineRows.push({ kind: 'single', key: item.kind + '-' + index, item, index })
      })
      const lastToolGroup = timelineRows.filter((row) => row.kind === 'tools').at(-1)
      const isGroupOpen = (toolRows) => {
        const failures = toolRows.entries.filter(({ item }) => item.status === 'failed').length
        if (openGroups[toolRows.key] !== undefined) return openGroups[toolRows.key]
        return failures > 0 || (job.status === 'running' && toolRows === lastToolGroup)
      }
      const toolLine = ({ item, index }) => {
        const failed = item.status === 'failed'
        const elapsedMs = item.endAt !== undefined ? (item.endAt || 0) - (item.startAt || 0) : undefined
        const duration = elapsedMs !== undefined
          ? (elapsedMs >= 1000 ? formatDuration(elapsedMs) : '')
          : (item.status === 'running' ? '…' : '')
        // A refusal that carries its own explanation shows it: the difference
        // between a refused read-only command and a refused write is the whole
        // point of keeping the reason on the row.
        const refusal = failed ? (item.denialMessage || item.detail || '') : ''
        return h('div', { key: 'tool-' + item.id + '-' + index, style: { ...styles.toolRow, ...(failed ? styles.toolRowFailed : {}) } },
          h('span', { style: styles.toolIcon }, failed ? '!' : (item.status === 'ok' ? '✓' : '·')),
          h('span', { style: styles.toolName }, item.name),
          item.target ? h('span', { title: item.target, style: styles.toolTarget }, item.target) : null,
          refusal !== '' ? h('span', { title: refusal, style: styles.toolDuration }, refusal) : null,
          h('span', { style: styles.toolDuration }, duration)
        )
      }
      const renderToolGroup = (toolRows) => {
        const failures = toolRows.entries.filter(({ item }) => item.status === 'failed').length
        const counts = new Map()
        for (const { item } of toolRows.entries) counts.set(item.name, (counts.get(item.name) || 0) + 1)
        const names = [...counts.entries()]
          .sort((left, right) => right[1] - left[1] || String(left[0]).localeCompare(String(right[0])))
        const summary = names.slice(0, 4).map(([toolName, count]) => toolName + ' ×' + count).join(' · ')
          + (names.length > 4 ? ' 等 ' + names.length + ' 种' : '')
        const open = isGroupOpen(toolRows)
        const toggle = () => setOpenGroups((current) => ({ ...current, [toolRows.key]: !open }))
        return h('div', { key: toolRows.key, style: styles.toolGroup },
          h('div', {
            style: styles.toolGroupHead,
            role: 'button',
            tabIndex: 0,
            'aria-expanded': open ? 'true' : 'false',
            title: open ? '收起工具调用' : '展开工具调用',
            onClick: toggle,
            onKeyDown: (event) => {
              if (event.key !== 'Enter' && event.key !== ' ') return
              event.preventDefault()
              toggle()
            }
          },
            h('span', { style: styles.toolChevron }, open ? '▾' : '▸'),
            h('span', { style: styles.toolGroupTitle }, toolRows.entries.length + ' 次工具调用'),
            names.length > 0 ? h('span', { style: styles.toolGroupNames }, summary) : null,
            failures > 0 ? h('span', { style: styles.toolFail }, failures + ' 失败') : null
          ),
          open ? h('div', { style: styles.toolGroupBody }, ...toolRows.entries.map(toolLine)) : null
        )
      }

      const rendered = timelineRows.map((row) => {
        if (row.kind === 'tools') return renderToolGroup(row)
        const item = row.item
        const index = row.index
        if (item.kind === 'thinking') {
          return h('details', { key: 'think-' + index, style: styles.thinking },
            h('summary', { style: styles.thinkingSummary }, '💭 思考'),
            h('div', { style: styles.thinkingText }, item.text)
          )
        }
        if (item.kind === 'stderr') {
          return h('div', { key: 'stderr-' + index, style: styles.timelineRow },
            h('span', { style: styles.timelineIcon }, '!'),
            h('div', { style: styles.error }, item.text))
        }
        const text = String(item.text || '')
        if (isRawTextItem(text)) {
          return h('details', { key: 'text-' + index, style: styles.rawTextDetails },
            h('summary', { style: styles.rawTextSummary },
              '原始输出（' + text.length + ' 字符，点击展开/收起）'),
            h('pre', { style: styles.rawPre }, text)
          )
        }
        return h('div', { key: 'text-' + index, style: styles.timelineRow },
          h('span', { style: styles.timelineIcon }, '✎'),
          h('div', { style: styles.timelineBody }, h('div', { style: styles.textBlock }, text))
        )
      })

      const rawBlock = streamText !== ''
        ? h('details', { style: styles.raw },
            h('summary', { style: styles.rawSummary },
              '原始事件流 / 输出（' + streamText.length + ' 字符）'),
            h('pre', { style: styles.rawPre }, streamText.slice(-120000))
          )
        : null
      const structured = timeline.done?.structured
      const parsedResult = structured !== undefined && structured !== null
        ? (typeof structured === 'string' ? parseResultDetail(structured) : structured)
        : parseResultDetail(timeline.done?.detail)
      const firstText = (...values) => {
        for (const value of values) {
          if (value === undefined || value === null) continue
          const text = String(value).trim()
          if (text !== '') return text
        }
        return ''
      }
      const renderFinding = (finding, index) => {
        const source = firstText(finding.source)
        const category = firstText(finding.category, finding.area, finding.layer)
        const locator = firstText(
          finding.locator,
          finding.designRef,
          (() => {
            const file = firstText(finding.file, finding.path)
            if (file === '') return ''
            const line = firstText(finding.line, finding.lineNumber)
            return line === '' || file.endsWith(':' + line) ? file : file + ':' + line
          })()
        )
        const message = firstText(finding.message, finding.issue, finding.summary, finding.description, finding.detail, finding.title, finding.text)
        const fix = firstText(finding.fix, finding.suggestion, finding.suggestedFix, finding.recommendation, finding.action)
        return h('div', { key: 'finding-' + index, style: styles.finding },
          h('div', { style: styles.findingHead },
            h('span', { style: styles.badge }, firstText(finding.severity, finding.level, 'finding')),
            category !== '' ? h('span', { style: styles.badge }, category) : null,
            source !== '' ? h('span', { style: styles.muted }, source) : null,
            locator !== '' ? h('span', { style: styles.mono }, locator) : null
          ),
          message !== '' ? h('div', { style: styles.resultText }, message) : null,
          fix !== '' ? h('div', { style: styles.muted }, '建议：' + fix) : null,
          finding.evidence ? h('details', { style: styles.raw },
            h('summary', { style: styles.rawSummary }, '证据'),
            h('pre', { style: styles.rawPre }, String(finding.evidence))) : null
        )
      }
      const renderResult = (result) => {
        if (result && typeof result === 'object' && result.verdict !== undefined) {
          const findings = Array.isArray(result.findings) ? result.findings : []
          const blind = Array.isArray(result.blindFindings) ? result.blindFindings : []
          const unverified = Array.isArray(result.unverified)
            ? result.unverified
            : (typeof result.unverifiable === 'string' && result.unverifiable.trim() !== '' ? [result.unverifiable] : [])
          return h('div', { style: styles.result },
            h('div', { style: styles.resultHeading },
              h('span', { style: styles.resultTitle }, 'Review result'),
              h('span', { style: styles.verdict }, String(result.verdict)),
              h('span', { style: styles.muted }, findings.length + ' findings')
            ),
            result.summary ? h('div', { style: styles.resultText }, String(result.summary)) : null,
            findings.length > 0 ? h('div', { style: styles.section },
              h('div', { style: styles.sectionTitle }, 'Findings'),
              ...findings.map(renderFinding)) : null,
            blind.length > 0 ? h('div', { style: styles.section },
              h('div', { style: styles.sectionTitle }, 'Blind findings'),
              ...blind.map(renderFinding)) : null,
            unverified.length > 0 ? h('div', { style: styles.section },
              h('div', { style: styles.sectionTitle }, 'Unverified'),
              ...unverified.map((item, index) => h('div', { key: 'unverified-' + index, style: styles.resultText }, String(item)))) : null
          )
        }
        if (result && typeof result === 'object' && Array.isArray(result.slices)) {
          const decisions = Array.isArray(result.decisions) ? result.decisions : []
          const questions = Array.isArray(result.openQuestions) ? result.openQuestions : []
          return h('div', { style: styles.result },
            h('div', { style: styles.resultHeading },
              h('span', { style: styles.resultTitle }, 'Design result'),
              h('span', { style: styles.muted }, result.slices.length + ' slices')
            ),
            result.summary ? h('div', { style: styles.resultText }, String(result.summary)) : null,
            result.interfaceContract ? h('details', { style: styles.raw },
              h('summary', { style: styles.rawSummary }, 'Interface contract'),
              h('pre', { style: styles.rawPre }, String(result.interfaceContract))) : null,
            result.slices.length > 0 ? h('div', { style: styles.section },
              h('div', { style: styles.sectionTitle }, 'Slices'),
              ...result.slices.map((slice, index) => h('div', { key: 'slice-' + index, style: styles.finding },
                h('div', { style: styles.findingHead },
                  h('span', { style: styles.badge }, String(slice.id || '#' + (index + 1))),
                  h('span', { style: styles.resultTitle }, String(slice.title || ''))
                ),
                slice.scope ? h('div', { style: styles.resultText }, String(slice.scope)) : null,
                slice.acceptance ? h('div', { style: styles.muted }, 'Acceptance: ' + String(slice.acceptance)) : null
              ))) : null,
            decisions.length > 0 ? h('div', { style: styles.section },
              h('div', { style: styles.sectionTitle }, 'Decisions'),
              ...decisions.map((decision, index) => h('div', { key: 'decision-' + index, style: styles.resultText },
                String(decision.topic || '') + '：' + String(decision.decision || '')))) : null,
            questions.length > 0 ? h('div', { style: styles.section },
              h('div', { style: styles.sectionTitle }, 'Open questions'),
              ...questions.map((question, index) => h('div', { key: 'question-' + index, style: styles.resultText }, String(question)))) : null
          )
        }
        // 外部调用方可能传自己的 output schema（例如直接调 external_agent_run，
        // 或项目有自己的设计文档格式）。这类结果不是插件的 Review/Design schema，
        // 但也不该把整段 JSON 原样糊在面板上：按通用字段渲染成可读卡片。
        if (result && typeof result === 'object' && !Array.isArray(result)) {
          const summary = firstText(result.summary, result.overview, result.description, result.abstract)
          const body = firstText(result.designMarkdown, result.markdown, result.plan, result.details, result.content)
          const decisions = Array.isArray(result.decisions) ? result.decisions : []
          const openQuestions = Array.isArray(result.openQuestions) ? result.openQuestions : []
          const risks = Array.isArray(result.risks) ? result.risks : []
          const consumed = new Set([
            'summary', 'overview', 'description', 'abstract',
            'designMarkdown', 'markdown', 'plan', 'details', 'content',
            'decisions', 'openQuestions', 'risks'
          ])
          const extras = Object.entries(result)
            .filter(([key, value]) => !consumed.has(key) && value !== undefined && value !== null && value !== '')
          if (summary !== '' || body !== '' || decisions.length > 0 || openQuestions.length > 0 || risks.length > 0) {
            const isDesign = body !== '' || job.role === 'designer'
            const genericTitle = (isDesign ? 'Design result' : (job.role === 'reviewer' ? 'Review result' : 'Result'))
              + '（通用格式）'
            const describeItem = (item) => {
              if (typeof item === 'string') return item
              if (!item || typeof item !== 'object') return String(item)
              const primary = firstText(item.topic, item.question, item.risk, item.title, item.issue, item.summary)
              const secondary = firstText(item.decision, item.answer, item.detail, item.description, item.mitigation)
              if (primary !== '' && secondary !== '') return primary + '：' + secondary
              if (primary !== '') return primary
              return JSON.stringify(item)
            }
            const listSection = (titleText, items) => h('div', { style: styles.section },
              h('div', { style: styles.sectionTitle }, titleText),
              ...items.map((item, index) => h('div', { key: titleText + '-' + index, style: styles.resultText },
                describeItem(item))))
            return h('div', { style: styles.result },
              h('div', { style: styles.resultHeading },
                h('span', { style: styles.resultTitle }, genericTitle),
                h('span', { style: styles.muted }, '非插件 schema，按通用格式展示')
              ),
              summary !== '' ? h('div', { style: styles.resultText }, summary) : null,
              body !== '' ? h('details', { style: styles.raw },
                h('summary', { style: styles.rawSummary }, '正文（' + body.length + ' 字符）'),
                h('pre', { style: styles.rawPre }, body)) : null,
              decisions.length > 0 ? listSection('Decisions', decisions) : null,
              openQuestions.length > 0 ? listSection('Open questions', openQuestions) : null,
              risks.length > 0 ? listSection('Risks', risks) : null,
              extras.length > 0 ? h('div', { style: styles.section },
                h('div', { style: styles.sectionTitle }, '其他字段'),
                ...extras.map(([key, value]) => h('div', { key: 'extra-' + key, style: styles.resultText },
                  key + '：' + (typeof value === 'string' ? value : JSON.stringify(value))))) : null
            )
          }
        }
        return h('div', { style: styles.result },
          h('div', { style: styles.resultTitle }, 'Result'),
          h('pre', { style: styles.rawPre }, JSON.stringify(result, null, 2))
        )
      }
      const resultBlock = parsedResult !== undefined
        ? renderResult(parsedResult)
        : (timeline.done?.detail
          ? h('div', { style: styles.result },
              h('div', { style: styles.resultTitle }, 'Result'),
              h('div', { style: styles.resultText }, '结果不是可解析的 JSON；原始内容已折叠。'),
              h('details', { style: styles.raw },
                h('summary', { style: styles.rawSummary }, '原始结果'),
                h('pre', { style: styles.rawPre }, String(timeline.done.detail))
              )
            )
          : null)
      const usage = timeline.usage
      const historyChoices = history.filter((entry) => !claudeRows.some((row) => String(row.id) === entry.jobId))
      const thinkingTokens = usage?.output_tokens_details?.thinking_tokens
      const usageLine = usage
        ? [usage.turns != null ? usage.turns + ' turns' : null,
           usage.inputTokens != null ? usage.inputTokens + ' in' : null,
           usage.outputTokens != null ? usage.outputTokens + ' out' : null,
           thinkingTokens != null ? thinkingTokens + ' thinking' : null,
           usage.costUsd != null ? '$' + Number(usage.costUsd).toFixed(3) : null]
          .filter(Boolean).join(' · ')
        : ''


      return h('div', { style: styles.claudeRoot },
        h('div', { style: styles.claudeHeader },
          h('div', { style: { minWidth: 0, display: 'flex', flexDirection: 'column', gap: '1px' } },
            h('div', { style: styles.claudeTitle }, cliBadge(selectedCli) + ' · ' + (job.label || '外部任务')),
            h('div', { style: styles.claudeMeta },
              [timeline.model || job.progress || '', timeline.thoughtLevel || '', cliBadge(selectedCli), formatDuration(elapsed)]
                .filter(Boolean).join(' · '))
          ),
          h('span', { style: { ...styles.statusPill, ...(job.status === 'running' ? styles.statusRunning : {}) } },
            h('span', { style: { ...styles.statusDot, ...(job.status === 'running' ? styles.statusRunningDot : {}) } }),
            job.status === 'unknown' ? '未记录' : job.status)
        ),
        claudeRows.length + historyChoices.length > 1 ? h('select', {
          style: { ...styles.select, ...styles.jobSelect },
          value: picked || String(job.id),
          onChange: (event) => setPicked(event.target.value)
        }, [
          ...claudeRows.map((candidate) => h('option', { key: String(candidate.id), value: String(candidate.id) },
            cliBadge(resolveJobCli({
              row: candidate,
              timelineCli: String(candidate.id) === String(job.id) ? timeline.cli : '',
              observedText: snapshot.observed?.[String(candidate.id)]?.text,
              archiveEntry: historyById.get(String(candidate.id))
            })) + ' · ' + String(candidate.label || candidate.id) + ' · ' + candidate.status)),
          ...historyChoices.map((candidate) => h('option', { key: 'history-' + candidate.jobId, value: candidate.jobId },
            cliBadge(candidate.cli) + ' · ' + String(candidate.label || candidate.jobId) + ' · archived'))
        ])
          : null,
        archived !== undefined && !liveJob
          ? h('button', { style: styles.archiveDelete, onClick: deleteArchive }, deleteArmed ? '确认删除历史' : '删除历史')
          : null,
        h('div', { style: styles.stepRow }, ...stepper),
        h('div', { style: styles.progressTrack },
          h('div', { style: { ...styles.progressFill, width: progress + '%', ...(job.status === 'running' && activeIndex === 2 ? styles.progressIndeterminate : {}) } })
        ),
        h('div', { style: styles.timeline }, rendered.length > 0 ? rendered : h('p', {
          style: job.status === 'failed' ? styles.error : styles.muted
        }, job.status === 'failed'
          ? '任务失败：' + String(job.detail || job.progress || 'unknown error')
          : (timeline.lastHeartbeat
            ? '等待模型响应… 已 ' + Math.round((timeline.lastHeartbeat.elapsedMs || 0) / 1000) + 's'
            : ((streamText === '') && job.output && job.output.total > 0
              ? '已产生 ' + job.output.total + ' 字节输出，但观察流尚未连接；请关闭并重新打开此 tab。'
              : '启动 ' + cliBadge(selectedCli) + '…'))), resultBlock, rawBlock),
        h('div', { ref: bottomRef }),
        usageLine ? h('div', { style: styles.usage }, usageLine) : null,
        timeline.items.length > 0 && job.status === 'running' && !timeline.items.some((item) => item.kind === 'thinking')
          ? h('div', { style: styles.muted }, timeline.thinkingDisabled
            ? '当前 native 配置 MAX_THINKING_TOKENS=0，thinking 已被关闭；这是 workaround 的预期行为。'
            : (thinkingTokens != null && thinkingTokens > 0
              ? '模型返回了 ' + thinkingTokens + ' 个 thinking tokens，但上游没有提供可展示的思考文本（通常只有签名）。'
              : '尚未收到 thinking 事件：当前 CLI 路由/模型可能未返回思考块。'))
          : null,
        h('div', { style: styles.footer },
          job.status === 'running'
            ? h('button', { style: styles.stop, onClick: stop }, stopArmed ? '确认停止' : 'Stop')
            : null
        )
      )
    }

    function registerClaudePanel(ctx, form) {
      ctx.inject(['betterSidebar', 'jobs'], (child) => {
        const sidebar = child.betterSidebar
        const jobs = child.jobs
        child.effect(() => sidebar.registerTab({
          id: CLAUDE_TAB_ID,
          title: () => '外部 Agent',
          description: '外部 Designer / Reviewer 的执行进度（Claude / AntiGravity）',
          icon: () => h('span', { style: { fontWeight: 700 } }, 'C'),
          single: true,
          component: ClaudeProgressTab
        }), 'dsh-slice-pipeline: claude tab')

        child.effect(() => {
          const opened = new Set()
          let watchedSession
          let releaseRows
          const releaseWatchers = () => { if (releaseRows) releaseRows(); releaseRows = undefined }
          const tick = () => {
            const sessionId = sidebar.getSnapshot().sessionId
            if (sessionId === undefined) { releaseWatchers(); watchedSession = undefined; return }
            if (sessionId !== watchedSession) {
              releaseWatchers()
              watchedSession = sessionId
              releaseRows = jobs.watchRows(sessionId)
            }
            const config = form.getSnapshot().value || {}
            if (config.externalAgents?.autoOpen === false) return
            const rows = jobs.state.getSnapshot().rows[sessionId] || []
            const running = rows.find((job) => job.kind === CLAUDE_KIND && job.status === 'running'
              && !opened.has(String(job.id)))
            if (running === undefined) return
            opened.add(String(running.id))
            try { sidebar.openTab({ type: CLAUDE_TAB_ID }, { sessionId }) } catch { /* tab surface may be closing */ }
          }
          const unsubscribeJobs = jobs.state.subscribe(tick)
          const unsubscribeSidebar = sidebar.subscribeState(tick)
          const unsubscribeForm = typeof form.subscribe === 'function' ? form.subscribe(tick) : () => {}
          tick()
          return () => {
            unsubscribeJobs()
            unsubscribeSidebar()
            unsubscribeForm()
            releaseWatchers()
          }
        }, 'dsh-slice-pipeline: claude auto-open')
      })
    }

    function apply(ctx) {
      const form = ctx.configForms.get(PLUGIN_ID)
      if (typeof ctx.inject === 'function') registerClaudePanel(ctx, form)

      function SlicePipelineSettings() {
        const snapshot = React.useSyncExternalStore(
          React.useCallback((listener) => form.subscribe(listener), []),
          React.useCallback(() => form.getSnapshot(), [])
        )
        const [catalog, setCatalog] = React.useState(null)
        const [catalogLoading, setCatalogLoading] = React.useState(true)
        const [catalogError, setCatalogError] = React.useState(null)
        const [discovery, setDiscovery] = React.useState(null)
        const [discoveryFailed, setDiscoveryFailed] = React.useState(false)
        // A family the user picked but has not saved yet has to stay visible:
        // its depth list must be selectable before anything is written.
        const [draftFamilies, setDraftFamilies] = React.useState({})
        const [draftTiers, setDraftTiers] = React.useState({})
        const [modelDrafts, setModelDrafts] = React.useState({})
        const [draftConvergenceMinutes, setDraftConvergenceMinutes] = React.useState('20')
        const [draftMaxTurns, setDraftMaxTurns] = React.useState('120')
        const [draftTimeoutMinutes, setDraftTimeoutMinutes] = React.useState('30')
        const [draftFirstTimeoutMinutes, setDraftFirstTimeoutMinutes] = React.useState('10')
        const [saveError, setSaveError] = React.useState(null)

        const loadCatalog = React.useCallback(async () => {
          setCatalogLoading(true)
          setCatalogError(null)
          try {
            const result = await ctx.remote.session.modelCatalog()
            if (!result || result.ok !== true) {
              throw new Error(result?.error?.message || 'modelCatalog failed')
            }
            setCatalog(result.value)
          } catch (error) {
            setCatalogError(error instanceof Error ? error.message : String(error))
          } finally {
            setCatalogLoading(false)
          }
        }, [])

        React.useEffect(() => {
          loadCatalog()
          const offAdapters = ctx.remote.$on('llm/adapters-updated', loadCatalog)
          const offReset = ctx.on('connection/reset', loadCatalog)
          return () => {
            offAdapters()
            offReset()
          }
        }, [loadCatalog])

        const value = snapshot.value || {}
        const roles = value.roles || {}
        const convergenceReminderMinutes = value.convergenceReminderMinutes ?? 20

        // One request for both CLIs; the route projects the payload again, so
        // nothing but installed/options/current/problems/families can arrive.
        React.useEffect(() => {
          let alive = true
          if (typeof fetch !== 'function') return undefined
          fetch('/plugins/' + PLUGIN_ID + '/external-cli-discovery', { cache: 'no-store' })
            .then((response) => response.ok ? response.json() : Promise.reject(new Error('HTTP ' + response.status)))
            .then((payload) => {
              if (!alive) return
              setDiscovery(payload)
              setDiscoveryFailed(false)
            })
            .catch(() => {
              if (!alive) return
              // A failed probe keeps every saved string as it is.
              setDiscoveryFailed(true)
            })
          return () => { alive = false }
        }, [])

        React.useEffect(() => {
          setDraftConvergenceMinutes(String(convergenceReminderMinutes))
          setDraftMaxTurns(String(value.externalAgents?.maxTurns ?? 120))
          setDraftTimeoutMinutes(String(value.externalAgents?.timeoutMinutes ?? 30))
          setDraftFirstTimeoutMinutes(String(value.externalAgents?.firstResponseTimeoutMinutes ?? 10))
          // A new snapshot means the stored values changed: every half-typed
          // edit is consumed so a later blur cannot write an older value back.
          setModelDrafts({})
        }, [snapshot.revision])

        const write = React.useCallback(async (ops) => {
          try {
            const accepted = await form.mutate(ops)
            setSaveError(accepted ? null : '保存被拒绝；请检查配置或权限。')
          } catch (error) {
            setSaveError(error instanceof Error ? error.message : String(error))
          }
        }, [])

        const writeRole = (role, route) => write([{ op: 'set', path: ['roles', role], value: route }])
        const writeEffort = (role, effort) => write([{ op: 'set', path: ['reasoningEfforts', role], value: effort }])
        const writeInteger = (path, label, text, min, max, fallback) => {
          if (String(text ?? '').trim() === '') {
            setSaveError(label + ' 不能为空；要恢复默认值请填 ' + fallback + '。')
            return
          }
          const number = Number(text)
          if (!Number.isInteger(number) || number < min || (max !== undefined && number > max)) {
            setSaveError(label + ' 必须是 ' + min + (max === undefined ? ' 以上的' : '–' + max + ' 的') + '整数。')
            return
          }
          write([{ op: 'set', path, value: number }])
        }
        const writeConvergenceReminderMinutes = (text) => {
          const number = Number(text)
          if (!Number.isInteger(number) || number < 0 || number > 60) {
            setSaveError('convergenceReminderMinutes 必须是 0–60 的整数。')
            return
          }
          write([{ op: 'set', path: ['convergenceReminderMinutes'], value: number }])
        }
        const writeModuleEnabled = (key, enabled) => write([{ op: 'set', path: ['modules', key, 'enabled'], value: enabled }])
        const writeModuleRole = (key, role) => write([{ op: 'set', path: ['modules', key, 'role'], value: role }])

        const externalAgents = value.externalAgents || {}
        const writeExternal = (path, valueToWrite) => write([{ op: 'set', path: ['externalAgents', ...path], value: valueToWrite }])
        // The discovered payload is null until the route answers and stays null
        // after a failure; every control below then shows the saved string as is.
        const discovered = discoveryFailed ? null : discovery
        const cliChoices = externalCliChoices(discovered)
        const modelRowsFor = (role, external) => {
          const savedModel = typeof external.model === 'string' ? external.model : ''
          const cli = external.cli === 'antigravity' ? 'antigravity' : 'claude'
          // A hand-edited model is a draft: nothing is written until the text
          // really differs from what is saved, and only blur commits it.
          const draftModel = typeof modelDrafts[role] === 'string' ? modelDrafts[role] : savedModel
          const setDraftModel = (text) => setModelDrafts({ ...modelDrafts, [role]: text })
          const commitDraftModel = () => {
            const next = pendingModelWrite(savedModel, modelDrafts[role])
            setModelDrafts(consumeModelDraft(modelDrafts, role))
            if (next === null) return
            writeExternal([role, 'model'], next)
          }
          const modelInput = (placeholder) => h('input', {
            style: styles.input,
            value: draftModel,
            placeholder,
            'data-field': 'externalAgents.' + role + '.model',
            onChange: (event) => setDraftModel(event.target.value),
            onBlur: commitDraftModel
          })
          if (cli === 'claude') {
            const channel = externalChannel(discovered, 'claude')
            const failed = discovered === null || channel === null
              || (Array.isArray(channel.problems) && channel.problems.includes('discovery-failed'))
            if (failed) {
              return [h('label', { key: 'model', style: styles.label }, 'Model', modelInput('例如 opus / sonnet / claude-opus-5-5'))]
            }
            const choices = buildClaudeModelChoices(discovered, savedModel)
            return [h('label', { key: 'model', style: styles.label }, 'Model',
              h('select', {
                style: styles.select,
                value: savedModel,
                'data-field': 'externalAgents.' + role + '.model',
                onChange: (event) => writeExternal([role, 'model'], event.target.value)
              }, choices.map((option) => h('option', { key: option.value, value: option.value }, option.label)))
            )]
          }
          const state = buildAntiGravityModelState(discovered, savedModel)
          const effort = describeAntiGravityEffort(savedModel, externalAgents.effortLevel)
          const effortRow = h('div', {
            key: 'effort-note',
            style: effort.supported ? styles.muted : styles.error,
            title: ANTI_GRAVITY_EFFORT_HINT,
            'data-effort-source': effort.source
          }, effort.note)
          if (!state.available) {
            return [
              h('label', { key: 'model', style: styles.label }, 'Model', modelInput('例如 gemini-4-neon-high')),
              effortRow,
              h('div', { key: 'model-note', style: styles.muted },
                '未检测到 AntiGravity 模型清单：保存值原样保留；执行时把保存值拆分为 ACP 基础模型与 thought_level，'
                  + '全局 effortLevel 非空时显式覆盖模型后缀。')
            ]
          }
          const draftFamily = typeof draftFamilies[role] === 'string' ? draftFamilies[role] : null
          const familyId = draftFamily === null ? state.familyId : draftFamily
          const draftTier = draftFamily === null ? undefined : draftTiers[role]
          const tierId = draftFamily === null ? state.tierId : (draftTier === undefined ? null : draftTier)
          const tierState = antiGravityTierChoices(state, familyId)
          const showTier = tierState.choices.length > 0
          const writeSelection = (nextFamily, nextTier) => {
            const selection = selectAntiGravityModelValue(state.families, nextFamily, nextTier)
            if (selection.ok !== true) {
              setSaveError(selection.message)
              return false
            }
            setSaveError(null)
            writeExternal([role, 'model'], selection.value)
            return true
          }
          const changeFamily = (nextFamily) => {
            if (nextFamily === SAVED_MODEL_SENTINEL) return
            const decision = nextAntiGravitySelection(state.families, tierId, nextFamily)
            setDraftFamilies({ ...draftFamilies, [role]: nextFamily })
            setDraftTiers({ ...draftTiers, [role]: decision.tier })
            if (decision.write === null) {
              if (decision.message !== '') setSaveError(decision.message)
              return
            }
            setSaveError(null)
            writeExternal([role, 'model'], decision.write)
          }
          const rows = [
            h('div', { key: 'model', style: styles.row },
              h('label', { style: styles.label }, 'Model',
                h('select', {
                  style: styles.select,
                  value: familyId,
                  'data-field': 'externalAgents.' + role + '.modelFamily',
                  onChange: (event) => changeFamily(event.target.value)
                }, state.familyChoices.map((option) => h('option', { key: option.value, value: option.value }, option.label)))
              ),
              showTier
                ? h('label', { style: styles.label }, '推理档位',
                  h('select', {
                    style: styles.select,
                    value: tierId === null ? TIER_UNSET : tierId,
                    disabled: familyId === '' || familyId === SAVED_MODEL_SENTINEL,
                    'data-field': 'externalAgents.' + role + '.modelTier',
                    onChange: (event) => {
                      const nextTier = event.target.value
                      setDraftTiers({ ...draftTiers, [role]: nextTier })
                      writeSelection(familyId, nextTier)
                    }
                  }, [
                    ...(tierId === null
                      ? [h('option', { key: 'unset', value: TIER_UNSET, disabled: true }, '请选择档位')]
                      : []),
                    ...(tierState.allowDefault
                      ? [h('option', { key: 'none', value: '' }, '不带档位')]
                      : []),
                    ...tierState.choices.map((tier) => h('option', { key: tier.value, value: tier.value }, tier.label))
                  ])
                )
                : null
            ),
            effortRow,
            h('div', { key: 'model-note', style: styles.muted },
              (state.notice !== ''
                ? state.notice + '；'
                : '保存值：' + (savedModel === '' ? ANTIGRAVITY_DEFAULT_LABEL : savedModel) + '；')
              + '执行时把保存值拆分为 ACP 基础模型与 thought_level，全局 effortLevel 非空时显式覆盖模型后缀。')
          ]
          return rows
        }
        const externalRows = EXTERNAL_ROLES.map((role) => {
          const external = externalAgents[role] || {}
          const cli = external.cli === 'antigravity' ? 'antigravity' : 'claude'
          return h('div', { key: 'external-' + role, style: styles.card, 'data-external-role': role },
            h('div', { style: styles.cardTitle }, role + ' · 外部 ' + EXTERNAL_CLI_LABELS[cli]),
            h('label', { style: styles.toggle },
              h('input', {
                style: styles.checkbox,
                type: 'checkbox',
                checked: external.enabled === true,
                'data-field': 'externalAgents.' + role + '.enabled',
                onChange: (event) => writeExternal([role, 'enabled'], event.target.checked)
              }),
              h('span', null, 'UseOutSideAgent')
            ),
            h('label', { style: styles.label }, 'CLI',
              h('select', {
                style: styles.select,
                value: cli,
                'data-field': 'externalAgents.' + role + '.cli',
                onChange: (event) => writeExternal([role, 'cli'], event.target.value)
              }, cliChoices.map((option) => h('option', { key: option.value, value: option.value }, option.label)))
            ),
            ...modelRowsFor(role, external),
            h('div', { key: 'status', style: styles.muted }, describeExternalChannel(discovered, cli))
          )
        })

        if (snapshot.status === 'unavailable') return h('div', { style: styles.box }, '当前客户端不可写 Slice Pipeline 配置。')
        if (snapshot.status === 'loading' || snapshot.value === undefined) return h('div', { style: styles.box }, '正在读取 Slice Pipeline 配置…')

        const groups = (catalog?.groups || []).filter((group) => Array.isArray(group.models) && group.models.length > 0)
        const roleRows = ROLE_KEYS.map((role) => {
          const route = roles[role] || ''
          let selected = splitRoute(route)
          let group = groups.find((candidate) => candidate.id === selected.provider)
          let models = group?.models || []
          if (!group && groups.length > 0 && !selected.provider) {
            group = groups[0]
            models = group.models || []
            selected = { provider: group.id, model: models[0]?.id || '' }
          }
          if (group && !selected.model) selected.model = group.models?.[0]?.id || ''
          const modelInfo = models.find((model) => model.id === selected.model)
          const defaultEffort = modelInfo?.reasoning?.defaultEffort || '—'
          const effortIds = Array.isArray(modelInfo?.reasoning?.efforts)
            ? modelInfo.reasoning.efforts.map((item) => item && item.id).filter(Boolean)
            : []
          const effortValue = (value.reasoningEfforts || {})[role] || ''
          // Read-only: the host resolves the instance by convention, so the card
          // only names what a dispatch will use and offers no field to fill in.
          const toolNote = SUBAGENT_TOOL_ROLES.includes(role)
            ? h('div', {
                key: 'subagentTools.' + role,
                style: styles.muted,
                'data-note': 'subagentTools.' + role
              }, describeSubagentTool(role, value.subagentTools?.[role]))
            : null
          return h('div', { key: role, style: styles.card },
            h('div', { style: styles.cardTitle }, role),
            toolNote,
            h('div', { style: styles.row },
              h('label', { style: styles.label }, 'Provider',
                h('select', {
                  style: styles.select,
                  value: selected.provider,
                  onChange: (event) => {
                    const nextProvider = event.target.value
                    const nextGroup = groups.find((candidate) => candidate.id === nextProvider)
                    const nextModel = nextGroup?.models?.[0]?.id || ''
                    writeRole(role, joinRoute(nextProvider, nextModel))
                  }
                }, providerOptions(groups, selected.provider))
              ),
              h('label', { style: styles.label }, 'Model',
                h('select', {
                  style: styles.select,
                  value: selected.model,
                  onChange: (event) => writeRole(role, joinRoute(selected.provider, event.target.value))
                }, modelOptions(models, selected.model))
              ),
              h('label', { style: styles.label }, 'Reasoning',
                h('select', {
                  style: styles.select,
                  value: effortValue,
                  'data-field': 'reasoningEfforts.' + role,
                  onChange: (event) => writeEffort(role, event.target.value)
                }, [
                  h('option', { key: 'default', value: '' }, '模型默认（' + defaultEffort + '）'),
                  ...effortIds.map((id) => h('option', { key: id, value: id }, id))
                ])
              )
            )
          )
        })

        const moduleRows = MODULES.map((def) => {
          const state = value.modules?.[def.key] || {}
          const enabled = state.enabled ?? true
          const role = def.role === null ? null : state.role ?? def.role
          const children = [
            h('div', { key: 'title', style: styles.cardTitle }, def.title),
            h('label', { key: 'enabled', style: styles.toggle },
              h('input', {
                style: styles.checkbox,
                type: 'checkbox',
                checked: enabled,
                'data-field': 'modules.' + def.key + '.enabled',
                onChange: (event) => writeModuleEnabled(def.key, event.target.checked)
              }),
              h('span', null, '启用')
            )
          ]
          if (def.role !== null) {
            children.push(h('label', { key: 'role', style: styles.field }, '派发角色',
              h('select', {
                style: styles.select,
                value: role,
                'data-field': 'modules.' + def.key + '.role',
                onChange: (event) => writeModuleRole(def.key, event.target.value)
              }, ROLE_KEYS.map((roleKey) => h('option', { key: roleKey, value: roleKey }, roleKey + '（' + (roles[roleKey] || '') + '）')))
            ))
          }
          for (const doc of def.docs) {
            const fieldId = doc.configPath.join('.')
            const stored = readConfigPath(value, doc.configPath)
            const { display, note } = describeStoredPath(doc, stored)
            children.push(h('label', { key: fieldId, style: styles.field }, doc.label,
              h('input', {
                style: styles.input,
                defaultValue: display,
                key: fieldId + ':' + snapshot.revision,
                placeholder: doc.defaultPath,
                'data-field': fieldId,
                onBlur: (event) => {
                  const result = pathWriteOps(doc.configPath, event.target.value, display, stored)
                  if (!result.ok) setSaveError(result.error)
                  else if (result.ops.length > 0) write(result.ops)
                }
              }),
              h('div', { style: styles.muted }, PATH_HINT),
              note ? h('div', { style: styles.muted }, note) : null
            ))
          }
          return h('div', { key: def.key, 'data-module': def.key, style: styles.card }, ...children)
        })

        const reviewTiers = value.reviewTiers || {}
        const budget = value.budget || {}
        const aiOutRoot = typeof value.aiOutRoot === 'string' ? value.aiOutRoot : ''
        const focusDir = typeof value.focusDir === 'string' ? value.focusDir : ''
        const codeProfilesText = formatCodeProfilesText(value.codeProfiles)
        // The old setting is only read now; it stays visible as a hint and is never cleared here.
        const legacyFocusHint = codeProfilesLegacyHint(value.focusRules, hasCustomCodeProfiles(value.codeProfiles))
        const extensionsText = Array.isArray(value.p4CodeExtensions) ? value.p4CodeExtensions.join(' ') : ''
        const plainWordsText = Array.isArray(value.plainWords) ? value.plainWords.join('\n') : ''
        const writePathValue = (path, text, previous) => {
          if (text === previous) return
          const cleaned = cleanPathInput(text)
          write([cleaned === '' ? { op: 'unset', path } : { op: 'set', path, value: cleaned }])
        }
        const routeChoices = groups.flatMap((group) => (group.models || []).map((model) => ({
          value: group.id + '/' + model.id,
          label: (group.name || group.id) + ' / ' + (model.name || model.id)
        })))
        const tierRow = (tierKey) => {
          const tier = reviewTiers[tierKey] || {}
          const route = typeof tier.route === 'string' ? tier.route : ''
          const effort = typeof tier.effort === 'string' ? tier.effort : ''
          const choices = routeChoices.slice()
          if (route !== '' && !choices.some((option) => option.value === route)) {
            choices.unshift({ value: route, label: route + '（当前配置，未检测到）' })
          }
          return h('div', { key: 'tier-' + tierKey, style: styles.row, 'data-review-tier': tierKey },
            h('label', { style: styles.label }, tierKey + ' · 审查模型',
              h('select', {
                style: styles.select,
                value: route,
                'data-field': 'reviewTiers.' + tierKey + '.route',
                onChange: (event) => write([{ op: 'set', path: ['reviewTiers', tierKey, 'route'], value: event.target.value }])
              }, [
                h('option', { key: 'reviewer', value: '' }, '跟 reviewer 角色'),
                ...choices.map((option) => h('option', { key: option.value, value: option.value }, option.label))
              ])
            ),
            h('label', { style: styles.label }, '推理档位',
              h('select', {
                style: styles.select,
                value: effort,
                'data-field': 'reviewTiers.' + tierKey + '.effort',
                onChange: (event) => write([{ op: 'set', path: ['reviewTiers', tierKey, 'effort'], value: event.target.value }])
              }, [
                h('option', { key: 'reviewer', value: '' }, '跟 reviewer 角色'),
                ...REVIEW_EFFORT_LEVELS.map((level) => h('option', { key: level, value: level }, level))
              ])
            )
          )
        }
        const storedWorkflow = typeof value.defaultWorkflow === 'string' ? value.defaultWorkflow : ''
        const workflowMode = WORKFLOW_MODES.includes(storedWorkflow) ? storedWorkflow : DEFAULT_WORKFLOW
        const workflowChoices = WORKFLOW_MODES.map((mode) => ({ value: mode, label: WORKFLOW_MODE_LABELS[mode] }))
        if (storedWorkflow !== '' && !WORKFLOW_MODES.includes(storedWorkflow)) {
          workflowChoices.push({ value: storedWorkflow, label: storedWorkflow + '（当前保存值，未被接受）' })
        }
        const designerEffortRow = (mode) => {
          const saved = typeof value.designerEfforts?.[mode] === 'string'
            ? value.designerEfforts[mode]
            : DEFAULT_DESIGNER_EFFORTS[mode]
          const choices = [
            { value: '', label: '模型默认' },
            ...REVIEW_EFFORT_LEVELS.map((level) => ({ value: level, label: level }))
          ]
          // A hand-edited value outside the common list stays visible instead of being rewritten.
          if (saved !== '' && !REVIEW_EFFORT_LEVELS.includes(saved)) {
            choices.push({ value: saved, label: saved + '（当前保存值）' })
          }
          return h('label', { key: 'designerEfforts.' + mode, style: styles.field }, mode + ' 模式设计推理档位',
            h('select', {
              style: styles.select,
              value: saved,
              'data-field': 'designerEfforts.' + mode,
              onChange: (event) => write([{ op: 'set', path: ['designerEfforts', mode], value: event.target.value }])
            }, choices.map((option) => h('option', { key: option.value, value: option.value }, option.label))),
            h('span', { key: 'designerEfforts.' + mode + '.hint', style: styles.muted }, DESIGNER_EFFORT_HINT)
          )
        }
        const workflowControls = [
          h('label', { key: 'defaultWorkflow', style: styles.field }, '新模块默认流程模式',
            h('select', {
              style: styles.select,
              value: workflowMode,
              'data-field': 'defaultWorkflow',
              onChange: (event) => write([{ op: 'set', path: ['defaultWorkflow'], value: event.target.value }])
            }, workflowChoices.map((option) => h('option', { key: option.value, value: option.value }, option.label))),
            h('span', { key: 'defaultWorkflow.hint', style: styles.muted }, WORKFLOW_MODE_HINT)
          ),
          ...DESIGNER_EFFORT_MODES.map(designerEffortRow)
        ]
        const moduleFlowControls = [
          h('h3', { key: 'module-flow-title', style: styles.sectionTitle }, '模块流程（slice_module）'),
          ...workflowControls,
          h('label', { key: 'aiOutRoot', style: styles.field }, '备用模块根目录（可选，默认放项目内 <仓库>/AIOut/<模块名>，可用 ~/ 开头）',
            h('input', {
              style: styles.input,
              defaultValue: aiOutRoot,
              key: 'aiOutRoot:' + snapshot.revision,
              placeholder: '留空即可；非仓库或跨仓模块可填 ~/Documents/AIOut/modules',
              'data-field': 'aiOutRoot',
              onBlur: (event) => writePathValue(['aiOutRoot'], event.target.value, aiOutRoot)
            }),
            h('span', { key: 'aiOutRoot.note', style: styles.muted },
              '留空即可：模块默认放在自己项目里的 <仓库顶层>/AIOut/<模块名>；只有模块不在任何仓库里、或要跨仓共用时才填这里。')
          ),
          h('label', { key: 'budget.fixRounds', style: styles.field }, '每个 Slice 最多修几轮（0–10）',
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0,
              max: 10,
              defaultValue: String(budget.fixRounds ?? 2),
              key: 'budget.fixRounds:' + snapshot.revision,
              'data-field': 'budget.fixRounds',
              onBlur: (event) => writeInteger(['budget', 'fixRounds'], '每个 Slice 最多修几轮', event.target.value, 0, 10, 2)
            })
          ),
          h('label', { key: 'budget.dispatches', style: styles.field }, '每个 Slice 最多派发几次（1–100）',
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 100,
              defaultValue: String(budget.dispatches ?? 10),
              key: 'budget.dispatches:' + snapshot.revision,
              'data-field': 'budget.dispatches',
              onBlur: (event) => writeInteger(['budget', 'dispatches'], '每个 Slice 最多派发几次', event.target.value, 1, 100, 10)
            })
          ),
          h('label', { key: 'snapshotWarnMB', style: styles.field }, '快照库超过多少 MB 提醒（0 = 不提醒）',
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0,
              defaultValue: String(value.snapshotWarnMB ?? 500),
              key: 'snapshotWarnMB:' + snapshot.revision,
              'data-field': 'snapshotWarnMB',
              onBlur: (event) => writeInteger(['snapshotWarnMB'], '快照库提醒阈值', event.target.value, 0, undefined, 500)
            })
          ),
          ...REVIEW_TIER_KEYS.map(tierRow),
          h('label', { key: 'focusDir', style: styles.field }, '自定义侧重目录（空 = 只用插件自带的）',
            h('input', {
              style: styles.input,
              defaultValue: focusDir,
              key: 'focusDir:' + snapshot.revision,
              'data-field': 'focusDir',
              onBlur: (event) => writePathValue(['focusDir'], event.target.value, focusDir)
            })
          ),
          h('label', { key: 'codeProfiles', style: styles.field }, CODE_PROFILES_LABEL,
            h('textarea', {
              style: styles.textarea,
              defaultValue: codeProfilesText,
              key: 'codeProfiles:' + snapshot.revision,
              'data-field': 'codeProfiles',
              onBlur: (event) => {
                if (event.target.value === codeProfilesText) return
                const parsed = parseCodeProfilesText(event.target.value)
                if (!parsed.ok) {
                  setSaveError(parsed.error)
                  return
                }
                write(parsed.value.length === 0
                  ? [{ op: 'unset', path: ['codeProfiles'] }]
                  : [{ op: 'set', path: ['codeProfiles'], value: parsed.value }])
              }
            }),
            h('span', { key: 'codeProfiles.hint', style: styles.muted }, CODE_PROFILES_HINT),
            legacyFocusHint === ''
              ? null
              : h('span', { key: 'codeProfiles.legacy', style: styles.muted }, legacyFocusHint)
          ),
          h('label', { key: 'p4CodeExtensions', style: styles.field }, 'P4 代码文件扩展名（空格分隔）',
            h('input', {
              style: styles.input,
              defaultValue: extensionsText,
              key: 'p4CodeExtensions:' + snapshot.revision,
              'data-field': 'p4CodeExtensions',
              onBlur: (event) => {
                const parsed = parseExtensionsText(event.target.value)
                if (!parsed.ok) {
                  setSaveError(parsed.error)
                  return
                }
                write(parsed.value.length === 0
                  ? [{ op: 'unset', path: ['p4CodeExtensions'] }]
                  : [{ op: 'set', path: ['p4CodeExtensions'], value: parsed.value }])
              }
            })
          ),
          h('label', { key: 'plainWords', style: styles.field }, '用语检查词表（一行一个）',
            h('textarea', {
              style: styles.textarea,
              defaultValue: plainWordsText,
              key: 'plainWords:' + snapshot.revision,
              'data-field': 'plainWords',
              onBlur: (event) => {
                const items = splitLines(event.target.value)
                write(items.length === 0
                  ? [{ op: 'unset', path: ['plainWords'] }]
                  : [{ op: 'set', path: ['plainWords'], value: items }])
              }
            })
          )
        ]
        return h('div', { style: styles.box },
          h('h2', { style: styles.title }, 'Slice Pipeline 配置'),
          h('p', { style: styles.intro }, '为 default / designer / task / reviewer 选择 DSH 已配置的 provider 与 model；推理档位留空时用模型默认。designer / task / reviewer 的模型：派发用的工具实例支持按次选模型、且这条路由在当前会话的白名单里时，这里选的 provider / model 和档位照原样传给它；否则以该实例的 agentOptions 为准，回落普通 subagent 时继承父会话模型。要换实例再在插件配置里写 subagentTools。审查按侧重分档，每档的模型和推理档位在下面"模块流程"里设。'),
          catalogLoading ? h('p', { style: styles.muted }, '正在读取 DSH 模型目录…') : null,
          catalogError ? h('p', { style: styles.error }, catalogError) : null,
          ...roleRows,
          h('label', { style: styles.field }, '非 External 收敛提醒（0–60 分钟，0 = 关闭）',
            h('input', {
              style: styles.input,
              type: 'number',
              min: 0,
              max: 60,
              value: draftConvergenceMinutes,
              'data-field': 'convergenceReminderMinutes',
              onChange: (event) => setDraftConvergenceMinutes(event.target.value),
              onBlur: (event) => writeConvergenceReminderMinutes(event.target.value)
            })
          ),
          h('p', { style: styles.muted }, '内置子智能体派出后到点主动提醒 Lead 用 send_message 问进展或重派，收件自动取消，外部 CLI 不安排；0 关闭；宿主没有 schedule 服务或安排失败时退回动作返回里的 ⏰ 横幅。'),
          ...moduleFlowControls,
          h('h3', { style: styles.sectionTitle }, '外部 Agent（Designer / Reviewer）'),
          h('label', { style: styles.toggle },
            h('input', {
              style: styles.checkbox,
              type: 'checkbox',
              checked: externalAgents.autoOpen !== false,
              onChange: (event) => writeExternal(['autoOpen'], event.target.checked)
            }),
            h('span', null, '自动打开进度面板')
          ),
          h('label', { style: styles.toggle },
            h('input', {
              style: styles.checkbox,
              type: 'checkbox',
              checked: externalAgents.showThinking !== false,
              onChange: (event) => writeExternal(['showThinking'], event.target.checked)
            }),
            h('span', null, '显示 thinking')
          ),
          h('label', { style: styles.field }, '最大回合数（设计复杂任务建议 120+）',
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              value: draftMaxTurns,
              onChange: (event) => setDraftMaxTurns(event.target.value),
              onBlur: (event) => {
                const number = Number(event.target.value)
                if (Number.isInteger(number) && number > 0) {
                  writeExternal(['maxTurns'], number)
                } else {
                  setDraftMaxTurns(String(externalAgents.maxTurns ?? 120))
                }
              }
            })
          ),
          h('label', { style: styles.field }, '外部会话整体超时（分钟，默认 30）',
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 1440,
              'data-field': 'externalAgents.timeoutMinutes',
              value: draftTimeoutMinutes,
              onChange: (event) => setDraftTimeoutMinutes(event.target.value),
              onBlur: (event) => {
                const minutes = Number(event.target.value)
                if (Number.isInteger(minutes) && minutes >= 1 && minutes <= 1440) {
                  writeExternal(['timeoutMinutes'], minutes)
                  setDraftTimeoutMinutes(String(minutes))
                } else {
                  setDraftTimeoutMinutes(String(externalAgents.timeoutMinutes ?? 30))
                }
              }
            })
          ),
          h('label', { style: styles.field }, '首个响应超时（分钟，默认 10）',
            h('input', {
              style: styles.input,
              type: 'number',
              min: 1,
              max: 240,
              'data-field': 'externalAgents.firstResponseTimeoutMinutes',
              value: draftFirstTimeoutMinutes,
              onChange: (event) => setDraftFirstTimeoutMinutes(event.target.value),
              onBlur: (event) => {
                const minutes = Number(event.target.value)
                if (Number.isInteger(minutes) && minutes >= 1 && minutes <= 240) {
                  writeExternal(['firstResponseTimeoutMinutes'], minutes)
                  setDraftFirstTimeoutMinutes(String(minutes))
                } else {
                  setDraftFirstTimeoutMinutes(String(externalAgents.firstResponseTimeoutMinutes ?? 10))
                }
              }
            })
          ),
          h('label', { style: styles.field }, '外部 CLI 推理档位（effortLevel；Claude 与 AntiGravity 通用）',
            h('select', {
              style: styles.select,
              value: externalAgents.effortLevel || '',
              'data-field': 'externalAgents.effortLevel',
              onChange: (event) => writeExternal(['effortLevel'], event.target.value)
            },
              h('option', { value: '' }, '默认（Claude 用 native 默认；AntiGravity 优先用模型后缀，否则保留 ACP 原生档位）'),
              ...['low', 'medium', 'high', 'xhigh'].map((level) => h('option', { key: level, value: level }, level)),
              h('option', { key: 'max', value: 'max' }, 'max（仅 Claude；AntiGravity 将拒绝）'),
              // An unknown saved value stays visible instead of being erased.
              ...(typeof externalAgents.effortLevel === 'string'
                && externalAgents.effortLevel !== ''
                && ![...ANTI_GRAVITY_THOUGHT_LEVELS, 'max'].includes(externalAgents.effortLevel)
                ? [h('option', { key: '__saved_effort', value: externalAgents.effortLevel },
                    externalAgents.effortLevel + '（当前保存值，未被接受）')]
                : [])
            )
          ),
          h('label', { style: styles.toggle },
            h('input', {
              style: styles.checkbox,
              type: 'checkbox',
              checked: externalAgents.showThinkingSummaries !== false,
              onChange: (event) => writeExternal(['showThinkingSummaries'], event.target.checked)
            }),
            h('span', null, '显示 thinking summaries')
          ),
          ...externalRows,
          h('p', { style: styles.effort },
            'MAX_THINKING_TOKENS / CLAUDE_CODE_EFFORT_LEVEL 属于 ~/.claude/settings.json 的 native env，不在本插件设置里；插件只控制 externalAgents 的启用、CLI、model、effortLevel、maxTurns、超时和开关。'),
          h('h3', { style: styles.sectionTitle }, '功能模块'),
          ...moduleRows,
          saveError ? h('p', { style: styles.error }, saveError) : null
        )
      }

      ctx.slots.inject('settings.plugins.tab', () => ctx.slots.register({
        name: 'settings.plugins.tab',
        id: PLUGIN_ID,
        order: 60,
        label: () => 'Slice Pipeline'
      }, SlicePipelineSettings))
    }

    module.exports.apply = apply
    module.exports.inject = inject
    module.exports.helpers = {
      MODULES, cleanPathInput, isContentLike, pathWriteOps, describeStoredPath,
      splitLines, parseExtensionsText, REVIEW_TIER_KEYS,
      // `codeProfiles` text helpers: the settings page edits rules as text and the
      // old `focusRules` value only drives a migration hint, so both stay testable.
      splitRuleLines, formatCodeProfileLine, formatCodeProfilesText, parseCodeProfileLine,
      parseCodeProfilesText, hasLegacyFocusRules, hasCustomCodeProfiles, codeProfilesLegacyHint,
      DEFAULT_FOCUS_RULES, DEFAULT_CODE_PROFILES,
      LEGACY_FOCUS_RULES_HINT, CODE_PROFILES_WINS_HINT, CODE_PROFILES_LABEL, CODE_PROFILES_HINT,
      // Flow-mode settings helpers: the same values the host config schema defaults to.
      WORKFLOW_MODES, DEFAULT_WORKFLOW, DESIGNER_EFFORT_MODES, DEFAULT_DESIGNER_EFFORTS, WORKFLOW_MODE_LABELS,
      WORKFLOW_MODE_HINT, DESIGNER_EFFORT_HINT,
      // External CLI settings helpers: the same pure rules the host route and
      // the terminal section use, exposed so tests can check them directly.
      EXTERNAL_ROLES, EXTERNAL_CLI_LABELS, externalCliChoices, describeExternalChannel,
      buildClaudeModelChoices, buildAntiGravityModelState, antiGravityTierChoices,
      selectAntiGravityModelValue, nextAntiGravitySelection, pendingModelWrite, consumeModelDraft,
      ANTI_GRAVITY_THOUGHT_LEVELS, UNKNOWN_CLI_LABEL, normalizeCli, cliBadge, extractCliFromEvents,
      resolveJobCli, antiGravityModelSuffix, describeAntiGravityEffort
    }
    return module.exports
  }
})
