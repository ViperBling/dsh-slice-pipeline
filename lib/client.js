// dsh-slice-pipeline: web/desktop settings page and development-statistics page.
//
// Registers one `settings.section` page next to the plugin settings of the host and the same
// component as a `plugins.bundle.config` form keyed by this bundle's package name, so the
// configuration is reachable both in Settings and on the plugin detail page. Both read the plugin's
// own Host config through `ctx.configForms` and the DSH model catalog through
// `ctx.remote.models.catalog()`; the models namespace is declared as the Cordis service
// `remote:models`, so provider/model choices are the same routes the rest of DSH exposes instead of
// a hardcoded list.
//
// It also registers the development-statistics page (`main` + `sidebar.panellist`, one shared id) and,
// when the host offers a workspace context menu, its menu item. The page reads only the two
// protected statistics queries; it never knows a directory and never filters by session.
//
// This file is a browser module-loader bundle; it intentionally does not use
// Node APIs.
const PLUGIN_ID = 'dsh-slice-pipeline'
// One id/key shared by the sidebar entry and the main page it opens.
const METRICS_PANEL_ID = 'dsh-slice-pipeline:metrics'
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

// Optional dedicated P4 client path: a native absolute path only (no `~` expansion, no
// bare command name / PATH lookup, no project-relative path). The preference is not an
// authorization and never becomes a tool parameter; each real P4 read still needs the
// person's own separate confirmation.
const P4_CLIENT_PATH_PATTERN = /^(?:[A-Za-z]:[\\/].*|\/.*|\\\\[^\\].*)$/
const P4_CLIENT_PATH_HINT = '可选：只读核验专用的本机 P4 可执行文件原生绝对路径（如 D:\\tools\\p4.exe 或 /usr/bin/p4）；留空撤销。只接受原生绝对路径，不支持 ~、PATH 查找或项目相对路径，不会写入工具参数；它只是路径偏好，不是授权，真实 P4 读取仍需本人单独确认。'

function isNativeP4ClientPath(value) {
  return typeof value === 'string' && P4_CLIENT_PATH_PATTERN.test(value)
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
      stop: { height: '28px', padding: '0 12px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l4)', background: 'transparent', color: 'var(--dsw-alias-state-error-primary)', cursor: 'pointer' },
      // The center column clips its content, so the page owns a vertical scrollbar inside the height the
      // host gives it: the comparison table and the Slice detail below the summary stay reachable.
      metricsRoot: { padding: '20px', display: 'flex', flexDirection: 'column', gap: '14px', maxWidth: '1240px', minWidth: 0, height: '100%', minHeight: 0, boxSizing: 'border-box', overflowY: 'auto', overflowX: 'hidden', color: 'var(--dsw-alias-label-primary)' },
      metricsHeader: { display: 'flex', flexWrap: 'wrap', alignItems: 'flex-end', justifyContent: 'space-between', gap: '12px' },
      metricsControls: { display: 'flex', alignItems: 'flex-end', gap: '10px' },
      metricsControlLabel: { display: 'flex', flexDirection: 'column', gap: '4px', fontSize: '12px', color: 'var(--dsw-alias-label-secondary)', minWidth: '220px' },
      metricsRefresh: { height: '32px', padding: '0 14px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l4)', background: 'transparent', color: 'var(--dsw-alias-label-primary)', fontSize: '12px', cursor: 'pointer' },
      metricsPanel: { border: '1px solid var(--dsw-alias-border-l3)', borderRadius: '8px', padding: '16px', display: 'flex', flexDirection: 'column', gap: '8px' },
      metricsUnavailable: { border: '1px solid var(--dsw-alias-border-l3)', borderRadius: '8px', padding: '16px', fontSize: '13px', color: 'var(--dsw-alias-label-secondary)' },
      metricsLayout: { display: 'grid', gridTemplateColumns: 'minmax(210px, 260px) minmax(0, 1fr)', gap: '14px', alignItems: 'start' },
      metricsModuleList: { display: 'flex', flexDirection: 'column', gap: '6px', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: '8px', padding: '10px', minWidth: 0 },
      metricsListTitle: { fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary)', paddingBottom: '4px' },
      metricsModule: { display: 'flex', flexDirection: 'column', gap: '2px', textAlign: 'left', border: '1px solid transparent', borderRadius: '6px', padding: '7px 9px', background: 'transparent', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', minWidth: 0 },
      metricsModuleActive: { display: 'flex', flexDirection: 'column', gap: '2px', textAlign: 'left', border: '1px solid var(--dsw-alias-state-business-primary)', borderRadius: '6px', padding: '7px 9px', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-primary)', cursor: 'pointer', minWidth: 0 },
      metricsModuleName: { fontSize: '13px', fontWeight: 600, overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      metricsModuleMeta: { fontSize: '11px', color: 'var(--dsw-alias-label-tertiary)', overflow: 'hidden', textOverflow: 'ellipsis', whiteSpace: 'nowrap' },
      metricsDetail: { display: 'flex', flexDirection: 'column', gap: '10px', minWidth: 0 },
      metricsDetailBody: { display: 'flex', flexDirection: 'column', gap: '12px', minWidth: 0 },
      metricsModuleHead: { display: 'flex', flexWrap: 'wrap', alignItems: 'baseline', gap: '10px', minWidth: 0 },
      metricsGroups: { display: 'grid', gridTemplateColumns: 'repeat(auto-fit, minmax(260px, 1fr))', gap: '10px', alignItems: 'start' },
      metricsGroup: { border: '1px solid var(--dsw-alias-border-l3)', borderRadius: '8px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '3px', minWidth: 0 },
      metricsGroupTitle: { margin: 0, fontSize: '12px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary)' },
      metricsRow: { display: 'flex', alignItems: 'baseline', justifyContent: 'space-between', gap: '8px', fontSize: '12px', lineHeight: '20px', minWidth: 0 },
      metricsRowLabel: { color: 'var(--dsw-alias-label-tertiary)', flex: '1 1 auto', minWidth: 0 },
      metricsRowValue: { color: 'var(--dsw-alias-label-primary)', textAlign: 'right', flex: '0 0 auto', display: 'inline-flex', alignItems: 'center', gap: '6px', maxWidth: '70%', overflowWrap: 'anywhere' },
      metricsTagPartial: { fontSize: '10px', padding: '0 6px', borderRadius: '999px', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-state-warning-primary, var(--dsw-alias-label-secondary))' },
      metricsTagMissing: { fontSize: '10px', padding: '0 6px', borderRadius: '999px', background: 'var(--dsw-alias-bg-layer-2)', color: 'var(--dsw-alias-label-tertiary)' },
      metricsNotice: { border: '1px solid var(--dsw-alias-border-l3)', borderRadius: '8px', padding: '10px 12px', display: 'flex', flexDirection: 'column', gap: '4px', background: 'var(--dsw-alias-bg-layer-1)' },
      metricsNoticeLine: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-secondary)' },
      metricsTableWrap: { overflowX: 'auto', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: '8px' },
      metricsTable: { borderCollapse: 'collapse', width: '100%', fontSize: '12px' },
      metricsTh: { textAlign: 'left', padding: '7px 10px', fontWeight: 600, color: 'var(--dsw-alias-label-secondary)', borderBottom: '1px solid var(--dsw-alias-border-l3)', whiteSpace: 'nowrap' },
      metricsTd: { padding: '7px 10px', borderBottom: '1px solid var(--dsw-alias-border-l2)', color: 'var(--dsw-alias-label-primary)', whiteSpace: 'nowrap' },
      metricsTr: { cursor: 'pointer' },
      metricsTrActive: { background: 'var(--dsw-alias-bg-layer-2)' },
      metricsSliceButton: {
        padding: 0, border: 'none', background: 'transparent', color: 'inherit',
        font: 'inherit', textAlign: 'left', cursor: 'pointer', textDecoration: 'underline',
        textUnderlineOffset: '2px'
      },
      metricsSliceDetail: { display: 'flex', flexDirection: 'column', gap: '10px', border: '1px solid var(--dsw-alias-border-l3)', borderRadius: '8px', padding: '14px', minWidth: 0 },
      metricsFacts: { display: 'flex', flexWrap: 'wrap', gap: '6px 18px', fontSize: '12px', color: 'var(--dsw-alias-label-tertiary)' }
    }

    const inject = ['slots', 'remote', 'remote:models', 'configForms']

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

    // ---- Development statistics -------------------------------------------------
    //
    // One page opened from two places: the global sidebar entry and a workspace menu item. The page
    // owns a single selection that is independent of the current Session: the Session is only read
    // once, on first mount, to find the workspace it belongs to. Nothing here filters by session id,
    // so switching the Session inside the same workspace changes nothing on this page.

    const METRICS_ENDPOINTS = {
      list: 'slice-metrics.list-modules',
      detail: 'slice-metrics.module-detail'
    }
    const METRICS_STORAGE_KEY = 'dsh-slice-pipeline.metrics.workspace'
    const METRICS_STATUS_LABEL = {
      planned: '已排期',
      designing: '设计中',
      designed: '设计稿待确认',
      implementing: '实现中',
      checked: '检查通过',
      reviewing: '审查中',
      verifying: '核实中',
      checking: '检查中',
      fixing: '修复中',
      reviewed: '这一轮审查通过',
      'review-ready': '可审查',
      'report-ready': '可报告',
      'accept-ready': '可验收',
      delivered: '已交报告',
      accepted: '已验收',
      submitted: '已提交',
      finished: '已结束（未验收）',
      reverted: '已退回',
      abandoned: '已放弃',
      blocked: '等你决定'
    }
    const METRICS_MODULE_STATUS_LABEL = { active: '进行中', closed: '已结束' }
    const METRICS_EVIDENCE_LABEL = {
      legacy: '历史记录',
      captured: '实时采集',
      mixed: '混合来源'
    }
    const METRICS_LIFECYCLE_LABEL = {
      'not-started': '未开始',
      ongoing: '进行中',
      ended: '已结束',
      unknown: '状态不明'
    }
    const METRICS_STAGE_LABEL = {
      design: '设计',
      implementation: '实现',
      check: '检查',
      review: '审查',
      recheck: '修复后复审',
      fix: '修复',
      report: '报告',
      accept: '验收'
    }
    const METRICS_ROLE_LABEL = {
      lead: 'Lead',
      designer: 'Designer',
      tasker: 'Tasker',
      reviewer: 'Reviewer'
    }
    /** Role labels of the investment rows; an event with no recorded role stays "无法归类". */
    const METRICS_INVESTMENT_ROLE_LABEL = { ...METRICS_ROLE_LABEL, unknown: '无法归类' }
    /**
     * Origin labels of a comparison group. Only `production` may be presented as real production;
     * an absent or unknown origin is never treated as production.
     */
    const METRICS_ORIGIN_LABEL = {
      production: '真实生产',
      simulated: '模拟',
      unknown: '来源不明',
      invalid: '坏标记'
    }
    /** Short evidence codes that explain why a sample belongs to its origin. */
    const METRICS_ORIGIN_EVIDENCE_LABEL = {
      'live-capture': '实时采集',
      'host-verified': '宿主核实',
      'host-measurement': '宿主实测',
      'measurement-synthetic': '模拟测量',
      'measurement-not-real': '非真实测量',
      'script-model': '脚本模型',
      'bad-delivery-marker': '交付标记损坏',
      'bad-capture-marker': '采集标记损坏',
      'bad-capture-evidence': '采集证据损坏',
      'no-live-evidence': '没有实时证据',
      mixed: '多种来源证据'
    }
    /** Per-sample work evidence completeness labels. */
    const METRICS_ACTIVE_COMPLETENESS_LABEL = {
      complete: '执行完整',
      partial: '执行部分',
      missing: '执行缺失'
    }
    const METRICS_SOURCE_LABEL = {
      command: '子进程命令',
      'lead-work': 'Lead 流程',
      'built-in': '内置执行',
      'external-claude': '外部 Claude',
      'external-antigravity': '外部 AntiGravity'
    }
    const METRICS_PHASE_STATUS_LABEL = {
      passed: '通过',
      failed: '失败',
      'timed-out': '超时',
      cancelled: '已取消'
    }
    const METRICS_ARTIFACT_LABEL = {
      reviewPackage: '审查包',
      design: '设计稿',
      tasks: '任务书',
      checks: '检查材料',
      reviews: '审查材料',
      report: '阶段报告',
      externalDispatch: '外部派发',
      other: '其他'
    }
    /** Delivery cohort labels of a comparison group. */
    const METRICS_COHORT_LABEL = {
      legacy: '旧组',
      'team-v2': 'V2 组',
      unknown: '协议不明'
    }
    /** Protocol labels of a comparison group; two protocols are never compared with each other. */
    const METRICS_PROTOCOL_LABEL = {
      'review-flow-2': 'reviewFlow 2 协议',
      legacy: '更早协议',
      'team-v2': 'V2 协议',
      unknown: '协议不明'
    }
    /** Resource class labels of a comparison group. */
    const METRICS_RESOURCE_LABEL = {
      strong: '强模型',
      'low-cost': '低成本模型',
      unclassified: '未归类'
    }
    /** Comparison result labels of one sample. */
    const METRICS_COMPARISON_RESULT_LABEL = {
      complete: '有完整结果',
      unfinished: '未结束',
      skipped: '跳过必需项',
      missing: '缺证'
    }
    /** Error sentences for the fixed business codes the host sends; anything else is not shown raw. */
    const METRICS_ERROR_LABEL = {
      'slice-metrics/invalid-argument': '这次请求的参数无效。',
      'slice-metrics/host-unavailable': '当前宿主没有提供统计服务。',
      'slice-metrics/workspace-not-found': '这个工作区已经不在登记里了。',
      'slice-metrics/workspace-unreadable': '这个工作区的目录现在读不出来。',
      'slice-metrics/module-not-found': '这个模块已经找不到或不属于这个工作区。',
      'slice-metrics/module-corrupted': '这个模块的记录损坏，读不出统计。',
      'slice-metrics/busy': '统计请求太多了，请稍后重试。',
      'slice-metrics/limit-exceeded': '数据量超过上限，这次没有能显示的结果。'
    }

    /**
     * The page's own selection: which workspace the user explicitly opened. It is written by the
     * workspace menu before the page is shown and read by the page on mount, so the two entry points
     * share one page instead of two.
     */
    function createMetricsSelection() {
      let snapshot = { workspaceId: null, seq: 0 }
      let consumed = 0
      const listeners = new Set()
      const publish = () => {
        for (const listener of [...listeners]) {
          try {
            listener()
          } catch { /* one listener must not stop the others */ }
        }
      }
      return {
        getSnapshot: () => snapshot,
        subscribe(listener) {
          listeners.add(listener)
          return () => { listeners.delete(listener) }
        },
        select(workspaceId) {
          if (typeof workspaceId !== 'string' || workspaceId === '') return
          snapshot = { workspaceId, seq: snapshot.seq + 1 }
          publish()
        },
        /** The current pick without consuming it; the page checks access before taking it. */
        peek: () => snapshot,
        /**
         * Take the pending pick once. The page can be closed and reopened: a pick that was already
         * applied must not win over "current workspace" on the next opening.
         */
        take() {
          if (snapshot.seq <= consumed) return null
          consumed = snapshot.seq
          return { workspaceId: snapshot.workspaceId, seq: snapshot.seq }
        }
      }
    }

    // One shared selection: the workspace menu writes it before opening the page.
    const metricsSelection = createMetricsSelection()

    /**
     * The ids the statistics page was browsing. They live outside the page component because the host
     * unmounts the center page when the Session changes; only ids are kept, never any response, so a
     * reopened page restores the same workspace, module and single-Slice view and reads them again.
     */
    function createMetricsBrowsing() {
      let snapshot = { workspaceId: null, moduleKey: null, sliceId: null }
      return {
        getSnapshot: () => snapshot,
        set(patch) {
          const next = { ...snapshot, ...patch }
          if (next.workspaceId === snapshot.workspaceId
            && next.moduleKey === snapshot.moduleKey
            && next.sliceId === snapshot.sliceId) return
          snapshot = next
        }
      }
    }
    const metricsBrowsing = createMetricsBrowsing()

    /** A value with its completeness made visible in a comparison cell. */
    function withCompleteness(text, completeness) {
      if (completeness === 'partial') return text + '（部分）'
      if (completeness === 'missing') return text + '（缺失）'
      return text
    }

    /** One readable duration; a missing value stays "—" and is never turned into zero. */
    function metricsDuration(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
      if (value < 1000) return Math.round(value) + ' 毫秒'
      const seconds = Math.floor(value / 1000)
      if (seconds < 60) return (value / 1000).toFixed(1) + ' 秒'
      const minutes = Math.floor(seconds / 60)
      if (minutes < 60) return minutes + ' 分 ' + (seconds - minutes * 60) + ' 秒'
      const hours = Math.floor(minutes / 60)
      return hours + ' 小时 ' + (minutes - hours * 60) + ' 分'
    }

    /** One readable byte count; a missing value stays "—". */
    function metricsBytes(value) {
      if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return '—'
      if (value < 1024) return Math.round(value) + ' B'
      if (value < 1024 * 1024) return (value / 1024).toFixed(1) + ' KB'
      return (value / (1024 * 1024)).toFixed(1) + ' MB'
    }

    /** One count; missing stays "—". */
    function metricsCount(value) {
      return typeof value === 'number' && Number.isFinite(value) ? String(Math.round(value)) : '—'
    }

    /** One ratio as a percentage; missing stays "—". */
    function metricsRatio(value) {
      return typeof value === 'number' && Number.isFinite(value) && value >= 0
        ? (value * 100).toFixed(1) + '%'
        : '—'
    }

    /** One timestamp is shown as the stored ISO text; invalid or missing stays "—". */
    function metricsTime(value) {
      return typeof value === 'string' && value !== '' ? value : '—'
    }

    /** A small tag for a completeness value; complete needs no tag. */
    function metricsCompletenessTag(completeness) {
      if (completeness === 'partial') {
        return h('span', { style: styles.metricsTagPartial }, '部分数据')
      }
      if (completeness === 'missing') {
        return h('span', { style: styles.metricsTagMissing }, '缺失')
      }
      return null
    }

    /** One labelled metric row. */
    function metricsRow(label, value, completeness) {
      return h('div', { key: 'row-' + label, style: styles.metricsRow },
        h('span', { style: styles.metricsRowLabel }, label),
        h('span', { style: styles.metricsRowValue }, value, metricsCompletenessTag(completeness)))
    }

    /** A titled group of metric rows. */
    function metricsGroup(title, rows) {
      return h('section', { key: 'group-' + title, style: styles.metricsGroup },
        h('h4', { style: styles.metricsGroupTitle }, title),
        ...rows.filter((row) => row !== null && row !== undefined))
    }

    /** One table; rows are arrays of cells and the first row is the header. */
    function metricsTable(headers, rows, emptyText) {
      if (rows.length === 0) return h('p', { style: styles.muted }, emptyText)
      return h('div', { style: styles.metricsTableWrap },
        h('table', { style: styles.metricsTable },
          h('thead', null, h('tr', null, ...headers.map((label) => h('th', {
            key: 'th-' + label, style: styles.metricsTh
          }, label)))),
          h('tbody', null, ...rows.map(({ key, cells, onClick, active }) => h('tr', {
            key,
            onClick,
            style: onClick === undefined
              ? undefined
              : { ...styles.metricsTr, ...(active === true ? styles.metricsTrActive : {}) }
          }, ...cells.map((cell, index) => h('td', {
            key: 'td-' + index, style: styles.metricsTd
          }, cell)))))))
    }

    /** Time group rows shared by the module summary and one Slice. */
    function metricsTimeRows(time, { moduleLevel = false } = {}) {
      const rows = [
        metricsRow('自然耗时', metricsDuration(time.wallMs) + (time.wallOngoing === true ? '（进行中）' : ''),
          time.wallCompleteness),
        metricsRow('有效执行耗时', metricsDuration(time.activeMs), time.activeCompleteness),
        metricsRow('等待用户', metricsDuration(time.waitUserMs), time.waitUserCompleteness),
        metricsRow('空闲时间', metricsDuration(time.idleMs), time.idleCompleteness ?? null),
        metricsRow('未知时间', metricsDuration(time.unknownMs), null)
      ]
      if (moduleLevel) rows.push(metricsRow('各片累计投入', metricsDuration(time.sliceSumActiveMs), null))
      return rows
    }

    /** Checks group rows. */
    function metricsChecksRows(checks) {
      return [
        metricsRow('检查次数', metricsCount(checks.total), checks.completeness),
        metricsRow('通过', metricsCount(checks.passed), null),
        metricsRow('失败', metricsCount(checks.failed), null),
        metricsRow('跳过（不算通过）', metricsCount(checks.skipped), null),
        metricsRow('没有基线', metricsCount(checks.unbased), null)
      ]
    }

    /** Verification group rows. */
    function metricsVerificationRows(verifications) {
      return [
        metricsRow('验证记录', metricsCount(verifications.total), verifications.completeness),
        metricsRow('执行通过', metricsCount(verifications.executedPassed), null),
        metricsRow('执行失败', metricsCount(verifications.executedFailed), null),
        metricsRow('过时的执行', metricsCount(verifications.staleExecuted), null),
        metricsRow('复用（未重新运行）', metricsCount(verifications.reused), null),
        metricsRow('跳过（未运行）', metricsCount(verifications.skipped), null),
        metricsRow('无法判断结果', metricsCount(verifications.unknown), null)
      ]
    }

    /** Rework group rows. */
    function metricsReworkRows(rework) {
      return [
        metricsRow('已完成的审查轮次', metricsCount(rework.reviewExecutedRounds), rework.completeness),
        metricsRow('初审', metricsCount(rework.firstReviewRounds), null),
        metricsRow('修复后复审', metricsCount(rework.recheckRounds), null),
        metricsRow('无法可靠分类的轮次', metricsCount(rework.reviewUnclassifiedRounds), null),
        metricsRow('作废的轮次', metricsCount(rework.reviewInvalidatedRounds), null),
        metricsRow('跳过的审查', metricsCount(rework.reviewSkippedRounds), null),
        metricsRow('已完成修复轮次', metricsCount(rework.fixCompletedRounds), rework.completeness),
        metricsRow('已记修复轮次', metricsCount(rework.fixRounds), null),
        metricsRow('已记派发次数', metricsCount(rework.dispatches), null),
        metricsRow('返工执行耗时', metricsDuration(rework.reworkActiveMs), null),
        metricsRow('返工占已证实执行时间', metricsRatio(rework.reworkActiveRatio), null),
        metricsRow('返工 Token', metricsDuration(rework.reworkTokens), null),
        metricsRow('返工 Token 占比', metricsRatio(rework.reworkTokenRatio), null)
      ]
    }

    /** Artifact group rows: total plus one row per category. */
    function metricsArtifactRows(artifacts) {
      const rows = [
        metricsRow('材料合计', metricsBytes(artifacts.totalBytes), artifacts.completeness),
        metricsRow('文件数', metricsCount(artifacts.fileCount), null)
      ]
      const categories = artifacts.byCategory && typeof artifacts.byCategory === 'object' ? artifacts.byCategory : {}
      for (const key of Object.keys(METRICS_ARTIFACT_LABEL)) {
        const entry = categories[key] || {}
        rows.push(metricsRow(METRICS_ARTIFACT_LABEL[key],
          metricsBytes(entry.bytes) + '（' + metricsCount(entry.fileCount) + ' 个文件）', entry.completeness))
      }
      return rows
    }

    /** Model usage and cost groups: this version has no evidence, and says so instead of showing zero. */
    function metricsUsageRows(modelUsage, cost) {
      return [
        metricsRow('模型用量', modelUsage && modelUsage.completeness === 'missing' ? '缺少证据' : metricsCount(modelUsage?.totalTokens), modelUsage?.completeness),
        metricsRow('Lead / Designer / Tasker / Reviewer',
          [modelUsage?.roles?.lead, modelUsage?.roles?.designer, modelUsage?.roles?.tasker, modelUsage?.roles?.reviewer]
            .map((value) => metricsCount(value)).join(' / '), null),
        metricsRow('无法准确归属', metricsCount(modelUsage?.unattributed), null),
        metricsRow('实际费用', metricsCount(cost?.actual), cost?.completeness),
        metricsRow('估算费用', metricsCount(cost?.estimated), null)
      ]
    }

    /** The warnings of one response, shown with the fixed sentence the host chose. */
    function metricsWarnings(warnings) {
      const list = Array.isArray(warnings) ? warnings : []
      if (list.length === 0) return null
      return h('div', { style: styles.metricsNotice },
        ...list.map((warning, index) => h('div', { key: 'warning-' + index, style: styles.metricsNoticeLine },
          typeof warning?.message === 'string' && warning.message !== '' ? warning.message : '有一部分数据读不出来。')))
    }

    /** One summary block (module summary or one Slice detail). */
    function metricsGroups(summary, { moduleLevel = false } = {}) {
      return h('div', { style: styles.metricsGroups },
        metricsGroup('时间', metricsTimeRows(summary.time, { moduleLevel })),
        metricsGroup('检查', metricsChecksRows(summary.checks)),
        metricsGroup('验证记录', metricsVerificationRows(summary.verifications)),
        metricsGroup('返工与审查', metricsReworkRows(summary.rework)),
        metricsGroup('材料', metricsArtifactRows(summary.artifacts)),
        metricsGroup('模型用量与费用', metricsUsageRows(summary.modelUsage, summary.cost)))
    }

    /** One US-dollar amount a runner itself reported; a missing amount stays "—". */
    function metricsUsd(value) {
      return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? '$' + value.toFixed(3) : '—'
    }

    /**
     * One comparison value with its coverage: the number and how many samples really stated it. An
     * unknown value stays "—", never a zero, and says how many samples had a number at all.
     */
    function metricsCovered(coverage, format = metricsDuration) {
      if (coverage === null || coverage === undefined) return '—'
      const known = metricsCount(coverage.known)
      const eligible = metricsCount(coverage.eligible)
      if (typeof coverage.value !== 'number') {
        return typeof coverage.eligible === 'number' ? '—（' + known + '/' + eligible + ' 份有数）' : '—'
      }
      const text = format(coverage.value)
      if (typeof coverage.known !== 'number' || typeof coverage.eligible !== 'number'
        || coverage.known === coverage.eligible) return text
      return text + '（' + known + '/' + eligible + ' 份有数）'
    }

    /** One comparison value that is only a lower bound says so, so a partial number is never a total. */
    function metricsLowerBound(text, partial) {
      return partial === true ? text + '（部分）' : text
    }

    /** Headers of the sample list: origin and evidence completeness sit next to each sample. */
    const METRICS_SAMPLE_HEADERS = Object.freeze([
      '样本', '组', '协议', '来源', '结果', '首次通过', '样本墙钟', '有效工时', '证据'
    ])

    /**
     * The normalized origin of one comparison group, or null for an older response that has none.
     * An unrecognized origin is treated as unknown so it can never be presented as production.
     */
    function metricsOriginKeyOf(group) {
      const origin = group?.origin
      if (typeof origin !== 'string' || origin === '') return null
      return Object.hasOwn(METRICS_ORIGIN_LABEL, origin) ? origin : 'unknown'
    }

    /** One readable origin label with the evidence code; a missing origin stays null. */
    function metricsOriginText(origin, evidence) {
      if (origin === null || origin === undefined) return null
      const label = METRICS_ORIGIN_LABEL[origin] ?? METRICS_ORIGIN_LABEL.unknown
      if (typeof evidence !== 'string' || evidence === '') return label
      const evidenceLabel = METRICS_ORIGIN_EVIDENCE_LABEL[evidence]
      return evidenceLabel === undefined ? label : label + '（' + evidenceLabel + '）'
    }

    /** Why a non-production group is shown as an observation only; production has no notice. */
    function metricsOriginNotice(origin) {
      if (origin === 'simulated') {
        return '这组是模拟样本：只作观测，不算真实生产，不计入真实生产样本和首次通过分母。'
      }
      if (origin === 'unknown') {
        return '这组来源不明：只作观测，不算真实生产，不计入真实生产样本和首次通过分母。'
      }
      if (origin === 'invalid') {
        return '这组带损坏或无法识别的标记：只作观测，不算真实生产，不计入真实生产样本和首次通过分母。'
      }
      return null
    }

    /** Per-role investment rows: model calls, external runs, run time, tokens and cost per role. */
    function metricsRoleRows(roles) {
      const rows = []
      for (const role of ['lead', 'designer', 'tasker', 'reviewer', 'unknown']) {
        const entry = roles[role] !== null && typeof roles[role] === 'object' ? roles[role] : {}
        const untimed = typeof entry.untimedCalls === 'number' && entry.untimedCalls > 0
          ? '（' + metricsCount(entry.untimedCalls) + ' 次未记时长）'
          : ''
        const cost = entry.costMixed === true
          ? '口径不一'
          : metricsLowerBound(metricsCovered(entry.costUsd, metricsUsd), entry.partialCost)
        rows.push({
          label: '角色 · ' + (METRICS_INVESTMENT_ROLE_LABEL[role] ?? '无法归类'),
          value: '内置调用 ' + metricsLowerBound(metricsCovered(entry.calls, metricsCount), entry.partialCalls)
            + ' · 外部运行 ' + metricsLowerBound(metricsCovered(entry.runs, metricsCount), entry.partialCalls)
            + ' · 累计运行 ' + metricsLowerBound(metricsCovered(entry.runMs), entry.partialCalls)
            + ' · 输入/输出 Token ' + metricsCovered(entry.inputTokens, metricsCount)
            + ' / ' + metricsCovered(entry.outputTokens, metricsCount)
            + (entry.partialTokens === true ? '（部分）' : '')
            + ' · 费用 ' + cost
            + untimed
        })
      }
      return rows
    }

    /**
     * The plain view of one comparison group: title, optional observation notice and readable rows.
     * Only values the host stated are shown; nothing here recomputes or estimates a metric.
     */
    function metricsComparisonGroupModel(group) {
      const quality = group?.quality ?? {}
      const time = group?.time ?? {}
      const resources = group?.resources ?? {}
      const keys = group?.keys ?? {}
      const sources = group?.keySources ?? {}
      const origin = metricsOriginKeyOf(group)
      const originLabel = origin === null ? null : metricsOriginText(origin, group?.originEvidence)
      const production = origin === null ? null : origin === 'production'
      const activeScope = time.activeBasis === 'recorded-validation' ? '，仅覆盖已记验证' : ''
      const allKeysStated = ['scopeKey', 'risk', 'workloadKey', 'acceptanceKey']
        .every((field) => keys[field] !== null && keys[field] !== undefined)
      const comparable = production === true && group?.comparable === true
      let comparability = ''
      if (!comparable) {
        if (production === false) comparability = '（非真实生产样本，只展示观测，不比较）'
        else if (allKeysStated && group?.cohort === 'unknown') comparability = '（来源不明，只展示观测，不比较）'
        else comparability = '（口径没记全，只展示观测，不比较）'
      }
      const keyText = [
        keys.scopeKey === null || keys.scopeKey === undefined ? '范围 —' : '范围 ' + keys.scopeKey,
        keys.risk === null || keys.risk === undefined
          ? '风险 —'
          : '风险 ' + keys.risk + (sources.risk === null || sources.risk === undefined ? '' : '（来源：' + sources.risk + '）'),
        keys.workloadKey === null || keys.workloadKey === undefined ? '负载 —' : '负载 ' + keys.workloadKey,
        keys.acceptanceKey === null || keys.acceptanceKey === undefined ? '验收 —' : '验收 ' + keys.acceptanceKey
      ].join(' · ') + comparability
      const completeKnown = typeof quality.completeCount === 'number' && Number.isFinite(quality.completeCount)
      const passRate = !completeKnown || quality.completeCount === 0
        ? '—（没有可计入的完整结果）'
        : metricsCount(quality.firstPassCount) + '/' + metricsCount(quality.completeCount)
          + '（' + metricsRatio(quality.firstPassRate) + '）'
      const rows = [
        { label: '样本数', value: metricsCount(group?.sampleCount) },
        { label: '口径', value: keyText },
        { label: production === false ? '首次通过（组内观测，不计入生产）' : '首次通过', value: passRate },
        {
          label: '未计入：无法确认首候选 / 未结束 / 跳过 / 缺证',
          value: [quality.unconfirmed, quality.unfinished, quality.skipped, quality.missing].map(metricsCount).join(' / ')
        }
      ]
      // Coverage is only shown when the host sent it; an older response keeps its old rows.
      const groupCoverage = group?.coverage !== null && typeof group?.coverage === 'object' ? group.coverage : null
      if (groupCoverage !== null) {
        const evidence = groupCoverage.evidence !== null && typeof groupCoverage.evidence === 'object'
          ? groupCoverage.evidence
          : {}
        const resCoverage = groupCoverage.resources !== null && typeof groupCoverage.resources === 'object'
          ? groupCoverage.resources
          : {}
        rows.push({
          label: '本组证据覆盖',
          value: '完整 ' + metricsCount(evidence.complete) + ' · 部分 ' + metricsCount(evidence.partial)
            + ' · 缺失 ' + metricsCount(evidence.missing)
        })
        rows.push({
          label: '本组资源证据（有数/可计）',
          value: metricsCount(resCoverage.known) + '/' + metricsCount(resCoverage.eligible)
        })
        if (production === true) {
          const fp = groupCoverage.firstPass !== null && typeof groupCoverage.firstPass === 'object'
            ? groupCoverage.firstPass
            : {}
          rows.push({ label: '本组首次通过分母', value: metricsCount(fp.denominator) })
        } else if (production === false) {
          rows.push({ label: '本组首次通过分母', value: '不适用（非真实生产样本）' })
        }
      }
      rows.push(
        { label: '已完成修复轮次', value: metricsCovered(quality.fixCompletedRounds, metricsCount) },
        { label: '待办', value: metricsCovered(quality.todos, metricsCount) },
        { label: '验收后问题', value: metricsCovered(quality.postAcceptanceIssues, metricsCount) },
        { label: '各样本墙钟之和', value: metricsCovered(time.wallMs) },
        {
          label: '有效工时（区间并集' + activeScope + '）',
          value: metricsLowerBound(metricsCovered(time.activeMs), time.partialActive)
        },
        { label: '等待用户', value: metricsCovered(time.waitUserMs) },
        { label: '空闲', value: metricsCovered(time.idleMs) },
        { label: '未知时间', value: metricsCovered(time.unknownMs) },
        { label: '初审用时（并集）', value: metricsLowerBound(metricsCovered(time.firstReviewMs), time.partialReview) },
        { label: '复审用时（并集）', value: metricsLowerBound(metricsCovered(time.recheckMs), time.partialReview) }
      )
      for (const resourceClass of ['strong', 'low-cost', 'unclassified']) {
        const entry = resources[resourceClass] ?? {}
        const costText = entry.costMixed === true
          ? '口径不一'
          : metricsLowerBound(metricsCovered(entry.costUsd, metricsUsd), entry.partialCost)
        rows.push({
          label: METRICS_RESOURCE_LABEL[resourceClass],
          value: '调用 ' + metricsLowerBound(metricsCovered(entry.calls, metricsCount), entry.partialCalls)
            + ' · 累计运行 ' + metricsLowerBound(metricsCovered(entry.runMs), entry.partialCalls)
            + ' · Token ' + metricsLowerBound(metricsCovered(entry.totalTokens, metricsCount), entry.partialTokens)
            + (entry.untimedCalls > 0 ? '（' + metricsCount(entry.untimedCalls) + ' 次未记时长）' : '')
            + ' · 费用 ' + costText
        })
      }
      // Commands are shown apart from every model class: they are runs, not calls, and they carry no
      // usage and no price. Unknown usage and cost stay "—", never zero; an older response without
      // these fields still reads as unknown here.
      const command = resources.command ?? {}
      rows.push({
        label: '命令运行（单独列）',
        value: '运行次数 ' + metricsLowerBound(metricsCovered(command.calls, metricsCount), command.partialCalls)
          + ' · 累计运行时间 ' + metricsLowerBound(metricsCovered(command.runMs), command.partialCalls)
          + ' · Token ' + metricsCovered(command.totalTokens, metricsCount)
          + ' · 费用 ' + (command.costMixed === true ? '口径不一' : metricsCovered(command.costUsd, metricsUsd))
          + (command.untimedCalls > 0 ? '（' + metricsCount(command.untimedCalls) + ' 次未记时长）' : '')
          + '（命令不算模型调用，没有用量和报价证据）'
      })
      const external = resources.external ?? {}
      const coverage = resources.coverage ?? {}
      rows.push({
        label: '外部运行（单独列）',
        value: '可用样本 ' + metricsCount(coverage.known) + '/' + metricsCount(coverage.eligible)
          + ' · 运行次数 ' + metricsLowerBound(metricsCovered(external.runs, metricsCount), external.partialCalls)
          + ' · 累计运行时间 ' + metricsLowerBound(metricsCovered(external.runMs), external.partialCalls)
          + ' · 输入/输出 Token ' + metricsCovered(external.inputTokens, metricsCount)
          + ' / ' + metricsCovered(external.outputTokens, metricsCount)
          + (external.partialTokens === true ? '（部分）' : '')
          + (external.costMixed === true
            ? ' · 费用口径不一'
            : ' · SDK 报告 USD ' + metricsCovered(external.costUsd, metricsUsd)
              // The observed subtotal is kept, and the line says it is not the whole price of the group.
              + (external.partialCost === true ? '（只有部分运行有报价）' : ''))
      })
      // Role investment exists only in the newer response; an older one keeps its old rows untouched.
      if (resources.roles !== null && typeof resources.roles === 'object') {
        rows.push(...metricsRoleRows(resources.roles))
      }
      const baseTitle = (METRICS_COHORT_LABEL[group?.cohort] ?? String(group?.cohort ?? '—'))
        + ' · ' + (METRICS_PROTOCOL_LABEL[group?.protocol] ?? String(group?.protocol ?? '—'))
        + ' · ' + metricsCount(group?.sampleCount) + ' 份样本'
      const title = originLabel === null
        ? baseTitle
        : baseTitle + ' · ' + originLabel + (production === true ? '样本' : '样本 · 不计入真实生产')
      return { title, notice: metricsOriginNotice(origin), rows }
    }

    /** The overview of sample origins and evidence coverage; null when an old response has neither. */
    function metricsComparisonSummaryModel(comparison) {
      const origins = comparison.origins !== null && typeof comparison.origins === 'object'
        ? comparison.origins
        : null
      const coverage = comparison.coverage !== null && typeof comparison.coverage === 'object'
        ? comparison.coverage
        : null
      if (origins === null && coverage === null) return null
      const rows = [{ label: '纳入样本', value: metricsCount(comparison.sampleCount) }]
      if (origins !== null) {
        rows.push({ label: '真实生产样本', value: metricsCount(origins.production) })
        rows.push({ label: '模拟样本（不计入生产）', value: metricsCount(origins.simulated) })
        rows.push({ label: '来源不明样本（不计入生产）', value: metricsCount(origins.unknown) })
        rows.push({ label: '坏标记样本（不计入生产）', value: metricsCount(origins.invalid) })
      }
      if (coverage !== null) {
        const evidence = coverage.evidence !== null && typeof coverage.evidence === 'object' ? coverage.evidence : {}
        rows.push({
          label: '证据完整度（按样本）',
          value: '完整 ' + metricsCount(evidence.complete) + ' · 部分 ' + metricsCount(evidence.partial)
            + ' · 缺失 ' + metricsCount(evidence.missing)
        })
        const resCoverage = coverage.resources !== null && typeof coverage.resources === 'object'
          ? coverage.resources
          : {}
        rows.push({
          label: '资源证据（有数/可计）',
          value: metricsCount(resCoverage.known) + '/' + metricsCount(resCoverage.eligible)
        })
        const fp = coverage.firstPass !== null && typeof coverage.firstPass === 'object' ? coverage.firstPass : {}
        rows.push({
          label: '首次通过覆盖（仅真实生产）',
          value: '计入分母 ' + metricsCount(fp.denominator)
            + ' · 无法确认首候选 ' + metricsCount(fp.unconfirmed)
            + ' · 未结束 ' + metricsCount(fp.unfinished)
            + ' · 跳过 ' + metricsCount(fp.skipped)
            + ' · 缺证 ' + metricsCount(fp.missing)
        })
      }
      return { title: '样本来源与证据覆盖', rows }
    }

    /** One row of the sample list; non-production first-pass marks stay observational. */
    function metricsSampleCells(group, sample) {
      const origin = metricsOriginKeyOf(group)
      const originText = origin === null
        ? null
        : metricsOriginText(origin, sample?.originEvidence ?? group?.originEvidence)
      const firstPassValue = sample?.firstPass === true ? '是' : (sample?.firstPass === false ? '否' : '—')
      const observational = origin !== null && origin !== 'production'
        && (sample?.firstPass === true || sample?.firstPass === false)
      const completeness = []
      if (typeof sample?.activeCompleteness === 'string') {
        completeness.push(METRICS_ACTIVE_COMPLETENESS_LABEL[sample.activeCompleteness] ?? '执行完整度不明')
      }
      if (sample?.resourcesKnown === true) completeness.push('资源齐全')
      if (sample?.resourcesKnown === false) completeness.push('资源缺证')
      return [
        String(sample?.sampleId ?? '—'),
        METRICS_COHORT_LABEL[group?.cohort] ?? String(group?.cohort ?? '—'),
        METRICS_PROTOCOL_LABEL[group?.protocol] ?? String(group?.protocol ?? '—'),
        originText ?? '—',
        METRICS_COMPARISON_RESULT_LABEL[sample?.result] ?? '—',
        observational ? firstPassValue + '（仅观测）' : firstPassValue,
        metricsDuration(sample?.wallMs),
        metricsDuration(sample?.activeMs),
        completeness.length > 0 ? completeness.join(' · ') : '—'
      ]
    }

    /**
     * The plain view of the whole comparison: summary, groups, notices and the sample list.
     * It only adapts fields the host sent; an older response without the new fields still renders,
     * and neither simulated nor unknown samples ever read as production or as verified production.
     */
    function metricsComparisonView(comparison) {
      if (comparison === null || comparison === undefined || typeof comparison !== 'object') {
        return {
          noData: true, empty: false, message: '这个模块没有旧版对照数据。',
          summary: null, groups: [], notices: [], sampleHeaders: METRICS_SAMPLE_HEADERS,
          sampleRows: [], sampleEmpty: '没有纳入的样本。'
        }
      }
      const groups = Array.isArray(comparison.groups) ? comparison.groups : []
      const notices = []
      if (typeof comparison.dropped === 'number' && comparison.dropped > 0) {
        notices.push('有 ' + metricsCount(comparison.dropped) + ' 份样本读不出来，没有计入。')
      }
      if (comparison.truncated === true) {
        notices.push('样本数达到本次上限，只对照了前面的一部分。')
      }
      if (groups.length === 0) {
        return {
          noData: false, empty: true, message: '还没有可对照的样本。',
          summary: null, groups: [], notices, sampleHeaders: METRICS_SAMPLE_HEADERS,
          sampleRows: [], sampleEmpty: '没有纳入的样本。'
        }
      }
      const groupModels = []
      const sampleRows = []
      for (let groupIndex = 0; groupIndex < groups.length; groupIndex += 1) {
        const group = groups[groupIndex]
        const model = metricsComparisonGroupModel(group)
        groupModels.push({ key: 'cmp-group-' + groupIndex, title: model.title, notice: model.notice, rows: model.rows })
        const samples = Array.isArray(group?.samples) ? group.samples : []
        for (let sampleIndex = 0; sampleIndex < samples.length; sampleIndex += 1) {
          sampleRows.push({
            key: 'cmp-' + groupIndex + '-' + sampleIndex,
            cells: metricsSampleCells(group, samples[sampleIndex])
          })
        }
      }
      return {
        noData: false, empty: false, message: null,
        summary: metricsComparisonSummaryModel(comparison),
        groups: groupModels,
        notices,
        sampleHeaders: METRICS_SAMPLE_HEADERS,
        sampleRows,
        sampleEmpty: '没有纳入的样本。'
      }
    }

    /** One comparison group rendered with the existing host styles. */
    function metricsComparisonGroupView(model) {
      const rows = model.notice === null
        ? []
        : [h('p', { key: 'origin-notice', style: styles.metricsNoticeLine }, model.notice)]
      for (const row of model.rows) rows.push(metricsRow(row.label, row.value, row.completeness ?? null))
      return metricsGroup(model.title, rows)
    }

    /** The comparison section of one module: groups with their caliber and coverage, then the samples. */
    function metricsComparison(comparison) {
      const view = metricsComparisonView(comparison)
      if (view.noData || view.empty) {
        return h('div', { style: styles.metricsDetailBody },
          h('p', { style: styles.muted }, view.message),
          ...view.notices.map((line, index) => h('p', {
            key: 'cmp-note-' + index, style: styles.metricsNoticeLine
          }, line)))
      }
      return h('div', { style: styles.metricsDetailBody },
        view.summary === null
          ? null
          : metricsGroup(view.summary.title, view.summary.rows.map((row) => (
            metricsRow(row.label, row.value, row.completeness ?? null)
          ))),
        h('div', { style: styles.metricsGroups },
          ...view.groups.map((groupModel) => h('div', { key: groupModel.key },
            metricsComparisonGroupView(groupModel)))),
        ...view.notices.map((line, index) => h('p', {
          key: 'cmp-note-' + index, style: styles.metricsNoticeLine
        }, line)),
        h('h4', { style: styles.metricsGroupTitle }, '纳入清单'),
        metricsTable(view.sampleHeaders, view.sampleRows, view.sampleEmpty))
    }

    /** The page icon: a small bar chart drawn with theme-driven currentColor. */
    function MetricsPanelIcon(props) {
      const size = typeof props?.size === 'number' ? props.size : 18
      const bars = [
        { x: 2, y: 7, width: 2.6, height: 7 },
        { x: 6.2, y: 4, width: 2.6, height: 10 },
        { x: 10.4, y: 9, width: 2.6, height: 5 }
      ]
      return h('svg', {
        width: size, height: size, viewBox: '0 0 16 16',
        fill: 'currentColor', 'aria-hidden': 'true', focusable: 'false'
      }, ...bars.map((bar, index) => h('rect', {
        key: 'bar-' + index,
        x: bar.x, y: bar.y, width: bar.width, height: bar.height, rx: 1.2,
        opacity: props?.active === true ? 1 : 0.85
      })))
    }

    /**
     * The development-statistics page.
     *
     * Only the two fixed query endpoints are used. The page never names a directory and never filters
     * by session: the target is a workspace id and, after that, a module name plus its source. Every
     * request carries a generation number and its own abort signal, and a late success or a late
     * failure whose generation is no longer current is dropped instead of being shown.
     */
    function MetricsPage(props) {
      const bridge = props?.metricsBridge ?? {
        selection: metricsSelection,
        getService: () => undefined
      }
      const [workspaces, setWorkspaces] = React.useState(null)
      const [workspacesProblem, setWorkspacesProblem] = React.useState(null)
      const [selectedWorkspaceId, setSelectedWorkspaceId] = React.useState(null)
      const [listState, setListState] = React.useState({ status: 'idle' })
      const [selectedModule, setSelectedModule] = React.useState(null)
      const [detailState, setDetailState] = React.useState({ status: 'idle' })
      const [selectedSliceId, setSelectedSliceId] = React.useState(null)
      const restoredRef = React.useRef(metricsBrowsing.getSnapshot())
      const workspacesRef = React.useRef(null)
      const targetRef = React.useRef({ workspaceId: null, moduleKey: null })
      const listEpochRef = React.useRef(0)
      const detailEpochRef = React.useRef(0)
      const listAbortRef = React.useRef(null)
      const detailAbortRef = React.useRef(null)
      const initialisedRef = React.useRef(false)
      workspacesRef.current = workspaces

      /** The service behind a name, or undefined when this host does not provide it. */
      function serviceOf(name) {
        try {
          return typeof bridge.getService === 'function' ? bridge.getService(name) : undefined
        } catch {
          return undefined
        }
      }

      /** The connection service must expose the generic RPC caller for this page to work. */
      function usableConnection() {
        const connection = serviceOf('connection')
        return connection && connection.rpc && typeof connection.rpc.call === 'function' ? connection : null
      }

      /** Turn one business failure into a fixed sentence. */
      function metricsErrorText(error) {
        const code = typeof error?.code === 'string' ? error.code : ''
        if (Object.hasOwn(METRICS_ERROR_LABEL, code)) return METRICS_ERROR_LABEL[code]
        return '无法读取统计：' + (typeof error?.message === 'string' && error.message !== '' ? '请求失败' : '未知原因')
      }

      /** Turn one thrown transport failure into a fixed sentence; an HTTP 401/403 means no permission. */
      function metricsTransportText(error) {
        const message = typeof error?.message === 'string' ? error.message : ''
        if (/HTTP 40[13]/.test(message)) return '没有权限读取这个工作区的统计。'
        if (/HTTP 404/.test(message)) return '当前宿主没有提供统计服务。'
        if (/abort/i.test(message)) return ''
        return '连不上统计服务，请稍后重试。'
      }

      /** Whether a refusal sentence means access to this workspace was lost. */
      function isAccessLostText(text) {
        return text === '没有权限读取这个工作区的统计。'
          || text === '这个工作区已经不在登记里了。'
          || text === '这个工作区的目录现在读不出来。'
      }

      /** Cancel every request that is still out. */
      function cancelRequests() {
        if (listAbortRef.current) listAbortRef.current.abort()
        if (detailAbortRef.current) detailAbortRef.current.abort()
        listAbortRef.current = null
        detailAbortRef.current = null
        listEpochRef.current += 1
        detailEpochRef.current += 1
      }

      /** The workspace id this workspace list says the main Session belongs to, or null. */
      function currentWorkspaceId(items) {
        try {
          const sessions = serviceOf('sessions')
          const state = sessions?.list?.getSnapshot?.()
          if (state === null || state === undefined || typeof state.byId !== 'object') return null
          const main = Object.values(state.byId).find((session) => (
            session && session.retainedBy && session.retainedBy.mainView > 0
          ))
          if (main === undefined) return null
          const owner = items.find((item) => Array.isArray(item.sessionIds) && item.sessionIds.includes(main.id))
          return owner === undefined ? null : owner.workspaceId
        } catch {
          return null
        }
      }

      /** The last workspace this page used, but only while it is still accessible. */
      function storedWorkspaceId(items) {
        let stored = ''
        try {
          stored = globalThis.localStorage?.getItem(METRICS_STORAGE_KEY) ?? ''
        } catch {
          stored = ''
        }
        if (typeof stored !== 'string' || stored === '') return null
        return items.some((item) => item.workspaceId === stored) ? stored : null
      }

      /** Remember the one workspace this page last opened. Only the id is stored, never the data. */
      function storeWorkspace(workspaceId) {
        try {
          globalThis.localStorage?.setItem(METRICS_STORAGE_KEY, workspaceId)
        } catch { /* private mode or no storage: the page still works without remembering */ }
      }

      /** Choose the expanded Slice; the choice survives the page being unmounted. */
      function selectSlice(sliceId) {
        const next = typeof sliceId === 'string' && sliceId !== '' ? sliceId : null
        metricsBrowsing.set({ sliceId: next })
        setSelectedSliceId(next)
      }

      /** Reset everything that belongs to one module. */
      function resetModule() {
        detailEpochRef.current += 1
        if (detailAbortRef.current) detailAbortRef.current.abort()
        detailAbortRef.current = null
        targetRef.current = { workspaceId: targetRef.current.workspaceId, moduleKey: null }
        metricsBrowsing.set({ moduleKey: null, sliceId: null })
        setSelectedModule(null)
        setSelectedSliceId(null)
        setDetailState({ status: 'idle' })
      }

      /** Drop the selection and its data after the host refused access, keeping the refusal notice. */
      function clearAfterDenied(message) {
        cancelRequests()
        metricsBrowsing.set({ workspaceId: null, moduleKey: null, sliceId: null })
        setSelectedWorkspaceId(null)
        setListState({ status: 'error', message })
        setSelectedModule(null)
        setSelectedSliceId(null)
        setDetailState({ status: 'idle' })
        targetRef.current = { workspaceId: null, moduleKey: null }
      }

      /** Read one module's statistics; a late answer of an older generation is dropped. */
      async function loadDetail(target, workspaceId) {
        const epoch = detailEpochRef.current + 1
        detailEpochRef.current = epoch
        if (detailAbortRef.current) detailAbortRef.current.abort()
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        detailAbortRef.current = controller
        const key = target.module + '|' + target.source
        targetRef.current = { workspaceId, moduleKey: key }
        setDetailState({ status: 'loading' })
        const connection = usableConnection()
        if (connection === null) {
          setDetailState({ status: 'error', message: '当前宿主没有提供统计服务。' })
          return
        }
        try {
          const result = await connection.rpc.call('/api', METRICS_ENDPOINTS.detail, {
            workspaceId, module: target.module, source: target.source
          }, controller?.signal)
          if (epoch !== detailEpochRef.current) return
          if (targetRef.current.workspaceId !== workspaceId || targetRef.current.moduleKey !== key) return
          if (result === null || result === undefined || result.ok !== true) {
            const message = metricsErrorText(result?.error)
            // The detail request may discover that the workspace itself is gone or unreadable. That is
            // the same refusal the list would report, so the whole stale selection is cleared too.
            if (isAccessLostText(message)) {
              clearAfterDenied(message)
              return
            }
            setDetailState({ status: 'error', message })
            return
          }
          const value = result.value
          if (!validDetailResponse(value)) {
            setDetailState({ status: 'bad', message: '这个模块返回的记录不符合统计格式，这次不显示。' })
            return
          }
          // Keep (or drop) the expanded Slice according to the last choice and what the new answer holds.
          const wantedSlice = metricsBrowsing.getSnapshot().sliceId
          const sliceStillThere = wantedSlice !== null
            && Array.isArray(value.slices) && value.slices.some((slice) => slice.id === wantedSlice)
          setSelectedSliceId(sliceStillThere ? wantedSlice : null)
          if (!sliceStillThere && wantedSlice !== null) metricsBrowsing.set({ sliceId: null })
          setDetailState({ status: 'ready', value })
        } catch (error) {
          if (epoch !== detailEpochRef.current) return
          if (controller !== null && controller.signal.aborted) return
          if (isAccessLostText(metricsTransportText(error))) {
            clearAfterDenied(metricsTransportText(error))
            return
          }
          setDetailState({ status: 'error', message: metricsTransportText(error) })
        }
      }

      /**
       * Open one module of the current workspace.
       * @param options - `{ force }` reads the detail again even when the same module is already shown;
       *   a refresh must never leave the previous answer on screen. `{ keepSlice }` keeps the expanded
       *   Slice so a restored or refreshed view keeps the same single-Slice entry point.
       */
      function openModule(row, workspaceId, { force = false, keepSlice = false } = {}) {
        if (row === null || row === undefined || typeof row.module !== 'string') return
        const key = row.module + '|' + row.source
        const current = targetRef.current.moduleKey
        if (!force && key === current && detailState.status === 'ready') return
        if (keepSlice) {
          metricsBrowsing.set({ moduleKey: key })
        } else {
          metricsBrowsing.set({ moduleKey: key, sliceId: null })
          setSelectedSliceId(null)
        }
        setSelectedModule({ module: row.module, source: row.source })
        void loadDetail({ module: row.module, source: row.source }, workspaceId)
      }

      /**
       * Read the module list of one workspace; a late answer of an older generation is dropped.
       * @param options - `{ keepModule }` keeps the shown module and reads its detail again when it is
       *   still there; the list and the detail of a failed or empty read are cleared either way
       */
      async function loadModules(workspaceId, { keepModule = false } = {}) {
        const epoch = listEpochRef.current + 1
        listEpochRef.current = epoch
        if (listAbortRef.current) listAbortRef.current.abort()
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        listAbortRef.current = controller
        const wantedKey = keepModule ? targetRef.current.moduleKey : metricsBrowsing.getSnapshot().moduleKey
        targetRef.current = { workspaceId, moduleKey: wantedKey }
        setListState({ status: 'loading' })
        if (!keepModule) {
          // Keep the remembered module when this read is restoring a previous view; an explicit
          // workspace switch cleared it already.
        }
        const connection = usableConnection()
        if (connection === null) {
          resetModule()
          setListState({ status: 'error', message: '当前宿主没有提供统计服务。' })
          return
        }
        try {
          const result = await connection.rpc.call('/api', METRICS_ENDPOINTS.list, { workspaceId }, controller?.signal)
          if (epoch !== listEpochRef.current) return
          if (result === null || result === undefined || result.ok !== true) {
            const message = metricsErrorText(result?.error)
            if (isAccessLostText(message)) {
              clearAfterDenied(message)
              return
            }
            resetModule()
            setListState({ status: 'error', message })
            return
          }
          const value = result.value
          if (!validListResponse(value)) {
            resetModule()
            setListState({ status: 'bad', message: '这个工作区返回的记录不符合统计格式，这次不显示。' })
            return
          }
          if (value.modules.length === 0) {
            resetModule()
            // An empty list only means "no modules" when the discovery was complete and no source or
            // record warning came with it; otherwise it is a degraded read, not an empty workspace.
            const degraded = Array.isArray(value.warnings) && value.warnings.length > 0
            setListState({ status: degraded ? 'empty-degraded' : 'empty', value })
            return
          }
          setListState({ status: 'ready', value })
          const wanted = wantedKey === null
            ? undefined
            : value.modules.find((row) => wantedKey === row.module + '|' + row.source)
          if (wanted !== undefined) {
            openModule(wanted, workspaceId, { force: true, keepSlice: true })
            return
          }
          if (!keepModule) {
            // A restored module is gone: say so and fall back to the first module of the new list.
            if (wantedKey !== null) resetModule()
            const first = value.modules[0]
            openModule(first, workspaceId, { force: true })
            return
          }
          resetModule()
        } catch (error) {
          if (epoch !== listEpochRef.current) return
          if (controller !== null && controller.signal.aborted) return
          const message = metricsTransportText(error)
          if (isAccessLostText(message)) {
            clearAfterDenied(message)
            return
          }
          resetModule()
          setListState({ status: 'error', message })
        }
      }

      /**
       * Select one workspace explicitly: the old module list, module and detail are dropped at once.
       * @param options - `{ preserveBrowsing }` keeps the remembered module when the page is restoring
       *   the view it had before the host unmounted it
       */
      function selectWorkspace(workspaceId, { preserveBrowsing = false } = {}) {
        if (typeof workspaceId !== 'string' || workspaceId === '') return
        storeWorkspace(workspaceId)
        cancelRequests()
        const remembered = preserveBrowsing ? metricsBrowsing.getSnapshot() : null
        metricsBrowsing.set({
          workspaceId,
          moduleKey: remembered?.moduleKey ?? null,
          sliceId: remembered?.sliceId ?? null
        })
        setSelectedWorkspaceId(workspaceId)
        setListState({ status: 'loading' })
        setSelectedModule(null)
        setSelectedSliceId(remembered?.sliceId ?? null)
        setDetailState({ status: 'idle' })
        targetRef.current = { workspaceId, moduleKey: remembered?.moduleKey ?? null }
        void loadModules(workspaceId)
      }

      // The workspace list is the only subscription of this page; nothing here depends on the Session.
      React.useEffect(() => {
        const service = serviceOf('workspaces')
        if (service === null || service === undefined || !service.list
          || typeof service.list.getSnapshot !== 'function') {
          setWorkspacesProblem('missing')
          return undefined
        }
        const source = service.list
        const sync = () => {
          try {
            setWorkspaces(source.getSnapshot())
          } catch {
            setWorkspacesProblem('error')
          }
        }
        sync()
        return typeof source.subscribe === 'function' ? source.subscribe(sync) : undefined
      }, [])

      // First open: the explicit workspace menu pick wins, then the workspace of the current Session,
      // then the last one still accessible, and otherwise the page asks the user to choose.
      React.useEffect(() => {
        if (workspaces === null || workspaces.phase !== 'ready') return
        const items = Array.isArray(workspaces.items) ? workspaces.items : []
        const peeked = typeof bridge.selection.peek === 'function'
          ? bridge.selection.peek()
          : bridge.selection.getSnapshot()
        if (peeked.workspaceId && items.some((item) => item.workspaceId === peeked.workspaceId)) {
          const pending = typeof bridge.selection.take === 'function' ? bridge.selection.take() : null
          if (pending !== null && pending.workspaceId) {
            // The menu pick is a completed initial choice: later list updates must not fall back to the
            // current Session's workspace any more.
            initialisedRef.current = true
            selectWorkspace(pending.workspaceId)
            return
          }
        }
        if (initialisedRef.current) return
        initialisedRef.current = true
        // Coming back to the page restores the scope the user was browsing; only a first-ever open
        // falls back to the current Session's workspace and then to the last accessible one.
        const remembered = restoredRef.current
        const rememberedAccessible = remembered.workspaceId !== null
          && items.some((item) => item.workspaceId === remembered.workspaceId)
        const candidate = rememberedAccessible
          ? remembered.workspaceId
          : (currentWorkspaceId(items) ?? storedWorkspaceId(items))
        if (candidate !== null) selectWorkspace(candidate, { preserveBrowsing: rememberedAccessible })
      }, [workspaces])

      // A workspace menu pick made while this page is already mounted is applied as well.
      React.useEffect(() => bridge.selection.subscribe(() => {
        const current = workspacesRef.current
        if (current === null || current.phase !== 'ready') return
        const items = Array.isArray(current.items) ? current.items : []
        const peeked = typeof bridge.selection.peek === 'function'
          ? bridge.selection.peek()
          : bridge.selection.getSnapshot()
        if (!peeked.workspaceId || !items.some((item) => item.workspaceId === peeked.workspaceId)) return
        const pending = typeof bridge.selection.take === 'function' ? bridge.selection.take() : null
        if (pending !== null && pending.workspaceId) {
          initialisedRef.current = true
          selectWorkspace(pending.workspaceId)
        }
      }), [])

      // Losing access to the selected workspace clears its data; an empty list that is still loading
      // is not evidence of lost access.
      React.useEffect(() => {
        if (selectedWorkspaceId === null || workspaces === null || workspaces.phase !== 'ready') return
        const items = Array.isArray(workspaces.items) ? workspaces.items : []
        if (items.some((item) => item.workspaceId === selectedWorkspaceId)) return
        cancelRequests()
        metricsBrowsing.set({ workspaceId: null, moduleKey: null, sliceId: null })
        setSelectedWorkspaceId(null)
        setListState({ status: 'idle' })
        setSelectedModule(null)
        setSelectedSliceId(null)
        setDetailState({ status: 'idle' })
        targetRef.current = { workspaceId: null, moduleKey: null }
      }, [workspaces, selectedWorkspaceId])

      // Every request still out when the page closes is cancelled; its answer cannot land on a
      // component that is gone.
      React.useEffect(() => () => {
        if (listAbortRef.current) listAbortRef.current.abort()
        if (detailAbortRef.current) detailAbortRef.current.abort()
        listEpochRef.current += 1
        detailEpochRef.current += 1
      }, [])
      if (workspacesProblem !== null) {
        return h('div', { style: styles.metricsRoot },
          h('h2', { style: styles.title }, '开发统计'),
          h('p', { style: styles.metricsUnavailable },
            workspacesProblem === 'missing'
              ? '当前宿主没有提供工作区列表，统计不可用。'
              : '工作区列表读不出来，统计暂时不可用。'))
      }

      const items = workspaces !== null && Array.isArray(workspaces.items) ? workspaces.items : []
      const ready = workspaces !== null && workspaces.phase === 'ready'
      // A failed workspace read is its own state: it must not look like "still loading" or "no modules".
      const workspacesFailed = workspaces !== null && workspaces.state === 'error'
      const listValue = listState.status === 'ready' || listState.status === 'empty' ? listState.value : null
      const detailValue = detailState.status === 'ready' ? detailState.value : null
      const sliceList = detailValue !== null && Array.isArray(detailValue.slices) ? detailValue.slices : []
      const selectedSlice = selectedSliceId === null
        ? null
        : sliceList.find((slice) => slice.id === selectedSliceId) ?? null

      /** One detail block: module head, summary, comparison table and the chosen Slice. */
      function renderDetail(value, slice) {
        const slices = Array.isArray(value.slices) ? value.slices : []
        const comparisonRows = slices.map((item) => {
          const reviewPackage = item.artifacts?.byCategory?.reviewPackage ?? {}
          const expanded = selectedSliceId === item.id
          const statusBase = METRICS_STATUS_LABEL[item.status] ?? '—'
          const lifecycleTag = item.lifecycle?.state === 'not-started'
            ? statusBase + '（未开始）'
            : (item.lifecycle?.state === 'ongoing' ? statusBase + '（进行中）' : statusBase)
          const skipSuffix = typeof item.checks?.skipped === 'number' && item.checks.skipped > 0
            ? '/' + metricsCount(item.checks.skipped)
            : '/0'
          return {
            key: 'slice-' + item.id,
            cells: [
              h('button', {
                key: 'toggle-' + item.id,
                style: styles.metricsSliceButton,
                'aria-expanded': expanded,
                onClick: () => selectSlice(expanded ? null : item.id)
              }, (item.title === null ? item.id : item.id + ' ' + item.title) + (expanded ? '（收起）' : '（展开）')),
              METRICS_EVIDENCE_LABEL[item.evidenceSource] ?? '—',
              lifecycleTag,
              withCompleteness(
                metricsDuration(item.time.wallMs) + (item.time.wallOngoing === true ? '（进行中）' : ''),
                item.time.wallCompleteness),
              withCompleteness(metricsDuration(item.time.activeMs), item.time.activeCompleteness),
              withCompleteness(metricsDuration(item.time.waitUserMs), item.time.waitUserCompleteness),
              withCompleteness(metricsDuration(item.time.idleMs), item.time.idleCompleteness ?? null),
              withCompleteness(
                metricsCount(item.checks.passed) + '/' + metricsCount(item.checks.failed) + skipSuffix,
                item.checks.completeness),
              withCompleteness(
                metricsCount(item.rework.firstReviewRounds) + '/' + metricsCount(item.rework.recheckRounds),
                item.rework.completeness),
              withCompleteness(
                metricsCount(item.rework.fixCompletedRounds) + '/' + metricsCount(item.rework.fixRounds),
                item.rework.completeness),
              withCompleteness(metricsBytes(reviewPackage.bytes), reviewPackage.completeness),
              withCompleteness(metricsBytes(item.artifacts?.totalBytes), item.artifacts?.completeness)
            ]
          }
        })
        const checkRows = (slice?.checks?.entries ?? []).map((entry) => ({
          key: 'check-' + entry.n,
          cells: [
            metricsCount(entry.n),
            metricsTime(entry.at),
            entry.skipped === true ? '跳过' : (entry.passed === true ? '通过' : (entry.passed === false ? '失败' : '—')),
            entry.unbased === true ? '没有基线' : (entry.skipped === true ? '不算通过' : '')
          ]
        }))
        const reviewRows = (slice?.rework?.reviewEntries ?? []).map((entry) => ({
          key: 'review-' + entry.part + '-' + entry.round,
          cells: [
            entry.part ?? '—',
            metricsCount(entry.round),
            entry.isRecheck === true ? '修复后复审' : (entry.isRecheck === false ? '初审' : '无法分类'),
            metricsTime(entry.ingestedAt),
            entry.invalidated === true ? '已作废' : (entry.skipped === true ? '已跳过' : '')
          ]
        }))
        const fixRows = (slice?.rework?.fixEntries ?? []).map((entry) => ({
          key: 'fix-' + entry.part + '-' + entry.round,
          cells: [
            entry.part ?? '—',
            metricsCount(entry.round),
            metricsTime(entry.at),
            entry.completed === true ? '已完成' : '—'
          ]
        }))
        const phaseRows = (Array.isArray(slice?.phaseEntries) ? slice.phaseEntries : []).map((entry, idx) => {
          const scopeLabel = [
            entry.part ?? null,
            entry.round !== null && entry.round !== undefined ? '第' + entry.round + '轮' : null,
            entry.check !== null && entry.check !== undefined ? '检' + entry.check : null
          ].filter(Boolean).join(' · ') || '—'
          return {
            key: 'phase-' + idx + '-' + String(entry.startedAt ?? ''),
            cells: [
              METRICS_STAGE_LABEL[entry.stage] ?? '—',
              METRICS_ROLE_LABEL[entry.role] ?? '—',
              METRICS_SOURCE_LABEL[entry.source] ?? '—',
              scopeLabel,
              metricsTime(entry.startedAt),
              metricsTime(entry.endedAt),
              metricsDuration(entry.durationMs),
              METRICS_PHASE_STATUS_LABEL[entry.status] ?? '—'
            ]
          }
        })
        const sliceDetail = slice === null
          ? null
          : h('section', { id: 'dsh-slice-pipeline-metrics-slice', style: styles.metricsSliceDetail },
              h('div', { style: styles.metricsModuleHead },
                h('h3', { style: styles.sectionTitle }, '单片详情：' + (slice.title ?? slice.id)),
                h('span', { style: styles.metricsModuleMeta },
                  (METRICS_STATUS_LABEL[slice.status] ?? '—')
                    + (slice.lifecycle?.state ? ' · ' + (METRICS_LIFECYCLE_LABEL[slice.lifecycle.state] ?? '—') : '')
                    + (slice.evidenceSource ? ' · ' + (METRICS_EVIDENCE_LABEL[slice.evidenceSource] ?? '—') : ''))),
              h('div', { style: styles.metricsFacts },
                h('span', null, '开工：' + metricsTime(slice.lifecycle?.startedAt ?? slice.firstActivityAt)),
                h('span', null, '结束：' + metricsTime(slice.lifecycle?.endedAt ?? null)),
                h('span', null, '最后活动：' + metricsTime(slice.lastActivityAt)),
                h('span', null, '验收：' + metricsTime(slice.acceptedAt)),
                h('span', null, '提交：' + metricsTime(slice.submittedAt)),
                h('span', null, '放弃：' + metricsTime(slice.abandonedAt)),
                h('span', null, '退回：' + metricsTime(slice.revertedAt)),
                h('span', null, '依赖：' + (slice.dependsOn.length > 0 ? slice.dependsOn.join('、') : '—'))),
              metricsGroups(slice),
              h('h4', { style: styles.metricsGroupTitle }, '检查简表'),
              metricsTable(['检查', '时间', '结果', '说明'], checkRows, '没有检查简表。'),
              h('h4', { style: styles.metricsGroupTitle }, '审查简表'),
              metricsTable(['段', '轮次', '阶段', '收件时间', '情况'], reviewRows, '没有审查简表。'),
              h('h4', { style: styles.metricsGroupTitle }, '修复简表'),
              metricsTable(['段', '轮次', '时间', '情况'], fixRows, '没有修复简表。'),
              h('h4', { style: styles.metricsGroupTitle }, '阶段执行明细'),
              metricsTable(
                ['阶段', '角色', '来源', '段/轮/检', '开始', '结束', '时长', '结果'],
                phaseRows,
                '没有采集到阶段执行明细。'))
        const truncationNotices = []
        if (value.captureTruncated === true) {
          truncationNotices.push(h('p', { key: 'trunc-cap', style: styles.metricsNoticeLine },
            '采集记录已达每计划上限，相关统计按已保存部分计算（证据未收全）。'))
        }
        if (value.rowsTruncated === true) {
          truncationNotices.push(h('p', { key: 'trunc-rows', style: styles.metricsNoticeLine },
            '简表明细行数超过本次响应上限，仅列表行已裁剪（合计数字不受影响）。'))
        }
        if (value.truncated === true && value.captureTruncated !== true && value.rowsTruncated !== true) {
          truncationNotices.push(h('p', { key: 'trunc-gen', style: styles.metricsNoticeLine },
            '数据量较大，这次结果已按上限截断。'))
        }
        return h('div', { style: styles.metricsDetailBody },
          h('div', { style: styles.metricsModuleHead },
            h('h3', { style: styles.sectionTitle }, value.module.title ?? value.module.name),
            h('span', { style: styles.metricsModuleMeta },
              (METRICS_MODULE_STATUS_LABEL[value.module.status] ?? '—')
                + ' · ' + (WORKFLOW_MODE_LABELS[value.module.workflow] ?? value.module.workflow ?? '—')
                + (value.summary?.evidenceSource
                  ? ' · ' + (METRICS_EVIDENCE_LABEL[value.summary.evidenceSource] ?? '—')
                  : '')
                + ' · 版本 ' + metricsCount(value.module.revision))),
          metricsWarnings(value.warnings),
          ...truncationNotices,
          h('h3', { style: styles.sectionTitle }, '模块汇总'),
          metricsGroups(value.summary, { moduleLevel: true }),
          h('h3', { style: styles.sectionTitle }, '旧版对照'),
          h('p', { style: styles.muted },
            '按交付协议和范围、风险、负载、验收四项口径分组。墙钟是各样本墙钟之和，不是并集；有效工时是区间并集；'
              + '资源按调用或运行次数各自累计，不与时间混算。缺失的数字显示「—」，不按 0 计，'
              + '只能证明一部分的数字标「部分」并写清覆盖范围，也不跨协议混算差值。'
              + '真实生产、模拟、来源不明和坏标记分开成组：只有真实生产样本计入首次通过分母，其余只作观测；'
              + '这一节只并列展示，不据此宣称提效。'),
          metricsComparison(value.comparison),
          h('h3', { style: styles.sectionTitle }, '各片对比'),
          metricsTable(
            ['片', '来源', '状态', '自然耗时', '有效执行', '等待用户', '空闲', '检查（过/败/跳）', '初审/复审', '修复轮（完成/已记）', '审查包', '材料'],
            comparisonRows,
            '这个模块还没有片。'),
          sliceDetail)
      }

      const moduleRows = listValue === null ? [] : listValue.modules
      const moduleNav = h('nav', { style: styles.metricsModuleList },
        h('div', { style: styles.metricsListTitle }, '模块（' + metricsCount(moduleRows.length) + '）'),
        ...moduleRows.map((row) => {
          const key = row.module + '|' + row.source
          const active = selectedModule !== null && selectedModule.module + '|' + selectedModule.source === key
          return h('button', {
            key,
            style: active ? styles.metricsModuleActive : styles.metricsModule,
            onClick: () => openModule(row, selectedWorkspaceId)
          },
            h('span', { style: styles.metricsModuleName }, row.module),
            h('span', { style: styles.metricsModuleMeta },
              (METRICS_MODULE_STATUS_LABEL[row.status] ?? '—')
                + ' · ' + (WORKFLOW_MODE_LABELS[row.workflow] ?? row.workflow ?? '—')
                + ' · ' + metricsCount(row.sliceCounts?.total) + ' 片'))
        }))

      const detailPane = h('main', { style: styles.metricsDetail },
        listValue === null ? null : metricsWarnings(listValue.warnings),
        listValue === null || listValue.truncated !== true
          ? null
          : h('p', { style: styles.metricsNoticeLine }, '模块数量达到上限，结果只列出了前面的一部分。'),
        detailState.status === 'idle' ? h('p', { style: styles.muted }, '选择一个模块查看它的统计。') : null,
        detailState.status === 'loading' ? h('p', { style: styles.muted }, '正在读取模块统计…') : null,
        detailState.status === 'error' || detailState.status === 'bad'
          ? h('p', { style: styles.error }, detailState.message)
          : null,
        detailValue === null ? null : renderDetail(detailValue, selectedSlice))

      const choosePanel = selectedWorkspaceId === null
        ? h('div', { style: styles.metricsPanel },
            h('p', { style: workspacesFailed ? styles.error : styles.muted },
              workspacesFailed
                ? '工作区列表读不出来，统计暂时不可用。'
                : (ready
                    ? (items.length === 0
                        ? '这个环境还没有工作区，先创建一个工作区再来查看统计。'
                        : '请选择一个工作区查看它的模块统计。')
                    : '正在读取工作区列表…')))
        : null
      const listNotice = selectedWorkspaceId !== null && listState.status === 'loading'
        ? h('p', { style: styles.muted }, '正在读取模块…')
        : null
      const listError = listState.status === 'error' || listState.status === 'bad'
        ? h('div', { style: styles.metricsPanel }, h('p', { style: styles.error }, listState.message))
        : null
      // A complete discovery with zero modules is an empty workspace; a read that came back empty with
      // source or record warnings (or a cut-short scan) is a degraded read and must not look empty.
      const listEmpty = listState.status === 'empty'
        ? h('div', { style: styles.metricsPanel },
            h('p', { style: styles.muted }, '这个工作区还没有模块记录。'))
        : null
      const listEmptyDegraded = listState.status === 'empty-degraded'
        ? h('div', { style: styles.metricsPanel },
            h('p', { style: styles.error }, '这次没读到可用的模块记录：部分来源或记录读不出来，不能当作工作区里没有模块。'),
            metricsWarnings(listState.value.warnings),
            listState.value.truncated === true
              ? h('p', { style: styles.metricsNoticeLine }, '数据量较大，这次结果已按上限截断。')
              : null)
        : null
      const modulePane = listValue !== null && listValue.modules.length > 0
        ? h('div', { style: styles.metricsLayout }, moduleNav, detailPane)
        : null

      return h('div', { style: styles.metricsRoot },
        h('div', { style: styles.metricsHeader },
          h('div', { style: { minWidth: 0 } },
            h('h2', { style: styles.title }, '开发统计'),
            h('p', { style: styles.intro },
              '按工作区查看已有模块的开发时间、检查、返工和材料。只用模块自己已经记下的内容还原，缺少的数字显示「—」；'
                + '对照统计里模拟、来源不明和坏标记样本单独成组，不算真实生产。')),
          h('div', { style: styles.metricsControls },
            h('label', { style: styles.metricsControlLabel }, '工作区',
              h('select', {
                style: styles.select,
                value: selectedWorkspaceId ?? '',
                disabled: !ready || items.length === 0,
                onChange: (event) => {
                  if (event.target.value !== '') selectWorkspace(event.target.value)
                }
              },
                h('option', { value: '' }, ready ? (items.length === 0 ? '（没有工作区）' : '请选择工作区') : '正在读取工作区…'),
                ...items.map((item) => h('option', {
                  key: item.workspaceId, value: item.workspaceId
                }, typeof item.title === 'string' && item.title !== '' ? item.title : item.workspaceId)))),
            h('button', {
              style: styles.metricsRefresh,
              disabled: selectedWorkspaceId === null || listState.status === 'loading',
              onClick: () => {
                if (selectedWorkspaceId === null) return
                void loadModules(selectedWorkspaceId, { keepModule: true })
              }
            }, '刷新'))),
        choosePanel,
        listNotice,
        listError,
        listEmpty,
        listEmptyDegraded,
        modulePane)
    }


    /** Whether one list body has the fixed shape this page can read. */
    function validListResponse(value) {
      return value !== null && typeof value === 'object'
        && value.schemaVersion === 1
        && value.dataSource === 'history-only'
        && value.workspace !== null && typeof value.workspace === 'object'
        && Array.isArray(value.modules)
        && Array.isArray(value.warnings)
    }

    /** Whether one detail body has the fixed shape this page can read. */
    function validDetailResponse(value) {
      return value !== null && typeof value === 'object'
        && value.schemaVersion === 1
        && value.dataSource === 'history-only'
        && value.workspace !== null && typeof value.workspace === 'object'
        && value.module !== null && typeof value.module === 'object'
        && value.summary !== null && typeof value.summary === 'object'
        && Array.isArray(value.slices)
        && Array.isArray(value.warnings)
    }

    /**
     * Register the page, its sidebar entry and the workspace menu item.
     *
     * The sidebar and main entries share one id/key pair, which is what makes the sidebar row open
     * this page. The workspace menu item is only registered when the host really offers both the menu
     * registry and the layout panel selector; without them the sidebar entry still works and the
     * settings page is untouched.
     */
    function registerMetricsPanel(ctx) {
      const bridge = {
        selection: metricsSelection,
        getService: (name) => {
          try {
            return typeof ctx.get === 'function' ? ctx.get(name) : undefined
          } catch {
            return undefined
          }
        }
      }
      ctx.slots.inject('main', () => ctx.slots.register({
        name: 'main',
        key: METRICS_PANEL_ID,
        inject: () => ({ metricsBridge: bridge })
      }, MetricsPage))
      ctx.slots.inject('sidebar.panellist', () => ctx.slots.register({
        name: 'sidebar.panellist',
        id: METRICS_PANEL_ID,
        order: 20,
        label: () => '开发统计'
      }, MetricsPanelIcon))
      if (typeof ctx.inject !== 'function') return
      ctx.inject(['layout', 'contextMenus'], (child) => {
        child.effect(() => child.contextMenus.register({
          id: 'dsh-slice-pipeline.metrics',
          target: 'workspace',
          order: 300,
          resolve: (target) => {
            const workspaceId = target?.workspaceId
            if (typeof workspaceId !== 'string' || workspaceId === '') return []
            return [{
              id: 'view',
              label: '查看开发统计',
              run: () => {
                metricsSelection.select(workspaceId)
                child.layout.selectPanel(METRICS_PANEL_ID)
              }
            }]
          }
        }), 'dsh-slice-pipeline: workspace metrics menu')
      })
    }

    // ---- Live owner-witness approval ------------------------------------------------
    //
    // The live authority asks one blocking approval question through the native host
    // question entry and replaces its id with a random witness id. A single explicit
    // click on this card is both the native answer and the owner-authenticated witness:
    // the chosen original label is first returned to the host's owner-only route, and
    // only a real HTTP success lets the same label settle the native question. Nothing
    // is fetched before a click, nothing is polled, and every unrelated question keeps
    // the native composer because this chain entry's selector returns null for it.

    const WITNESS_APPROVAL_PATH = '/plugin/dsh-slice-pipeline/live-authority/decision'
    // The host mints the id with randomUUID() (canonical lowercase version-4 shape).
    // A bare prefix, a truncated id or another plugin's question id is never ours.
    const WITNESS_ID_PATTERN = /^dsh-slice-pipeline-witness-[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/
    // A local same-origin route answers in milliseconds; a hung request must still end
    // in an explicit error instead of leaving the user waiting forever. This is one
    // bounded wait per click, never a polling timer.
    const WITNESS_FETCH_TIMEOUT_MS = 15000

    /** Full question content that must stay identical from render to click to answer. */
    function witnessQuestionSignature(question) {
      const value = question !== null && typeof question === 'object' ? question : {}
      const intent = value.intent !== null && typeof value.intent === 'object' ? value.intent : {}
      const options = Array.isArray(value.options) ? value.options : []
      return JSON.stringify({
        id: typeof value.id === 'string' ? value.id : '',
        header: typeof value.header === 'string' ? value.header : '',
        question: typeof value.question === 'string' ? value.question : '',
        detail: typeof value.detail === 'string' ? value.detail : '',
        options: options.map((option) => ({
          label: option !== null && typeof option === 'object' && typeof option.label === 'string' ? option.label : '',
          description: option !== null && typeof option === 'object' && typeof option.description === 'string' ? option.description : ''
        })),
        multiSelect: value.multiSelect === true,
        approve: typeof intent.approve === 'string' ? intent.approve : '',
        reject: typeof intent.reject === 'string' ? intent.reject : ''
      })
    }

    /**
     * Narrow the composer chain owner to this plugin's blocking owner-witness approval
     * question. Every other pending interaction (and every malformed witness) returns
     * null so the native entries keep their presentation untouched.
     * @param owner - `{ sessionId, pendingInteraction }` composer chain currency.
     * @returns the narrowed match, or null to leave the native presentation alone.
     */
    function witnessApprovalOf(owner) {
      if (owner === null || typeof owner !== 'object') return null
      const sessionId = typeof owner.sessionId === 'string' ? owner.sessionId : ''
      if (sessionId === '') return null
      const pending = owner.pendingInteraction
      if (pending === null || typeof pending !== 'object') return null
      if (pending.kind !== undefined && pending.kind !== 'question') return null
      if (pending.sessionId !== sessionId) return null
      if (pending.callId !== undefined && pending.callId !== null) return null
      if (pending.review !== undefined && pending.review !== null) return null
      const questions = pending.questions
      if (!Array.isArray(questions) || questions.length !== 1) return null
      const question = questions[0]
      if (question === null || typeof question !== 'object') return null
      if (typeof question.id !== 'string' || !WITNESS_ID_PATTERN.test(question.id)) return null
      if (question.multiSelect === true) return null
      if (typeof question.detail !== 'string' || typeof question.question !== 'string') return null
      const intent = question.intent
      if (intent === null || typeof intent !== 'object' || intent.kind !== 'approval') return null
      if (intent.remember !== undefined && intent.remember !== null) return null
      const approve = typeof intent.approve === 'string' ? intent.approve : ''
      const reject = typeof intent.reject === 'string' ? intent.reject : ''
      if (approve === '' || reject === '' || approve === reject) return null
      const options = Array.isArray(question.options) ? question.options : []
      const offered = options.filter((option) => option !== null && typeof option === 'object' && typeof option.label === 'string')
      // Only the two distinct explicit choices this card renders: no remember pair, no extras.
      if (offered.length !== 2) return null
      if (offered[0].label === offered[1].label) return null
      if (!offered.some((option) => option.label === approve)) return null
      if (!offered.some((option) => option.label === reject)) return null
      return {
        pending,
        sessionId,
        question,
        approve,
        reject,
        signature: witnessQuestionSignature(question)
      }
    }

    /** Whether a card snapshot is the live blocking waterfall question this card answers. */
    function witnessSnapshotAnswerable(snapshot) {
      if (snapshot === null || typeof snapshot !== 'object') return false
      if (snapshot.closed === true) return false
      if (snapshot.state !== 'open') return false
      if (snapshot.channel !== 'waterfall') return false
      if (snapshot.countdown !== undefined || snapshot.autoReject !== undefined) return false
      return true
    }

    /** A readable error detail from an unknown thrown value. */
    function witnessErrorMessage(error) {
      if (error !== null && typeof error === 'object' && typeof error.message === 'string' && error.message !== '') return error.message
      return String(error)
    }

    const witnessStyles = {
      frame: {
        display: 'flex', flexDirection: 'column', gap: '12px', padding: '16px',
        border: '1px solid var(--dsw-alias-border-l3)', borderRadius: '12px',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        maxHeight: 'min(70vh, 620px)', minHeight: 0, overflow: 'hidden', boxSizing: 'border-box'
      },
      header: { display: 'flex', flexDirection: 'column', gap: '4px', flexShrink: 0 },
      eyebrow: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' },
      question: { margin: 0, fontSize: '14px', lineHeight: '22px', fontWeight: 600 },
      detail: {
        margin: 0, padding: '10px 12px', flex: '1 1 auto', minHeight: '48px',
        maxHeight: 'min(42vh, 320px)', overflowY: 'auto', overflowX: 'hidden',
        whiteSpace: 'pre-wrap', overflowWrap: 'anywhere', wordBreak: 'break-word',
        fontFamily: 'var(--ds-font-family-code, ui-monospace, monospace)',
        fontSize: '12px', lineHeight: '20px', color: 'var(--dsw-alias-label-secondary)',
        background: 'var(--dsw-alias-bg-layer-2)', border: '1px solid var(--dsw-alias-border-l3)',
        borderRadius: '8px', userSelect: 'text'
      },
      actions: { display: 'flex', flexDirection: 'column', gap: '8px', flexShrink: 0 },
      optionButton: {
        display: 'flex', flexDirection: 'column', alignItems: 'flex-start', gap: '2px',
        width: '100%', boxSizing: 'border-box', textAlign: 'left', padding: '10px 12px',
        borderRadius: '8px', border: '1px solid var(--dsw-alias-border-l4)',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer', font: 'inherit', fontSize: '13px', lineHeight: '20px'
      },
      approveButton: {
        borderColor: 'var(--dsw-alias-state-business-primary)',
        background: 'var(--dsw-alias-state-business-primary)',
        color: 'var(--dsw-alias-label-inverse, #fff)'
      },
      optionLabel: { fontWeight: 600 },
      optionDescription: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' },
      approveDescription: { color: 'inherit', opacity: 0.85 },
      error: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-state-error-primary)' },
      status: { margin: 0, fontSize: '12px', lineHeight: '18px', color: 'var(--dsw-alias-label-tertiary)' },
      footer: { display: 'flex', flexWrap: 'wrap', gap: '8px', alignItems: 'center', justifyContent: 'space-between', flexShrink: 0 },
      note: { fontSize: '11px', lineHeight: '16px', color: 'var(--dsw-alias-label-tertiary)' },
      cancelButton: {
        padding: '6px 12px', borderRadius: '6px', border: '1px solid var(--dsw-alias-border-l4)',
        background: 'var(--dsw-alias-bg-layer-1)', color: 'var(--dsw-alias-label-primary)',
        cursor: 'pointer', font: 'inherit', fontSize: '12px', lineHeight: '18px'
      }
    }

    /**
     * Chain entry component: the question key keeps one card instance per witness id.
     * @param props - composer chain props plus `matched` from {@link witnessApprovalOf}.
     */
    function WitnessApprovalComposer(props) {
      const matched = props ? props.matched : null
      const key = matched && matched.question && typeof matched.question.id === 'string' ? matched.question.id : ''
      return h(WitnessApprovalCard, {
        key,
        matched,
        sessionId: props ? props.sessionId : undefined
      })
    }

    /**
     * One blocking owner-witness approval card. It only reacts to an explicit click,
     * returns the witness label to the owner-only route first, and settles the native
     * question with the very same label only after a real HTTP success.
     * @param props - `{ matched, sessionId }`.
     */
    function WitnessApprovalCard(props) {
      const matched = props ? props.matched : null
      const propSessionId = props ? props.sessionId : undefined
      const pending = matched && matched.pending ? matched.pending : null
      const question = matched && matched.question ? matched.question : null

      const subscribe = React.useCallback((listener) => {
        if (pending !== null && typeof pending.subscribe === 'function') return pending.subscribe(listener)
        return () => {}
      }, [pending])
      const readSnapshot = React.useCallback(() => {
        if (pending !== null && typeof pending.getSnapshot === 'function') return pending.getSnapshot()
        return null
      }, [pending])
      const snapshot = React.useSyncExternalStore(subscribe, readSnapshot)

      const [phase, setPhase] = React.useState('idle')
      const [error, setError] = React.useState('')
      const latest = React.useRef({ matched, sessionId: propSessionId, pending })
      latest.current = { matched, sessionId: propSessionId, pending }
      const busy = React.useRef(false)
      const alive = React.useRef(true)
      const abortRef = React.useRef(null)
      const timerRef = React.useRef(null)

      const stopRequest = React.useCallback(() => {
        if (timerRef.current !== null) {
          clearTimeout(timerRef.current)
          timerRef.current = null
        }
        const controller = abortRef.current
        abortRef.current = null
        if (controller !== null && controller !== undefined) {
          try { controller.abort() } catch { /* an already aborted request is fine */ }
        }
      }, [])

      React.useEffect(() => {
        alive.current = true
        return () => {
          alive.current = false
          stopRequest()
        }
      }, [stopRequest])

      const closed = snapshot === null || snapshot === undefined || snapshot.closed === true
      const answerable = !closed && witnessSnapshotAnswerable(snapshot)
      React.useEffect(() => {
        if (!answerable) stopRequest()
      }, [answerable, stopRequest])

      if (matched === null || matched === undefined || pending === null || question === null) return null

      const posting = phase === 'posting'
      const approveLabel = matched.approve
      const rejectLabel = matched.reject
      const options = Array.isArray(question.options) ? question.options : []
      const offered = options.filter((option) => option !== null && typeof option === 'object'
        && (option.label === approveLabel || option.label === rejectLabel))
      const descriptionOf = (label) => {
        const option = options.find((item) => item !== null && typeof item === 'object' && item.label === label)
        return option !== undefined && typeof option.description === 'string' ? option.description : ''
      }

      const stillSame = (expectedSignature) => {
        const current = latest.current
        if (current.matched !== matched) return null
        if (current.pending !== pending) return null
        if (current.sessionId !== propSessionId) return null
        if (propSessionId !== pending.sessionId) return null
        const fresh = witnessApprovalOf({ sessionId: current.sessionId, pendingInteraction: current.pending })
        if (fresh === null || fresh.pending !== pending) return null
        if (fresh.signature !== expectedSignature) return null
        return fresh
      }

      const handleChoice = async (choice) => {
        if (!alive.current) return
        if (choice !== 'approve' && choice !== 'reject') return
        if (busy.current) return
        if (phase !== 'idle' && phase !== 'failed-approve') return
        const current = latest.current
        const target = current.pending
        if (target === null || target === undefined) return
        const expectedSignature = matched.signature
        const same = stillSame(expectedSignature)
        if (same === null) {
          setError('这道审批已经变化或不再是本插件发起的那一题，没有提交。')
          setPhase('failed-approve')
          return
        }
        const snap = typeof target.getSnapshot === 'function' ? target.getSnapshot() : null
        if (!witnessSnapshotAnswerable(snap)) {
          setError('这道审批已经结束或暂时不能回答，没有提交。')
          setPhase('failed-approve')
          return
        }
        const id = same.question.id
        const label = choice === 'approve' ? same.approve : same.reject
        const fetchImpl = typeof fetch === 'function'
          ? fetch
          : (typeof globalThis !== 'undefined' && typeof globalThis.fetch === 'function' ? globalThis.fetch : null)

        busy.current = true
        setError('')
        setPhase('posting')
        const controller = typeof AbortController === 'function' ? new AbortController() : null
        abortRef.current = controller
        let timedOut = false
        if (typeof setTimeout === 'function') {
          timerRef.current = setTimeout(() => {
            timedOut = true
            if (controller !== null) {
              try { controller.abort() } catch { /* already aborted */ }
            }
          }, WITNESS_FETCH_TIMEOUT_MS)
        }
        let failure = ''
        let response = null
        let body = null
        try {
          if (fetchImpl === null) {
            failure = '当前客户端没有 fetch，无法把审批见证回传宿主，没有返回同意'
          } else {
            try {
              response = await fetchImpl(WITNESS_APPROVAL_PATH, {
                method: 'POST',
                credentials: 'same-origin',
                headers: { 'Content-Type': 'application/json' },
                body: JSON.stringify({ id, selected: [label] }),
                ...(controller === null ? {} : { signal: controller.signal })
              })
            } catch (cause) {
              if (timedOut) failure = '等待宿主验证审批超时，没有返回同意'
              else if (controller !== null && controller.signal.aborted) failure = '审批见证请求已取消，没有返回同意'
              else failure = '审批见证请求没有送达宿主（' + witnessErrorMessage(cause) + '），没有返回同意'
            }
            if (failure === '' && response !== null && typeof response === 'object') {
              if (response.ok === true) {
                if (typeof response.json === 'function') {
                  try { body = await response.json() } catch { body = null }
                }
                if (body === null || typeof body !== 'object' || body.ok !== true || body.accepted !== true) {
                  failure = '宿主没有确认这次审批见证（响应缺少 ok/accepted），没有返回同意'
                }
              } else {
                let problem = ''
                if (typeof response.json === 'function') {
                  try {
                    const payload = await response.json()
                    if (payload !== null && typeof payload === 'object' && typeof payload.problem === 'string') problem = payload.problem
                  } catch { /* keep the status-only message */ }
                }
                failure = '宿主拒绝了这次审批见证（HTTP ' + String(response.status) + '）'
                  + (problem === '' ? '' : '：' + problem) + '，没有返回同意'
              }
            } else if (failure === '') {
              failure = '宿主没有返回审批见证结果，没有返回同意'
            }
          }
        } finally {
          if (timerRef.current !== null) {
            clearTimeout(timerRef.current)
            timerRef.current = null
          }
          if (abortRef.current === controller) abortRef.current = null
        }

        if (!alive.current) {
          busy.current = false
          return
        }
        // A timed-out wait never turns into an approval, even if a non-conforming
        // fetch implementation resolves after the abort.
        if (failure === '' && timedOut) failure = '等待宿主验证审批超时，没有返回同意'
        // Closing or unmounting aborts the request; a late response must neither answer
        // nor overwrite the ended card with a stale error.
        if (controller !== null && controller.signal.aborted && !timedOut) {
          busy.current = false
          setPhase('idle')
          return
        }
        const nowSnapshot = typeof target.getSnapshot === 'function' ? target.getSnapshot() : null
        const nowSame = stillSame(expectedSignature)
        const answerableNow = witnessSnapshotAnswerable(nowSnapshot)

        if (failure === '' && nowSame !== null && answerableNow) {
          try {
            await target.answer({ answers: [{ id, selected: [label] }] })
            if (alive.current) {
              setError('')
              setPhase('done')
            }
          } catch (cause) {
            if (alive.current) {
              setError('审批见证已回传，但原生问答没有提交成功（' + witnessErrorMessage(cause)
                + '）；这次审批不会生效，请取消。')
              setPhase('accepted-answer-failed')
            }
          }
          busy.current = false
          return
        }

        if (failure === '' && (nowSame === null || !answerableNow)) {
          if (alive.current) {
            setError('审批问题在提交期间已经结束或发生变化，没有提交答复。')
            setPhase('failed-approve')
          }
          busy.current = false
          return
        }

        // A rejection never grants anything: when the witness route failed, still return
        // the same explicit rejection to the native question if it is still answerable.
        if (choice === 'reject' && nowSame !== null && answerableNow) {
          try {
            await target.answer({ answers: [{ id, selected: [label] }] })
            if (alive.current) {
              setError(failure + '；已按拒绝提交这次审批。')
              setPhase('done')
            }
            busy.current = false
            return
          } catch {
            /* fall through to the explicit error and cancel */
          }
        }

        if (alive.current) {
          setError(failure === '' ? '这次审批没有提交成功，没有返回同意。' : failure + '；这次审批不会生效。')
          setPhase(choice === 'reject' ? 'failed-reject' : 'failed-approve')
        }
        busy.current = false
      }

      const handleCancel = async () => {
        if (!alive.current) return
        if (busy.current) return
        const target = latest.current.pending
        if (target === null || target === undefined) return
        if (typeof target.dismiss !== 'function') {
          setError('这道审批不能取消，请等待宿主结束这次问答。')
          setPhase('failed-reject')
          return
        }
        busy.current = true
        try {
          await target.dismiss()
          if (alive.current) {
            setError('')
            setPhase('done')
          }
        } catch (cause) {
          if (alive.current) {
            setError('取消没有成功（' + witnessErrorMessage(cause) + '）；请等待宿主结束这次问答或关闭面板。')
            setPhase('failed-reject')
          }
        } finally {
          busy.current = false
        }
      }

      const handleKeyDown = (event) => {
        if (event === null || typeof event !== 'object' || event.key !== 'Escape') return undefined
        if (!answerable || phase === 'posting' || phase === 'done') return undefined
        if (typeof event.preventDefault === 'function') event.preventDefault()
        if (typeof event.stopPropagation === 'function') event.stopPropagation()
        return handleCancel()
      }

      const optionButton = (label, action, extraStyle) => {
        const description = descriptionOf(label)
        const disabled = posting || !answerable
        const style = Object.assign(
          {},
          witnessStyles.optionButton,
          extraStyle,
          disabled ? { opacity: 0.55, cursor: 'default' } : null
        )
        const descriptionStyle = extraStyle === witnessStyles.approveButton
          ? Object.assign({}, witnessStyles.optionDescription, witnessStyles.approveDescription)
          : witnessStyles.optionDescription
        return h('button', {
          key: action,
          type: 'button',
          style,
          disabled,
          'data-witness-action': action,
          onClick: () => handleChoice(action)
        },
          h('span', { style: witnessStyles.optionLabel }, label),
          description === '' ? null : h('span', { style: descriptionStyle }, description)
        )
      }

      const actions = []
      if (!closed && (phase === 'idle' || phase === 'posting')) {
        for (const option of offered) {
          const action = option.label === approveLabel ? 'approve' : 'reject'
          actions.push(optionButton(option.label, action, action === 'approve' ? witnessStyles.approveButton : null))
        }
      } else if (!closed && phase === 'failed-approve') {
        actions.push(optionButton(rejectLabel, 'reject', null))
      }

      let status = ''
      if (phase === 'done') status = '已提交给宿主。'
      else if (closed) status = '这次审批已经结束。'
      else if (phase === 'posting') status = '正在向宿主验证并提交你的选择…'
      else if (!answerable) status = '正在等待宿主连接这道审批…'
      else if (phase === 'failed-approve') status = '没有返回同意。你可以拒绝这次审批，或取消这次审批。'
      else if (phase === 'failed-reject' || phase === 'accepted-answer-failed') status = '请取消这次审批。'

      const cancel = !closed && phase !== 'done'
        ? h('button', {
            key: 'cancel',
            type: 'button',
            style: Object.assign({}, witnessStyles.cancelButton, posting ? { opacity: 0.55, cursor: 'default' } : null),
            disabled: posting,
            'data-witness-cancel': 'true',
            onClick: () => handleCancel()
          }, '取消这次审批')
        : null

      const headerText = typeof question.header === 'string' && question.header !== '' ? question.header : '需要你明确确认'
      const detailText = typeof question.detail === 'string' ? question.detail : ''
      return h('section', {
        'data-witness-approval': 'true',
        role: 'group',
        'aria-label': '需要你明确确认的审批',
        'aria-busy': posting ? 'true' : undefined,
        style: witnessStyles.frame,
        onKeyDown: handleKeyDown
      },
        h('header', { style: witnessStyles.header },
          h('div', { style: witnessStyles.eyebrow }, headerText),
          h('h2', { style: witnessStyles.question }, question.question)
        ),
        h('div', {
          role: 'region',
          'aria-label': '审批详情',
          tabIndex: 0,
          'data-witness-detail': 'true',
          style: witnessStyles.detail
        }, detailText),
        actions.length > 0 ? h('div', { style: witnessStyles.actions }, ...actions) : null,
        error !== '' ? h('p', { role: 'alert', style: witnessStyles.error }, error) : null,
        status !== '' ? h('p', { role: 'status', 'aria-live': 'polite', style: witnessStyles.status }, status) : null,
        h('div', { style: witnessStyles.footer },
          h('span', { style: witnessStyles.note }, '只有点击明确选项才会提交；不会自动同意。'),
          cancel
        )
      )
    }

    /**
     * Register the witness approval as a high-priority composer chain entry. The
     * selector is deliberately narrow: anything that is not this plugin's single
     * blocking approval question returns null and leaves the native UI untouched.
     * @param ctx - client plugin context.
     */
    function registerWitnessApproval(ctx) {
      if (ctx === null || typeof ctx !== 'object') return
      const slots = ctx.slots
      if (slots === null || typeof slots !== 'object') return
      if (typeof slots.inject !== 'function' || typeof slots.register !== 'function') return
      slots.inject('conversation.composer', () => slots.register({
        name: 'conversation.composer',
        // Lower than the native question entry (default 0) and approval panel (1);
        // a null result passes the owner on to the native entries unchanged.
        priority: -2,
        select: witnessApprovalOf
      }, WitnessApprovalComposer))
    }

    function apply(ctx) {
      const form = ctx.configForms.get(PLUGIN_ID)
      if (typeof ctx.inject === 'function') registerClaudePanel(ctx, form)
      registerMetricsPanel(ctx)
      registerWitnessApproval(ctx)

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
            const result = await ctx.remote.models.catalog()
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
        const p4ClientPath = typeof value.p4ClientPath === 'string' ? value.p4ClientPath : ''
        const plainWordsText = Array.isArray(value.plainWords) ? value.plainWords.join('\n') : ''
        const writePathValue = (path, text, previous) => {
          if (text === previous) return
          const cleaned = cleanPathInput(text)
          write([cleaned === '' ? { op: 'unset', path } : { op: 'set', path, value: cleaned }])
        }
        const writeP4ClientPath = (text) => {
          const cleaned = cleanPathInput(typeof text === 'string' ? text : '')
          if (cleaned === '') {
            if (p4ClientPath === '') return
            setSaveError(null)
            write([{ op: 'unset', path: ['p4ClientPath'] }])
            return
          }
          if (!isNativeP4ClientPath(cleaned)) {
            setSaveError('P4 只读核验专用程序路径只接受原生绝对路径（如 D:\\tools\\p4.exe 或 /usr/bin/p4）；不支持 ~、PATH 查找或项目相对路径。')
            return
          }
          setSaveError(null)
          if (cleaned === p4ClientPath) return
          write([{ op: 'set', path: ['p4ClientPath'], value: cleaned }])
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
          h('label', { key: 'p4ClientPath', style: styles.field }, 'P4 只读核验专用程序路径（可选，原生绝对路径，留空撤销）',
            h('input', {
              style: styles.input,
              defaultValue: p4ClientPath,
              key: 'p4ClientPath:' + snapshot.revision,
              placeholder: '例如 D:\\tools\\p4.exe 或 /usr/bin/p4',
              'data-field': 'p4ClientPath',
              onBlur: (event) => writeP4ClientPath(event.target.value)
            }),
            h('span', { key: 'p4ClientPath.hint', style: styles.muted }, P4_CLIENT_PATH_HINT)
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

      // One independent entry in the settings navigation, at the same level as the host's own plugin
      // settings. The old `settings.plugins.tab` seat is not used any more, so it cannot show twice.
      // The bundle detail page renders the same form: keyed by the package name, with `view: 'page'`
      // passed to the component as a prop (not a registration option).
      ctx.slots.inject('settings.section', () => ctx.slots.register({
        name: 'settings.section',
        id: PLUGIN_ID,
        order: 16,
        label: () => 'Slice Pipeline'
      }, SlicePipelineSettings))
      ctx.slots.inject('settings.section.icon', () => ctx.slots.register({
        name: 'settings.section.icon',
        id: PLUGIN_ID,
        order: 16
      }, MetricsPanelIcon))
      ctx.slots.inject('plugins.bundle.config', () => ctx.slots.register({
        name: 'plugins.bundle.config',
        key: PLUGIN_ID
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
      resolveJobCli, antiGravityModelSuffix, describeAntiGravityEffort,
      // Development-statistics helpers: pure projections the page's comparison cells and its
      // page-independent browsing state rely on.
      withCompleteness, createMetricsBrowsing, metricsComparisonView
    }
    return module.exports
  }
})
