/**
 * Dispatch preconditions. A Slice is only handed to a subagent when the team board is on and the
 * subagent and message tools are visible. Two host shapes exist for the child session model. A tool
 * that declares `provider` / `model` / `reasoning_effort` takes the model per call, so the route this
 * dispatch really uses (the review tier's `route` / `effort` when the action names one, the role
 * settings otherwise) is what the child runs on, and the check only reports it — the same expression
 * backs `dispatchHint`, so the summary and the dispatch example can never name two different models.
 * The tool only declares those parameters once its instance has model selection on, and the host still
 * refuses a route that is not in this session's allow list, so taking the model per call is a
 * capability, not a permission. A tool that declares none of them is steered by the `agentOptions` of
 * the instance the role resolves to (`config.subagentTools`, then the `subagent_<role>` convention,
 * then the plain `subagent` tool), so the check is whether that instance is visible. When the
 * explicitly configured instance is missing the action has to stop and say why, never fall back to a
 * default model; the convention fallback to the plain tool is allowed and only noted.
 *
 * Team mode is the default way of working: when nothing else is wrong and the team switch is off,
 * the plugin turns it on for this session (the Lead session is the root session, which is the only
 * caller allowed to do that) and notes it in the summary. Only a failed switch stops the action.
 */

import { EXTERNAL_CLI_KEYS, splitRoute } from '../config.js'
import { resolveRoleTool, toolSupportsModelSelection, toolVisible } from './taskbook.js'

const MISSING_TEAMS = '拿不到团队任务板服务（agentTeams），无法派发'
const TEAM_CHECK_FAILED = '团队模式检查出错'
const TEAM_NOT_OPEN = '团队模式还没开，上面的问题解决后会自动打开'
const TEAM_OPENED = '已为本会话打开团队模式'
const TEAM_CANNOT_OPEN = '团队模式没开，而且这个 DSH 版本不支持插件自动打开：请在模型菜单里打开 Use Agent Teams 后重试'
const TEAM_LEAD_ONLY = '只有 Lead 根会话能打开团队模式，这次调用者不是根会话：请从 Lead 会话调用'
const TEAM_EXECUTOR_CANNOT_OPEN = '团队模式还没开：执行 Lead 不能自己打开团队模式，请技术根先打开 Use Agent Teams'
  + '（根 slice-start 会自动尝试打开）后重试；这次没有自动开团，也没有派发'
const TEAM_OPEN_FAILED = '团队模式没开，自动打开失败'
const TEAM_RETRY = '请在模型菜单里打开 Use Agent Teams 后重试'
const COLLAB_TEAM_CLOSED = '团队模式还没开：多人协作不会自动打开，先打开 Use Agent Teams 再登记'
const COLLAB_TEAM_STATE_FAILED = '团队模式状态这次读不出来'
const COLLAB_BOARD_INCOMPLETE = '团队任务板服务不完整'
const COLLAB_BOARD_METHODS = Object.freeze(['createTask', 'getTask', 'updateTask'])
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
 * overrides. Kept as an inspection helper only: whether a dispatch may use them is decided by
 * `checkModel` through `toolSupportsModelSelection`, which walks the same parameter table for the tool
 * the role actually resolves to. The tool is registered per agent scope, so the caller has to be
 * passed in; without a table or without the tool there is nothing to report.
 * @param tools - host tool table
 * @param agent - calling agent, used as the viewing scope
 * @returns `{ exposed: boolean }`, or null when the tool is not visible to this caller
 */
export function probeModelOverrides(tools, agent) {
  try {
    if (!hasToolTable(tools)) return null
    if (toolOf(tools, 'subagent', agent) === null) return null
    return { exposed: toolSupportsModelSelection(tools, 'subagent', agent) }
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
 * The route one dispatch really uses: the per-dispatch route the caller names (a review tier does),
 * or the role setting when the caller names none. `dispatchHint` builds its example from the same
 * rule, so the summary here and the model parameters there always describe one route.
 * @param config - plugin config
 * @param role - `designer`, `task` or `reviewer`
 * @param route - route of this dispatch, undefined to use `config.roles[role]`
 * @returns the route string, empty when nothing is configured
 */
function effectiveRoute(config, role, route) {
  return typeof route === 'string' && route !== '' ? route : config?.roles?.[role] ?? ''
}

/**
 * The reasoning effort one dispatch really uses. An effort only makes sense together with a route that
 * names a model, which is the rule `dispatchHint` follows too.
 * @param config - plugin config
 * @param role - `designer`, `task` or `reviewer`
 * @param effort - effort of this dispatch, undefined to use `config.reasoningEfforts[role]`
 * @param explicitRoute - whether the effective route names a provider/model pair
 * @returns the effort string, or null when no effort applies
 */
function effectiveEffort(config, role, effort, explicitRoute) {
  const stated = effort === undefined ? config?.reasoningEfforts?.[role] : effort
  return explicitRoute && typeof stated === 'string' && stated !== '' ? stated : null
}

/**
 * Which tool one dispatch goes to, and whether that tool is usable. A tool that takes the child model
 * per call needs no pinned instance at all: the dispatch passes the effective route and effort along,
 * so the note names the route the child will run on, or says the instance default applies because
 * nothing is saved. Naming that route does not mean the call is allowed: the instance has to take the
 * model per call and the session has to allow the route, so the note also says to stop and explain
 * instead of switching models when the host refuses it.
 * A tool that takes no model parameters is steered by its instance: a role resolved to an instance
 * named explicitly in `subagentTools` must be visible, because that is a stop — the user asked for that
 * instance and a silent model change would hide a broken setting. A role resolved by the
 * `subagent_<role>` convention is dispatched through that instance when it is visible, and falls back
 * to the plain `subagent` tool (inheriting the parent session model) when it is not: both are allowed,
 * and the Lead is told which one happened.
 * @param options - `{ tools, agent, config, role, route, effort, problems, notes }`; `route` and `effort`
 *   are the ones this dispatch names (a review tier), undefined to use the role settings
 */
function checkModel({ tools, agent, config, role, route, effort, problems, notes }) {
  const { tool, source } = resolveRoleTool({ config, role, tools, agent })
  if (toolSupportsModelSelection(tools, tool, agent)) {
    // An invisible instance fails this test and stops below, because a pinned name the caller cannot
    // see must not be silently dispatched through something else.
    const parsed = splitRoute(effectiveRoute(config, role, route))
    if (parsed.model === '') {
      notes.push(`没配 roles.${role}，沿用实例默认`)
      return
    }
    const level = effectiveEffort(config, role, effort, true)
    const effortText = level === null ? '' : `（档位 ${level}）`
    // Naming the route is not a promise that the call goes through: the host checks the session allow
    // list on its own, so the sentence carries that precondition and the way out when it is refused.
    notes.push(`角色 ${role} 按次指定 ${parsed.provider}/${parsed.model}${effortText}`
      + '：前提是这个工具实例支持按次选模型，且这条路由在当前会话允许；被拒就停下说明，不要换成别的模型')
    return
  }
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
async function checkTeam({ teams, agent, problems, notes, signal, nativeExecutor = false }) {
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
  // A designated executor Lead is never the root session, so it must not call the host's
  // setEnabled: that would throw TEAM_LEAD_REQUIRED. The root's slice-start opens the team switch, and
  // the host's isEnabled(child) answers the root session's mode; a closed switch is a clear refusal
  // telling the Lead to let the technical root open it, never an automatic switch from the child.
  if (nativeExecutor === true) {
    problems.push(TEAM_EXECUTOR_CANNOT_OPEN)
    return
  }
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
 * Read the team side of a multi-worker collaboration without changing it. A service that only answers
 * `isEnabled` is not the whole board: the Lead coordinates several workers by creating, reading and
 * updating native team tasks, so those three operations have to exist before the answer may be yes.
 * The switch is only read - a closed team is a refusal here, never something this check turns on, and
 * a failed read is a problem too. The old dispatch path keeps its own `checkTeam`.
 * @param options - `{ teams, agent, problems }`
 */
async function checkTeamReadOnly({ teams, agent, problems }) {
  if (!hasTeamBoard(teams)) {
    problems.push(MISSING_TEAMS)
    return
  }
  const missing = COLLAB_BOARD_METHODS.filter((name) => typeof teams[name] !== 'function')
  if (missing.length > 0) {
    problems.push(`${COLLAB_BOARD_INCOMPLETE}（缺 ${missing.join(' / ')}）：不能确认这次真的能协调多人；`
      + '这次不授权、也不自动打开团队模式')
  }
  let enabled = false
  try {
    enabled = (await teams.isEnabled(agent)) === true
  } catch (error) {
    problems.push(`${COLLAB_TEAM_STATE_FAILED}（${reasonOf(error)}）：这次不授权、也不自动打开团队模式`)
    return
  }
  if (!enabled) problems.push(COLLAB_TEAM_CLOSED)
}

/**
 * Check the host capabilities one native-team collaboration needs: the dispatch and message tools a
 * worker is started with, plus the native team board the Lead coordinates it on. This answers "can this
 * caller really coordinate several workers from this session", not "which model does this role run
 * on": no role route is judged. Everything is only read - the check never enables the team switch, and
 * a closed switch, an unreadable one, an incomplete board or a hidden tool is a problem, never a silent
 * fallback to a single worker.
 * @param options - `{ teams, tools, agent }`
 * @returns `{ ok, problems, notes }`; `problems` names every missing capability
 */
export async function checkCollaboration({ teams, tools, agent } = {}) {
  const problems = []
  const notes = []
  checkTools({ tools, agent, problems })
  await checkTeamReadOnly({ teams, agent, problems })
  return { ok: problems.length === 0, problems, notes }
}

/**
 * Collect every reason a dispatch has to stop. All problems are gathered before returning so the
 * caller can show the whole list at once. Team mode is checked last, because only a dispatch that
 * would really go out may switch it on.
 * @param options - `{ teams, tools, agent, config, role, route, effort, signal }`; `role` is `designer`,
 *   `task` or `reviewer`; `route` and `effort` are the ones this dispatch names (a review tier passes
 *   them so the summary and the dispatch example agree), undefined to use the role settings
 * @returns `{ ok: boolean, problems: string[], notes: string[], external: boolean }`; `external`
 *   says whether this dispatch goes through an external CLI
 */
export async function checkDispatch({
  teams, tools, agent, config, role, route, effort, signal, nativeExecutor = false
} = {}) {
  const problems = []
  const notes = []
  const external = checkExternal({ tools, agent, config, role, problems })
  if (!external) {
    checkTools({ tools, agent, problems })
    checkModel({ tools, agent, config, role, route, effort, problems, notes })
  }
  await checkTeam({ teams, agent, problems, notes, signal, nativeExecutor: nativeExecutor === true })
  return { ok: problems.length === 0, problems, notes, external }
}
