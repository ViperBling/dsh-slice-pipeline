// dsh-tui settings section for the slice-pipeline plugin.
//
// The section is kept out of lib/index.js so the host entry stays a thin
// plugin entry point; tests can exercise the field builders directly.
import { ANTI_GRAVITY_THOUGHT_LEVELS } from './antigravity-cli.js'
import { antiGravityModelChoices, splitTierSuffix } from './antigravity-model-map.js'
import { MODULE_DEFS, MODULE_KEYS, REVIEW_TIER_KEYS, ROLE_KEYS, EXTERNAL_CLI_KEYS, getConfigPath, parseFocusRule } from './config.js'
import { discoverExternalClis } from './external-cli-discovery.js'
import { cleanPathInput, isContentLike } from './paths.js'

export const PATH_HINT = '相对插件根目录或绝对路径；内容请直接编辑文件。'
export const LEGACY_CONTENT_HINT = '检测到旧版内容型配置，已改用默认文件；请改为文件路径。'

/**
 * Collect every live DSH provider/model pair, with its route-level reasoning
 * effort when the adapter exposes one.
 * @param ctx - plugin context.
 * @returns flat select options labelled `Provider / Model · effort`.
 */
export async function collectRouteOptions(ctx) {
  const llm = ctx.get('llm')
  if (!llm) return []
  const options = []
  let providers = []
  try {
    providers = llm.listProviders()
  } catch {
    return []
  }
  for (const provider of providers) {
    let models = []
    try {
      models = await llm.listModels(provider.id)
    } catch {
      models = []
    }
    for (const model of models) {
      let effort = ''
      try {
        const info = await llm.resolveModelInfo(provider.id, model.id)
        const reasoning = info?.reasoning
        if (reasoning?.defaultEffort) effort = ' · ' + reasoning.defaultEffort
        else if (Array.isArray(reasoning?.efforts) && reasoning.efforts.length > 0) effort = ' · ' + reasoning.efforts[0].id
      } catch {
        // Effort is display-only here; a failed lookup must not hide the route.
      }
      options.push({
        value: provider.id + '/' + model.id,
        label: (provider.name || provider.id) + ' / ' + (model.name || model.id) + effort
      })
    }
  }
  return options
}

// The mapped subagent tool instance owns the child session model through its
// `agentOptions`; a blank setting means the host resolves `subagent_<role>` by
// convention and falls back to a plain subagent. The section only reports this
// (a hint on the role field): the TUI field kinds are all editable, so there is
// no read-only row to put it in.
const SUBAGENT_TOOL_ROLES = ['designer', 'task', 'reviewer']

/**
 * One read-only line naming the tool instance a role's dispatch resolves to.
 * Without a host tool table this can only state the convention, not whether the
 * instance exists.
 * @param role - designer, task or reviewer.
 * @param configured - the saved `subagentTools[role]` value.
 */
function describeSubagentTool(role, configured) {
  const explicit = typeof configured === 'string' ? configured.trim() : ''
  if (explicit !== '') return '实际派发：' + explicit + '（设置里指定）'
  return '实际派发：subagent_' + role + '（自动：按 subagent_<角色> 找，找不到就用普通 subagent）'
}

function roleFields(routeOptions, config) {
  return ROLE_KEYS.map((role) => {
    const options = routeOptions.slice()
    const current = config.roles?.[role]
    if (current && !options.some((option) => option.value === current)) {
      options.unshift({ value: current, label: current + '（当前配置，未检测到）' })
    }
    if (options.length === 0) options.push({ value: '', label: '（未检测到可用 provider/model）' })
    return {
      path: ['roles', role],
      label: role === 'default' ? '默认角色模型' : role + ' 模型',
      hint: '选择 DSH 已配置的 provider/model；effort 由该 provider 路由的 reasoning 默认值决定。'
        + (SUBAGENT_TOOL_ROLES.includes(role)
          ? '角色模型由自动找到的子智能体工具实例决定，一般不用手动配。'
            + describeSubagentTool(role, config.subagentTools?.[role])
          : ''),
      kind: 'select',
      options
    }
  })
}

const plainText = (value) => (typeof value === 'string' ? value : '')

function textField(path, label, { format = plainText, parse } = {}) {
  return {
    path,
    label,
    kind: 'text',
    format,
    parse(text) {
      if (typeof text !== 'string') return undefined
      const raw = text.trim()
      if (raw === '') return { kind: 'clear' }
      if (parse === undefined) return { kind: 'set', value: raw }
      return parse(raw)
    }
  }
}

function pathTextField(path, label) {
  return textField(path, label, {
    parse(raw) {
      const cleaned = cleanPathInput(raw)
      return cleaned === '' ? { kind: 'clear' } : { kind: 'set', value: cleaned }
    }
  })
}

function rootFields(routeOptions) {
  const fields = [
    {
      path: ['convergenceReminderMinutes'],
      label: '非 External 收敛提醒（分钟）',
      hint: '0–60；Designer / Reviewer 到点提醒 Lead 注入 send_message，0 表示关闭，默认 20。',
      kind: 'number'
    },
    pathTextField(['aiOutRoot'], '备用模块根目录（可选，留空默认放项目内，可用 ~/ 开头）'),
    { path: ['budget', 'fixRounds'], label: '每个 Slice 最多修几轮（0–10）', kind: 'number' },
    { path: ['budget', 'dispatches'], label: '每个 Slice 最多派发几次（1–100）', kind: 'number' },
    { path: ['snapshotWarnMB'], label: '快照库超过多少 MB 提醒（0 = 不提醒）', kind: 'number' }
  ]
  for (const key of REVIEW_TIER_KEYS) {
    fields.push({
      path: ['reviewTiers', key, 'route'],
      label: key + ' 档审查模型',
      kind: 'select',
      options: [{ value: '', label: '跟 reviewer 角色' }, ...routeOptions]
    })
    fields.push(textField(['reviewTiers', key, 'effort'], key + ' 档推理档位', {
      parse: (raw) => ({ kind: 'set', value: raw })
    }))
  }
  fields.push(pathTextField(['focusDir'], '自定义侧重目录（空 = 只用插件自带的）'))
  fields.push(textField(['focusRules'], '按路径选侧重（一行一条或分号分隔：glob => 侧重名）', {
    format: (value) => (Array.isArray(value) ? value.join('; ') : ''),
    parse(raw) {
      const items = raw.split(/[;\r\n]+/).map((item) => item.trim()).filter(Boolean)
      if (items.some((item) => parseFocusRule(item) === null)) return undefined
      return { kind: 'set', value: items }
    }
  }))
  fields.push(textField(['p4CodeExtensions'], 'P4 代码文件扩展名（空格分隔）', {
    format: (value) => (Array.isArray(value) ? value.join(' ') : ''),
    parse(raw) {
      const items = raw.split(/[\s,，、]+/).map((item) => item.trim()).filter(Boolean)
      const values = items.map((item) => (item.startsWith('.') ? item : '.' + item))
      if (values.some((item) => !/^\.[A-Za-z0-9]+$/.test(item))) return undefined
      return { kind: 'set', value: values }
    }
  }))
  fields.push(textField(['plainWords'], '用语检查词表（、或逗号分隔）', {
    format: (value) => (Array.isArray(value) ? value.join('、') : ''),
    parse: (raw) => ({ kind: 'set', value: raw.split(/[,，、\s]+/).map((item) => item.trim()).filter(Boolean) })
  }))
  return fields
}

function pathField(group, doc, config) {
  const value = getConfigPath(config, doc.configPath)
  const legacy = typeof value === 'string' && isContentLike(value)
  return {
    path: doc.configPath,
    label: doc.label,
    kind: 'text',
    group,
    placeholder: doc.defaultPath,
    hint: legacy ? LEGACY_CONTENT_HINT : PATH_HINT,
    format(text) {
      return typeof text === 'string' && isContentLike(text) ? '' : text
    },
    parse(text) {
      const raw = typeof text === 'string' ? text : ''
      if (raw.includes('\r') || raw.includes('\n')) return undefined
      const cleaned = cleanPathInput(raw)
      if (!cleaned) return { kind: 'clear' }
      return { kind: 'set', value: cleaned }
    }
  }
}

const EXTERNAL_ROLES = ['designer', 'reviewer']
const EXTERNAL_CLI_LABELS = { claude: 'Claude Code', antigravity: 'AntiGravity' }
const ANTIGRAVITY_DEFAULT_LABEL = 'AntiGravity 默认模型'
const EXTERNAL_EFFORT_LABEL = '外部 CLI 推理档位（effortLevel；Claude 与 AntiGravity 通用）'
const EXTERNAL_EFFORT_HINT = 'Claude 用 low / medium / high / xhigh / max（留空走 native 默认）；'
  + 'AntiGravity 映射到 ACP thought_level，只支持 low / medium / high / xhigh，'
  + '留空时优先用模型后缀、否则保留 ACP 原生档位；max 或未知值会被直接拒绝，不会降档。'

/**
 * The reasoning depth an AntiGravity role will really run with, as one line.
 * The same rule the runner applies, so the section cannot promise a depth the
 * run would refuse.
 * @param model - the saved anti-gravity model id.
 * @param effortLevel - the saved global external effort setting.
 */
function describeAntiGravityThoughtLevel(model, effortLevel) {
  const saved = typeof model === 'string' ? model.trim() : ''
  const effort = typeof effortLevel === 'string' ? effortLevel.trim() : ''
  const split = splitTierSuffix(saved)
  if (effort !== '') {
    if (!ANTI_GRAVITY_THOUGHT_LEVELS.includes(effort)) {
      return '推理档位：全局 effortLevel 为“' + effort + '”，AntiGravity 不支持该档位，执行时会直接拒绝且不降档。'
    }
    const overridden = split !== null && split.tier !== effort ? '，已覆盖模型后缀“' + split.tier + '”' : ''
    return '推理档位：' + effort + '（来自全局 effortLevel' + overridden + '）。'
  }
  if (split !== null) {
    return ANTI_GRAVITY_THOUGHT_LEVELS.includes(split.tier)
      ? '推理档位：' + split.tier + '（来自模型后缀）。'
      : '推理档位：模型后缀“' + split.tier + '”不被 AntiGravity 支持，执行时会直接拒绝且不降档。'
  }
  return '推理档位：沿用 ACP 原生当前档位（不改写 thought_level）。'
}

/** Select options for the global external effort setting. */
function externalEffortChoices(config) {
  const saved = typeof config.externalAgents?.effortLevel === 'string' ? config.externalAgents.effortLevel : ''
  const choices = [
    { value: '', label: '默认（Claude 用 native 默认；AntiGravity 优先用模型后缀，否则保留 ACP 原生档位）' },
    ...ANTI_GRAVITY_THOUGHT_LEVELS.map((level) => ({ value: level, label: level })),
    { value: 'max', label: 'max（仅 Claude；AntiGravity 将拒绝）' }
  ]
  if (saved !== '' && !choices.some((option) => option.value === saved)) {
    choices.push({ value: saved, label: saved + '（当前保存值，AntiGravity 将拒绝）' })
  }
  return choices
}

/** Installed marker for one CLI; unknown discovery leaves the label bare. */
function installedMark(discovery, cli) {
  const channel = discovery?.[cli]
  if (channel === null || channel === undefined || typeof channel !== 'object') return ''
  return channel.installed === true ? '（已安装）' : '（未安装）'
}

/**
 * Model choices for one role, keeping a saved value that the current list does
 * not contain so switching CLIs or a failed probe never rewrites the setting.
 * @param role - designer or reviewer.
 * @param config - the plain config.
 * @param discovery - the projected discovery payload, or null when unavailable.
 */
function externalModelChoices(role, config, discovery) {
  const external = config.externalAgents?.[role] ?? {}
  const cli = EXTERNAL_CLI_KEYS.includes(external.cli) ? external.cli : 'claude'
  const saved = typeof external.model === 'string' ? external.model : ''
  let choices = []
  if (discovery !== null && discovery !== undefined) {
    choices = cli === 'antigravity'
      ? [{ value: '', label: ANTIGRAVITY_DEFAULT_LABEL }, ...antiGravityModelChoices(discovery.antigravity?.families)]
      : (Array.isArray(discovery.claude?.options)
        ? discovery.claude.options.map((option) => ({ value: option.value, label: option.label }))
        : [])
  }
  if (choices.length === 0) choices = [{ value: '', label: '（未检测到模型清单）' }]
  const hasSaved = choices.some((option) => option.value === saved)
  if (saved !== '' && !hasSaved) choices.push({ value: saved, label: saved + '（当前保存值，未检测到）' })
  if (saved === '' && !choices.some((option) => option.value === '')) choices.unshift({ value: '', label: '原生默认模型' })
  return choices
}

function externalFields(config, discovery) {
  const fields = [
    {
      path: ['externalAgents', 'timeoutMinutes'],
      label: '外部 Agent 整体超时（分钟）',
      hint: 'Designer / Reviewer 一次外部 CLI 会话的最长时长；默认 30。',
      kind: 'number'
    },
    {
      path: ['externalAgents', 'firstResponseTimeoutMinutes'],
      label: '外部 Agent 首个响应超时（分钟）',
      hint: '超过该时长仍未收到首个内容响应就中止；默认 10。',
      kind: 'number'
    },
    {
      path: ['externalAgents', 'effortLevel'],
      label: EXTERNAL_EFFORT_LABEL,
      hint: EXTERNAL_EFFORT_HINT,
      kind: 'select',
      options: externalEffortChoices(config)
    }
  ]
  for (const role of EXTERNAL_ROLES) {
    const external = config.externalAgents?.[role] ?? {}
    const cli = EXTERNAL_CLI_KEYS.includes(external.cli) ? external.cli : 'claude'
    fields.push({
      path: ['externalAgents', role, 'enabled'],
      label: role + '：启用外部 CLI',
      hint: '开启后，该角色在 Slice 派发和直接调用 external_agent_run 时都走外部 CLI。',
      kind: 'boolean'
    })
    fields.push({
      path: ['externalAgents', role, 'cli'],
      label: role + '：外部 CLI',
      hint: '两个角色各自保存；未安装只影响标识，不会删掉选项。',
      kind: 'select',
      options: EXTERNAL_CLI_KEYS.map((key) => ({
        value: key,
        label: EXTERNAL_CLI_LABELS[key] + installedMark(discovery, key)
      }))
    })
    fields.push({
      path: ['externalAgents', role, 'model'],
      label: role + '：模型（' + EXTERNAL_CLI_LABELS[cli] + '）',
      // An AntiGravity role also says which depth the saved value will run
      // with, so the effective setting is visible without reading the model id.
      hint: (cli === 'antigravity'
        ? '切换 CLI 不会改写模型；清单里没有的已保存值会原样保留，执行时按 ACP 基础模型与 thought_level 分别设置并核对回执。'
          + ' ' + describeAntiGravityThoughtLevel(external.model, config.externalAgents?.effortLevel)
        : '切换 CLI 不会改写模型；清单里没有的已保存值会原样保留，执行时按原值传递。'),
      kind: 'select',
      options: externalModelChoices(role, config, discovery)
    })
  }
  return fields
}

function moduleFields(config) {
  const fields = []
  for (const key of MODULE_KEYS) {
    const def = MODULE_DEFS[key]
    fields.push({ path: ['modules', key, 'enabled'], label: '启用', kind: 'boolean', group: key })
    if (def.role !== null) {
      fields.push({
        path: ['modules', key, 'role'],
        label: '派发角色',
        kind: 'select',
        group: key,
        options: ROLE_KEYS.map((role) => ({
          value: role,
          label: role + '（' + config.roles[role] + '）'
        }))
      })
    }
    for (const doc of Object.values(def.docs)) {
      if (doc.configPath !== null) fields.push(pathField(key, doc, config))
    }
  }
  return fields
}

/**
 * Build the terminal settings section.
 * @param routeOptions - DSH provider/model pairs from `collectRouteOptions`.
 * @param config - the current plain config.
 * @param discovery - projected external CLI discovery payload, or null when the
 * probe is unavailable; the section still renders without it.
 */
export function buildTuiSection(routeOptions, config, discovery = null) {
  return {
    ns: 'dsh-slice-pipeline',
    title: 'Slice Pipeline',
    groups: MODULE_KEYS.map((key) => ({ id: key, title: MODULE_DEFS[key].title, mode: 'page' })),
    fields: [
      ...roleFields(routeOptions, config),
      ...rootFields(routeOptions),
      ...externalFields(config, discovery),
      ...moduleFields(config)
    ]
  }
}

/**
 * Register (and keep fresh) the dsh-tui settings section.
 * Returns a disposer; callers normally wrap it in `ctx.effect`.
 * @param ctx - plugin context.
 * @param tuiSettings - `ctx.tuiSettingsSections` service.
 * @param getConfig - returns the current resolved plugin config.
 * @returns disposer that unregisters the section and its listeners.
 */
export function registerTuiSettings(ctx, tuiSettings, getConfig, { discover = discoverExternalClis } = {}) {
  let dispose
  let generation = 0
  const refresh = async () => {
    const current = ++generation
    const routeOptions = await collectRouteOptions(ctx)
    // A failed or slow probe must never keep the section from registering.
    const discovery = await Promise.resolve()
      .then(() => discover())
      .catch(() => null)
    if (current !== generation) return
    dispose?.()
    dispose = tuiSettings.register(buildTuiSection(routeOptions, getConfig(), discovery ?? null))
  }
  const report = (error) => {
    ctx.logger?.warn?.('dsh-slice-pipeline: failed to refresh TUI settings: ' + String(error))
  }
  refresh().catch(report)
  const offLlm = ctx.on('llm/adapters-updated', () => {
    refresh().catch(report)
  })
  const offVolatile = ctx.on('loader/volatile-update', () => {
    refresh().catch(report)
  })
  return () => {
    generation++
    offLlm?.()
    offVolatile?.()
    dispose?.()
  }
}
