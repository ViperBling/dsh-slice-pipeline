import { homedir } from 'node:os'
import { isAbsolute, join } from 'node:path'
import z from '@deepseek-ai/schemastery'

export const ROLE_KEYS = ['default', 'designer', 'task', 'reviewer']
export const DEFAULT_ROUTE = 'deepseek-official/deepseek-flash'
export const EXTERNAL_CLI_KEYS = ['claude', 'antigravity']
export const DEFAULT_EXTERNAL_SDK_VERSION = '0.3.287'
export const DEFAULT_REVIEW_STANDARD_PATH = 'docs/review/review-standard.md'
export const DEFAULT_CONVERGENCE_REMINDER_MINUTES = 20
// Empty by default: a module lives inside its own project (`<repo>/AIOut/<module>`).
// `aiOutRoot` is only a fallback for modules that are not inside any repository.
export const DEFAULT_AI_OUT_ROOT = ''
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
  if (isAbsolute(slash)) return { path: slash, error: null }
  return { path: '', error: '必须是绝对路径或以 ~/ 开头' }
}

const routeSchema = () => z.string().pattern(/^[^/]+[/].+$/).volatile()
const tierRouteSchema = () => z.string().pattern(/^(?:[^/]+[/].+)?$/).volatile()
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
  reviewTiers: z.object(Object.fromEntries(REVIEW_TIER_KEYS.map((key) => [key, z.object({
    route: tierRouteSchema().default(DEFAULT_REVIEW_TIERS[key].route),
    effort: z.string().default(DEFAULT_REVIEW_TIERS[key].effort).volatile()
  }).default({})]))).default({}),
  focusDir: pathSettingSchema().default('').volatile(),
  focusRules: z.array(z.string().pattern(FOCUS_RULE_PATTERN)).default(DEFAULT_FOCUS_RULES).volatile(),
  budget: z.object({
    fixRounds: z.number().step(1).min(0).max(10).default(DEFAULT_BUDGET.fixRounds).volatile(),
    dispatches: z.number().step(1).min(1).max(100).default(DEFAULT_BUDGET.dispatches).volatile()
  }).default({}),
  snapshotWarnMB: z.number().step(1).min(0).default(DEFAULT_SNAPSHOT_WARN_MB).volatile(),
  p4CodeExtensions: z.array(z.string().pattern(/^\.[A-Za-z0-9]+$/)).default(DEFAULT_P4_CODE_EXTENSIONS).volatile(),
  plainWords: z.array(z.string().pattern(/\S/)).default(DEFAULT_PLAIN_WORDS).volatile(),
  reviewStandard: z.string().default(DEFAULT_REVIEW_STANDARD_PATH).volatile(),
  // Reasoning effort for one dispatch (empty = the model default). The host reads nothing here: the
  // value only goes into the wording of the dispatch hint.
  reasoningEfforts: z.object({
    default: z.string().default('').volatile(),
    designer: z.string().default('').volatile(),
    task: z.string().default('').volatile(),
    reviewer: z.string().default('').volatile()
  }).default({}),
  // Which registered subagent instance each role dispatches through. The host `subagent` tool
  // takes no model parameters: the child session model comes from the instance's `agentOptions`,
  // and inherits the parent session model when no instance is mapped here (empty string).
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
    reviewTiers: Object.fromEntries(REVIEW_TIER_KEYS.map((key) => [key, {
      route: readValue(config.reviewTiers?.[key]?.route) ?? DEFAULT_REVIEW_TIERS[key].route,
      effort: readValue(config.reviewTiers?.[key]?.effort) ?? DEFAULT_REVIEW_TIERS[key].effort
    }])),
    focusDir: readValue(config.focusDir) ?? '',
    focusRules: [...(readValue(config.focusRules) ?? DEFAULT_FOCUS_RULES)],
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
