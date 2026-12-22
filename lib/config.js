import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const ROLE_KEYS = ['default', 'designer', 'task', 'reviewer']
export const DEFAULT_ROUTE = 'deepseek-official/deepseek-flash'
export const EXTERNAL_CLI_KEYS = ['claude', 'antigravity']
export const DEFAULT_EXTERNAL_SDK_VERSION = '0.3.287'
export const DEFAULT_REVIEW_STANDARD_PATH = 'docs/review/review-standard.md'
export const DEFAULT_CONVERGENCE_REMINDER_MINUTES = 20
/** Flow modes a module can be created with; `auto` decides after the first design dispatch. */
export const WORKFLOW_MODES = ['auto', 'A1', 'A2', 'B', 'C']
export const DEFAULT_WORKFLOW = 'auto'
/** Modes that dispatch a Designer, i.e. the modes whose reasoning effort is a setting of its own. */
export const DESIGNER_EFFORT_MODES = ['A2', 'B', 'C']
/**
 * Shipped designer reasoning efforts. `auto` borrows B for the one design dispatch that decides the mode;
 * a module without a `workflow` field (an older module) keeps `reasoningEfforts.designer` instead.
 */
export const DEFAULT_DESIGNER_EFFORTS = { A2: 'medium', B: 'high', C: 'xhigh' }
// Empty by default: a module lives inside its own project (`<repo>/AIOut/<module>`).
// `aiOutRoot` is only a fallback for modules that are not inside any repository.
export const DEFAULT_AI_OUT_ROOT = ''
/** Optional dedicated native P4 client path; empty means "not set" (a path preference, not an authorization). */
export const DEFAULT_P4_CLIENT_PATH = ''
export const REVIEW_TIER_KEYS = ['high', 'standard', 'light']
export const DEFAULT_REVIEW_TIERS = {
  high: { route: '', effort: 'max' },
  standard: { route: '', effort: '' },
  light: { route: '', effort: 'medium' }
}
export const FOCUS_RULE_PATTERN = /^(\S+)\s*=>\s*([a-z][a-z0-9-]*)$/
export const DEFAULT_FOCUS_RULES = [
  '**/*.shader => shader', '**/*.hlsl => shader', '**/*.cginc => shader',
  '**/*.compute => shader', 'Assets/**/Editor/** => editor-tool', 'Editor/** => editor-tool', 'Runtime/** => engine-runtime'
]
// One focus key inside a code profile rule; empty means "this rule keeps the inherited focus".
export const CODE_PROFILE_FOCUS_PATTERN = /^(?:[a-z][a-z0-9-]*)?$/
/** Standard token that stops a path rule from inheriting the extension standard below it. */
export const CODE_PROFILE_NONE_STANDARD = 'none'
/** The generic card every Tasker and Reviewer reads no matter which language a slice touches. */
export const GENERAL_STANDARD_PATH = 'docs/coding/standard.md'

/** Built-in language standards; a `codeProfiles` rule may name one of these keys instead of a path. */
export const BUILTIN_STANDARDS = {
  cpp: {
    key: 'cpp',
    label: 'C/C++',
    path: 'docs/coding/cpp.md',
    summary: '内嵌类型先声明与字典序、按原有分块放置、实现顺序=声明顺序、include 本类头置顶+三块分组+块内字典序（硬要求，违反必须修）'
  },
  csharp: {
    key: 'csharp',
    label: 'C#',
    path: 'docs/coding/csharp.md',
    summary: '一文件一职责、大文件用 partial 拆分不用 #region、命名空间与目录一致、MonoBehaviour 生命周期连续且固定顺序（不适用 C++ include 规则）'
  },
  shader: {
    key: 'shader',
    label: 'Shader',
    path: 'docs/coding/shader.md',
    summary: 'GPU 开销对比、变体数、移动端精度、改前改后证据、禁止无理由循环/分支（改 lerp/step）、新 pass/关键字封装公共函数（不适用 C++ include 规则）'
  }
}

// Default path rules: the directory decides the focus, the language standard is left to the extension.
const DEFAULT_CODE_PROFILE_PATH_RULES = [
  { glob: 'Assets/**/Editor/**', focus: 'editor-tool', standard: '' },
  { glob: 'Editor/**', focus: 'editor-tool', standard: '' },
  { glob: 'Runtime/**', focus: 'engine-runtime', standard: '' }
]

// Default extension rules: the extension decides the language standard. The C/C++ extensions match
// `INCLUDE_FILE` in `lib/slice-module/include-order.js` one-for-one.
export const DEFAULT_CODE_PROFILE_EXTENSION_RULES = [
  { glob: '**/*.shader', focus: 'shader', standard: 'shader' },
  { glob: '**/*.hlsl', focus: 'shader', standard: 'shader' },
  { glob: '**/*.cginc', focus: 'shader', standard: 'shader' },
  { glob: '**/*.compute', focus: 'shader', standard: 'shader' },
  { glob: '**/*.c', focus: '', standard: 'cpp' },
  { glob: '**/*.cc', focus: '', standard: 'cpp' },
  { glob: '**/*.cpp', focus: '', standard: 'cpp' },
  { glob: '**/*.cxx', focus: '', standard: 'cpp' },
  { glob: '**/*.mm', focus: '', standard: 'cpp' },
  { glob: '**/*.h', focus: '', standard: 'cpp' },
  { glob: '**/*.hh', focus: '', standard: 'cpp' },
  { glob: '**/*.hpp', focus: '', standard: 'cpp' },
  { glob: '**/*.hxx', focus: '', standard: 'cpp' },
  { glob: '**/*.inl', focus: '', standard: 'cpp' },
  { glob: '**/*.cs', focus: '', standard: 'csharp' }
]

/** Shipped default `codeProfiles`: path rules first, then one rule per language extension. */
export const DEFAULT_CODE_PROFILES = [
  ...DEFAULT_CODE_PROFILE_PATH_RULES,
  ...DEFAULT_CODE_PROFILE_EXTENSION_RULES
]

/** Reminder when only the old `focusRules` setting was customised. */
export const CODE_PROFILE_MIGRATION_NOTICE = '检测到旧配置 focusRules，已按原语义自动映射侧重并补充默认语言标准；建议迁移到 codeProfiles'
/** Reminder when both settings were customised and `codeProfiles` wins. */
export const CODE_PROFILE_CONFLICT_NOTICE = '同时配置了 codeProfiles 与旧项 focusRules，已以 codeProfiles 为准；可移除 focusRules'
export const DEFAULT_BUDGET = { fixRounds: 2, dispatches: 10 }
export const DEFAULT_SNAPSHOT_WARN_MB = 500
export const DEFAULT_P4_CODE_EXTENSIONS = ['.cs', '.shader', '.hlsl', '.cginc', '.compute', '.asmdef', '.asmref']
export const DEFAULT_PLAIN_WORDS = [
  '落盘', '门禁', '回包', '闭环', '收敛', '兜底', '锚定', '对齐', '拓扑序',
  'delta', 'payload', 'brief', 'findings', 'verdict', 'render', 'ingest', 'sha12', '视情况', '适当', '建议优化'
]
export const LEGACY_REVIEW_STANDARD_ALIASES = ['review-standard.md', './review-standard.md']
export const INDEX_PATH = 'docs/INDEX.md'
export const MODULE_KEYS = ['sliceModule', 'review', 'diagrams']

export const MODULE_DEFS = {
  sliceModule: {
    skill: 'slice-module', title: '模块流程', role: null,
    docs: {
      guide: { label: 'Lead 流程说明', defaultPath: 'docs/module/lead-guide.md', configPath: null },
      actions: { label: '动作参考', defaultPath: 'docs/module/actions.md', configPath: null }
    }
  },
  review: {
    skill: 'slice-review', title: '单独审查', role: 'reviewer',
    docs: {
      standard: {
        label: '单独审查指南', defaultPath: DEFAULT_REVIEW_STANDARD_PATH,
        configPath: ['reviewStandard']
      }
    }
  },
  diagrams: {
    skill: 'slice-diagrams', title: '制图', role: 'designer',
    docs: {
      standard: {
        label: '规范文件', defaultPath: 'docs/diagrams/standard.md',
        configPath: ['modules', 'diagrams', 'standardPath']
      }
    }
  }
}

export const SKILL_MODULES = Object.fromEntries(
  MODULE_KEYS.map((key) => [MODULE_DEFS[key].skill, key])
)

/** Normalize Windows separators so stored and injected paths compare equal. */
function toSlash(path) {
  return String(path).replaceAll('\\', '/')
}

/**
 * Parse one `"<glob> => <focus>"` rule.
 * @param text - one rule line.
 * @returns `{ glob, focus }`, or null when the line does not match.
 */
export function parseFocusRule(text) {
  const match = FOCUS_RULE_PATTERN.exec(String(text ?? '').trim())
  return match === null ? null : { glob: match[1], focus: match[2] }
}

/** A Windows drive path that names a place on that drive, e.g. `D:/repo` or `D:\repo`. */
const WINDOWS_DRIVE_ABSOLUTE = /^[A-Za-z]:[\\/]/

/**
 * Whether `value` is an absolute path on either of the two platforms the plugin runs on.
 *
 * `node:path`'s `isAbsolute` only knows the rules of the host it runs on, so a Windows drive path
 * (`D:/repo`, `D:\repo`) or a UNC path (`\\server\share`) reads as relative on macOS and Linux. Every
 * place that must accept "an absolute path from the user" asks this one function, so a setting or a
 * tool parameter typed in Windows form keeps working on any host.
 * @param value - the value to judge
 * @returns true for a POSIX absolute path, a Windows drive path or a UNC path; false for a relative
 *   path and for the Windows drive-relative form `C:modules`
 */
export function isAbsolutePath(value) {
  if (typeof value !== 'string' || value === '') return false
  return isAbsolute(value) || WINDOWS_DRIVE_ABSOLUTE.test(value) || value.startsWith('\\\\')
}

/**
 * Native absolute path only: POSIX root, Windows drive or UNC. `~` is never expanded for the
 * dedicated P4 client preference, and a bare command name is not a PATH lookup.
 */
export const P4_CLIENT_PATH_PATTERN = /^(?:[A-Za-z]:[\\/].*|\/.*|\\\\[^\\].*|)$/

/**
 * Whether `value` is an allowed native absolute path for the optional dedicated P4 client.
 * Empty is the "not set" value; `~`, bare command names (PATH lookup) and project-relative
 * paths are refused.
 * @param value - the value to judge
 * @returns true for a non-empty native absolute path
 */
export function isNativeAbsolutePath(value) {
  return typeof value === 'string' && value !== '' && P4_CLIENT_PATH_PATTERN.test(value)
}

/**
 * Expand the configured fallback module root (`aiOutRoot`). `~/` means the user home directory.
 * @param value - the stored config value.
 * @returns `{ path, error }`; an empty string means "not configured", which is the default:
 *   modules then live inside their project.
 */
export function resolveAiOutRoot(value) {
  const text = typeof value === 'string' ? value.trim() : ''
  if (text === '') return { path: '', error: null }
  const slash = toSlash(text)
  if (slash.startsWith('~/')) return { path: toSlash(join(homedir(), slash.slice(2))), error: null }
  if (isAbsolutePath(slash)) return { path: slash, error: null }
  return { path: '', error: '必须是绝对路径或以 ~/ 开头' }
}

const routeSchema = () => z.string().pattern(/^[^/]+[/].+$/).volatile()
const tierRouteSchema = () => z.string().pattern(/^(?:[^/]+[/].+)?$/).volatile()
/**
 * One `codeProfiles` rule: a workspace-relative glob plus what it decides. `focus` empty means the
 * rule leaves the inherited focus alone, `standard` empty means it binds no language standard.
 */
const codeProfileSchema = () => z.object({
  glob: z.string().pattern(/^\S+$/).required(),
  focus: z.string().pattern(CODE_PROFILE_FOCUS_PATTERN).default(''),
  standard: z.string().default('')
})
/** Empty, `~/`-relative or absolute (Windows drive or `/` root); relative paths are rejected. */
const pathSettingSchema = () => z.string().pattern(/^(?:~[\\/].*|[A-Za-z]:[\\/].*|\/.*|)$/)
const externalRoleSchema = () => z.object({
  enabled: z.boolean().default(false).volatile(),
  cli: z.union(EXTERNAL_CLI_KEYS).default('claude').volatile(),
  model: z.string().default('').volatile()
}).default({})
const moduleSchemas = Object.fromEntries(MODULE_KEYS.map((key) => {
  const def = MODULE_DEFS[key]
  const fields = { enabled: z.boolean().default(true).volatile() }
  if (def.role !== null) fields.role = z.union(ROLE_KEYS).default(def.role).volatile()
  for (const doc of Object.values(def.docs)) {
    if (doc.configPath?.[0] === 'modules' && doc.configPath[1] === key) {
      fields[doc.configPath[2]] = z.string().default(doc.defaultPath).volatile()
    }
  }
  return [key, z.object(fields).default({})]
}))

export const Config = z.object({
  roles: z.object({
    default: routeSchema().default(DEFAULT_ROUTE),
    designer: routeSchema().default(DEFAULT_ROUTE),
    task: routeSchema().default(DEFAULT_ROUTE),
    reviewer: routeSchema().default(DEFAULT_ROUTE)
  }).default({}),
  convergenceReminderMinutes: z.number().step(1).min(0).max(60)
    .default(DEFAULT_CONVERGENCE_REMINDER_MINUTES).volatile(),
  // Optional fallback module root; empty means "modules live in their project".
  aiOutRoot: pathSettingSchema().default(DEFAULT_AI_OUT_ROOT).volatile(),
  // Optional dedicated native P4 executable path for the read-only scope check; empty means
  // "not set". Only a native absolute path is accepted: no `~` expansion, no bare command name
  // (PATH lookup) and no project-relative path. This preference is not an authorization.
  p4ClientPath: z.string().pattern(P4_CLIENT_PATH_PATTERN).default(DEFAULT_P4_CLIENT_PATH).volatile(),
  reviewTiers: z.object(Object.fromEntries(REVIEW_TIER_KEYS.map((key) => [key, z.object({
    route: tierRouteSchema().default(DEFAULT_REVIEW_TIERS[key].route),
    effort: z.string().default(DEFAULT_REVIEW_TIERS[key].effort).volatile()
  }).default({})]))).default({}),
  // Mode a new module starts in when `init` names none; `auto` picks one after its single design pass.
  defaultWorkflow: z.union(WORKFLOW_MODES).default(DEFAULT_WORKFLOW).volatile(),
  // Reasoning depth per designed mode, in the same plain-string style as `reasoningEfforts`; empty means
  // the model default. `auto` runs its one design pass with the B value.
  designerEfforts: z.object(Object.fromEntries(DESIGNER_EFFORT_MODES.map((mode) => [
    mode, z.string().default(DEFAULT_DESIGNER_EFFORTS[mode]).volatile()
  ]))).default({}),
  focusDir: pathSettingSchema().default('').volatile(),
  // Kept so old config files still parse; `codeProfiles` is the setting that decides the mapping now
  // and `effectiveCodeProfiles` bridges this one for as long as users have not migrated.
  focusRules: z.array(z.string().pattern(FOCUS_RULE_PATTERN)).default(DEFAULT_FOCUS_RULES).volatile(),
  // Path rules pick the focus and the language standard by directory, extension rules by suffix.
  codeProfiles: z.array(codeProfileSchema()).default(DEFAULT_CODE_PROFILES).volatile(),
  budget: z.object({
    fixRounds: z.number().step(1).min(0).max(10).default(DEFAULT_BUDGET.fixRounds).volatile(),
    dispatches: z.number().step(1).min(1).max(100).default(DEFAULT_BUDGET.dispatches).volatile()
  }).default({}),
  snapshotWarnMB: z.number().step(1).min(0).default(DEFAULT_SNAPSHOT_WARN_MB).volatile(),
  p4CodeExtensions: z.array(z.string().pattern(/^\.[A-Za-z0-9]+$/)).default(DEFAULT_P4_CODE_EXTENSIONS).volatile(),
  plainWords: z.array(z.string().pattern(/\S/)).default(DEFAULT_PLAIN_WORDS).volatile(),
  reviewStandard: z.string().default(DEFAULT_REVIEW_STANDARD_PATH).volatile(),
  // Reasoning effort for one dispatch (empty = the model default). When the tool instance a role
  // resolves to takes the model per call, this value goes out as `reasoning_effort`; otherwise it only
  // shapes the wording of the dispatch hint, because the child model then comes from the instance.
  reasoningEfforts: z.object({
    default: z.string().default('').volatile(),
    designer: z.string().default('').volatile(),
    task: z.string().default('').volatile(),
    reviewer: z.string().default('').volatile()
  }).default({}),
  // Which registered subagent instance each role dispatches through (empty = the `subagent_<role>`
  // convention, then the plain `subagent` tool). Whether that instance takes `provider` / `model` /
  // `reasoning_effort` per call or carries the child model in its `agentOptions` is a property of the
  // instance; the plain fallback inherits the parent session model.
  subagentTools: z.object({
    designer: z.string().default('').volatile(),
    task: z.string().default('').volatile(),
    reviewer: z.string().default('').volatile()
  }).default({}),
  // 外部 Agent CLI：Designer/Reviewer 可改走本机 Claude Code（SDK one-shot）。
  externalAgents: z.object({
    autoOpen: z.boolean().default(true).volatile(),
    showThinking: z.boolean().default(true).volatile(),
    sdkVersion: z.string().default(DEFAULT_EXTERNAL_SDK_VERSION).volatile(),
    maxTurns: z.number().default(120).volatile(),
    timeoutMinutes: z.number().step(1).min(1).max(1440).default(30).volatile(),
    firstResponseTimeoutMinutes: z.number().step(1).min(1).max(240).default(10).volatile(),
    effortLevel: z.string().default('').volatile(),
    showThinkingSummaries: z.boolean().default(true).volatile(),
    designer: externalRoleSchema(),
    reviewer: externalRoleSchema()
  }).default({}),
  modules: z.object(moduleSchemas).default({})
})

/** Read a volatile leaf or return an already-plain value. */
export function readValue(value) {
  return value && typeof value.get === 'function' ? value.get() : value
}

/** Project live or plain config into the shared config model without resolving paths. */
export function readConfig(raw) {
  const config = raw ?? {}
  const modules = Object.fromEntries(MODULE_KEYS.map((key) => {
    const def = MODULE_DEFS[key]
    const module = config.modules?.[key]
    const fields = { enabled: readValue(module?.enabled) ?? true }
    if (def.role !== null) fields.role = readValue(module?.role) ?? def.role
    for (const doc of Object.values(def.docs)) {
      if (doc.configPath?.[0] === 'modules' && doc.configPath[1] === key) {
        const field = doc.configPath[2]
        fields[field] = readValue(module?.[field]) ?? doc.defaultPath
      }
    }
    return [key, fields]
  }))
  return {
    roles: Object.fromEntries(ROLE_KEYS.map((role) => [
      role, readValue(config.roles?.[role]) ?? DEFAULT_ROUTE
    ])),
    convergenceReminderMinutes: readValue(config.convergenceReminderMinutes) ?? DEFAULT_CONVERGENCE_REMINDER_MINUTES,
    aiOutRoot: readValue(config.aiOutRoot) ?? DEFAULT_AI_OUT_ROOT,
    p4ClientPath: readValue(config.p4ClientPath) ?? DEFAULT_P4_CLIENT_PATH,
    reviewTiers: Object.fromEntries(REVIEW_TIER_KEYS.map((key) => [key, {
      route: readValue(config.reviewTiers?.[key]?.route) ?? DEFAULT_REVIEW_TIERS[key].route,
      effort: readValue(config.reviewTiers?.[key]?.effort) ?? DEFAULT_REVIEW_TIERS[key].effort
    }])),
    defaultWorkflow: readValue(config.defaultWorkflow) ?? DEFAULT_WORKFLOW,
    designerEfforts: Object.fromEntries(DESIGNER_EFFORT_MODES.map((mode) => [
      mode, readValue(config.designerEfforts?.[mode]) ?? DEFAULT_DESIGNER_EFFORTS[mode]
    ])),
    focusDir: readValue(config.focusDir) ?? '',
    focusRules: [...(readValue(config.focusRules) ?? DEFAULT_FOCUS_RULES)],
    codeProfiles: cloneCodeProfiles(readValue(config.codeProfiles) ?? DEFAULT_CODE_PROFILES),
    budget: {
      fixRounds: readValue(config.budget?.fixRounds) ?? DEFAULT_BUDGET.fixRounds,
      dispatches: readValue(config.budget?.dispatches) ?? DEFAULT_BUDGET.dispatches
    },
    snapshotWarnMB: readValue(config.snapshotWarnMB) ?? DEFAULT_SNAPSHOT_WARN_MB,
    p4CodeExtensions: [...(readValue(config.p4CodeExtensions) ?? DEFAULT_P4_CODE_EXTENSIONS)],
    plainWords: [...(readValue(config.plainWords) ?? DEFAULT_PLAIN_WORDS)],
    reviewStandard: readValue(config.reviewStandard) ?? DEFAULT_REVIEW_STANDARD_PATH,
    reasoningEfforts: Object.fromEntries(['default', 'designer', 'task', 'reviewer'].map((role) => [
      role, readValue(config.reasoningEfforts?.[role]) ?? ''
    ])),
    subagentTools: Object.fromEntries(['designer', 'task', 'reviewer'].map((role) => [
      role, readValue(config.subagentTools?.[role]) ?? ''
    ])),
    externalAgents: {
      autoOpen: readValue(config.externalAgents?.autoOpen) ?? true,
      showThinking: readValue(config.externalAgents?.showThinking) ?? true,
      sdkVersion: readValue(config.externalAgents?.sdkVersion) ?? DEFAULT_EXTERNAL_SDK_VERSION,
      maxTurns: readValue(config.externalAgents?.maxTurns) ?? 120,
      timeoutMinutes: readValue(config.externalAgents?.timeoutMinutes) ?? 30,
      firstResponseTimeoutMinutes: readValue(config.externalAgents?.firstResponseTimeoutMinutes) ?? 10,
      effortLevel: readValue(config.externalAgents?.effortLevel) ?? '',
      showThinkingSummaries: readValue(config.externalAgents?.showThinkingSummaries) ?? true,
      designer: {
        enabled: readValue(config.externalAgents?.designer?.enabled) ?? false,
        cli: readValue(config.externalAgents?.designer?.cli) ?? 'claude',
        model: readValue(config.externalAgents?.designer?.model) ?? ''
      },
      reviewer: {
        enabled: readValue(config.externalAgents?.reviewer?.enabled) ?? false,
        cli: readValue(config.externalAgents?.reviewer?.cli) ?? 'claude',
        model: readValue(config.externalAgents?.reviewer?.model) ?? ''
      }
    },
    modules
  }
}

/** Split at the first slash; keep legacy behavior for missing provider/model parts. */
export function splitRoute(route) {
  const text = typeof route === 'string' ? route : ''
  const index = text.indexOf('/')
  if (index <= 0) return { provider: text, model: '' }
  return { provider: text.slice(0, index), model: text.slice(index + 1) }
}

/** Walk the plain config; missing intermediate keys yield undefined. */
export function getConfigPath(config, path) {
  return path.reduce((value, key) => value?.[key], config)
}

/** Copy one profile list into fresh `{ glob, focus, standard }` objects, so no caller shares a default. */
export function cloneCodeProfiles(profiles) {
  const list = Array.isArray(profiles) ? profiles : []
  return list.map((item) => ({
    glob: typeof item?.glob === 'string' ? item.glob.trim() : '',
    focus: typeof item?.focus === 'string' ? item.focus.trim() : '',
    standard: typeof item?.standard === 'string' ? item.standard.trim() : ''
  }))
}

/** True when two config values hold the same data; object key order does not matter. */
function sameConfigValue(left, right) {
  if (left === right) return true
  if (Array.isArray(left) && Array.isArray(right)) {
    return left.length === right.length && left.every((item, index) => sameConfigValue(item, right[index]))
  }
  if (left !== null && right !== null && typeof left === 'object' && typeof right === 'object') {
    const leftKeys = Object.keys(left)
    const rightKeys = Object.keys(right)
    if (leftKeys.length !== rightKeys.length) return false
    return leftKeys.every((key) => Object.hasOwn(right, key) && sameConfigValue(left[key], right[key]))
  }
  return false
}

/**
 * Turn the old `focusRules` lines into `codeProfiles` rules without changing what they select.
 * Each old rule keeps its focused answer; the shipped extension standards are added afterwards with
 * `focus` left empty, so a default language standard can never override an old focus rule.
 * @param rules - old `"<glob> => <focus>"` lines
 * @returns `Array<{ glob, focus, standard }>`
 */
export function bridgeFocusRules(rules) {
  const bridged = []
  const seen = new Set()
  for (const text of Array.isArray(rules) ? rules : []) {
    const parsed = parseFocusRule(text)
    if (parsed === null) continue
    const key = parsed.glob.toLowerCase()
    if (seen.has(key)) continue
    seen.add(key)
    bridged.push({ glob: parsed.glob, focus: parsed.focus, standard: '' })
  }
  for (const rule of DEFAULT_CODE_PROFILE_EXTENSION_RULES) {
    const key = rule.glob.toLowerCase()
    const index = bridged.findIndex((item) => item.glob.toLowerCase() === key)
    // A rule the user already had keeps its focus and gains nothing else: only the standard is added.
    if (index >= 0) {
      if (bridged[index].standard === '') bridged[index].standard = rule.standard
      continue
    }
    seen.add(key)
    bridged.push({ glob: rule.glob, focus: '', standard: rule.standard })
  }
  return bridged
}

/**
 * Decide which rules are in force and which migration reminder the Lead has to see.
 * Four combinations, all through this one function so the UI, the task book and the tests agree:
 * - neither setting customised: the shipped defaults, no reminder;
 * - only `codeProfiles` customised: exactly those rules;
 * - only the old `focusRules` customised: bridged rules plus a migration reminder;
 * - both customised: `codeProfiles` wins plus a conflict reminder.
 * @param config - live or plain config
 * @returns `{ profiles, warnings, source }`, `source` is `default` | `codeProfiles` | `legacy-focusRules` | `both`
 */
export function codeProfilePlan(config) {
  const storedProfiles = readValue(config?.codeProfiles)
  const storedRules = readValue(config?.focusRules)
  const customProfiles = Array.isArray(storedProfiles) ? cloneCodeProfiles(storedProfiles) : null
  const legacyRules = Array.isArray(storedRules) ? storedRules.map(String) : [...DEFAULT_FOCUS_RULES]
  const profilesChanged = customProfiles !== null && !sameConfigValue(customProfiles, DEFAULT_CODE_PROFILES)
  const legacyChanged = !sameConfigValue(legacyRules, DEFAULT_FOCUS_RULES)
  if (profilesChanged) {
    return {
      profiles: customProfiles,
      warnings: legacyChanged ? [CODE_PROFILE_CONFLICT_NOTICE] : [],
      source: legacyChanged ? 'both' : 'codeProfiles'
    }
  }
  if (legacyChanged) {
    return { profiles: bridgeFocusRules(legacyRules), warnings: [CODE_PROFILE_MIGRATION_NOTICE], source: 'legacy-focusRules' }
  }
  return { profiles: cloneCodeProfiles(DEFAULT_CODE_PROFILES), warnings: [], source: 'default' }
}

/**
 * The `codeProfiles` rules in force for one config, defaults and old-setting bridge included.
 * @param config - live or plain config
 * @returns `Array<{ glob, focus, standard }>` as fresh objects
 */
export function effectiveCodeProfiles(config) {
  return codeProfilePlan(config).profiles
}

/**
 * The non-fatal reminders about `codeProfiles` and the old `focusRules` setting.
 * @param config - live or plain config
 * @returns reminder lines, empty when the config needs none
 */
export function codeProfileWarnings(config) {
  return [...codeProfilePlan(config).warnings]
}
