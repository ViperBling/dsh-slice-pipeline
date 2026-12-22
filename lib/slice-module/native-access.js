/**
 * Native single-root executor access.
 *
 * The technical Lead is the one ordinary root session a person talks to. It may name one direct,
 * continuable child subagent of its own session tree as the executor Lead of one project plan or
 * Slice. This module holds the pure helpers that judge those facts from the host's own services:
 *
 * - `callerRootOf` resolves the real root of the exact live caller through `agents.get` and
 *   `subagents.rootOf`; a child session is never its own root.
 * - `resolveExecutorMember` reads the real session tree with `subagents.listDescendants(rootId,
 *   signal)` and accepts only a `kind: 'child'`, `parentId === rootId`, `depth === 1`,
 *   `mode: 'continuable'` member. A role name, the same root or a model's self-description is never
 *   enough.
 * - `nativeBindingsOf` pairs the durable `start-confirmation` holds with their `native-executor`
 *   journal entries. A hold without that pairing is an old delivery grant and is only reported, never
 *   taken over.
 *
 * Nothing here writes, grants or remembers anything: the product host owns the question, the durable
 * record and the decision.
 *
 * @module dsh-slice-pipeline/slice-module/native-access
 */

/** The journal entry kind that binds one `start-confirmation` hold to its named executor Lead. */
export const NATIVE_EXECUTOR_KIND = 'native-executor'

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Resolve the real root of one claimed live caller through the host's own services.
 *
 * The caller has to be the exact live agent instance the host registry returns; the root is whatever
 * `subagents.rootOf` answers for that instance. A subagent is not a root, whatever its role name says.
 * @param options - `{ agents, subagents, agent }`: the host services and the claimed caller agent
 * @returns `{ ok: true, rootId, isRoot, agent }` or `{ ok: false, code, problem }`
 */
export async function callerRootOf({ agents = null, subagents = null, agent = null } = {}) {
  const claimed = isPlainObject(agent) ? agent : null
  const id = textOf(claimed?.id)
  if (id === '') return { ok: false, code: 'CALLER_UNKNOWN', problem: '拿不到调用者会话身份，宿主没法核实调用者' }
  if (agents === null || agents === undefined || typeof agents.get !== 'function') {
    return { ok: false, code: 'NO_AGENT_REGISTRY', problem: '宿主没有活会话登记（agents.get），不能核实调用者' }
  }
  let live = null
  try {
    live = agents.get(id)
  } catch {
    live = null
  }
  if (!isPlainObject(live) || live !== claimed) {
    return {
      ok: false,
      code: 'CALLER_NOT_LIVE',
      problem: '调用者不是宿主登记的那个活会话实例（冒名，或会话已经不在），不能核实调用者'
    }
  }
  if (subagents === null || subagents === undefined || typeof subagents.rootOf !== 'function') {
    return { ok: false, code: 'NO_ROOT_SERVICE', problem: '宿主没有会话归属服务（subagents.rootOf），不能核实调用者属于哪个根' }
  }
  let root = null
  try {
    root = await subagents.rootOf(live)
  } catch (error) {
    return {
      ok: false,
      code: 'ROOT_UNRESOLVED',
      problem: `宿主没能回答这次调用属于哪个根会话（${String(error?.message ?? error)}）`
    }
  }
  const rootId = textOf(root?.id) || textOf(root?.session?.id)
  if (rootId === '') {
    return { ok: false, code: 'ROOT_UNRESOLVED', problem: '宿主没有回答这次调用的根会话' }
  }
  return { ok: true, rootId, isRoot: rootId === id, agent: live }
}

/** Whether one descendant row is a direct, continuable child of the named root. */
function directContinuableOf(row, rootId) {
  return isPlainObject(row)
    && textOf(row.kind) === 'child'
    && textOf(row.id) !== ''
    && textOf(row.parentId) === rootId
    && row.depth === 1
    && textOf(row.mode) === 'continuable'
}

/** The one name a descendant row carries: its catalog name, its path or its session id. */
function namesOf(row) {
  const names = []
  for (const candidate of [textOf(row?.name), textOf(row?.path), textOf(row?.id)]) {
    if (candidate !== '' && !names.includes(candidate)) names.push(candidate)
  }
  return names
}

/**
 * Resolve one executor Lead by name in the real session tree of the current root.
 *
 * Only a direct (`parentId === rootId`, `depth === 1`), continuable (`mode === 'continuable'`) child
 * row counts. When `executorId` is given (the admission re-check) the row is matched by that id and
 * must still be direct and continuable under the same root.
 * @param options - `{ subagents, rootId, executorName, executorId, signal }`
 * @returns `{ ok: true, executor: { id, name, path, mode, depth, parentId } }` or `{ ok: false, code, problem }`
 */
export async function resolveExecutorMember({
  subagents = null, rootId = '', executorName = '', executorId = '', signal = undefined
} = {}) {
  const root = textOf(rootId)
  if (root === '') return { ok: false, code: 'ROOT_UNKNOWN', problem: '没有当前根会话身份，不能核实执行 Lead' }
  if (subagents === null || subagents === undefined || typeof subagents.listDescendants !== 'function') {
    return {
      ok: false,
      code: 'NO_DESCENDANT_SERVICE',
      problem: '宿主没有会话树列表服务（subagents.listDescendants），不能核实执行 Lead 的身份'
    }
  }
  const name = textOf(executorName)
  const id = textOf(executorId)
  if (name === '' && id === '') {
    return { ok: false, code: 'EXECUTOR_NAME_REQUIRED', problem: '需要指定执行 Lead 的真实成员名（executorName）' }
  }
  const carrier = signal ?? new AbortController().signal
  let rows = null
  try {
    rows = await subagents.listDescendants(root, carrier)
  } catch (error) {
    return {
      ok: false,
      code: 'DESCENDANTS_UNREADABLE',
      problem: `宿主没能列出当前根的会话树（${String(error?.message ?? error)}）`
    }
  }
  if (!Array.isArray(rows)) {
    return { ok: false, code: 'DESCENDANTS_UNREADABLE', problem: '宿主会话树没有返回列表' }
  }
  const list = rows.filter(isPlainObject)

  if (id !== '') {
    const row = list.find((item) => textOf(item.id) === id) ?? null
    if (row === null) {
      return {
        ok: false,
        code: 'EXECUTOR_GONE',
        problem: `绑定的执行 Lead「${name || id}」现在不在当前根的会话树里（可能已结束或被移除）：原绑定失效，需由技术根重新确认`
      }
    }
    if (textOf(row.kind) !== 'child') {
      return {
        ok: false,
        code: 'EXECUTOR_NOT_CHILD',
        problem: `绑定的执行 Lead「${name || id}」在宿主会话树里不是可用的子智能体（kind=${textOf(row.kind) || '未知'}）：原绑定失效，需由技术根重新确认`
      }
    }
    if (textOf(row.parentId) !== root || row.depth !== 1) {
      return {
        ok: false,
        code: 'EXECUTOR_NOT_DIRECT',
        problem: `绑定的执行 Lead「${name || id}」现在不是当前根的直接一级子智能体（parentId/depth 不符）：原绑定失效，需由技术根重新确认`
      }
    }
    if (textOf(row.mode) !== 'continuable') {
      return {
        ok: false,
        code: 'EXECUTOR_NOT_CONTINUABLE',
        problem: `绑定的执行 Lead「${name || id}」现在不是可续聊（continuable）子智能体（mode=${textOf(row.mode) || '未知'}）：原绑定失效，需由技术根重新确认`
      }
    }
    if (name !== '' && !namesOf(row).includes(name)) {
      return {
        ok: false,
        code: 'EXECUTOR_NAME_MISMATCH',
        problem: `会话树里这个执行 Lead 的名称已经变了（不再是「${name}」）：原绑定失效，需由技术根重新确认`
      }
    }
    return {
      ok: true,
      executor: {
        id: textOf(row.id),
        name: textOf(row.name) || textOf(row.path) || name,
        path: textOf(row.path),
        mode: 'continuable',
        depth: 1,
        parentId: root
      }
    }
  }

  const named = list.filter((item) => namesOf(item).includes(name))
  if (named.length === 0) {
    return {
      ok: false,
      code: 'EXECUTOR_NOT_FOUND',
      problem: `在当前根会话树里找不到名为「${name}」的成员：只能指定当前根的直接一级、可续聊子智能体（executorName）`
    }
  }
  const direct = named.filter((item) => directContinuableOf(item, root))
  if (direct.length === 1) {
    const row = direct[0]
    return {
      ok: true,
      executor: {
        id: textOf(row.id),
        name: textOf(row.name) || textOf(row.path) || name,
        path: textOf(row.path),
        mode: 'continuable',
        depth: 1,
        parentId: root
      }
    }
  }
  if (direct.length > 1) {
    return {
      ok: false,
      code: 'EXECUTOR_AMBIGUOUS',
      problem: `当前根会话树里有多个同名「${name}」成员：不能确定是哪一个执行 Lead，请用完整路径或改用唯一名字`
    }
  }
  const deeper = named.find((item) => item.depth !== 1 || textOf(item.parentId) !== root) ?? null
  if (deeper !== null) {
    return {
      ok: false,
      code: 'EXECUTOR_NOT_DIRECT',
      problem: `「${name}」不是当前根的直接一级子智能体（它在第 ${String(deeper.depth ?? '未知')} 层）：只能指定直接一级成员，不能用孙智能体或更深成员`
    }
  }
  const notContinuable = named.find((item) => textOf(item.mode) !== 'continuable') ?? null
  if (notContinuable !== null) {
    return {
      ok: false,
      code: 'EXECUTOR_NOT_CONTINUABLE',
      problem: `「${name}」不是可续聊（continuable）子智能体（mode=${textOf(notContinuable.mode) || '未知'}）：一次性子智能体不能当执行 Lead`
    }
  }
  return {
    ok: false,
    code: 'EXECUTOR_NOT_CHILD',
    problem: `「${name}」在宿主会话树里不是子智能体成员（kind=${textOf(named[0]?.kind) || '未知'}）：不能当执行 Lead`
  }
}

/** One journal entry that records the native executor of one confirmed start. */
function nativeEntryOf(entry) {
  return isPlainObject(entry) && textOf(entry.kind) === NATIVE_EXECUTOR_KIND && textOf(entry.operation?.id) !== ''
}

/**
 * Pair the durable `start-confirmation` holds of one scope with their `native-executor` journal
 * entries.
 *
 * A hold without such an entry is an old delivery grant and is not returned here. Only the newest
 * journal entry for a hold id counts, so a later correction is honoured.
 * @param options - `{ holds, entries }` as the durable record port returned them for one scope
 * @returns the native bindings in hold order
 */
export function nativeBindingsOf({ holds = [], entries = [] } = {}) {
  const journal = (Array.isArray(entries) ? entries : []).filter(nativeEntryOf)
  const bindings = []
  for (const hold of Array.isArray(holds) ? holds : []) {
    if (!isPlainObject(hold) || textOf(hold.kind) !== 'start-confirmation' || textOf(hold.id) === '') continue
    let entry = null
    for (let index = journal.length - 1; index >= 0; index -= 1) {
      if (textOf(journal[index].operation?.id) === textOf(hold.id)) {
        entry = journal[index]
        break
      }
    }
    if (entry === null) continue
    const rootId = textOf(entry.rootId) || textOf(hold.subject?.rootId)
    const executorName = textOf(entry.executorName)
    const executorId = textOf(entry.executorId)
    if (rootId === '' || executorName === '' || executorId === '') continue
    const scope = isPlainObject(hold.scope)
      ? { moduleRef: textOf(hold.scope.moduleRef), planGeneration: hold.scope.planGeneration }
      : null
    bindings.push({
      operation: textOf(hold.id),
      rootId,
      sessionId: textOf(hold.subject?.sessionId),
      executorName,
      executorId,
      executorPath: textOf(entry.executorPath),
      sliceId: textOf(hold.sliceId),
      version: Number.isSafeInteger(hold.version) ? hold.version : null,
      moduleDir: textOf(hold.moduleDir),
      scope: scope !== null && scope.moduleRef !== '' && Number.isSafeInteger(scope.planGeneration) ? scope : null,
      at: textOf(entry.at) || textOf(hold.at)
    })
  }
  return bindings
}

/**
 * The old delivery grants of one scope: dual-root `upgrade` holds, and the `start-confirmation` holds
 * that were never paired with a native-executor entry.
 *
 * Only `upgrade` holds are an activated old authorization; a lone unpaired `start-confirmation` hold
 * is an incomplete/residual record: it is never honoured as a native binding and never blocks a fresh
 * confirmed start (it is returned separately so the host can clean it up safely).
 * @param options - `{ holds, entries }`
 * @returns `{ holds: string[], kinds: string[], orphans: string[] }` with the ids and kinds of the old
 *   grants and the ids of the unpaired start-confirmation holds
 */
export function oldGrantsOf({ holds = [], entries = [] } = {}) {
  const journal = (Array.isArray(entries) ? entries : []).filter(nativeEntryOf)
  const nativeIds = new Set(journal.map((entry) => textOf(entry.operation?.id)))
  const ids = []
  const kinds = []
  const orphans = []
  for (const hold of Array.isArray(holds) ? holds : []) {
    if (!isPlainObject(hold)) continue
    const kind = textOf(hold.kind)
    const id = textOf(hold.id)
    if (kind === 'upgrade') {
      if (id !== '' && !ids.includes(id)) ids.push(id)
      if (!kinds.includes(kind)) kinds.push(kind)
      continue
    }
    if (kind === 'start-confirmation' && !nativeIds.has(id) && id !== '' && !orphans.includes(id)) {
      orphans.push(id)
    }
  }
  return { holds: ids, kinds, orphans }
}
