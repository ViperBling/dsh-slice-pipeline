/**
 * Dynamic rescheduling inside one approved plan.
 *
 * The module document keeps one array of Slice records. A schedule change edits that same array: new
 * pending Slices are inserted or appended, pending Slices are moved, and the dependencies of pending
 * Slices may be adjusted. Slice ids, acceptance, completed records, decisions and dispatch history stay
 * exactly where they were, and the plan generation never changes.
 *
 * A preview is a pure read: it computes the resulting order, the dependency difference, the affected
 * Slices and the execution blockers and binds them to a stateless `previewId`. A confirmation has to
 * carry the same ordered `changes` and that `previewId`, and it is only published after the trusted
 * host asked the person with an explicit two-option approval question. A stale preview (the module was
 * changed meanwhile) or a changed payload is refused whole; no partial write is ever made.
 */

import { createHash } from 'node:crypto'
import { isAbsolutePath } from '../config.js'
import { suspensionProblemOf } from './delivery-suspension.js'
import { SLICE_ID } from './ids.js'
import { normalizeOutlineSlice, outlineDependencyOrderProblemOf } from './module-actions.js'
import { outlineReadyForSlices, SLICE_STATUS_TEXT } from './module-doc.js'
import { sliceHasStarted } from './slice-actions.js'
import { readModule, updateModule } from './store.js'
import { DELIVERED_STATUSES } from './workflow.js'

const PREFIX = 'slice_module：'
/** Version of the preview binding payload; bumping it invalidates every old preview id. */
const PREVIEW_SCHEMA = 1
/** Stateless preview id: `pv_` plus the first 24 hex characters of a SHA-256 digest. */
const PREVIEW_ID = /^pv_[0-9a-f]{24}$/
/** Top-level Slice ids are S plus two digits (`SLICE_ID`); S99 is the last assignable one. */
const MAX_SLICE_NUMBER = 99
const CHANGE_OPS = ['insert', 'append', 'move', 'dependencies']
/** The outline fields a new Slice may carry; no id, no doneOutside, no stored/derived fields. */
const NEW_SLICE_FIELDS = ['title', 'delivers', 'acceptance', 'dependsOn', 'size', 'focus', 'workspace']
const OP_FIELDS = {
  insert: ['op', 'before', 'slice'],
  append: ['op', 'slice'],
  move: ['op', 'sliceId', 'before'],
  dependencies: ['op', 'sliceId', 'dependsOn']
}
/**
 * Fields a caller might mistake for an approval. Scheduling only accepts the host approval seam, so a
 * self-reported quote or flag is refused instead of being silently ignored and read as consent.
 */
const SELF_APPROVAL_FIELDS = ['userQuote', 'approved', 'confirmed', 'confirmation', 'approval', 'hostApproval']
const APPROVE_LABEL = '确认按这份预览调整排期'
const REJECT_LABEL = '暂不调整排期'

/** Throw a user-facing error; every message starts with the tool name. */
function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * Read the answer to the one scheduling approval question strictly, with scheduling wording only.
 * The answer has to name that exact question once, with exactly one of its own two labels and no
 * extra text. A missing, extra, duplicated, foreign, pending or custom answer authorizes nothing.
 * @param question - the one approval question this call asked
 * @param answer - the host answer object
 * @returns `{ approved, problem }`
 */
function scheduleAnswerVerdictOf(question, answer) {
  if (!isPlainObject(answer) || !Array.isArray(answer.answers)) {
    return { approved: false, problem: '宿主返回的排期审批答复格式不对' }
  }
  if (answer.pending === true) {
    return { approved: false, problem: '排期审批没有在本次调用里完成（没有返回明确答复）' }
  }
  if (answer.answers.length === 0) {
    return { approved: false, problem: '排期审批没有回答本次问题（弃答）' }
  }
  if (answer.answers.length !== 1) {
    return { approved: false, problem: '排期审批答复必须只对应本次唯一问题的一条回答（多答无效）' }
  }
  const item = answer.answers[0]
  if (!isPlainObject(item) || item.id !== question.id) {
    return { approved: false, problem: '排期审批答复不是针对本次唯一问题' }
  }
  const custom = item.custom
  if (custom !== undefined && custom !== null && (typeof custom !== 'string' || custom.trim() !== '')) {
    return { approved: false, problem: '排期审批答复带了额外文字，不是这道排期问题的明确选项' }
  }
  if (!Array.isArray(item.selected) || item.selected.length !== 1) {
    return { approved: false, problem: '排期审批答复必须明确二选一，不能多选、空选或自相矛盾' }
  }
  const chosen = item.selected[0]
  if (chosen === question.intent.approve) return { approved: true, problem: '' }
  if (chosen === question.intent.reject) return { approved: false, problem: '未同意调整排期' }
  return { approved: false, problem: '排期审批答复选择了这道问题没有提供的选项（不能借用别的用途的答复）' }
}

/**
 * A scheduling-specific refusal when the host approval call itself failed or was interrupted.
 * @param error - the thrown value
 * @returns a Chinese sentence without the trailing write-refusal clause
 */
function scheduleAskFailureOf(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = String(error?.message ?? error ?? '').trim()
  const suffix = message === '' ? '' : `（${message}）`
  if (code === 'DELEGATED_CALLER') return '宿主认为这次调用来自委派或子智能体，不能替当前活根会话审批排期'
  if (code === 'CALLER_NOT_LIVE') return '调用者不是当前活的根会话，宿主拒绝了这次排期审批'
  if (code === 'ASK_ABORTED' || code === 'ASK_CANCELLED' || code === 'ASK_TIMED_OUT') {
    return `排期审批没有拿到明确同意${suffix}`
  }
  return `宿主没能完成这次排期审批${suffix}`
}

/** Trimmed text, or '' for anything else. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Canonical JSON with sorted object keys, so two spellings of the same preview payload bind to the
 * same id while any real change of value, order or type binds to another id.
 * @param value - JSON-serializable value
 * @returns canonical JSON text
 */
function canonicalJson(value) {
  if (Array.isArray(value)) {
    return `[${value.map((item) => canonicalJson(item === undefined ? null : item)).join(',')}]`
  }
  if (isPlainObject(value)) {
    const parts = []
    for (const key of Object.keys(value).sort()) {
      if (value[key] === undefined) continue
      parts.push(`${JSON.stringify(key)}:${canonicalJson(value[key])}`)
    }
    return `{${parts.join(',')}}`
  }
  return JSON.stringify(value === undefined ? null : value)
}

/** Lower-case SHA-256 hex digest of one text. */
function sha256(text) {
  return createHash('sha256').update(text).digest('hex')
}

/** Absolute module directory parameter, validated the same way the module actions validate it. */
function requireModuleDir(params) {
  const moduleDir = params?.moduleDir
  if (typeof moduleDir !== 'string' || moduleDir.trim() === '') fail('参数 moduleDir 不能为空')
  if (!isAbsolutePath(moduleDir)) fail('参数 moduleDir 必须是绝对路径，例如 D:/repo/AIOut/模块名')
  return moduleDir
}

/** Whether a stored Slice is still a pending item: planned and without any evidence of a real start. */
function movableSliceOf(slice) {
  return slice?.status === 'planned' && !sliceHasStarted(slice)
}

/** Why one Slice cannot be moved, in one sentence. */
function moveRefusalOf(slice, where) {
  if (sliceHasStarted(slice)) {
    return `${where}（move）不能移动 ${slice.id}：它已经真实开工过（哪怕现在状态回到了「已排期」），位置和计划历史固定；`
      + '整批拒绝，没有写入任何变更'
  }
  const label = SLICE_STATUS_TEXT[slice.status] ?? String(slice.status ?? '未知状态')
  return `${where}（move）不能移动 ${slice.id}：它当前是「${label}」，不是还没开工的待做片；`
    + '已开工、已完成或正在进行的 Slice 都不能移动；整批拒绝，没有写入任何变更'
}

/** Why one Slice cannot have its dependencies adjusted, in one sentence. */
function dependencyRefusalOf(slice, where) {
  if (sliceHasStarted(slice)) {
    return `${where}（dependencies）不能调整 ${slice.id} 的依赖：它已经真实开工过（哪怕现在状态回到了「已排期」），`
      + '既有交付条件固定；整批拒绝，没有写入任何变更'
  }
  const label = SLICE_STATUS_TEXT[slice.status] ?? String(slice.status ?? '未知状态')
  return `${where}（dependencies）不能调整 ${slice.id} 的依赖：只有还没开工的待做片可以调整，`
    + `它当前是「${label}」；整批拒绝，没有写入任何变更`
}

/**
 * Validate and copy one new Slice payload. Only outline fields are accepted; an id or doneOutside is
 * refused explicitly because the id is allocated by the schedule and a new Slice cannot start completed.
 * @param raw - incoming `slice` value of insert / append
 * @param where - position text for error messages
 * @returns a plain copy containing only the outline fields present in the input
 */
function newSlicePayloadOf(raw, where) {
  if (!isPlainObject(raw)) fail(`${where} 的 slice 必须是对象，只写大纲字段（${NEW_SLICE_FIELDS.join('、')}）`)
  for (const key of Object.keys(raw)) {
    if (key === 'id') {
      fail(`${where} 的新增 Slice 不能带 id：编号由排期按未用编号分配，不能指定或覆盖已有编号；整批拒绝`)
    }
    if (key === 'doneOutside') {
      fail(`${where} 的新增 Slice 不能带 doneOutside：排期不把新片直接算作已完成；整批拒绝`)
    }
    if (!NEW_SLICE_FIELDS.includes(key)) {
      fail(`${where} 的新增 Slice 带了不允许的字段 ${key}：只接受大纲字段 ${NEW_SLICE_FIELDS.join('、')}；整批拒绝`)
    }
  }
  const copy = {}
  for (const key of NEW_SLICE_FIELDS) {
    if (!Object.hasOwn(raw, key)) continue
    const value = raw[key]
    copy[key] = Array.isArray(value) ? value.map((item) => item) : value
  }
  return copy
}

/** Refuse a change object that carries keys its operation does not define. */
function assertAllowedKeys(change, allowed, where) {
  for (const key of Object.keys(change)) {
    if (!allowed.includes(key)) {
      fail(`${where} 带了不允许的字段 ${key}：${String(change.op)} 只接受 ${allowed.join('、')}；整批拒绝，没有写入任何变更`)
    }
  }
}

/** A readable label for one Slice entry in an order line. */
function orderEntryText(entry) {
  const label = entry.isNew ? '新增' : (SLICE_STATUS_TEXT[entry.status] ?? String(entry.status ?? '未知状态'))
  return `${entry.id} ${entry.title}（${label}）`
}

/** A readable dependence list (`无` when empty). */
function depsTextOf(deps) {
  return Array.isArray(deps) && deps.length > 0 ? deps.join('、') : '无'
}

/** Summarize one stored Slice for the before / after order entries. */
function summaryOf(slice, { isNew = false } = {}) {
  return {
    id: slice.id,
    title: typeof slice.title === 'string' ? slice.title : '',
    status: typeof slice.status === 'string' ? slice.status : '',
    dependsOn: Array.isArray(slice.dependsOn) ? [...slice.dependsOn] : [],
    started: sliceHasStarted(slice),
    movable: movableSliceOf(slice),
    isNew
  }
}

/**
 * Find a dependency cycle in the effective dependency graph.
 * @param ids - final order ids
 * @param depsById - effective dependsOn list per id
 * @returns the cycle as `[id, dependency, ..., id]`, or null
 */
function findDependencyCycle(ids, depsById) {
  const state = new Map()
  const stack = []
  let cycle = null
  const visit = (id) => {
    state.set(id, 1)
    stack.push(id)
    for (const dependency of depsById.get(id) ?? []) {
      const seen = state.get(dependency) ?? 0
      if (seen === 1) {
        const start = stack.indexOf(dependency)
        cycle = [...stack.slice(start), dependency]
        return true
      }
      if (seen === 0 && visit(dependency)) return true
    }
    stack.pop()
    state.set(id, 2)
    return false
  }
  for (const id of ids) {
    if ((state.get(id) ?? 0) === 0 && visit(id)) break
  }
  return cycle
}

/**
 * Run every change over an in-memory working order, then validate the whole resulting plan.
 *
 * No file is touched here: the same simulation runs for a preview and again for a confirmation, and the
 * identity of its normalized payload is what the preview id binds. Any rule violation throws and the
 * caller has not written anything.
 * @param options - `{ current, changes, moduleDir, context }`
 * @returns `{ beforeIds, afterIds, before, after, afterSlices, canonicalChanges, affected, dependencyDiff, blockers, ready, newIds }`
 */
function simulateSchedule({ current, changes, moduleDir, context }) {
  const before = Array.isArray(current.slices) ? current.slices : []
  if (before.length === 0) {
    fail('这个模块还没有可调整的 Slice（没有导入或批准的大纲）；不能用 schedule 调整排期')
  }
  const beforeIds = []
  const originalById = new Map()
  for (const slice of before) {
    if (!isPlainObject(slice) || typeof slice.id !== 'string' || slice.id.trim() === '') {
      fail('module.json 里的 Slice 记录不完整（缺少 id），不能调整排期；先核对 module.json')
    }
    if (originalById.has(slice.id)) {
      fail(`module.json 里的 Slice 编号重复（${slice.id}），不能调整排期；先核对 module.json`)
    }
    originalById.set(slice.id, slice)
    beforeIds.push(slice.id)
  }
  const workspaces = isPlainObject(current.workspaces) ? current.workspaces : {}
  const generation = Number.isInteger(current.planGeneration) ? current.planGeneration : 1
  // The next unused top-level id: the highest S-number already present plus one, never reusing a gap
  // that an old record may still refer to. S99 is the last one that fits the S+two-digit format.
  let nextNumber = 0
  for (const id of beforeIds) {
    if (!SLICE_ID.test(id)) continue
    const number = Number.parseInt(id.slice(1), 10)
    if (Number.isSafeInteger(number) && number > nextNumber) nextNumber = number
  }
  nextNumber += 1
  const allocateId = () => {
    if (nextNumber > MAX_SLICE_NUMBER) {
      fail(`Slice 编号已经用到 S${MAX_SLICE_NUMBER}，没有未用编号可以分配给新增 Slice；整批拒绝，没有写入任何变更`)
    }
    const id = `S${String(nextNumber).padStart(2, '0')}`
    if (!SLICE_ID.test(id)) {
      fail(`Slice 编号已经用到上限，无法分配新的两位编号；整批拒绝，没有写入任何变更`)
    }
    nextNumber += 1
    return id
  }

  /** @type {Array<{kind:'existing', id:string, original:object, dependsOn:string[]|null} | {kind:'new', id:string, raw:object, dependsOn:string[]|null}>} */
  const working = before.map((slice) => ({ kind: 'existing', id: slice.id, original: slice, dependsOn: null }))
  const canonicalChanges = []
  for (let index = 0; index < changes.length; index += 1) {
    const where = `第 ${index + 1} 项变更`
    const change = changes[index]
    if (!isPlainObject(change)) fail(`${where} 必须是对象`)
    const op = typeof change.op === 'string' ? change.op : ''
    if (!CHANGE_OPS.includes(op)) {
      fail(`${where} 的 op 只能是 ${CHANGE_OPS.join(' / ')} 之一；没有写入任何变更`)
    }
    assertAllowedKeys(change, OP_FIELDS[op], where)

    if (op === 'insert') {
      const beforeId = textOf(change.before)
      if (beforeId === '') {
        fail(`${where}（insert）缺少 before：要指定插到哪个 Slice 前面；末尾追加请用 append；整批拒绝`)
      }
      const at = working.findIndex((item) => item.id === beforeId)
      if (at < 0) fail(`${where}（insert）的 before 指向不存在的 Slice：${beforeId}；整批拒绝`)
      const raw = newSlicePayloadOf(change.slice, where)
      const id = allocateId()
      working.splice(at, 0, { kind: 'new', id, raw, dependsOn: null })
      canonicalChanges.push({ op: 'insert', before: beforeId, slice: raw })
      continue
    }
    if (op === 'append') {
      const raw = newSlicePayloadOf(change.slice, where)
      const id = allocateId()
      working.push({ kind: 'new', id, raw, dependsOn: null })
      canonicalChanges.push({ op: 'append', slice: raw })
      continue
    }
    if (op === 'move') {
      const sliceId = textOf(change.sliceId)
      if (sliceId === '') fail(`${where}（move）缺少 sliceId；整批拒绝`)
      const at = working.findIndex((item) => item.id === sliceId)
      if (at < 0) fail(`${where}（move）的 sliceId 指向不存在的 Slice：${sliceId}；整批拒绝`)
      const item = working[at]
      if (item.kind === 'existing' && !movableSliceOf(item.original)) {
        fail(moveRefusalOf(item.original, where))
      }
      let beforeId = null
      if (Object.hasOwn(change, 'before') && change.before !== undefined && change.before !== null) {
        if (typeof change.before !== 'string' || change.before.trim() === '') {
          fail(`${where}（move）的 before 必须是非空 Slice 编号，或不传表示移到末尾；整批拒绝`)
        }
        beforeId = change.before.trim()
        if (beforeId === sliceId) {
          fail(`${where}（move）的 before 不能指向自己（${sliceId}）；整批拒绝`)
        }
        if (!working.some((entry) => entry.id === beforeId)) {
          fail(`${where}（move）的 before 指向不存在的 Slice：${beforeId}；整批拒绝`)
        }
      }
      working.splice(at, 1)
      if (beforeId === null) {
        working.push(item)
      } else {
        const target = working.findIndex((entry) => entry.id === beforeId)
        working.splice(target, 0, item)
      }
      canonicalChanges.push({ op: 'move', sliceId, before: beforeId })
      continue
    }
    // dependencies
    const sliceId = textOf(change.sliceId)
    if (sliceId === '') fail(`${where}（dependencies）缺少 sliceId；整批拒绝`)
    const item = working.find((entry) => entry.id === sliceId)
    if (item === undefined) {
      fail(`${where}（dependencies）的 sliceId 指向不存在的 Slice：${sliceId}；整批拒绝`)
    }
    if (item.kind === 'existing' && !movableSliceOf(item.original)) {
      fail(dependencyRefusalOf(item.original, where))
    }
    if (!Array.isArray(change.dependsOn)) {
      fail(`${where}（dependencies）的 dependsOn 必须是字符串数组；整批拒绝`)
    }
    const dependsOn = []
    for (const entry of change.dependsOn) {
      if (typeof entry !== 'string' || entry.trim() === '') {
        fail(`${where}（dependencies）的 dependsOn 里每一项都必须是非空 Slice 编号；整批拒绝`)
      }
      const dependency = entry.trim()
      if (dependency !== entry) {
        fail(`${where}（dependencies）的依赖编号 ${JSON.stringify(entry)} 不能带首尾空白；整批拒绝`)
      }
      if (dependsOn.includes(dependency)) {
        fail(`${where}（dependencies）的 dependsOn 里 ${dependency} 重复了；整批拒绝`)
      }
      dependsOn.push(dependency)
    }
    item.dependsOn = dependsOn
    canonicalChanges.push({ op: 'dependencies', sliceId, dependsOn })
  }

  // Non-pending Slices are pinned at their original positions. That refuses moving a started or
  // completed Slice, inserting in front of it, or moving a pending Slice across it, in one rule.
  for (let index = 0; index < before.length; index += 1) {
    const slice = before[index]
    if (movableSliceOf(slice)) continue
    if (working[index]?.id !== slice.id) {
      const label = sliceHasStarted(slice)
        ? `已经真实开工过（当前状态「${SLICE_STATUS_TEXT[slice.status] ?? slice.status ?? '未知'}」）`
        : `当前是「${SLICE_STATUS_TEXT[slice.status] ?? slice.status ?? '未知'}」`
      fail(`排期调整会移动 ${slice.id}：它${label}，位置固定；已开工、已完成或正在进行的 Slice 不能移动，`
        + '不能插到它前面，也不能让待做片跨过它；整批拒绝，没有写入任何变更')
    }
  }

  const finalIds = working.map((item) => item.id)
  if (new Set(finalIds).size !== finalIds.length) {
    fail('排期调整后出现重复的 Slice 编号；整批拒绝，没有写入任何变更')
  }
  const position = new Map(finalIds.map((id, index) => [id, index]))
  const finalIdsView = { slices: finalIds.map((id) => ({ id })) }
  const depsById = new Map()
  const effectiveDepsOf = (item) => {
    if (item.dependsOn !== null) return item.dependsOn
    if (item.kind === 'new') return item.raw.dependsOn === undefined ? [] : item.raw.dependsOn
    return Array.isArray(item.original.dependsOn) ? item.original.dependsOn : []
  }
  for (const item of working) {
    const rawDeps = effectiveDepsOf(item)
    if (!Array.isArray(rawDeps)) fail(`${item.id} 的 dependsOn 不是字符串数组，不能调整排期`)
    const deps = []
    for (const dependency of rawDeps) {
      if (typeof dependency !== 'string' || dependency.trim() === '') {
        fail(`${item.id} 的 dependsOn 里每一项都必须是非空 Slice 编号；整批拒绝`)
      }
      if (deps.includes(dependency)) fail(`${item.id} 的依赖 ${dependency} 重复了；整批拒绝`)
      deps.push(dependency)
    }
    if (deps.includes(item.id)) fail(`${item.id} 不能依赖自己；整批拒绝，没有写入任何变更`)
    depsById.set(item.id, deps)
  }
  const cycle = findDependencyCycle(finalIds, depsById)
  if (cycle !== null) {
    fail(`依赖成环：${cycle.join(' → ')}；整批拒绝，没有写入任何变更`)
  }
  // The dependency-order rule is shared with outline ingestion. Here `position` is the Slice's real
  // index in the final order, independent of its allocated id number; the cycle check above runs
  // first so a cycle keeps its own sentence.
  for (const item of working) {
    const problem = outlineDependencyOrderProblemOf({
      id: item.id,
      dependsOn: depsById.get(item.id) ?? [],
      outline: finalIdsView,
      position: position.get(item.id),
      stage: 'schedule'
    })
    if (problem !== null) fail(problem)
  }

  // Expand the new Slices through the same outline validator the outline ingest uses. The id-number
  // rule still checks the allocated id against its number; the actual order position is passed
  // separately so the shared dependency rule reads the final order, never the id number.
  const newIds = new Set(working.filter((item) => item.kind === 'new').map((item) => item.id))
  const afterSlices = working.map((item, orderPosition) => {
    if (item.kind === 'existing') {
      if (item.dependsOn === null) return item.original
      const next = { ...item.original, dependsOn: [...item.dependsOn] }
      if (isPlainObject(next.dependencyWaivers)) {
        const kept = {}
        for (const [key, value] of Object.entries(next.dependencyWaivers)) {
          if (item.dependsOn.includes(key)) kept[key] = value
        }
        if (Object.keys(kept).length === 0) delete next.dependencyWaivers
        else next.dependencyWaivers = kept
      }
      return next
    }
    const rawWithId = { id: item.id }
    for (const key of NEW_SLICE_FIELDS) {
      if (key === 'dependsOn') {
        rawWithId.dependsOn = [...(depsById.get(item.id) ?? [])]
      } else if (Object.hasOwn(item.raw, key)) {
        rawWithId[key] = item.raw[key]
      }
    }
    const idNumber = Number.parseInt(item.id.slice(1), 10)
    const record = normalizeOutlineSlice(
      rawWithId, idNumber - 1, finalIdsView, workspaces, context, generation, orderPosition
    )
    if (record.id !== item.id || record.status !== 'planned' || record.generation !== generation) {
      fail(`新增 Slice ${item.id} 规范化后的记录不符合预期；整批拒绝，没有写入任何变更`)
    }
    return record
  })

  const beforeSummary = before.map((slice) => summaryOf(slice))
  const afterSummary = afterSlices.map((slice) => summaryOf(slice, { isNew: newIds.has(slice.id) }))
  const beforeDepsById = new Map(before.map((slice) => [
    slice.id, Array.isArray(slice.dependsOn) ? slice.dependsOn : []
  ]))
  const beforeIndexById = new Map(beforeIds.map((id, index) => [id, index]))
  const dependencyDiff = { added: [], removed: [], changed: [] }
  const affected = []
  for (let index = 0; index < working.length; index += 1) {
    const item = working[index]
    const afterDeps = depsById.get(item.id) ?? []
    const beforeDeps = beforeDepsById.get(item.id) ?? []
    const added = afterDeps.filter((dependency) => !beforeDeps.includes(dependency))
    const removed = beforeDeps.filter((dependency) => !afterDeps.includes(dependency))
    for (const dependency of added) dependencyDiff.added.push({ sliceId: item.id, dependsOn: dependency })
    for (const dependency of removed) dependencyDiff.removed.push({ sliceId: item.id, dependsOn: dependency })
    if (added.length > 0 || removed.length > 0) {
      dependencyDiff.changed.push({ sliceId: item.id, before: beforeDeps, after: afterDeps })
    }
    const beforeIndex = beforeIndexById.has(item.id) ? beforeIndexById.get(item.id) : null
    // An existing Slice is affected when its position changed, its dependencies changed, or the set of
    // Slices before it changed (a sibling was inserted, removed from the prefix by a move, or shifted).
    const beforePrefix = beforeIndex === null ? [] : beforeIds.slice(0, beforeIndex)
    const afterPrefix = finalIds.slice(0, index)
    const relativeChanged = beforePrefix.length !== afterPrefix.length
      || beforePrefix.some((id, prefixIndex) => id !== afterPrefix[prefixIndex])
    if (beforeIndex === null) {
      affected.push({
        id: item.id,
        title: afterSummary[index].title,
        isNew: true,
        moved: false,
        relativeOrderChanged: true,
        beforeIndex: null,
        afterIndex: index,
        beforeDependsOn: [],
        afterDependsOn: afterDeps
      })
    } else if (beforeIndex !== index || added.length > 0 || removed.length > 0 || relativeChanged) {
      affected.push({
        id: item.id,
        title: afterSummary[index].title,
        isNew: false,
        moved: beforeIndex !== index,
        relativeOrderChanged: relativeChanged,
        beforeIndex,
        afterIndex: index,
        beforeDependsOn: beforeDeps,
        afterDependsOn: afterDeps
      })
    }
  }

  // Execution blockers of the proposed order, read from the real dependency states: a pending Slice
  // still waits for every dependency that is not delivered (and not waived). Informational only - the
  // change itself is valid and does not grant any start or write permission.
  const afterById = new Map(afterSlices.map((slice) => [slice.id, slice]))
  const blockers = []
  for (const item of working) {
    const slice = afterById.get(item.id)
    if (slice === undefined || DELIVERED_STATUSES.includes(slice.status)) continue
    const deps = depsById.get(item.id) ?? []
    if (deps.length === 0) continue
    const waivers = isPlainObject(slice.dependencyWaivers) ? slice.dependencyWaivers : {}
    const waiting = []
    const ended = []
    for (const dependency of deps) {
      if (Object.hasOwn(waivers, dependency)) continue
      const dependencySlice = afterById.get(dependency)
      if (DELIVERED_STATUSES.includes(dependencySlice?.status)) continue
      if (dependencySlice?.status === 'reverted' || dependencySlice?.status === 'abandoned') ended.push(dependency)
      else waiting.push(dependency)
    }
    if (ended.length > 0) {
      blockers.push(`${item.id} 依赖的 ${ended.join('、')} 已经结束但没有交付，需要和用户商量重新安排`)
    }
    if (waiting.length > 0) blockers.push(`${item.id} 还等 ${waiting.join('、')} 交付`)
  }
  const ready = working
    .filter((item) => {
      const slice = afterById.get(item.id)
      if (slice?.status !== 'planned') return false
      const waivers = isPlainObject(slice.dependencyWaivers) ? slice.dependencyWaivers : {}
      return (depsById.get(item.id) ?? []).every((dependency) => (
        DELIVERED_STATUSES.includes(afterById.get(dependency)?.status) || Object.hasOwn(waivers, dependency)
      ))
    })
    .map((item) => item.id)

  return {
    beforeIds,
    afterIds: finalIds,
    before: beforeSummary,
    after: afterSummary,
    afterSlices,
    beforeSlices: before,
    canonicalChanges,
    affected,
    dependencyDiff,
    blockers,
    ready,
    newIds
  }
}

/**
 * Stateless preview binding: module identity, directory, plan generation, revision, the exact current
 * plan bytes and the ordered canonical changes all enter one hash. Any change to the plan, the module
 * version or the requested changes therefore produces another id; nothing is stored on disk.
 * @param options - `{ module, moduleDir, changes }`
 * @returns `{ previewId, planFingerprint }`
 */
function previewBindingOf({ module, moduleDir, changes }) {
  const generation = Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
  const planFingerprint = sha256(canonicalJson(Array.isArray(module?.slices) ? module.slices : []))
  const digest = sha256(canonicalJson({
    schema: PREVIEW_SCHEMA,
    kind: 'slice-schedule-preview',
    module: typeof module?.module === 'string' ? module.module : '',
    moduleDir,
    planGeneration: generation,
    revision: module?.revision ?? null,
    plan: planFingerprint,
    changes
  }))
  return { previewId: `pv_${digest.slice(0, 24)}`, planFingerprint }
}

/** The full detail block used both for the approval question and the human-readable summary. */
function scheduleDetailLines({ module, moduleDir, revision, previewId, result, published = false }) {
  const lines = []
  lines.push(`模块：${String(module?.title ?? module?.module ?? '')}（${String(module?.module ?? '')}）；目录 ${moduleDir}`)
  lines.push(`计划代次：${Number.isInteger(module?.planGeneration) ? module.planGeneration : 1}（不变）`)
  lines.push(published
    ? `版本：${revision} → ${revision + 1}（已按这次确认发布）`
    : `当前版本：${revision}（确认写入后成为 ${revision + 1}）`)
  lines.push(`预览编号：${previewId}`)
  lines.push(`调整前顺序：${result.before.map(orderEntryText).join(' → ') || '（空）'}`)
  lines.push(`调整后顺序：${result.after.map(orderEntryText).join(' → ') || '（空）'}`)
  const newIndexes = result.after
    .map((entry, index) => (entry.isNew ? index : -1))
    .filter((index) => index >= 0)
  if (newIndexes.length > 0) {
    lines.push('新增 Slice（完整目标与验收）：')
    for (const index of newIndexes) {
      const entry = result.after[index]
      const slice = result.afterSlices[index]
      lines.push(`- ${entry.id} ${entry.title}`)
      lines.push(`  目标（delivers）：${slice.delivers}`)
      lines.push(`  验收（acceptance）：${(Array.isArray(slice.acceptance) ? slice.acceptance : []).map((item, index) => `${index + 1}) ${item}`).join('；')}`)
      lines.push(`  依赖：${depsTextOf(slice.dependsOn)}；大小：${slice.size}；侧重：${slice.focus}；工作区：${slice.workspace}`)
    }
  }
  if (result.affected.length === 0) {
    lines.push('受影响项：无（顺序和依赖都没有变化）')
  } else {
    lines.push('受影响项：')
    for (const entry of result.affected) {
      const parts = []
      if (entry.isNew) parts.push('新增')
      if (entry.isNew) {
        parts.push(`放在第 ${entry.afterIndex + 1} 位`)
      } else if (entry.moved) {
        parts.push(`从第 ${entry.beforeIndex + 1} 位移到第 ${entry.afterIndex + 1} 位`)
      }
      const depsChanged = JSON.stringify(entry.beforeDependsOn) !== JSON.stringify(entry.afterDependsOn)
      if (depsChanged) {
        parts.push(`依赖 ${depsTextOf(entry.beforeDependsOn)} → ${depsTextOf(entry.afterDependsOn)}`)
      }
      if (!entry.isNew && !entry.moved && !depsChanged) {
        parts.push('前后顺序受影响（前序的 Slice 变了）')
      }
      lines.push(`- ${entry.id} ${entry.title}：${parts.join('，')}`)
    }
  }
  const diffParts = []
  for (const item of result.dependencyDiff.added) diffParts.push(`${item.sliceId} 新增依赖 ${item.dependsOn}`)
  for (const item of result.dependencyDiff.removed) diffParts.push(`${item.sliceId} 去掉依赖 ${item.dependsOn}`)
  lines.push(`依赖差异：${diffParts.length === 0 ? '依赖关系没有变化' : diffParts.join('；')}`)
  if (result.blockers.length === 0) {
    lines.push('阻塞提示：没有发现依赖方面的阻塞')
  } else {
    lines.push(`阻塞提示：${result.blockers.join('；')}`)
  }
  lines.push('范围：只调整未开工的待做片；保留原片号、原验收、已完成记录、决定与派发历史，计划代次不变；'
    + '不开工、不授写权、不改技术契约。')
  return lines
}

/** Build the preview / confirmation result object shared by both paths. */
function resultOf({ module, moduleDir, revision, previewId, result, confirmed, docWarning }) {
  const changed = confirmed === true
  const baseRevision = changed ? revision - 1 : revision
  const detail = scheduleDetailLines({
    module, moduleDir, revision: baseRevision, previewId, result, published: changed
  })
  const lines = []
  if (changed) {
    lines.push(`排期已按预览更新（版本 ${baseRevision} → ${revision}）：`)
  } else {
    lines.push('排期预览（只读：没有写入任何状态，也没有开工或授写权）：')
  }
  lines.push(...detail)
  if (changed) {
    lines.push('下一步：调用 status 查看排期后的状态和可开工的 Slice。')
  } else {
    lines.push(`下一步：把这份预览和预览编号 ${previewId} 给用户看；用户确认时，原样带同一份 changes 和 previewId 再次调用（不带 preview），由宿主向本人发起明确二选一的排期审批。`)
  }
  const body = lines.join('\n')
  const summary = {
    ok: true,
    action: 'schedule',
    preview: !changed,
    changed,
    previewId,
    revision,
    planGeneration: Number.isInteger(module?.planGeneration) ? module.planGeneration : 1,
    before: result.before,
    after: result.after,
    beforeIds: result.beforeIds,
    afterIds: result.afterIds,
    affected: result.affected,
    affectedIds: result.affected.map((entry) => entry.id),
    dependencyDiff: result.dependencyDiff,
    blockers: result.blockers,
    ready: result.ready,
    nextStart: result.ready.length > 0 ? result.ready[0] : null,
    newSlices: result.after
      .map((entry, index) => (entry.isNew ? result.afterSlices[index] : null))
      .filter((slice) => slice !== null)
      .map((slice) => ({
        id: slice.id,
        title: slice.title,
        delivers: slice.delivers,
        acceptance: [...slice.acceptance],
        dependsOn: [...slice.dependsOn],
        size: slice.size,
        focus: slice.focus,
        workspace: slice.workspace
      }))
  }
  summary.text = docWarning === null || docWarning === undefined ? body : `${body}\n提醒：${docWarning}。`
  return summary
}

/**
 * Action `schedule`: preview or publish one dynamic rescheduling inside the current plan.
 *
 * `params.changes` is an ordered list of `insert`, `append`, `move` and `dependencies` operations.
 * `params.preview === true` is a pure read and returns the bound `previewId`. Without `preview`, the
 * call must carry the same `changes` and that `previewId`, and the trusted host seam
 * `context.scheduleApproval.ask({ agent, signal, callId, questions })` has to ask the person with the
 * explicit approve / reject options. A missing seam, a self-reported consent, a changed payload, a
 * stale preview and a version change during the approval all refuse whole without writing.
 * @param params - tool parameters (`moduleDir`, `changes`, `preview?`, `previewId?`)
 * @param context - action context (`exec`, `scheduleApproval`, `now`, ...)
 * @returns the preview / confirmation result with `previewId`, `revision`, before / after, affected
 *   items, dependency difference, blockers and a Chinese summary
 */
export async function schedule(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  if (params.preview !== undefined && typeof params.preview !== 'boolean') {
    fail('参数 preview 必须是布尔值：true 只读预览，不传或 false 是确认发布')
  }
  const isPreview = params.preview === true
  for (const field of SELF_APPROVAL_FIELDS) {
    if (!Object.hasOwn(params, field)) continue
    const value = params[field]
    if (value === undefined || value === null || value === false || value === '') continue
    fail(`schedule 不接受参数 ${field} 作为确认：排期确认只认宿主审批入口的明确选项，自述或原话不能代替；`
      + '这次没有写入任何变更')
  }
  if (!Array.isArray(params.changes) || params.changes.length === 0) {
    fail('参数 changes 必须是非空的有序数组：按顺序列出 insert / append / move / dependencies；没有写入任何变更')
  }
  if (!isPreview && typeof params.previewId !== 'string') {
    fail('确认排期必须带上预览返回的 previewId（先带 preview:true 预览，再把同一份 changes 和 previewId 原样带回）；没有写入任何变更')
  }
  const current = await readModule(moduleDir)
  if (typeof current?.closedAt === 'string' && current.closedAt !== '') {
    fail(`这个模块已经结束（${current.closedAt}）；不能再调整排期，要继续开发请用 replan；没有写入任何变更`)
  }
  if (!outlineReadyForSlices(current)) {
    fail('这个模块的大纲还没批准（也还没有按用户要求跳过批准），当前计划还没定，不能用 schedule 调整排期；'
      + '请先走 outline-ingest / outline-approve；没有写入任何变更')
  }
  // During a suspension the plan is frozen: changing any order or dependency while a Slice is stopping
  // or suspended could alter what that Slice resumes against. The trusted suspension seam owns the
  // authoritative check (the tool entry runs it too); this local call keeps direct callers honest.
  const suspensionRefusal = suspensionProblemOf(current, { action: 'schedule', sliceId: '', params })
  if (suspensionRefusal !== null) {
    fail(`${suspensionRefusal}；暂停期间不能调整排期（预览和确认都不改计划，但一律拒绝）；没有写入任何变更`)
  }

  const result = simulateSchedule({ current, changes: params.changes, moduleDir, context })
  const binding = previewBindingOf({ module: current, moduleDir, changes: result.canonicalChanges })
  if (isPreview) {
    return resultOf({
      module: current, moduleDir, revision: current.revision, previewId: binding.previewId, result, confirmed: false
    })
  }

  const providedPreviewId = textOf(params.previewId)
  if (providedPreviewId === '' || !PREVIEW_ID.test(providedPreviewId)) {
    fail('参数 previewId 格式不对：必须带 preview:true 预览返回的那个 previewId；没有写入任何变更')
  }
  if (providedPreviewId !== binding.previewId) {
    fail('previewId 和当前的 changes / 模块版本对不上：预览可能已经过期（另一会话改过这个模块），'
      + '或者 changes 和预览时不一样；整批拒绝，没有写入任何变更；请重新 preview:true 预览再确认')
  }

  const approval = context?.scheduleApproval
  if (!isPlainObject(approval) || typeof approval.ask !== 'function') {
    fail('当前工具实例没有接入受信宿主排期审批（context.scheduleApproval.ask），不能确认排期；'
      + '只能先看预览，等受信接线提供审批入口再确认；没有写入任何变更')
  }
  // A controlled module (one that runs the team delivery protocol) can only be published when the
  // trusted seam also offers the synchronous final check below; an ordinary legacy plan needs only
  // the approval question. A missing final check on a controlled module refuses before asking anyone.
  if (moduleHasDeliveryV2(current) && typeof approval.finalCheck !== 'function') {
    fail('这个模块有受控交付的 Slice，但当前受信排期审批没有提供同步末核 finalCheck，不能确认发布；'
      + '没有发起审批，也没有写入任何变更')
  }
  const exec = isPlainObject(context?.exec) ? context.exec : {}
  const agent = exec.agent ?? context?.agent
  const signal = exec.signal ?? context?.signal
  const callId = textOf(exec.callId) || textOf(context?.callId)
  if (callId === '') {
    fail('这次调用没有宿主提供的 callId，不能发起真实排期审批；没有写入任何变更，请通过受信工具入口重新调用')
  }
  if (signal?.aborted === true) {
    fail('这次调用在发起排期审批前已经中断；没有写入任何变更')
  }

  const detailLines = scheduleDetailLines({
    module: current, moduleDir, revision: current.revision, previewId: binding.previewId, result
  })
  detailLines.push('', '只有明确选择同意才会发布这份预览；弃答、拒绝、中断、自述、换内容或期间模块版本变化都不写入，也不复用。')
  const question = {
    id: callId,
    header: '排期确认',
    question: '是否确认按这份预览调整当前计划的排期（只调整未开工的待做片；不换片号、不改已完成记录、不开工、不授写权）？',
    detail: detailLines.join('\n'),
    options: [
      {
        label: APPROVE_LABEL,
        description: '只发布预览里的新增片、顺序和依赖调整；计划代次不变，原片号、验收与已完成记录不变，不开工也不授写权'
      },
      {
        label: REJECT_LABEL,
        description: '不写任何变更，当前计划和排期保持原样'
      }
    ],
    intent: { kind: 'approval', approve: APPROVE_LABEL, reject: REJECT_LABEL }
  }
  let answer
  try {
    answer = await approval.ask({ agent, signal, callId, questions: [question] })
  } catch (error) {
    fail(`${scheduleAskFailureOf(error)}；排期没有写入任何变更`)
  }
  if (signal?.aborted === true) {
    fail('排期审批过程中这次调用被中断（signal 已中止）；这次答复作废，没有写入任何变更')
  }
  const verdict = scheduleAnswerVerdictOf(question, answer)
  if (!verdict.approved) {
    fail(`${verdict.problem}；排期没有写入任何变更`)
  }

  // The answer only publishes the exact plan that was previewed and asked about: re-read the module
  // after the person answered and refuse if anything moved meanwhile.
  let afterAnswer
  try {
    afterAnswer = await readModule(moduleDir)
  } catch (error) {
    fail(`排期审批后读不到模块状态（${String(error?.message ?? error)}）；这次答复作废，没有写入任何变更`)
  }
  if (afterAnswer.revision !== current.revision) {
    fail(`排期审批期间模块被别的会话改过（版本 ${current.revision} → ${afterAnswer.revision}）：`
      + '这次答复作废，整批拒绝，没有写入任何变更；请重新 preview:true 预览再确认')
  }
  let answerBinding
  try {
    answerBinding = previewBindingOf({ module: afterAnswer, moduleDir, changes: result.canonicalChanges })
  } catch (error) {
    fail(`排期审批后模块计划读不出来（${String(error?.message ?? error)}）；没有写入任何变更`)
  }
  if (answerBinding.previewId !== binding.previewId) {
    fail('排期审批期间模块计划内容变了（版本号相同但内容对不上预览）：这次答复作废，整批拒绝，没有写入任何变更；请重新预览')
  }
  const suspensionAfterAnswer = suspensionProblemOf(afterAnswer, { action: 'schedule', sliceId: '', params })
  if (suspensionAfterAnswer !== null) {
    fail(`排期审批期间模块进入了暂停状态：${suspensionAfterAnswer}；这次答复作废，没有写入任何变更`)
  }

  let updated
  try {
    updated = await updateModule(moduleDir, afterAnswer.revision, (draft) => {
      // Inside the lock the document that is about to be replaced must still be exactly the previewed
      // plan; a changed version or payload refuses the whole write.
      if (draft.revision !== current.revision) {
        fail(`确认发布时模块版本变了（预览时 ${current.revision} → 现在 ${draft.revision}）：整批拒绝，没有写入`)
      }
      const insideBinding = previewBindingOf({ module: draft, moduleDir, changes: result.canonicalChanges })
      if (insideBinding.previewId !== binding.previewId) {
        fail('确认发布时模块计划内容已经和预览对不上：整批拒绝，没有写入；请重新预览')
      }
      const paused = suspensionProblemOf(draft, { action: 'schedule', sliceId: '', params })
      if (paused !== null) fail(`确认发布时模块处于暂停状态：${paused}；整批拒绝，没有写入`)
      draft.slices = result.afterSlices
      return { beforeIds: result.beforeIds, afterIds: result.afterIds }
    }, {
      // The synchronous last check runs in the same tick as the rename that publishes the state. An
      // interrupted call, a changed plan, a changed version or a pause that appeared meanwhile refuses
      // whole; the prepared temporary file is discarded and nothing is replaced.
      select: (selection = {}) => {
        if (signal?.aborted === true) {
          fail('发布排期前这次调用已经中断（signal 已中止）：整批拒绝，没有写入任何变更')
        }
        const original = selection?.original
        if (!isPlainObject(original)) {
          fail('发布排期前读不到锁定中的模块原件：整批拒绝，没有写入任何变更')
        }
        if (original.revision !== current.revision) {
          fail(`确认发布时模块版本变了（预览时 ${current.revision} → 现在 ${original.revision}）：整批拒绝，没有写入`)
        }
        const selectorBinding = previewBindingOf({ module: original, moduleDir, changes: result.canonicalChanges })
        if (selectorBinding.previewId !== binding.previewId) {
          fail('确认发布时模块计划内容已经和预览对不上：整批拒绝，没有写入；请重新预览')
        }
        const paused = suspensionProblemOf(original, { action: 'schedule', sliceId: '', params })
        if (paused !== null) fail(`确认发布时模块处于暂停状态：${paused}；整批拒绝，没有写入`)
        if (typeof approval.finalCheck === 'function') {
          const candidates = Array.isArray(selection?.candidates) ? selection.candidates : []
          const candidate = candidates.length > 0 ? candidates[0] : null
          if (!isPlainObject(candidate)) {
            fail('确认发布时拿不到即将发布的候选模块文档：整批拒绝，没有写入')
          }
          let checked
          try {
            checked = approval.finalCheck({ moduleDir, sliceId: '', module: candidate, signal })
          } catch (error) {
            fail(`确认发布时受信末核异常（${String(error?.message ?? error)}）：整批拒绝，没有写入`)
          }
          if (checked !== null && typeof checked === 'object' && typeof checked.then === 'function') {
            fail('确认发布时受信末核没有同步返回结果：整批拒绝，没有写入')
          }
          if (!isPlainObject(checked) || checked.ok !== true) {
            fail(`确认发布时受信末核没有通过（${String(checked?.problem ?? '宿主未给出原因')}）：整批拒绝，没有写入`)
          }
        }
        return 0
      }
    })
  } catch (error) {
    const message = String(error?.message ?? error)
    if (/发布排期前这次调用已经中断/.test(message)) throw error
    if (/别的会话刚改过这个模块|确认发布时/.test(message)) {
      fail(`这次排期没有发布（发布前复核未通过）：${message.replace(/^slice_module：/, '')}；`
        + '整批拒绝，没有覆盖任何内容；请重新 preview:true 预览后再确认')
    }
    throw error
  }
  return resultOf({
    module: updated.module,
    moduleDir,
    revision: updated.module.revision,
    previewId: binding.previewId,
    result,
    confirmed: true,
    docWarning: updated.docWarning
  })
}

/** Whether any Slice of the module runs the controlled team delivery protocol (`deliveryV2`). */
function moduleHasDeliveryV2(module) {
  for (const slice of Array.isArray(module?.slices) ? module.slices : []) {
    if (slice?.deliveryV2 !== undefined && slice?.deliveryV2 !== null) return true
  }
  return false
}
