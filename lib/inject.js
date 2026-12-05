import { resolve } from 'node:path'
import {
  ROLE_KEYS, MODULE_KEYS, MODULE_DEFS, INDEX_PATH,
  REVIEW_TIER_KEYS, resolveAiOutRoot, splitRoute
} from './config.js'
import { resolveRoleTool } from './slice-module/taskbook.js'
import { toSlash } from './paths.js'

export const PIPELINE_HEADING = '## 当前插件配置（由 dsh-slice-pipeline 注入）'
export const MODULE_HEADING = '## 当前模块配置（由 dsh-slice-pipeline 注入）'

// The role resolves to the explicit `subagentTools` instance first, then to `subagent_<role>` by
// convention, then to the plain subagent. The injection layer has no tool table, so a convention
// instance cannot be checked here: the note names it and the fallback in one short clause.
const roleToolNote = (config, role) => {
  const { tool, source } = resolveRoleTool({ config, role })
  if (source === 'config') return `（工具实例 ${tool}）`
  return `（自动：${tool}，没有则回落普通 subagent）`
}

const roleLine = (config, role) => {
  const effort = config.reasoningEfforts?.[role] ?? ''
  return `${role} → ${config.roles?.[role] ?? ''}（推理档位：${effort === '' ? '模型默认' : effort}）${roleToolNote(config, role)}`
}

/**
 * Settings summary injected with the module skill: one bullet per setting, no JSON.
 * @param config - the plain config from `readConfig`.
 * @returns one-line bullets describing every user-editable setting.
 */
export function renderConfigSummary(config) {
  const lines = []
  const root = resolveAiOutRoot(config.aiOutRoot)
  const projectHint = '模块默认在项目里 `<仓库顶层>/AIOut/<模块名>`（传 module + projectRoot；init 可省略 projectRoot）'
  if (root.error !== null) lines.push(`- 模块根目录：设置有误：${root.error}；${projectHint}`)
  else if (root.path === '') lines.push(`- 模块根目录：未设置；${projectHint}；aiOutRoot 只在模块不在任何仓库里时才填`)
  else lines.push(`- 模块根目录：\`${root.path}\`（调用时传 module 模块名即可）；${projectHint}；这一项只作非仓库或跨仓模块的备用`)

  lines.push(`- 角色模型：${['designer', 'task', 'reviewer'].map((role) => roleLine(config, role)).join('；')}`)

  const tiers = REVIEW_TIER_KEYS.map((key) => {
    const tier = config.reviewTiers?.[key] ?? {}
    const route = tier.route === '' ? 'reviewer 角色' : tier.route
    const effort = tier.effort === '' ? 'reviewer 角色档位' : tier.effort
    return `${key} → ${route} · ${effort}`
  })
  lines.push(`- 审查分档：${tiers.join('；')}`)

  const focusDir = typeof config.focusDir === 'string' && config.focusDir !== '' ? config.focusDir : '未设置'
  const ruleCount = Array.isArray(config.focusRules) ? config.focusRules.length : 0
  lines.push(`- 侧重：自定义目录 ${focusDir}；路径规则 ${ruleCount} 条（第一条命中生效）`)

  const budget = config.budget ?? {}
  lines.push(`- 每个 Slice 的预算：最多修 ${budget.fixRounds ?? 0} 轮、最多派发 ${budget.dispatches ?? 0} 次`)

  const warnMB = config.snapshotWarnMB ?? 0
  lines.push(`- 快照库提醒：${warnMB === 0 ? '不提醒' : `超过 ${warnMB} MB`}`)

  const extensions = Array.isArray(config.p4CodeExtensions) ? config.p4CodeExtensions : []
  lines.push(`- P4 代码文件扩展名：${extensions.join(' ')}`)

  const words = Array.isArray(config.plainWords) ? config.plainWords : []
  lines.push(`- 用语检查词表：${words.length} 个词`)

  const external = config.externalAgents ?? {}
  const roleState = (role) => {
    const entry = external[role] ?? {}
    const cli = entry.cli === 'antigravity' ? 'antigravity' : 'claude'
    return `${entry.enabled === true ? '开' : '关'}（${cli}）`
  }
  const anyExternal = external.designer?.enabled === true || external.reviewer?.enabled === true
  lines.push(`- 外部 Agent：designer ${roleState('designer')}、reviewer ${roleState('reviewer')}`
    + `${anyExternal ? '（开着的那一步走本机 CLI，结果由插件收件）' : '（关着就走内置子智能体）'}`
    + '；Tasker、下一段和修复始终走 DSH')

  const minutes = config.convergenceReminderMinutes ?? 0
  lines.push(`- 催促提醒：${minutes === 0 ? '关闭' : `${minutes} 分钟`}`)

  return lines
}

function renderDocPath(state, docKey) {
  const path = state.docs[docKey]
  if (path == null) return '（未解析）'
  return '`' + path + '`' + (state.missing.includes(path) ? '（缺失）' : '')
}

export function renderPipelineBlock(
  config,
  states,
  { pluginRoot, toolStatus = { ok: false, reason: 'not attempted' } } = {}
) {
  const warnings = MODULE_KEYS.flatMap((key) => states[key].warnings.map(
    (warning) => `${MODULE_DEFS[key].title}：${warning}`
  ))
  const toolLine = toolStatus?.ok === true
    ? '- 工具 slice_module：已注册'
    : `- 工具 slice_module：未注册（原因：${toolStatus?.reason ?? 'not attempted'}）。若刚升级插件请完整重启 Desktop / dsh-tui；重启后仍未注册就把这条原因告诉用户。`
  const moduleState = states.sliceModule
  const docLines = Object.entries(MODULE_DEFS.sliceModule.docs)
    .map(([docKey, doc]) => `- ${doc.label}：${renderDocPath(moduleState, docKey)}`)
  const lines = [
    PIPELINE_HEADING, '',
    toolLine,
    ...docLines,
    ...renderConfigSummary(config),
    `- 文档索引：\`${toSlash(resolve(pluginRoot, INDEX_PATH))}\``,
    '- 只按上述绝对路径读取；读不到时报告该路径，禁止 find / 或扫描盘符。'
  ]
  if (warnings.length) lines.push(`- 警告：${warnings.join('；')}`)
  return '\n\n' + lines.join('\n')
}

export function renderModuleBlock(moduleKey, config, states, { pluginRoot }) {
  const def = MODULE_DEFS[moduleKey]
  const state = states[moduleKey]
  const lines = [MODULE_HEADING, '', `- 模块：${def.title}（${moduleKey}）· 状态：${state.status}`]
  if (state.role !== null) {
    const route = splitRoute(config.roles[state.role])
    // The module skill dispatches its own role, so the block has to name the tool instance too:
    // without it the Lead falls back to a plain `subagent` and the role route never applies.
    const note = roleToolNote(config, state.role)
    lines.push(`- 派发角色：${state.role} → ${route.provider}/${route.model}（仅派发子代理时使用，不切换当前会话模型）${note}`)
  }
  for (const [docKey, doc] of Object.entries(def.docs)) {
    lines.push(`- ${doc.label}：${renderDocPath(state, docKey)}`)
  }
  lines.push(
    `- 文档索引：\`${toSlash(resolve(pluginRoot, INDEX_PATH))}\``,
    '- 只按上述绝对路径读取；读不到时报告该路径，禁止 find / 或扫描盘符。'
  )
  if (state.warnings.length) lines.push(`- 警告：${state.warnings.join('；')}`)
  return '\n\n' + lines.join('\n')
}
