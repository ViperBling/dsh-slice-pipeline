/**
 * Legacy-dispatch scope and unmanaged-writer observation for the live host.
 *
 * The old default path is left exactly as it was for unrelated projects: a dispatch whose session
 * working directory has no controlled module answers `write: false` and passes through untouched.
 * Discovery is deliberately bounded: only the durable authorization registration directory, the
 * modules already observed by this writer port and the session's own `<cwd>/AIOut` directory (one
 * level, capped, each record size-capped) are consulted. No ancestor scan and no recursive walk runs
 * on an ordinary dispatch, and an unreadable candidate makes the scope unknown for that dispatch
 * instead of being treated as clear. A closed module (`closedAt` non-empty) and a pure old module
 * (no `deliveryV2` Slice) never own a controlled write area: they are ignored, so only an open
 * team-delivery module whose registered workspaces overlap the session cwd can take over a legacy
 * dispatch.
 *
 * The unmanaged list is an observation, not a proof of OS-level isolation: it can only account for
 * sessions and tool calls this DSH process can see. A root session is treated as a coordinator until it
 * actually has a write-capable tool call in flight; a live subagent session that is not bound to a
 * controlled execution is reported as an unmanaged writer, and any missing observation makes the list
 * incomplete (the caller then refuses the new protocol).
 * @module dsh-slice-pipeline/slice-module/live-legacy
 */

import { readdirSync, readFileSync, statSync } from 'node:fs'
import { join } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { isInside, pathKey, resolveAbsolute } from './fs-utils.js'

/** Largest module record consulted during bounded discovery. */
const MAX_MODULE_BYTES = 1024 * 1024

/** Largest number of direct child directories of `<cwd>/AIOut` consulted. */
const MAX_SESSION_MODULES = 64

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The working directory of one live session, read synchronously without filesystem I/O.
 * @param ctx - Cordis context
 * @param agent - the live Agent
 * @returns the absolute directory, or ''
 */
export function liveSessionCwdOf(ctx, agent) {
  const session = agent?.session
  let service = null
  try {
    service = typeof ctx?.get === 'function' ? ctx.get('workingDirectory') : null
  } catch {
    service = null
  }
  try {
    if (service !== null && typeof service.get === 'function') {
      const cwd = textOf(service.get(session))
      if (cwd !== '' && isAbsolutePath(cwd)) return resolveAbsolute(cwd)
    }
  } catch {
    /* fall through to the session header */
  }
  const fromHeader = textOf(session?.header?.cwd)
  return fromHeader !== '' && isAbsolutePath(fromHeader) ? resolveAbsolute(fromHeader) : ''
}

/**
 * The live Agents of this context, or null when the registry cannot answer.
 * @param ctx - Cordis context
 * @returns the agent list, or null
 */
export function liveAgentsOf(ctx) {
  let agents = null
  try {
    agents = typeof ctx?.get === 'function' ? ctx.get('agents') : null
  } catch {
    agents = null
  }
  if (agents === null || typeof agents !== 'object' || typeof agents.list !== 'function') return null
  try {
    const list = agents.list()
    return Array.isArray(list) ? list : null
  } catch {
    return null
  }
}

/**
 * Read one bounded module record from a known module directory.
 * @param moduleDir - absolute module directory
 * @returns `{ ok: true, module }` or `{ ok: false, missing: true }` or `{ ok: false, problem }`
 */
function readModuleRecordOf(moduleDir) {
  const dir = textOf(moduleDir)
  if (dir === '' || !isAbsolutePath(dir)) return { ok: false, problem: `模块目录不是绝对路径：${dir}` }
  const file = join(dir, 'module.json')
  try {
    const info = statSync(file)
    if (!info.isFile()) return { ok: false, missing: true }
    if (info.size > MAX_MODULE_BYTES) {
      return { ok: false, problem: `模块记录 ${file} 超过核对上限（${MAX_MODULE_BYTES} 字节）：不能确认它是否受控` }
    }
    const parsed = JSON.parse(readFileSync(file, 'utf8'))
    if (!isPlainObject(parsed)) return { ok: false, problem: `模块记录 ${file} 不是对象：不能确认它是否受控` }
    const workspaces = isPlainObject(parsed.workspaces) ? parsed.workspaces : {}
    const areas = Object.values(workspaces)
      .map((workspace) => textOf(workspace?.root))
      .filter((item) => item !== '' && isAbsolutePath(item))
      .map((item) => resolveAbsolute(item))
    const slices = Array.isArray(parsed.slices) ? parsed.slices : []
    return {
      ok: true,
      module: {
        moduleDir: resolveAbsolute(dir),
        areas,
        slices,
        closedAt: textOf(parsed.closedAt),
        // Only a module that really runs the delivery protocol owns a guarded write area; a pure old
        // module (no deliveryV2 slice) keeps the old default path untouched.
        teamDelivery: slices.some((slice) => isPlainObject(slice?.deliveryV2))
      }
    }
  } catch (error) {
    if (error?.code === 'ENOENT') return { ok: false, missing: true }
    return { ok: false, problem: `读不出模块记录 ${file}（${error?.code ?? error?.message ?? '未知错误'}）：不能确认它是否受控` }
  }
}

/**
 * The controlled modules that can overlap one session directory, from bounded sources only.
 *
 * Sources: the modules already observed by this writer port, module directories named by the durable
 * authorization registration state, and the direct children of `<cwd>/AIOut` (one level, capped). A
 * module record that cannot be read or exceeds the size cap makes the answer uncertain, never clear.
 * @param options - `{ cwd, knownModules, registeredModuleDirs }`
 * @returns `{ modules, problems }`
 */
export function liveModulesForCwd({ cwd = '', knownModules = null, registeredModuleDirs = null } = {}) {
  const modules = new Map()
  const problems = []
  const base = textOf(cwd)
  if (base === '' || !isAbsolutePath(base)) {
    return { modules: [], problems: ['读不出这次派发所属会话的工作目录：不能判断它会不会写受控写区'] }
  }
  const cwdKey = pathKey(base)

  const consider = (moduleDir) => {
    const dir = textOf(moduleDir)
    if (dir === '' || !isAbsolutePath(dir)) return
    const absolute = resolveAbsolute(dir)
    const key = pathKey(absolute)
    if (modules.has(key)) return
    // Only known / registered / session-local modules are read; their recorded workspace roots decide
    // whether they can write this session's directory (a module can live outside a session cwd and still
    // name it as a workspace root).
    const read = readModuleRecordOf(absolute)
    if (read.ok !== true) {
      if (read.missing === true) return
      problems.push(read.problem)
      return
    }
    const module = read.module
    // A closed module is history: it has no active controlled write area to protect. A pure old module
    // (no deliveryV2 slice) never belonged to the controlled write-area gate. Neither may hijack an
    // unrelated project's ordinary subagent.
    if (module.closedAt !== '') return
    if (module.teamDelivery !== true) return
    if (!module.areas.some((area) => isInside(base, area) || isInside(area, base))) return
    modules.set(key, module)
  }

  for (const known of knownModules instanceof Map ? knownModules.values() : (Array.isArray(knownModules) ? knownModules : [])) {
    if (isPlainObject(known)) consider(known.moduleDir)
  }
  for (const dir of Array.isArray(registeredModuleDirs) ? registeredModuleDirs : []) consider(dir)

  const aiout = join(base, 'AIOut')
  let entries = null
  try {
    entries = readdirSync(aiout, { withFileTypes: true })
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') {
      problems.push(`读不出会话目录下的 AIOut（${error?.code ?? error?.message ?? '未知错误'}）：不能确认这里有没有受控模块`)
    }
    entries = null
  }
  if (entries !== null) {
    const dirs = entries.filter((entry) => entry.isDirectory())
    if (dirs.length > MAX_SESSION_MODULES) {
      problems.push(`会话目录下的 AIOut 有 ${dirs.length} 个模块目录，超过核对上限（${MAX_SESSION_MODULES}）：不能确认哪些受控`)
    } else {
      for (const entry of dirs) consider(join(aiout, entry.name))
    }
  }
  if (modules.size === 0 && problems.length > 0) {
    return { modules: [], problems }
  }
  return { modules: [...modules.values()], problems }
}

/**
 * The legacy scope answer for one ordinary native dispatch.
 *
 * @param options - `{ cwd, prompt, knownModules, registeredModuleDirs, makeRequestId }`
 * @returns `{ kind: 'none' | 'write' | 'unknown', scope?, module?, problem? }`
 */
export function liveLegacyScopeOf({
  cwd = '', prompt = '', knownModules = null, registeredModuleDirs = null, makeRequestId = null
} = {}) {
  if (textOf(cwd) === '' || !isAbsolutePath(textOf(cwd))) {
    return { kind: 'unknown', problem: '读不出这次派发所属会话的工作目录：不能判断它会不会写受控写区' }
  }
  const found = liveModulesForCwd({ cwd, knownModules, registeredModuleDirs })
  if (found.modules.length === 0) {
    return found.problems.length > 0
      ? { kind: 'unknown', problem: found.problems.join('；') }
      : { kind: 'none' }
  }
  const modules = [...found.modules].sort((left, right) => pathKey(right.moduleDir).length - pathKey(left.moduleDir).length)
  const module = modules[0]
  const text = typeof prompt === 'string' ? prompt : ''
  let sliceId = ''
  for (const slice of module.slices) {
    const id = textOf(slice?.id)
    const title = textOf(slice?.title)
    if (id !== '' && (text.includes(id) || (title !== '' && text.includes(title)))) {
      sliceId = id
      break
    }
  }
  const requestId = typeof makeRequestId === 'function' ? textOf(makeRequestId()) : ''
  return {
    kind: 'write',
    module,
    scope: { write: true, moduleDir: module.moduleDir, sliceId, taskId: '', requestId }
  }
}

/**
 * The live subagent sessions that may write one area without being bound to a controlled execution.
 *
 * @param options - `{ ctx, areas, controlledChildren, inFlightBySession }`
 *   `controlledChildren` is the set of child session ids bound to a controlled execution;
 *   `inFlightBySession` maps a session id to the write-capable tool calls currently in flight.
 * @returns `{ complete, writers, problem }`
 */
export function liveUnmanagedWritersOf({
  ctx = null, areas = [], controlledChildren = null, inFlightBySession = null
} = {}) {
  const wanted = (Array.isArray(areas) ? areas : []).filter((item) => isAbsolutePath(textOf(item)))
  if (wanted.length === 0) return { complete: false, writers: [], problem: '没有给出要清点的写区根' }
  const agents = liveAgentsOf(ctx)
  if (agents === null) {
    return { complete: false, writers: [], problem: '读不到宿主活会话清单（agents.list）：不能证明写区里没有未登记的写者' }
  }
  const controlled = controlledChildren instanceof Set ? controlledChildren : new Set()
  const inFlight = inFlightBySession instanceof Map ? inFlightBySession : new Map()
  const writers = []
  for (const agent of agents) {
    const id = textOf(agent?.id)
    if (id === '') return { complete: false, writers, problem: '宿主活会话清单里有不带会话编号的项' }
    const cwd = liveSessionCwdOf(ctx, agent)
    if (cwd === '') {
      return { complete: false, writers, problem: `读不出活会话 ${id} 的工作目录：不能判断它是否在写区里` }
    }
    const overlaps = wanted.some((area) => isInside(cwd, area) || isInside(area, cwd))
    if (!overlaps) continue
    if (controlled.has(id)) continue
    const header = isPlainObject(agent?.session?.header) ? agent.session.header : {}
    const isSubagent = header.origin === 'subagent' || textOf(header.parentSession) !== ''
      || (Number.isInteger(header.delegationDepth) && header.delegationDepth > 0)
    if (isSubagent) {
      writers.push({
        sessionId: id,
        runId: '',
        reason: '活着的子会话没有绑定到受控执行（未登记写者）'
      })
      continue
    }
    const calls = inFlight.get(id)
    if (Array.isArray(calls) && calls.length > 0) {
      writers.push({
        sessionId: id,
        runId: '',
        reason: `根会话正在通过工具写这个区域（${calls.map((call) => textOf(call?.name) || '未知工具').join('、')}）`
      })
    }
  }
  return { complete: true, writers, problem: '' }
}
