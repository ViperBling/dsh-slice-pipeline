import { execFile } from 'node:child_process'
import { readFile, stat } from 'node:fs/promises'
import { basename, isAbsolute, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import { DEFAULT_SNAPSHOT_WARN_MB } from '../config.js'
import { ensureBoard, retryPendingBoardTask } from './board.js'
import { budgetText, resolveStop, usageKey } from './budget.js'
import { isInside, toSlash } from './fs-utils.js'
import { isUnicodeServer, p4Info, p4Settings } from './p4.js'
import { dirSize } from './snapshot-git.js'
import { DECISION_ID, SLICE_ID, SUB_SLICE_ID, nextDecisionId } from './ids.js'
import {
  defaultResultPathOf, designTaskBookPathOf, fixTaskBookPathOf, implTaskBookPathOf,
  latestReviewRound, reviewTaskBookPathOf
} from './slice-actions.js'
import { BLOCKED_KIND_TEXT, OUTLINE_STATUS_TEXT, SLICE_STATUS_TEXT } from './module-doc.js'
import { createModule, readModule, updateModule } from './store.js'

const execFileAsync = promisify(execFile)

const PREFIX = 'slice_module：'
const WORKSPACE_NAME = /^[a-z][a-z0-9-]{0,31}$/
const SLICE_SIZES = ['small', 'medium', 'large']
const MAX_TIMEOUT_MINUTES = 1440
const DEFAULT_TIMEOUT_MINUTES = 30
const DELIVERED_STATUSES = ['delivered', 'accepted']

/** Throw a user-facing error; every message starts with the tool name. */
function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

/** Append the generated-page warning to a user-facing summary. */
export function withDocWarning(text, docWarning) {
  return docWarning === null || docWarning === undefined ? text : `${text} 提醒：${docWarning}。`
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** Clock value from the action context; tests pass a fixed one. */
function currentTime(context) {
  const provided = context?.now
  const value = typeof provided === 'function' ? provided() : provided
  if (value === undefined || value === null) return new Date().toISOString()
  if (value instanceof Date) return value.toISOString()
  return String(value)
}

function requireText(params, key, label = key) {
  const value = params?.[key]
  if (typeof value !== 'string' || value.trim() === '') fail(`参数 ${label} 不能为空`)
  return value
}

function requireStringList(value, label) {
  if (!Array.isArray(value)) fail(`参数 ${label} 必须是字符串数组`)
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') fail(`参数 ${label} 里每一项都必须是非空字符串`)
  }
  return value
}

function requireModuleDir(params) {
  const moduleDir = params?.moduleDir
  if (typeof moduleDir !== 'string' || moduleDir.trim() === '') fail('参数 moduleDir 不能为空')
  if (!isAbsolute(moduleDir)) fail('参数 moduleDir 必须是绝对路径，例如 C:/Users/songtao/Documents/AIOut/modules/模块名')
  return moduleDir
}

/** Normalize one build / test command entry, defaulting the timeout. */
function normalizeCommand(entry, index, label, where = 'workspaces[0]') {
  const at = `${where}.${label}[${index}]`
  if (!isPlainObject(entry)) fail(`${at} 必须是对象`)
  if (typeof entry.name !== 'string' || entry.name.trim() === '') fail(`${at} 缺少 name`)
  if (entry.external === true) {
    // The plugin never runs external items: the Lead or the user compiles and registers evidence.
    if (entry.command !== undefined && entry.command !== null) {
      fail(`${at} 标了 external: true，就不要再给 command`)
    }
    return { name: entry.name, external: true, command: null, cwd: null, timeoutMinutes: null }
  }
  if (entry.external !== undefined && entry.external !== false) fail(`${at}.external 必须是布尔值`)
  if (typeof entry.command !== 'string' || entry.command.trim() === '') fail(`${at} 缺少 command`)
  const timeout = entry.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MINUTES) {
    fail(`${at}.timeoutMinutes 必须是 1 到 ${MAX_TIMEOUT_MINUTES} 的整数`)
  }
  const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() !== '' ? toSlash(entry.cwd) : null
  return { name: entry.name, command: entry.command, cwd, timeoutMinutes: timeout }
}

function normalizeCommands(value, label, where = 'workspaces[0]') {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) fail(`${where}.${label} 必须是数组`)
  return value.map((entry, index) => normalizeCommand(entry, index, label, where))
}

/**
 * P4 settings of one workspace entry at `init` time, when `module.json` does not exist yet. Only the
 * fields the user passed are used; everything else comes from the environment.
 * @param p4 - the optional `p4` object of the workspace parameter
 * @param where - position in the parameter list, for error messages
 * @returns the stored `p4` object of a P4 workspace
 */
function normalizeP4Fields(p4, where) {
  if (p4 === undefined || p4 === null) return { client: null, port: null, user: null }
  if (!isPlainObject(p4)) fail(`${where}.p4 必须是对象`)
  const text = (value, key) => {
    if (value === undefined || value === null) return null
    if (typeof value !== 'string' || value.trim() === '') fail(`${where}.p4.${key} 必须是非空字符串`)
    return value.trim()
  }
  return { client: text(p4.client, 'client'), port: text(p4.port, 'port'), user: text(p4.user, 'user') }
}

/** Optional PCH header names a workspace may name; every name is a plain file name. */
function normalizePchHeaders(value, where) {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value) || value.length === 0) fail(`${where}.pchHeaders 必须是非空字符串数组`)
  const headers = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') fail(`${where}.pchHeaders 里每一项都必须是非空字符串`)
    if (!headers.includes(item)) headers.push(item)
  }
  return headers
}

/**
 * Whether `root` sits inside any git work tree. A missing `git` executable is reported as an error
 * (the snapshot store still needs git); a failing `git` call is just `false`.
 * @param root - workspace root directory
 * @returns true when the directory is inside a git work tree
 */
async function isInsideGitWorkTree(root) {
  let stdout
  try {
    const result = await execFileAsync('git', ['-C', root, 'rev-parse', '--is-inside-work-tree'], {
      encoding: 'utf8',
      windowsHide: true
    })
    stdout = result.stdout
  } catch (error) {
    if (error?.code === 'ENOENT') fail('找不到 git 命令，请先安装 git 并放进 PATH')
    return false
  }
  return String(stdout ?? '').trim() === 'true'
}

/**
 * Validate one P4 workspace entry: it must be a real directory outside any git repository, reachable
 * through a unicode P4 server, with a client that covers the root.
 * @param workspace - the workspace entry from the parameters
 * @param options - `{ context, where }`
 * @returns the stored workspace record
 */
async function normalizeP4Workspace(workspace, { context, where, root }) {
  const probe = typeof context?.insideGit === 'function' ? context.insideGit : isInsideGitWorkTree
  if (await probe(root) === true) {
    fail(`${where}.root 在一个 git 仓库里面：P4 工作区不能放在 git 仓库里，这一版不支持`)
  }
  const fields = normalizeP4Fields(workspace.p4, where)
  let info
  try {
    info = await p4Info(p4Settings({ root, p4: fields }, context?.p4))
  } catch (error) {
    const message = String(error?.message ?? error)
    if (message.includes('找不到 p4 命令')) fail(message)
    fail(`p4 info 失败：${message}`)
  }
  const clientName = String(info?.clientName ?? '').trim()
  const clientRoot = String(info?.clientRoot ?? '').trim()
  if (clientName === '' || clientName === '*unknown*') {
    fail('没有设置 P4 工作区（client）：请设置 P4CLIENT，或在 workspaces 里写 p4.client')
  }
  if (fields.client !== null && fields.client.toLowerCase() !== clientName.toLowerCase()) {
    fail(`${where}.p4.client 是 ${fields.client}，和 p4 info 返回的 client ${clientName} 不一样`)
  }
  if (!isUnicodeServer(info)) {
    fail('这个 P4 服务器不是 unicode 模式（p4 info 的 unicode 不是 enabled），这一版只支持 unicode 模式的服务器')
  }
  if (clientRoot === '' || !isInside(root, clientRoot)) {
    fail(`${where}.root 不在 P4 工作区 ${clientName} 的根目录 ${clientRoot} 里`)
  }
  return {
    name: workspace.name,
    vcs: 'p4',
    root,
    p4: { client: clientName, clientRoot, charset: 'utf8', port: fields.port, user: fields.user }
  }
}

/**
 * Validate the workspace list and return the normalized records: one to four workspaces, unique
 * names, no two roots inside each other, and no root overlapping the module directory.
 * @param value - the `workspaces` parameter
 * @param context - action context (`git`, `insideGit` and `p4` probes for tests)
 * @param moduleDir - absolute module directory
 * @returns an array of workspace records
 */
async function normalizeWorkspaces(value, context, moduleDir) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) {
    fail('参数 workspaces 必须是 1 到 4 个')
  }
  const checkGit = typeof context?.git === 'function' ? context.git : isGitTopLevel
  const moduleResolved = resolve(moduleDir)
  // One git workspace is the shape the module had before P4 and several workspaces existed, so its
  // failures keep the old wording and the old order: vcs, name, root, git top level, the module
  // directory, then the build and test commands. Only the multi-workspace / P4 paths add their own
  // index and checks on top.
  const singleGit = value.length === 1
  const list = []
  const names = new Set()
  for (let index = 0; index < value.length; index += 1) {
    const workspace = value[index]
    const where = `workspaces[${index}]`
    if (!isPlainObject(workspace)) fail('参数 workspaces 里的每一项必须是对象')
    if (workspace.vcs !== 'git' && workspace.vcs !== 'p4') fail(`${where}.vcs 只支持 git 或 p4`)
    if (typeof workspace.name !== 'string' || !WORKSPACE_NAME.test(workspace.name)) {
      fail(`${where}.name 必须是小写字母开头的 1 到 32 位小写字母、数字或连字符`)
    }
    if (names.has(workspace.name)) fail(`${where}.name 和前面的工作区重名：${workspace.name}`)
    names.add(workspace.name)
    if (typeof workspace.root !== 'string' || workspace.root.trim() === '') fail(`${where}.root 不能为空`)
    if (!isAbsolute(workspace.root)) fail(`${where}.root 必须是绝对路径，例如 C:/Users/songtao/Documents/AIOut/repo`)
    const root = toSlash(resolve(workspace.root))
    const info = await stat(root).catch(() => null)
    if (info === null || !info.isDirectory()) fail(`${where}.root 不存在或不是目录：${root}`)
    for (const other of list) {
      if (isInside(root, other.root) || isInside(other.root, root)) {
        fail(`${where}.root 和 ${other.name} 的工作区根目录互相包含，两个工作区必须是分开的目录`)
      }
    }
    // The git top-level check comes before the remaining checks, so a directory that is not a
    // repository top level reports that first, whatever else is wrong with the same entry.
    if (workspace.vcs === 'git' && await checkGit(root) !== true) {
      fail(singleGit
        ? `${where}.root 不是 git 仓库的顶层目录：${root}；这一版要求工作区根目录就是仓库顶层`
        : `${where}.root 不是 git 仓库的顶层目录：${root}；这个工作区的根目录必须就是仓库顶层`)
    }
    if (isInside(moduleResolved, root) || isInside(root, moduleResolved)) {
      fail('模块目录不能和工作区放在一起（不能互相包含），请把模块目录放到工作区外面')
    }
    const build = normalizeCommands(workspace.build, 'build', where)
    const tests = normalizeCommands(workspace.tests, 'tests', where)
    const pchHeaders = normalizePchHeaders(workspace.pchHeaders, where)
    let record
    if (workspace.vcs === 'p4') {
      record = await normalizeP4Workspace(workspace, { context, where, root })
    } else {
      record = { name: workspace.name, vcs: 'git', root }
    }
    if (pchHeaders !== null) record.pchHeaders = pchHeaders
    record.build = build
    record.tests = tests
    list.push(record)
  }
  return list
}

/**
 * Whether `root` is the top level of a git repository.
 * A missing `git` executable is reported as an error; a failing `git` call
 * (not a repository) is just `false`.
 * @param root - workspace root directory
 * @returns true when `git rev-parse --show-toplevel` matches `root`
 */
async function isGitTopLevel(root) {
  let stdout
  try {
    const result = await execFileAsync('git', ['-C', root, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      windowsHide: true
    })
    stdout = result.stdout
  } catch (error) {
    if (error?.code === 'ENOENT') fail('找不到 git 命令，请先安装 git 并放进 PATH')
    return false
  }
  const top = toSlash(stdout.trim())
  const expected = toSlash(resolve(root))
  if (process.platform === 'win32') return top.toLowerCase() === expected.toLowerCase()
  return top === expected
}

/** The newest review record of the part the Slice is on, or null. */
function currentReviewOf(slice, partId, round) {
  const reviews = Array.isArray(slice?.reviews) ? slice.reviews : []
  for (let index = reviews.length - 1; index >= 0; index -= 1) {
    const review = reviews[index]
    if (review?.part !== partId || review?.round !== round) continue
    return review
  }
  return null
}

/**
 * Task book paths of one Slice, so a rebuilt task points at the right file. A step dispatched to an
 * external CLI points at that dispatch's own task book, because the older one can no longer deliver.
 */
function taskBookPathsOf(moduleDir, slice) {
  const sliceId = String(slice?.id ?? '')
  const partId = usageKey(slice)
  const round = latestReviewRound(slice)
  const design = isPlainObject(slice?.designDispatch) && typeof slice.designDispatch.taskBookPath === 'string'
    ? slice.designDispatch.taskBookPath
    : designTaskBookPathOf(moduleDir, sliceId)
  const reviewDispatch = currentReviewOf(slice, partId, round)?.dispatch
  const review = isPlainObject(reviewDispatch) && typeof reviewDispatch.taskBookPath === 'string'
    ? reviewDispatch.taskBookPath
    : reviewTaskBookPathOf(moduleDir, sliceId, partId, round)
  return {
    design,
    impl: implTaskBookPathOf(moduleDir, sliceId),
    review,
    fix: fixTaskBookPathOf(moduleDir, sliceId, partId, round)
  }
}

/** The task slots whose current task book came from an external dispatch. */
function externalSlotsOf(slice) {
  const slots = []
  if (isPlainObject(slice?.designDispatch)) slots.push('design')
  const partId = usageKey(slice)
  if (isPlainObject(currentReviewOf(slice, partId, latestReviewRound(slice))?.dispatch)) slots.push('review')
  return slots
}

/** Whether every dependency of `slice` is already delivered. */
function dependenciesDelivered(slice, byId) {
  const ids = Array.isArray(slice?.dependsOn) ? slice.dependsOn : []
  return ids.every((id) => DELIVERED_STATUSES.includes(byId.get(id)?.status))
}

/** Statuses that are still being worked on; their part budget is worth showing. */
const ACTIVE_STATUSES = [
  'checking','designing', 'implementing', 'fixing', 'reviewing', 'checked', 'reviewed']

/** Which blocked reason needs which action to continue. */
const BLOCKED_NEXT = {
  split: '重新 slice-start，让 Designer 改写设计稿',
  scope: 'scope-add 把要改的路径补进范围',
  contract: 'decide 记下用户的决定',
  'fix-limit': 'resolve 处理剩下的问题，或者加修复轮次',
  dispute: 'resolve 给每个争议问题一个结局',
  budget: 'resolve 加派发次数，或者把剩下的问题转待办',
  'review-contract': '让用户 decide 记下新契约，然后 resolve 开修复轮',
  'dependency-reverted': '和用户商量重新安排这一段，商量好后用 resolve 解除停下'
}

/** How one dependency stands, said the same way everywhere a dependency is listed. */
function dependencyText(entry) {
  if (entry?.status === 'reverted') return '已退回'
  return DELIVERED_STATUSES.includes(entry?.status) ? '已交付' : '还没交付'
}

/** Whether another slice already started on top of this one. */
function downstreamStarted(slice, slices) {
  const id = String(slice?.id ?? '')
  return (Array.isArray(slices) ? slices : []).some((item) => (
    item?.id !== id
    && Array.isArray(item?.dependsOn) && item.dependsOn.includes(id)
    && item.status !== 'planned'
  ))
}

/** The next step of one slice, as one sentence, without a trailing period. */
function nextStepOf(slice, byId, slices) {
  const status = slice?.status
  const missing = (Array.isArray(slice?.dependsOn) ? slice.dependsOn : [])
    .filter((id) => !DELIVERED_STATUSES.includes(byId.get(id)?.status))
  if (status === 'planned') {
    const reverted = missing.filter((id) => byId.get(id)?.status === 'reverted')
    if (reverted.length > 0) {
      return `依赖的 ${reverted.join('、')} 已经退回，和用户商量重新安排这一段的做法`
    }
    return missing.length > 0 ? `等 ${missing.join('、')} 交付` : '可以开工，调用 slice-start 开始设计'
  }
  if (status === 'designing') return '等 Designer 交设计稿，然后调用 design-ingest'
  if (status === 'designed') {
    return slice?.designStale === true
      ? '设计稿过期了，重新 slice-start 让 Designer 更新'
      : '和用户逐条确认设计稿后调用 design-confirm'
  }
  if (status === 'implementing' || status === 'fixing') return '等 Tasker 交回文件，然后调用 check'
  if (status === 'checking') return '等检查跑完的通知；如果 DSH 重启过，检查其实已经断了，直接重新 check'
  if (status === 'checked') return '调用 review-render 安排这一轮审查'
  if (status === 'reviewing') return '等 Reviewer 交结果，然后调用 review-ingest'
  if (status === 'reviewed') return '调用 report 生成阶段报告'
  if (status === 'delivered') {
    return downstreamStarted(slice, slices)
      ? '让用户看报告；验收后调用 accept。下游已经开工，要改得作为新的 Slice 商量'
      : '让用户看报告；验收后调用 accept。要改的话，先改完重新 check 再开工下游'
  }
  if (status === 'accepted') return '用户提交后调用 submitted 记下来'
  if (status === 'submitted') return '这一段已经提交'
  if (status === 'reverted') return '这一段已经退回，不能重新开工；要重做请和用户商量重新安排'
  if (status === 'blocked') {
    const kind = slice?.blockedReason?.kind
    return BLOCKED_NEXT[kind] ?? 'resolve，或者 decide 记下用户的决定'
  }
  return '看上面的状态'
}

/**
 * The detail of a Slice whose check is running, or null. A check that runs in the foreground waits
 * inside the tool call; only a background one has a task number. A Slice left in `checking` after a
 * restart still shows this, which is why the next step says to check again.
 */
function checkingText(slice) {
  const pending = slice?.pendingCheck
  if (slice?.status !== 'checking' || !isPlainObject(pending)) return null
  if (pending.background !== true) return '检查中（前台，这次调用里等着命令跑完）'
  const job = typeof pending.jobId === 'string' && pending.jobId !== ''
    ? `后台任务 ${pending.jobId}，${String(pending.startedAt ?? '')} 开始`
    : '后台任务编号没有记下来'
  return `检查中（${job}）`
}

/** One status line for a slice, with the budget of the current part and its next step. */
function sliceStatusLine(slice, byId, config, slices) {
  const ids = Array.isArray(slice?.dependsOn) ? slice.dependsOn : []
  const depsText = ids.length === 0
    ? '无'
    : ids.map((id) => `${id}（${dependencyText(byId.get(id))}）`).join('、')
  const parts = [
    `- ${slice?.id ?? '?'} ${slice?.title ?? ''}：${checkingText(slice) ?? SLICE_STATUS_TEXT[slice?.status] ?? slice?.status ?? '未知状态'}`,
    `依赖：${depsText}`
  ]
  const missing = ids.filter((id) => !DELIVERED_STATUSES.includes(byId.get(id)?.status))
  const missingReverted = missing.filter((id) => byId.get(id)?.status === 'reverted')
  if (slice?.status === 'blocked') {
    const kind = BLOCKED_KIND_TEXT[slice?.blockedReason?.kind] ?? '需要你决定'
    const detail = slice?.blockedReason?.detail
    parts.push(`原因：${kind}${detail ? `：${detail}` : ''}`)
  } else if (missingReverted.length > 0) {
    // A dependency that was taken back is not "not delivered yet": waiting would never end.
    parts.push(`依赖的 ${missingReverted.join('、')} 已经退回，和用户商量重新安排`)
  } else if (missing.length > 0) {
    parts.push(`等 ${missing.join('、')} 交付`)
  } else if (slice?.status === 'planned') {
    parts.push('可以开工')
  }
  if (ACTIVE_STATUSES.includes(slice?.status)) parts.push(budgetText(slice, config))
  const partId = usageKey(slice)
  if (Array.isArray(slice?.parts) && slice.parts.length > 1 && partId !== slice?.id) {
    const position = (slice.parts.findIndex((part) => part?.id === partId) ?? 0) + 1
    parts.push(`当前段：${partId}（第 ${position}/${slice.parts.length} 段）`)
  }
  parts.push(`下一步：${nextStepOf(slice, byId, slices)}`)
  return parts.join('；')
}

/** The overall next step: the first slice in outline order that is active or blocked, else one that can start. */
function suggestNext(module, slices, byId) {
  const outlineStatus = module?.outline?.status
  if (outlineStatus !== 'approved') {
    if (outlineStatus === 'draft') return '和用户确认大纲后调用 outline-approve 批准。'
    return '让 Designer 写阶段大纲，然后调用 outline-ingest 导入。'
  }
  const active = slices.find((slice) => ACTIVE_STATUSES.includes(slice?.status) || slice?.status === 'blocked')
  if (active !== undefined) {
    return `先处理 ${active.id}：${nextStepOf(active, byId, slices)}。`
  }
  const ready = slices.find((slice) => slice?.status === 'planned' && dependenciesDelivered(slice, byId))
  if (ready !== undefined) return `${ready.id} 可以开工，调用 slice-start 开始。`
  if (slices.length > 0 && slices.every((slice) => ['accepted', 'submitted'].includes(slice?.status))) {
    return '所有 Slice 都验收或提交了，这个模块可以结束。'
  }
  const reverted = slices.filter((slice) => slice?.status === 'reverted')
  if (reverted.length > 0) {
    return `这些 Slice 已经退回：${reverted.map((slice) => slice.id).join('、')}。和用户商量重新安排后，再决定要不要重做。`
  }
  return '暂时没有可以开工的 Slice，看看前面的 Slice 是不是还差验收或提交。'
}

/** One line per P4 workspace: the changelist the module keeps its work in, or "not created yet". */
function moduleClLines(module) {
  const workspaces = isPlainObject(module?.workspaces) ? module.workspaces : {}
  const cls = isPlainObject(module?.cls) ? module.cls : {}
  return Object.values(workspaces)
    .filter((workspace) => isPlainObject(workspace) && workspace.vcs === 'p4')
    .map((workspace) => {
      const number = cls?.[workspace.name]?.number
      return Number.isInteger(number)
        ? `模块 CL（${workspace.name}）：${number}`
        : `模块 CL（${workspace.name}）：还没建`
    })
}

/** Render the module summary returned by the status action. */
function renderStatus(module, config, extra = {}) {
  const decisions = Array.isArray(module?.contract?.decisions) ? module.contract.decisions : []
  const asOf = typeof module?.contract?.asOf === 'string' && module.contract.asOf !== ''
    ? `截至 ${module.contract.asOf}（共 ${decisions.length} 条决定）`
    : '还没有决定'
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const byId = new Map(slices.map((slice) => [slice?.id, slice]))
  const lines = [
    `模块：${module?.title ?? module?.module ?? '未命名模块'}（${module?.module ?? ''}），版本 ${module?.revision ?? '?'}`,
    `契约版本：${asOf}`,
    `大纲：${OUTLINE_STATUS_TEXT[module?.outline?.status] ?? '未导入'}`,
    ...moduleClLines(module)
  ]
  if (slices.length === 0) {
    lines.push('', '还没有导入 Slice。')
  } else {
    lines.push('', ...slices.map((slice) => sliceStatusLine(slice, byId, config, slices)))
  }
  if (extra.snapshotWarning !== null && extra.snapshotWarning !== undefined) {
    lines.push('', extra.snapshotWarning)
  }
  lines.push('', `建议下一步：${suggestNext(module, slices, byId)}`)
  return lines.join('\n')
}

/**
 * Action `init`: create the module directory with `module.json` and `module.md`.
 * @param params - tool parameters (`moduleDir`, `title`, `goal`, `workspaces`, ...)
 * @param context - action context (`now`, optional `git` / `insideGit` / `p4` probes)
 * @returns the action result with a Chinese summary
 */
export async function init(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const title = requireText(params, 'title')
  const goal = requireText(params, 'goal')
  const nonGoals = params.nonGoals === undefined ? [] : [...requireStringList(params.nonGoals, 'nonGoals')]
  const acceptance = params.acceptance === undefined ? [] : [...requireStringList(params.acceptance, 'acceptance')]
  const workspaces = await normalizeWorkspaces(params.workspaces, context, moduleDir)
  const at = currentTime(context)
  const moduleName = basename(resolve(moduleDir))
  const created = await createModule(moduleDir, {
    schemaVersion: 1,
    module: moduleName,
    title,
    createdAt: at,
    updatedAt: at,
    contract: { goal, nonGoals, acceptance, asOf: null, decisions: [] },
    workspaces: Object.fromEntries(workspaces.map((workspace) => [workspace.name, workspace])),
    outline: { status: 'none', approvedAt: null, approvalQuote: null },
    slices: [],
    backlog: []
  })
  const workspaceText = workspaces.map((workspace) => `${workspace.name}（${workspace.vcs}）`).join('、')
  return {
    ok: true,
    action: 'init',
    moduleDir,
    revision: created.module.revision,
    text: withDocWarning(`已建好模块「${title}」（目录：${moduleDir}；工作区：${workspaceText}）。下一步：让 Designer 写阶段大纲，然后调用 outline-ingest 导入。`, created.docWarning)
  }
}

/**
 * Task slots `status` rebuilds for one Slice: only steps that are being worked on right now, or a
 * stop whose next step is a dispatch. Everything else waits for its action instead of getting tasks
 * built ahead of time.
 * @param slice - one Slice record
 * @returns the slots to rebuild, or null to leave the board alone
 */
function statusTaskSlots(slice) {
  const status = slice?.status
  if (status === 'designing') return ['design', 'impl']
  if (status === 'implementing') return ['impl']
  if (status === 'fixing') return ['fix']
  if (status === 'reviewing') return ['review']
  if (status === 'blocked' && slice?.blockedReason?.kind === 'split') return ['design', 'impl']
  return null
}

/**
 * Action `status`: summary of the module and the next step. Rebuilding the tasks of the steps that
 * are in progress makes it write the module document, so the write is conflict tolerant: boards that
 * another action changed meanwhile are left alone.
 * @param params - tool parameters (`moduleDir`)
 * @param context - action context (`config`, `exec.agent`, `teams`)
 * @returns the action result with a Chinese summary
 */
export async function status(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const module = await readModule(moduleDir)
  const config = context?.config ?? {}
  const slices = Array.isArray(module.slices) ? module.slices : []
  const boardNotes = []
  const boards = new Map()
  const boardsBefore = new Map()
  // Rebuilding the tasks that are still needed is best effort: a missing board or a disabled team
  // mode only becomes a note in the summary, never an error.
  const agent = context?.exec?.agent
  const teams = context?.teams
  let teamEnabled = false
  let teamChecked = false
  if (agent !== undefined && agent !== null && teams !== null && typeof teams === 'object'
    && typeof teams.isEnabled === 'function') {
    try {
      teamEnabled = (await teams.isEnabled(agent)) === true
      teamChecked = true
    } catch (error) {
      boardNotes.push(`任务板这次没接上（${String(error?.message ?? error)}）；任务还能继续，修好后重新调用会再补任务。`)
    }
  }
  if (teamChecked && teamEnabled) {
    for (const slice of slices) {
      const wanted = statusTaskSlots(slice)
      if (wanted === null) continue
      try {
        const result = await ensureBoard({
          teams,
          agent,
          slice,
          taskBookPaths: taskBookPathsOf(moduleDir, slice),
          slots: wanted,
          externalSlots: externalSlotsOf(slice)
        })
        if (isPlainObject(result?.board)) {
          boards.set(slice.id, result.board)
          boardsBefore.set(slice.id, isPlainObject(slice.board) ? slice.board : null)
        }
        if (result?.warning !== null && result?.warning !== undefined) boardNotes.push(`${slice.id}：${result.warning}`)
      } catch (error) {
        boardNotes.push(`${slice.id}：任务板这次没接上（${String(error?.message ?? error)}）`)
      }
    }
  } else if (teamChecked) {
    boardNotes.push('团队模式还没开：下一次派发时会自动打开。')
  }
  // A result that was taken back but whose team task could not be completed is finished here: only the
  // completion is retried, never the result itself, and only for the session that took it back.
  const retriedPending = []
  if (teamChecked && teamEnabled) {
    for (const slice of slices) {
      const pending = isPlainObject(slice.pendingBoardTask) ? slice.pendingBoardTask : null
      if (pending === null) continue
      try {
        const retried = await retryPendingBoardTask({ teams, agent, pending })
        if (!retried.handled) continue
        if (!retried.ok) {
          boardNotes.push(`${slice.id}：${String(retried.warning ?? '')}；结果已经收过件，补办会再试，不要重新收件。`)
          continue
        }
        retriedPending.push(slice.id)
        boardNotes.push(`${slice.id}：之前没能完成的任务 ${String(pending.taskId ?? '')} 已经补办完成。`)
      } catch (error) {
        boardNotes.push(`${slice.id}：补办任务完成失败（${String(error?.message ?? error)}）`)
      }
    }
  }
  let snapshotWarning = null
  const snapshotsPath = join(moduleDir, '.snapshots')
  const bytes = await dirSize(snapshotsPath)
  const warnMB = Number.isInteger(config?.snapshotWarnMB) ? config.snapshotWarnMB : DEFAULT_SNAPSHOT_WARN_MB
  const sizeMB = Math.round((bytes / 1024 / 1024) * 10) / 10
  if (warnMB > 0 && bytes > warnMB * 1024 * 1024) {
    snapshotWarning = `快照目录已经有 ${sizeMB.toFixed(1)} MB，超过提醒值 ${warnMB} MB；可以用 submitted 清掉已经提交的 Slice 留下的快照。`
  }
  // The reminders are appended once, after the summary: `renderStatus` must not render them too, or
  // the ones produced before the board write-back would show up a second time.
  let text = renderStatus(module, config, { snapshotWarning })
  let revision = module.revision
  if (boards.size > 0) {
    try {
      // Building the tasks can take a while; write against a fresh revision and skip every Slice
      // whose board was changed by another action in the meantime.
      const latest = await readModule(moduleDir)
      const writable = new Map()
      for (const [sliceId, board] of boards) {
        const latestSlice = (Array.isArray(latest.slices) ? latest.slices : []).find((item) => item?.id === sliceId)
        const before = boardsBefore.get(sliceId) ?? null
        if (JSON.stringify(latestSlice?.board ?? null) !== JSON.stringify(before)) {
          boardNotes.push(`${sliceId}：任务板在这期间被别的动作改过，这次没有覆盖它。`)
          continue
        }
        writable.set(sliceId, board)
      }
      if (writable.size > 0) {
        const updated = await updateModule(moduleDir, latest.revision, (draft) => {
          for (const slice of draft.slices ?? []) {
            const board = writable.get(slice?.id)
            if (board !== undefined) slice.board = board
          }
          return null
        })
        revision = updated.module.revision
        text = withDocWarning(text, updated.docWarning)
      }
    } catch (error) {
      boardNotes.push(`任务重建的结果没写回（${String(error?.message ?? error)}）；下次调用 status 会再试。`)
    }
  }
  if (retriedPending.length > 0) {
    try {
      const latest = await readModule(moduleDir)
      const updated = await updateModule(moduleDir, latest.revision, (draft) => {
        for (const slice of draft.slices ?? []) {
          if (retriedPending.includes(slice?.id)) delete slice.pendingBoardTask
        }
        return null
      })
      revision = updated.module.revision
      text = withDocWarning(text, updated.docWarning)
    } catch (error) {
      boardNotes.push(`补办完成的结果没写回（${String(error?.message ?? error)}）；下次调用 status 会再试。`)
    }
  }
  if (boardNotes.length > 0) {
    text = [text, '', ...boardNotes].join('\n')
  }
  return { ok: true, action: 'status', revision, text }
}

/**
 * Read the optional `leakExceptions` of a decision: words the number-leak check must let through,
 * because they are normal code that happens to look like an internal number. An exception may not
 * be a bare number itself: that would switch off the check for the whole module.
 * @param value - parameter value, or undefined
 * @returns the exception strings
 */
function validateLeakExceptions(value) {
  if (value === undefined || value === null) return []
  if (!Array.isArray(value)) fail('参数 leakExceptions 必须是字符串数组')
  const exceptions = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') fail('参数 leakExceptions 里每一项都必须是非空字符串')
    if (/\s/.test(item)) fail(`例外不能包含空白：${item}`)
    if (item.length > 64) fail(`例外不能超过 64 个字符：${item}`)
    if (SLICE_ID.test(item) || SUB_SLICE_ID.test(item) || DECISION_ID.test(item)) {
      fail(`例外不能是编号本身，要写成包含它的完整写法（比如把整段格式名写进来）；现在是 ${item}`)
    }
    if (!exceptions.includes(item)) exceptions.push(item)
  }
  return exceptions
}

/**
 * Action `decide`: append a decision and move the contract version.
 * @param params - tool parameters (`moduleDir`, `text`, `reason`, `userQuote`, `affects`, `replaces`,
 *   optional `leakExceptions`)
 * @param context - action context
 * @returns the action result with the new decision id
 */
export async function decide(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const text = requireText(params, 'text')
  const reason = requireText(params, 'reason')
  const userQuote = requireText(params, 'userQuote')
  const affects = params.affects === undefined ? [] : [...requireStringList(params.affects, 'affects')]
  const replaces = params.replaces === undefined ? null : requireText(params, 'replaces')
  const leakExceptions = validateLeakExceptions(params.leakExceptions)
  const current = await readModule(moduleDir)
  const slices = Array.isArray(current.slices) ? current.slices : []
  const sliceIds = new Set(slices.map((slice) => slice?.id))
  for (const id of affects) {
    if (!sliceIds.has(id)) fail(`参数 affects 里的 ${id} 不在大纲里`)
  }
  const decisionIds = new Set((current.contract?.decisions ?? []).map((decision) => (
    typeof decision === 'string' ? decision : decision?.id
  )))
  if (replaces !== null && !decisionIds.has(replaces)) fail(`参数 replaces 里的 ${replaces} 不存在`)
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    if (!Array.isArray(draft.contract?.decisions)) {
      draft.contract = { ...(draft.contract ?? {}), decisions: [] }
    }
    const id = nextDecisionId(draft.contract.decisions)
    draft.contract.decisions.push({
      id, text, reason, userQuote, at: currentTime(context), affects, replaces, leakExceptions
    })
    draft.contract.asOf = id
    for (const slice of draft.slices ?? []) {
      if (!affects.includes(slice?.id)) continue
      if (slice.status === 'designing' || slice.status === 'designed') slice.designStale = true
      if (slice.status === 'blocked' && slice.blockedReason?.kind === 'contract') {
        const resolved = resolveStop(draft, slice.id, `记下决定 ${id}`, currentTime(context))
        slice.status = resolved?.fromStatus ?? slice.blockedReason?.fromStatus ?? 'implementing'
        slice.blockedReason = null
      }
    }
    return id
  })
  const id = updated.result
  const stale = (updated.module.slices ?? [])
    .filter((slice) => affects.includes(slice?.id) && slice?.designStale === true)
  const parts = [
    `已记下决定 ${id}：${text}。`,
    `契约版本现在是截至 ${id}。`
  ]
  if (stale.length > 0) {
    parts.push(`受影响的 ${stale.length} 个 Slice 需要重新出设计稿，等 Designer 更新后再 design-ingest。`)
  }
  parts.push('下一步：status 看看现在能做什么。')
  return {
    ok: true,
    action: 'decide',
    id,
    revision: updated.module.revision,
    text: withDocWarning(parts.join(''), updated.docWarning)
  }
}

/** Read and parse the outline JSON file. */
async function readOutline(outlinePath) {
  let text
  try {
    text = await readFile(outlinePath, 'utf8')
  } catch (error) {
    fail(`读不到大纲文件 ${outlinePath}（${error?.code ?? '未知错误'}）`)
  }
  let value
  try {
    value = JSON.parse(text)
  } catch {
    fail(`大纲文件不是合法 JSON：${outlinePath}`)
  }
  if (!isPlainObject(value)) fail(`大纲文件的内容必须是一个对象：${outlinePath}`)
  return value
}

/** Validate one incoming outline slice and expand it to the stored shape. */
function normalizeOutlineSlice(raw, index, outline, workspaces, context) {
  const where = `第 ${index + 1} 个 Slice`
  if (!isPlainObject(raw)) fail(`${where} 必须是对象`)
  const expected = `S${String(index + 1).padStart(2, '0')}`
  if (raw.id !== expected) {
    fail(`大纲里的编号必须从 S 加两位数字开始、按顺序连续排：${where}应该是 ${expected}，实际是 ${String(raw.id)}`)
  }
  const id = raw.id
  if (typeof raw.title !== 'string' || raw.title.trim() === '') fail(`${id} 的 title 不能为空`)
  if (typeof raw.delivers !== 'string' || raw.delivers.trim() === '') fail(`${id} 的 delivers 不能为空`)
  if (!Array.isArray(raw.acceptance) || raw.acceptance.length === 0
    || raw.acceptance.some((item) => typeof item !== 'string' || item.trim() === '')) {
    fail(`${id} 的 acceptance 必须是非空字符串数组`)
  }
  const ids = outline.slices.map((slice) => slice?.id)
  const dependsOn = raw.dependsOn === undefined ? [] : raw.dependsOn
  if (!Array.isArray(dependsOn) || dependsOn.some((item) => typeof item !== 'string' || item.trim() === '')) {
    fail(`${id} 的 dependsOn 必须是字符串数组`)
  }
  for (const dependency of dependsOn) {
    if (dependency === id) fail(`${id} 不能依赖自己`)
    const position = ids.indexOf(dependency)
    if (position < 0) fail(`${id} 依赖的 ${dependency} 不在大纲里`)
    if (position > index) fail(`${id} 依赖的 ${dependency} 排在自己后面，只能依赖前面的 Slice`)
  }
  if (!SLICE_SIZES.includes(raw.size)) fail(`${id} 的 size 必须是 small、medium 或 large`)
  if (typeof raw.focus !== 'string' || raw.focus.trim() === '') fail(`${id} 的 focus 不能为空`)
  const workspaceNames = Object.keys(workspaces)
  let workspace = raw.workspace
  if (workspace === undefined || workspace === null || workspace === '') {
    if (workspaceNames.length !== 1) fail(`${id} 的 workspace 不能为空（模块有多个工作区时必须写）`)
    workspace = workspaceNames[0]
  }
  if (typeof workspace !== 'string' || !Object.hasOwn(workspaces, workspace)) {
    fail(`${id} 的 workspace ${String(workspace)} 不存在`)
  }
  let doneOutside = null
  if (raw.doneOutside !== undefined) {
    if (typeof raw.doneOutside !== 'string' || raw.doneOutside.trim() === '') {
      fail(`${id} 的 doneOutside 必须是一句非空的说明`)
    }
    doneOutside = raw.doneOutside
  }
  const at = currentTime(context)
  return {
    id,
    title: raw.title,
    delivers: raw.delivers,
    acceptance: [...raw.acceptance],
    dependsOn: [...dependsOn],
    size: raw.size,
    focus: raw.focus,
    workspace,
    status: doneOutside === null ? 'planned' : 'accepted',
    blockedReason: null,
    contractAsOf: null,
    designStale: false,
    decisions: [],
    design: null,
    scope: [],
    snapshots: null,
    checks: [],
    verifications: [],
    board: null,
    dispatches: 0,
    report: null,
    acceptedAt: doneOutside === null ? null : at,
    acceptQuote: doneOutside,
    userConfirmed: []
  }
}

/**
 * Action `outline-ingest`: validate an outline JSON file and store its slices.
 * @param params - tool parameters (`moduleDir`, `outlinePath`)
 * @param context - action context
 * @returns the action result with the stored slice ids
 */
export async function outlineIngest(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const outlinePathParam = requireText(params, 'outlinePath')
  if (!isAbsolute(outlinePathParam)) fail('参数 outlinePath 必须是绝对路径')
  const outlinePath = resolve(outlinePathParam)
  if (!isInside(outlinePath, moduleDir)) fail(`大纲文件必须放在模块目录里面：${moduleDir}`)
  const current = await readModule(moduleDir)
  if (current.outline?.status === 'approved') fail('大纲已经批准，不能再导入；要改大纲请开一个新的模块')
  const outline = await readOutline(outlinePath)
  if (!Array.isArray(outline?.slices) || outline.slices.length === 0) fail('大纲里的 slices 不能为空')
  const workspaces = isPlainObject(current.workspaces) ? current.workspaces : {}
  const slices = outline.slices.map((raw, index) => normalizeOutlineSlice(raw, index, outline, workspaces, context))
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    draft.slices = slices
    draft.outline = { status: 'draft', approvedAt: null, approvalQuote: null }
    return slices.map((slice) => slice.id)
  })
  const outside = slices.filter((slice) => slice.status === 'accepted')
  const parts = [
    `已导入 ${slices.length} 个 Slice：${slices.map((slice) => `${slice.id} ${slice.title}`).join('、')}。`,
    '大纲状态是草稿。'
  ]
  if (outside.length > 0) {
    parts.push(`其中 ${outside.length} 个已经在大纲外做完，直接算验收：${outside.map((slice) => slice.id).join('、')}。`)
  }
  parts.push('下一步：和用户确认大纲后调用 outline-approve 批准。')
  return {
    ok: true,
    action: 'outline-ingest',
    ids: updated.result,
    revision: updated.module.revision,
    text: withDocWarning(parts.join(''), updated.docWarning)
  }
}

/**
 * Action `outline-approve`: move the outline from draft to approved.
 * @param params - tool parameters (`moduleDir`, `userQuote`)
 * @param context - action context
 * @returns the action result with a Chinese summary
 */
export async function outlineApprove(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const userQuote = requireText(params, 'userQuote')
  const current = await readModule(moduleDir)
  const outlineStatus = current.outline?.status
  if (outlineStatus !== 'draft') {
    fail(`大纲现在还不能批准（状态：${OUTLINE_STATUS_TEXT[outlineStatus] ?? '未导入'}）；请先调用 outline-ingest 导入草稿`)
  }
  const at = currentTime(context)
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    draft.outline = { ...(draft.outline ?? {}), status: 'approved', approvedAt: at, approvalQuote: userQuote }
    return draft.outline
  })
  const count = Array.isArray(current.slices) ? current.slices.length : 0
  return {
    ok: true,
    action: 'outline-approve',
    revision: updated.module.revision,
    text: withDocWarning(`大纲已批准（${count} 个 Slice）。下一步：用 slice-start 开始第一个 Slice。`, updated.docWarning)
  }
}