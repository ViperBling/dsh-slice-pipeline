/**
 * Dispatch preconditions. A Slice is only handed to a subagent when the team board is on and the
 * subagent and message tools are visible. The host `subagent` tool takes no model parameters: the
 * child session model comes from the `agentOptions` of the tool instance the role resolves to
 * (`config.subagentTools`, then the `subagent_<role>` convention, then the plain `subagent` tool), so
 * the check is whether that instance is visible, not whether model parameters are accepted. When the
 * explicitly configured instance is missing the action has to stop and say why, never fall back to a
 * default model; the convention fallback to the plain tool is allowed and only noted.
 *
 * Team mode is the default way of working: when nothing else is wrong and the team switch is off,
 * the plugin turns it on for this session (the Lead session is the root session, which is the only
 * caller allowed to do that) and notes it in the summary. Only a failed switch stops the action.
 */

import { EXTERNAL_CLI_KEYS } from '../config.js'
import { resolveRoleTool, toolVisible } from './taskbook.js'

/** Model parameters of the plain `subagent` tool, used by the inspection helper below. */
const OVERRIDE_NAMES = ['provider', 'model', 'reasoning_effort']

const MISSING_TEAMS = '拿不到团队任务板服务（agentTeams），无法派发'
const TEAM_CHECK_FAILED = '团队模式检查出错'
const TEAM_NOT_OPEN = '团队模式还没开，上面的问题解决后会自动打开'
const TEAM_OPENED = '已为本会话打开团队模式'
const TEAM_CANNOT_OPEN = '团队模式没开，而且这个 DSH 版本不支持插件自动打开：请在模型菜单里打开 Use Agent Teams 后重试'
const TEAM_LEAD_ONLY = '只有 Lead 根会话能打开团队模式，这次调用者不是根会话：请从 Lead 会话调用'
const TEAM_OPEN_FAILED = '团队模式没开，自动打开失败'
const TEAM_RETRY = '请在模型菜单里打开 Use Agent Teams 后重试'
const MISSING_TOOL_TABLE = '宿主没有提供工具表，无法确认 subagent 和 send_message'
const MISSING_EXTERNAL_TOOL = '缺少工具 external_agent_run，外部 CLI 的角色没法派发'
const EXTERNAL_CLI_UNSUPPORTED = '外部 CLI 的取值不是 claude 或 antigravity'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Whether a value can serve as the task board service. */
function hasTeamBoard(teams) {
  return isPlainObject(teams) && typeof teams.isEnabled === 'function'
}

/** Whether a value can serve as the host tool table. */
function hasToolTable(tools) {
  return tools !== undefined && tools !== null && typeof tools.get === 'function'
}

function reasonOf(error) {
  return String(error && error.message || error)
}

/**
 * Read one tool definition from the host registry for the calling agent. The visibility rule itself
 * lives in `toolVisible`, so this file and `resolveRoleTool` can never disagree about what "visible"
 * means.
 * @param tools - host tool table
 * @param name - tool name
 * @param agent - calling agent, used as the viewing scope
 * @returns the tool definition, or null when it is not visible
 */
function toolOf(tools, name, agent) {
  if (!toolVisible(tools, name, agent)) return null
  try {
    return tools.get(name, agent)
  } catch {
    return null
  }
}

/**
 * Report whether the visible `subagent` tool exposes the provider / model / reasoning_effort
 * overrides. Kept as an inspection helper only: dispatch does not gate on it, because the host
 * `subagent` tool takes no model parameters and the model comes from the mapped instance instead.
 * The tool is registered per agent scope, so the caller has to be passed in. A wrapped or
 * unreadable definition yields null ("unknown") instead of a guess.
 * @param tools - host tool table
 * @param agent - calling agent, used as the viewing scope
 * @returns `{ exposed: boolean }`, or null when it cannot be determined
 */
export function probeModelOverrides(tools, agent) {
  try {
    if (!hasToolTable(tools)) return null
    const definition = toolOf(tools, 'subagent', agent)
    if (definition === null) return null
    const params = definition.parameters
    if (params === undefined || params === null || typeof params !== 'object') return null
    // A regular JSON Schema has `properties` (or `input_schema.properties`).
    const schemaProps = isPlainObject(params.properties)
      ? params.properties
      : (isPlainObject(params.input_schema?.properties) ? params.input_schema.properties : null)
    if (schemaProps !== null) return { exposed: OVERRIDE_NAMES.every((key) => Object.hasOwn(schemaProps, key)) }
    // Flat author-facing parameter table: only trust it when a known subagent parameter is present.
    const known = ['prompt', 'name', 'description', 'cwd', 'reasoningEffort', ...OVERRIDE_NAMES]
    if (!known.some((key) => Object.hasOwn(params, key))) return null
    return { exposed: OVERRIDE_NAMES.every((key) => Object.hasOwn(params, key)) }
  } catch {
    return null
  }
}

/**
 * Both tools the dispatch needs must be visible to the calling agent.
 * @param options - `{ tools, agent, problems }`
 */
function checkTools({ tools, agent, problems }) {
  if (!hasToolTable(tools)) {
    problems.push(MISSING_TOOL_TABLE)
    return
  }
  for (const name of ['subagent', 'send_message']) {
    if (toolOf(tools, name, agent) === null) problems.push(`缺少工具 ${name}`)
  }
}

/**
 * Which tool one dispatch goes to, and whether that tool is usable. A role resolved to an instance
 * named explicitly in `subagentTools` must be visible: that is a stop, because the user asked for that
 * instance and a silent model change would hide a broken setting. A role resolved by the
 * `subagent_<role>` convention is dispatched through that instance when it is visible, and falls back
 * to the plain `subagent` tool (inheriting the parent session model) when it is not: both are allowed,
 * and the Lead is told which one happened.
 * @param options - `{ tools, agent, config, role, problems, notes }`
 */
function checkModel({ tools, agent, config, role, problems, notes }) {
  const { tool, source } = resolveRoleTool({ config, role, tools, agent })
  if (source === 'config' && tool !== 'subagent') {
    // A pinned instance carries its own agentOptions, so the host never has to expose model parameters.
    // With no tool table there is nothing to look the instance up in, and `checkTools` has already
    // pushed that problem: claiming the role goes through the instance would contradict that stop.
    if (!hasToolTable(tools)) return
    if (!toolVisible(tools, tool, agent)) {
      problems.push(`角色 ${role} 映射的子智能体实例 ${tool} 不可见：请在 profile 里注册这个工具，或把 subagentTools.${role} 改成空串`)
      return
    }
    notes.push(`角色 ${role} 走 ${tool}，模型由该实例的 agentOptions 决定`)
    return
  }
  if (tool !== 'subagent') {
    // The convention instance is visible, otherwise `resolveRoleTool` would have fallen back already.
    if (hasToolTable(tools)) notes.push(`角色 ${role} 自动走 ${tool}`)
    return
  }
  // The plain subagent tool inherits the parent model. Naming it explicitly is a deliberate choice, so
  // that stays silent; falling back from the convention is said out loud, because the instance the
  // convention names is not there and the role's declared route is therefore not in effect.
  if (source === 'config') return
  notes.push(`角色 ${role} 没找到 subagent_${role}，回落普通 subagent，继承父会话模型`)
}

/**
 * Whether this dispatch goes through an external CLI. Only the Designer and the Reviewer can be
 * routed outside; the Tasker, the next part and every fix round always stay on the host.
 * @param config - plugin config
 * @param role - `designer`, `task` or `reviewer`
 * @returns true when the role is saved as an external one
 */
export function isExternalDispatch(config, role) {
  if (role !== 'designer' && role !== 'reviewer') return false
  return config?.externalAgents?.[role]?.enabled === true
}

/**
 * Preconditions of the external branch: the calling agent has to see `external_agent_run`, and the
 * saved CLI has to be one this plugin can run. The DSH model route of that role is not checked,
 * because nothing is handed to a host subagent, and `subagent` / `send_message` are not required for
 * the same reason. The runner decides whether the CLI really works; dispatch does not discover it.
 * @param options - `{ tools, agent, config, role, problems }`
 * @returns true when the external branch is the one being checked
 */
function checkExternal({ tools, agent, config, role, problems }) {
  if (!isExternalDispatch(config, role)) return false
  if (!hasToolTable(tools)) {
    problems.push(MISSING_TOOL_TABLE)
    return true
  }
  if (toolOf(tools, 'external_agent_run', agent) === null) problems.push(MISSING_EXTERNAL_TOOL)
  const cli = config?.externalAgents?.[role]?.cli
  if (!EXTERNAL_CLI_KEYS.includes(cli)) problems.push(EXTERNAL_CLI_UNSUPPORTED + '：' + String(cli))
  return true
}

/**
 * Check the team switch last and turn it on when everything else is ready. Only the Lead session
 * may switch it on; a failure is a problem, never a silent fallback.
 * @param options - `{ teams, agent, problems, notes, signal }`
 */
async function checkTeam({ teams, agent, problems, notes, signal }) {
  if (!hasTeamBoard(teams)) {
    problems.push(MISSING_TEAMS)
    return
  }
  let enabled = false
  try {
    enabled = (await teams.isEnabled(agent)) === true
  } catch (error) {
    problems.push(`${TEAM_CHECK_FAILED}（${reasonOf(error)}）`)
    return
  }
  if (enabled) return
  if (problems.length > 0) {
    notes.push(TEAM_NOT_OPEN)
    return
  }
  if (typeof teams.setEnabled !== 'function') {
    problems.push(TEAM_CANNOT_OPEN)
    return
  }
  try {
    await teams.setEnabled(agent, true, signal)
  } catch (error) {
    const message = reasonOf(error)
    if (message.includes('TEAM_LEAD_REQUIRED')) {
      problems.push(TEAM_LEAD_ONLY)
    } else {
      problems.push(`${TEAM_OPEN_FAILED}（${message}）：${TEAM_RETRY}`)
    }
    return
  }
  let opened = false
  try {
    opened = (await teams.isEnabled(agent)) === true
  } catch (error) {
    problems.push(`${TEAM_OPEN_FAILED}（${reasonOf(error)}）：${TEAM_RETRY}`)
    return
  }
  if (!opened) {
    problems.push(`${TEAM_OPEN_FAILED}：${TEAM_RETRY}`)
    return
  }
  notes.push(TEAM_OPENED)
}

/**
 * Collect every reason a dispatch has to stop. All problems are gathered before returning so the
 * caller can show the whole list at once. Team mode is checked last, because only a dispatch that
 * would really go out may switch it on.
 * @param options - `{ teams, tools, agent, config, role, signal }`; `role` is `designer`, `task` or
 *   `reviewer`
 * @returns `{ ok: boolean, problems: string[], notes: string[], external: boolean }`; `external`
 *   says whether this dispatch goes through an external CLI
 */
export async function checkDispatch({ teams, tools, agent, config, role, signal } = {}) {
  const problems = []
  const notes = []
  const external = checkExternal({ tools, agent, config, role, problems })
  if (!external) {
    checkTools({ tools, agent, problems })
    checkModel({ tools, agent, config, role, problems, notes })
  }
  await checkTeam({ teams, agent, problems, notes, signal })
  return { ok: problems.length === 0, problems, notes, external }
}