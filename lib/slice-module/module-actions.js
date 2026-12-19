import { execFile } from 'node:child_process'
import { readFile, realpath, stat } from 'node:fs/promises'
import { basename, join, resolve } from 'node:path'
import { promisify } from 'node:util'
import {
  DEFAULT_SNAPSHOT_WARN_MB, DEFAULT_WORKFLOW, REVIEW_TIER_KEYS, isAbsolutePath
} from '../config.js'
import { ensureBoard, retryPendingBoardTask } from './board.js'
import { budgetText, resolveStop, usageKey } from './budget.js'
import { isConvergent } from './convergence.js'
import { isTeamDelivery, userContractDecidedOf } from './delivery-contract.js'
import { collaborationPlanOf } from './delivery-collaboration.js'
import { isInside, pathKey, resolveAbsolute, toSlash } from './fs-utils.js'
import { gitEnv } from './git.js'
import {
  PRODUCT_ROOT_NAME, assessProjectLocalModuleDir, isSamePlace, productIsolationProblem, probePath, tryGitTopLevel
} from './module-layout.js'
import { deliveryBusinessGrantOf } from './delivery-attempt.js'
import { isUnicodeServer, p4Info, p4Settings } from './p4.js'
import { ensureProjectModuleExcluded } from './project-exclude.js'
import { dirSize } from './snapshot-git.js'
import { DECISION_ID, SLICE_ID, SUB_SLICE_ID, nextDecisionId } from './ids.js'
import {
  defaultResultPathOf, designTaskBookPathOf, fixTaskBookPathOf, implTaskBookPathOf,
  latestReviewRound, retryLimitStopped, reviewTaskBookPathOf, sliceHasStarted
} from './slice-actions.js'
import {
  BLOCKED_KIND_TEXT, DECISION_KINDS, SLICE_STATUS_TEXT, activeModuleWaiverOf,
  decisionIdTextOf, decisionIndexTextOf, isWaivedSlice, modeLineOf, originalRequestLineOf,
  outlineReadyForSlices, outlineStateTextOf, reviewFlowLineOf, skipRulesLineOf, sliceDecisionsOf, sliceSkipCellSuffixOf,
  sliceWaiverNoteOf, waiverCountLineOf, waiverSummaryOf
} from './module-doc.js'
import { createModule, readModule, updateModule } from './store.js'
import { commandOptions } from './verification.js'
import { attemptObservationReportOf, attemptObservationStatusText } from './delivery-observation.js'
import { dispatchWatchReportOf, dispatchWatchStatusText } from './taskbook.js'
import {
  DELIVERED_STATUSES, SKIP_SCOPES, STAGES, TERMINAL_STATUSES, modeOf, modeTextOf, normalizeMode,
  recordSkip, revokeSkip, skips, stageTextOf
} from './workflow.js'

const execFileAsync = promisify(execFile)

const PREFIX = 'slice_module：'
const WORKSPACE_NAME = /^[a-z][a-z0-9-]{0,31}$/
const SLICE_SIZES = ['small', 'medium', 'large']
const MAX_TIMEOUT_MINUTES = 1440
const DEFAULT_TIMEOUT_MINUTES = 30
/** The focus a Slice with no outline starts with, when the user named none. */
const DEFAULT_SLICE_FOCUS = 'plugin-dev'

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
  if (!isAbsolutePath(moduleDir)) fail('参数 moduleDir 必须是绝对路径，例如 D:/repo/AIOut/模块名')
  return moduleDir
}

/** Normalize one build / test command entry, defaulting the timeout and the extra run options. */
function normalizeCommand(entry, index, label, where = 'workspaces[0]') {
  const at = `${where}.${label}[${index}]`
  if (!isPlainObject(entry)) fail(`${at} 必须是对象`)
  if (typeof entry.name !== 'string' || entry.name.trim() === '') fail(`${at} 缺少 name`)
  // `observations: true` marks a preconfigured test whose structured output the plugin may capture and
  // compare for machine acceptance. Only a test the plugin runs itself can carry it: an external item is
  // never run here, and a build has no case output to compare. The value itself is validated by
  // `commandOptions`; here only the stage is judged, and the `false` it returns is dropped so a command
  // that never asked for observations keeps exactly the shape it had.
  if (entry.observations === true && label !== 'tests') {
    fail(`${at}.observations 只能标在 tests 的命令上（测试的结构化观察输出开关）`)
  }
  // The optional verification options are validated before the external branch, so an external entry
  // is judged by the same shape rules even though the plugin never runs it itself.
  const { observations: observationsEnabled, ...options } = commandOptions(entry, at)
  if (entry.external === true) {
    // The plugin never runs external items: the Lead or the user compiles and registers evidence.
    if (entry.command !== undefined && entry.command !== null) {
      fail(`${at} 标了 external: true，就不要再给 command`)
    }
    return { name: entry.name, external: true, command: null, cwd: null, timeoutMinutes: null, ...options }
  }
  if (entry.external !== undefined && entry.external !== false) fail(`${at}.external 必须是布尔值`)
  if (typeof entry.command !== 'string' || entry.command.trim() === '') fail(`${at} 缺少 command`)
  const timeout = entry.timeoutMinutes ?? DEFAULT_TIMEOUT_MINUTES
  if (!Number.isInteger(timeout) || timeout < 1 || timeout > MAX_TIMEOUT_MINUTES) {
    fail(`${at}.timeoutMinutes 必须是 1 到 ${MAX_TIMEOUT_MINUTES} 的整数`)
  }
  const cwd = typeof entry.cwd === 'string' && entry.cwd.trim() !== '' ? toSlash(entry.cwd) : null
  return {
    name: entry.name,
    command: entry.command,
    cwd,
    timeoutMinutes: timeout,
    ...options,
    ...(observationsEnabled === true ? { observations: true } : {})
  }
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
      windowsHide: true,
      env: gitEnv()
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
 * The spellings one path is known by: the one it was named with, and the real path behind it.
 *
 * A link, a junction, a Windows 8.3 short name or a differently cased spelling names the same place
 * under another form, and a comparison that only looks at the text cannot see that. Nothing here
 * repairs a spelling: both forms are returned, so a caller can ask "is this place inside that one?"
 * without the alias ever becoming the allowed spelling.
 * @param value - absolute path
 * @returns `{Promise<string[]>}`; the given spelling first, then the real one when it differs; one
 *   entry when the path cannot be probed at all, because the caller's other checks speak about it then
 */
async function pathFormsOf(value) {
  const text = toSlash(String(value ?? '')).trim()
  if (text === '' || !isAbsolutePath(text)) return []
  const probe = await probePath(text).catch(() => null)
  if (probe === null) return [text]
  if (pathKey(probe.real) === pathKey(text)) return [text]
  return [text, probe.real]
}

/**
 * Whether any form of `child` sits inside any form of `parent`.
 *
 * Both lists must be inside one place: a spelling and the real path behind it are the same directory,
 * so one hit is enough.
 * @param childForms - forms of the path to test
 * @param parentForms - forms of the containing directory
 * @returns true when one pair shows `child` inside (or equal to) `parent`
 */
function formsInside(childForms, parentForms) {
  return childForms.some((child) => parentForms.some((parent) => isInside(child, parent)))
}

/**
 * Comparison key of the host a project root or a workspace record stands for.
 *
 * A git repository is identified by its real top level, so any directory of the repository matches the
 * workspace whose root is that top level. A directory outside git is identified by its real path, which
 * is what a P4 workspace root is compared by.
 * @param value - project root or workspace root, absolute
 * @returns `git:<top>` or `dir:<real>`, or '' when the place cannot be judged
 */
async function hostKeyOf(value) {
  const probe = await probePath(value).catch(() => null)
  if (probe === null || !probe.exists) return ''
  // A link is looked through, because the answer is taken from git and from the real directory, never
  // from the spelling: a project root named through a junction still names exactly one repository. A
  // link that does not lead to a directory, and a link outside git, are still refused below.
  let directory = ''
  if (probe.kind === 'directory') {
    directory = probe.real
  } else if (probe.kind === 'link') {
    const info = await stat(probe.real).catch(() => null)
    if (info === null || !info.isDirectory()) return ''
    directory = probe.real
  } else {
    return ''
  }
  const git = await tryGitTopLevel(directory)
  if (git.inside) return `git:${pathKey(git.top)}`
  if (!isSamePlace(probe)) return ''
  return `dir:${pathKey(probe.real)}`
}

/**
 * Validate the workspace list and return the normalized records: one to four workspaces, unique
 * names, no two roots inside each other, and no root overlapping the module directory.
 *
 * A module directory inside a workspace is only accepted in the exact project-local shape
 * `<hostRoot>/AIOut/<moduleName>`; `assessProjectLocalModuleDir` is the one rule for that, so `init`
 * and the snapshot scan cannot disagree. The same pass decides which workspace is the main one
 * (`primaryWorkspace`) and checks that `projectRoot`, `moduleDir` and a given `primaryWorkspace` name
 * the same workspace instead of silently picking one of them.
 * @param value - the `workspaces` parameter
 * @param context - action context (`git`, `insideGit` and `p4` probes for tests)
 * @param moduleDir - absolute module directory
 * @param options - `{ projectRoot, primaryWorkspace, moduleDirSource }`; `moduleDirSource` is how the
 *   tool call named the module directory (`moduleDir`, `projectRoot` or `init`)
 * @returns `{Promise<{ workspaces: object[], projectLocal: object|null, primaryWorkspace: string,
 *   hostWorkspace: object|null }>}`
 */
async function normalizeWorkspaces(value, context, moduleDir, options = {}) {
  if (!Array.isArray(value) || value.length < 1 || value.length > 4) {
    fail('参数 workspaces 必须是 1 到 4 个')
  }
  const checkGit = typeof context?.git === 'function' ? context.git : isGitTopLevel
  const moduleResolved = resolve(moduleDir)
  // The module directory is compared by the places it names, so one probe serves every workspace.
  const moduleForms = await pathFormsOf(moduleResolved)
  // One git workspace is the shape the module had before P4 and several workspaces existed, so its
  // failures keep the old wording and the old order: vcs, name, root, git top level, the module
  // directory, then the build and test commands. Only the multi-workspace / P4 paths add their own
  // index and checks on top.
  const singleGit = value.length === 1
  const list = []
  const names = new Set()
  // The forms of every workspace root accepted so far, kept beside the records so `module.json` never
  // learns about a field that only the parameter check needs.
  const rootPlaces = []
  let projectLocal = null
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
    if (!isAbsolutePath(workspace.root)) fail(`${where}.root 必须是绝对路径，例如 D:/repo`)
    const root = toSlash(resolveAbsolute(workspace.root))
    const info = await stat(root).catch(() => null)
    if (info === null || !info.isDirectory()) fail(`${where}.root 不存在或不是目录：${root}`)
    // "Two workspaces are separate folders" is asked of the places, not of the spellings: a real path
    // and a link or junction to it are one folder, and only the place behind them can say so.
    const rootForms = await pathFormsOf(root)
    for (const other of rootPlaces) {
      if (formsInside(rootForms, other.forms) || formsInside(other.forms, rootForms)) {
        fail(`${where}.root 和 ${other.name} 的工作区根目录互相包含，两个工作区必须是分开的目录`)
      }
    }
    rootPlaces.push({ name: workspace.name, forms: rootForms })
    // The git top-level check comes before the remaining checks, so a directory that is not a
    // repository top level reports that first, whatever else is wrong with the same entry.
    if (workspace.vcs === 'git' && await checkGit(root) !== true) {
      fail(singleGit
        ? `${where}.root 不是 git 仓库的顶层目录：${root}；这一版要求工作区根目录就是仓库顶层`
        : `${where}.root 不是 git 仓库的顶层目录：${root}；这个工作区的根目录必须就是仓库顶层`)
    }
    // Containment is asked of the place, not of the spelling. A link, a junction or a short name names
    // a directory under another form, and a comparison that only reads the text would take such a path
    // for "outside the workspace" - which would skip both the shape check here and the isolation step
    // of `init`, and let the module files land in the product repository.
    // A module directory may never hold its workspace; that shape cannot be isolated at all.
    if (formsInside(rootForms, moduleForms)) {
      fail(`模块目录不能和工作区放在一起（不能把工作区包含在模块目录里面）；请把模块目录放到工作区外面，`
        + `或放到 <仓库顶层>/${PRODUCT_ROOT_NAME}/<模块名>`)
    }
    if (formsInside(moduleForms, rootForms)) {
      // The only accepted nested shape is `<hostRoot>/AIOut/<moduleName>`: no extra level, no other
      // folder name, no path through a link or junction.
      const assessment = await assessProjectLocalModuleDir({
        workspace: { vcs: workspace.vcs, root }, moduleDir: moduleResolved, requireExisting: false
      })
      if (!assessment.allowed) {
        const layoutRoot = assessment.layoutRoot !== '' ? assessment.layoutRoot : `${root}/${PRODUCT_ROOT_NAME}`
        fail('模块目录不能和工作区放在一起；放在项目内时必须是 <仓库顶层>/AIOut/<模块名> 的一级真实目录'
          + '（不能多一层目录、不能放在别的名字下、不能经过符号链接或目录联接）：'
          + `${assessment.reason}。请改用 ${layoutRoot}/<合法模块名>，或把模块目录放到工作区外面`)
      }
      projectLocal = {
        workspaceIndex: index,
        workspaceName: workspace.name,
        relDir: assessment.relDir,
        moduleName: assessment.moduleName
      }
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
  const givenPrimary = typeof options.primaryWorkspace === 'string' ? options.primaryWorkspace.trim() : ''
  const givenProjectRoot = typeof options.projectRoot === 'string' ? options.projectRoot.trim() : ''
  const source = typeof options.moduleDirSource === 'string' ? options.moduleDirSource : ''
  if (givenPrimary !== '' && !names.has(givenPrimary)) {
    fail(`参数 primaryWorkspace 指定的「${givenPrimary}」不在 workspaces 列表里`
      + `（可选：${[...names].join('、')}）；请改成其中的工作区名字，或省略它默认取第一个工作区`)
  }
  let projectWorkspace = null
  if (givenProjectRoot !== '' && source === 'projectRoot') {
    const wanted = await hostKeyOf(givenProjectRoot)
    for (const record of list) {
      if (wanted !== '' && await hostKeyOf(record.root) === wanted) {
        projectWorkspace = record
        break
      }
    }
    if (projectWorkspace === null) {
      fail(`参数 projectRoot（${givenProjectRoot}）不属于 workspaces 里的任何一个工作区；`
        + '项目内模块请把 projectRoot 指向对应工作区根目录，如果要把模块放在工作区外面请直接传 moduleDir 绝对路径')
    }
    if (givenPrimary !== '' && projectWorkspace.name !== givenPrimary) {
      fail(`参数 projectRoot（${givenProjectRoot}）指向的工作区和 primaryWorkspace（${givenPrimary}）的根目录不一致；`
        + '请只传其中一个，或把两者改成同一个工作区')
    }
  }
  let primaryWorkspace = givenPrimary
  if (projectLocal !== null) {
    if (givenPrimary !== '' && givenPrimary !== projectLocal.workspaceName) {
      fail(`moduleDir 位于工作区 ${projectLocal.workspaceName} 内，但 primaryWorkspace 指定了 ${givenPrimary}，两者不一致；`
        + `请把 primaryWorkspace 改成 ${projectLocal.workspaceName} 或省略它`)
    }
    primaryWorkspace = projectLocal.workspaceName
  }
  if (primaryWorkspace === '' && projectWorkspace !== null) primaryWorkspace = projectWorkspace.name
  if (primaryWorkspace === '') primaryWorkspace = list[0].name
  return {
    workspaces: list,
    projectLocal,
    primaryWorkspace,
    hostWorkspace: projectLocal === null ? null : list[projectLocal.workspaceIndex]
  }
}

/**
 * Whether `root` is the top level of a git repository.
 *
 * Both sides are compared by the place they really name, because git always answers with the real
 * path: on a host whose temporary directory reaches the file system through a link, the spelling a
 * caller used and the answer git gives are two names of one directory. A repository subdirectory is
 * still not its top level, and a missing `git` executable is reported as an error while a failing
 * `git` call (not a repository) is just `false`.
 * @param root - workspace root directory
 * @returns true when `git rev-parse --show-toplevel` names the same place as `root`
 */
async function isGitTopLevel(root) {
  let stdout
  try {
    const result = await execFileAsync('git', ['-C', root, 'rev-parse', '--show-toplevel'], {
      encoding: 'utf8',
      windowsHide: true,
      env: gitEnv()
    })
    stdout = result.stdout
  } catch (error) {
    if (error?.code === 'ENOENT') fail('找不到 git 命令，请先安装 git 并放进 PATH')
    return false
  }
  const top = toSlash(stdout.trim())
  if (top === '') return false
  // A path that cannot be resolved is compared as the spelling git gave, so a repository on a
  // filesystem that refuses `realpath` keeps the answer it had before.
  const realTop = await realpath(top).catch(() => resolve(top))
  const realRoot = await realpath(root).catch(() => resolve(root))
  return pathKey(realTop) === pathKey(realRoot)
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

/** Dependencies the user explicitly agreed to stop waiting for (recorded when a stop was resolved). */
function dependencyWaiversOf(slice) {
  return isPlainObject(slice?.dependencyWaivers) ? slice.dependencyWaivers : {}
}

/** Whether every dependency of `slice` is already delivered, or the user agreed to go without it. */
function dependenciesDelivered(slice, byId) {
  const ids = Array.isArray(slice?.dependsOn) ? slice.dependsOn : []
  const waivers = dependencyWaiversOf(slice)
  return ids.every((id) => DELIVERED_STATUSES.includes(byId.get(id)?.status) || Object.hasOwn(waivers, id))
}

/** Statuses that are still being worked on; their part budget is worth showing. */
const ACTIVE_STATUSES = [
  'checking', 'designing', 'implementing', 'fixing', 'reviewing', 'verifying', 'checked', 'reviewed',
  'review-ready', 'report-ready', 'accept-ready']

/** Which blocked reason needs which action to continue. */
const BLOCKED_NEXT = {
  split: '重新 slice-start，让 Designer 改写设计稿',
  scope: 'scope-add 把要改的路径补进范围',
  contract: 'decide 记下用户的决定',
  'fix-limit': 'resolve 处理剩下的问题，或者加修复轮次',
  dispute: 'resolve 给每个争议问题一个结局',
  budget: 'resolve 加派发次数，或者把剩下的问题转待办',
  'review-contract': '让用户 decide 记下新契约，然后 resolve 开修复轮',
  'dependency-reverted': '和用户商量重新安排这一段，商量好后用 resolve 解除停下',
  'dependency-abandoned': '依赖的 Slice 已经被用户放弃：和用户商量这一片怎么办，要它继续就 resolve 记录豁免（同意不等），否则放弃这一片或 replan'
}

/** How one dependency stands, said the same way everywhere a dependency is listed. */
function dependencyText(entry) {
  if (entry?.status === 'reverted') return '已退回'
  if (entry?.status === 'abandoned') return '已放弃'
  if (entry?.status === 'finished') return '已结束但没验收'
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
function nextStepOf(module, slice, byId, slices) {
  // A Slice parked after a skipped verification/fix of a non-final part: review-render only hands the next
  // implementation part over (nothing is reported or accepted for the part that was skipped).
  if (isPlainObject(slice?.pendingNextPart)) {
    return slice.pendingNextPart.recovered === true
      ? '恢复段的核实和必要复核已完成：用户明确要求继续后，调用 review-render 才衔接下一段'
      : 'review-render 仅衔接下一段实施（上一段已按用户要求跳过），这里不报告也不验收'
  }
  const status = slice?.status
  const missing = (Array.isArray(slice?.dependsOn) ? slice.dependsOn : [])
    .filter((id) => !DELIVERED_STATUSES.includes(byId.get(id)?.status))
  if (status === 'planned') {
    const reverted = missing.filter((id) => byId.get(id)?.status === 'reverted')
    if (reverted.length > 0) {
      return `依赖的 ${reverted.join('、')} 已经退回，和用户商量重新安排这一段的做法`
    }
    if (missing.length > 0) return `等 ${missing.join('、')} 交付`
    const startText = skips(module, slice, 'design')
      ? '设计按用户要求跳过：带 paths 调用 slice-start 直接进实现（不派 Designer）'
      : '可以开工，调用 slice-start 开始设计'
    // A Slice that was dispatched before and came back to `planned` keeps its own protocol when it starts
    // again: the start boundary will not upgrade it. Saying so here keeps the Lead from expecting the new
    // dispatch rules on a Slice that will still run the old ones.
    return isConvergent(slice) || !sliceHasStarted(slice)
      ? startText
      : `${startText}（这一片以前派过，重新开始沿用原协议，不会升级成新策略）`
  }
  if (status === 'designing') {
    return skips(module, slice, 'design')
      ? '设计已按用户要求跳过：重新调用 slice-start 会直接进实现'
      : '等 Designer 交设计稿，然后调用 design-ingest'
  }
  if (status === 'designed') {
    if (slice?.designStale === true) return '设计稿过期了，重新 slice-start 让 Designer 更新'
    return skips(module, slice, 'design-confirm')
      ? '直接调用 design-confirm（用户已跳过确认，不需要 userQuote）'
      : '和用户逐条确认设计稿后调用 design-confirm'
  }
  if (status === 'implementing' || status === 'fixing') {
    if (slice?.reviewRecovery?.mode === 'manual-check' && slice?.reviewRecovery?.readyToContinue !== true) {
      return '恢复段需要新交付：顶层写 recoveryId，带 resultPath 和恢复时的 userQuote 调用 check，再正常审查；旧交付不收'
    }
    // The third failure of a new-protocol part is a hard cap: no Tasker is out, so the next step is the
    // user's, never "wait for the Tasker". The Slice keeps its original status and can be checked again by
    // the person who dealt with the work themselves.
    if (retryLimitStopped(slice)) {
      return '同一执行者已连续两次收到退回，这是硬上限：这次不再派发，状态停在等你处理；'
        + '你处理完（自己改，或换一种做法）后对原交付重新 check 就行'
    }
    if (slice?.manualImplementation === true || skips(module, slice, 'implementation')) {
      return '这一片不派 Tasker：自己实现完后调用 check（不要求交付文件）'
    }
    if (skips(module, slice, 'check')) {
      return '等 Tasker 交回文件；检查已按用户要求跳过，调用 check 只采集当前改动（不判定通过）'
    }
    return '等 Tasker 交回文件，然后调用 check'
  }
  if (status === 'checking') return '等检查跑完的通知；如果 DSH 重启过，检查其实已经断了，直接重新 check'
  if (status === 'checked') return '调用 review-render 安排这一轮审查'
  if (status === 'review-ready') return '检查没有给出通过结论（跳过或没有基线）：调用 review-render 审查当前真实改动'
  if (status === 'reviewing') return '等 Reviewer 交结果，然后调用 review-ingest'
  if (status === 'verifying') {
    // A new-protocol Slice never asks the Lead for the technical conclusion: the plugin arranges the
    // arbitration/the receipt and review-verify only checks what came back.
    if (isConvergent(slice)) {
      return skips(module, slice, 'verify')
        ? '核实已按用户要求跳过：调用 report 生成报告，没核实的问题必须写清'
        : '等插件按回执/裁决推进：review-verify 会安排 Designer 裁决或核对回执，Lead 不需要自己写技术结论'
    }
    return skips(module, slice, 'verify')
      ? '核实已按用户要求跳过：调用 report 生成报告，没核实的问题必须写清'
      : '自己实测每个待核实的阻塞项（跑命令、构造输入、读代码），然后调用 review-verify 交结论'
  }
  if (status === 'reviewed') {
    return skips(module, slice, 'report')
      ? '报告按用户要求跳过：调用 accept 验收（把跳过和未解决项跟用户说清）'
      : '调用 report 生成阶段报告'
  }
  if (status === 'report-ready') return '有跳过或未解决项：调用 report 生成阶段报告（哪些没做、哪些没核实都要写清）'
  if (status === 'accept-ready') return '报告按用户要求跳过：调用 accept 验收（验收前把跳过和未解决项跟用户说清）'
  if (status === 'delivered') {
    if (skips(module, slice, 'accept')) {
      return '验收按用户要求跳过：让用户确认结束后用 close 结束模块（不能写成已验收）'
    }
    return downstreamStarted(slice, slices)
      ? '让用户看报告；验收后调用 accept。下游已经开工，要改得作为新的 Slice 商量'
      : '让用户看报告；验收后调用 accept。要改的话，先改完重新 check 再开工下游'
  }
  if (status === 'finished') return '这一片按用户要求结束、没有验收；可以 close 结束模块，不能写成已验收'
  if (status === 'accepted') return '用户已经验收，这一段就结束了；提交由用户决定，提交后可以用 submitted 登记（可选）'
  if (status === 'submitted') return '这一段已经验收并登记过提交'
  if (status === 'reverted') return '这一段已经退回，不能重新开工；要重做请和用户商量重新安排'
  if (status === 'abandoned') return '这一段已经被用户放弃，不再推进；要重做请用 replan 重新安排'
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
function sliceStatusLine(module, slice, byId, config, slices) {
  const ids = Array.isArray(slice?.dependsOn) ? slice.dependsOn : []
  const waivers = dependencyWaiversOf(slice)
  const depsText = ids.length === 0
    ? '无'
    : ids.map((id) => (
      `${id}（${dependencyText(byId.get(id))}${Object.hasOwn(waivers, id) ? '，用户已同意不等它' : ''}）`
    )).join('、')
  const waiverNote = sliceWaiverNoteOf(slice)
  const skipNote = sliceSkipCellSuffixOf(slice)
  const stateText = checkingText(slice) ?? SLICE_STATUS_TEXT[slice?.status] ?? slice?.status ?? '未知状态'
  const parts = [
    `- ${slice?.id ?? '?'} ${slice?.title ?? ''}：${stateText}${skipNote}`
      + `${waiverNote === null ? '' : `（${waiverNote}）`}`,
    `依赖：${depsText}`
  ]
  const missing = ids.filter((id) => (
    !DELIVERED_STATUSES.includes(byId.get(id)?.status) && !Object.hasOwn(waivers, id)
  ))
  const missingReverted = missing.filter((id) => byId.get(id)?.status === 'reverted')
  const missingAbandoned = missing.filter((id) => byId.get(id)?.status === 'abandoned')
  if (slice?.status === 'blocked') {
    const kind = BLOCKED_KIND_TEXT[slice?.blockedReason?.kind] ?? '需要你决定'
    const detail = slice?.blockedReason?.detail
    parts.push(`原因：${kind}${detail ? `：${detail}` : ''}`)
  } else if (missingAbandoned.length > 0) {
    // A dependency the user gave up on is not "not delivered yet": waiting would never end.
    parts.push(`依赖的 ${missingAbandoned.join('、')} 已经被用户放弃，和用户商量重新安排或一起放弃`)
  } else if (missingReverted.length > 0) {
    // A dependency that was taken back is not "not delivered yet": waiting would never end.
    parts.push(`依赖的 ${missingReverted.join('、')} 已经退回，和用户商量重新安排`)
  } else if (missing.length > 0) {
    parts.push(`等 ${missing.join('、')} 交付`)
  } else if (slice?.status === 'planned') {
    parts.push('可以开工')
  }
  if (ACTIVE_STATUSES.includes(slice?.status)) {
    // The budget line shows the limit this Slice's decisions will really use: `status` is the caller
    // that knows the module, so it hands the actual mode in instead of letting the text guess it.
    parts.push(budgetText(slice, config, modeOf(module, slice)))
  }
  const partId = usageKey(slice)
  if (Array.isArray(slice?.parts) && slice.parts.length > 1 && partId !== slice?.id) {
    const position = (slice.parts.findIndex((part) => part?.id === partId) ?? 0) + 1
    parts.push(`当前段：${partId}（第 ${position}/${slice.parts.length} 段）`)
  }
  parts.push(`下一步：${nextStepOf(module, slice, byId, slices)}`)
  return parts.join('；')
}

/** The overall next step: the first slice in outline order that is active or blocked, else one that can start. */
function suggestNext(module, slices, byId) {
  if (typeof module?.closedAt === 'string' && module.closedAt !== '') {
    return '这个模块已经结束了。要重新开始就调用 replan：它会先把当前模块整体归档，再在同一目录建一个干净的模块。'
  }
  const outlineStatus = module?.outline?.status
  if (!outlineReadyForSlices(module)) {
    if (outlineStatus === 'draft') return '和用户确认大纲后调用 outline-approve 批准。'
    const mode = modeOf(module, null)
    if (mode !== 'C') return `${modeTextOf(mode)}：不用写阶段大纲，直接调用 slice-start 开始 S01（范围可以用 paths 补）。`
    return '让 Designer 写阶段大纲，然后调用 outline-ingest 导入。'
  }
  const active = slices.find((slice) => ACTIVE_STATUSES.includes(slice?.status) || slice?.status === 'blocked')
  if (active !== undefined) {
    return `先处理 ${active.id}：${nextStepOf(module, active, byId, slices)}。`
  }
  const ready = slices.find((slice) => slice?.status === 'planned' && dependenciesDelivered(slice, byId))
  if (ready !== undefined) return `${ready.id} 可以开工，调用 slice-start 开始。`
  if (slices.length > 0 && slices.every((slice) => TERMINAL_STATUSES.includes(slice?.status))) {
    return '所有 Slice 都已经是终态（验收 / 结束未验收 / 放弃 / 退回），这个模块可以结束；结束用 close，方向变了用 replan。'
  }
  const stopped = slices.filter((slice) => slice?.status === 'reverted' || slice?.status === 'abandoned')
  if (stopped.length > 0) {
    return `这些 Slice 已经结束但没有交付：${stopped.map((slice) => `${slice.id}（${SLICE_STATUS_TEXT[slice.status] ?? slice.status}）`).join('、')}。`
      + '和用户商量重新安排（replan 重新开）或者直接 close 结束这个模块。'
  }
  return '暂时没有可以开工的 Slice，看看前面的 Slice 是不是还差验收，或者和用户商量进行 replan。'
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
  // The same statistic `module.md`, the stage report and `close` use: a waived Slice that was taken
  // back is counted and marked, never dropped, so the header and the Slice lines below agree.
  const waiver = waiverSummaryOf(module)
  const decisionIndex = decisionIndexTextOf(module)
  // Where the module stands as a whole: an ended module and a module restarted by `replan` both have to
  // be visible here, because the Slice lines alone cannot tell "finished" from "abandoned halfway".
  const lifeLines = []
  if (typeof module?.closedAt === 'string' && module.closedAt !== '') {
    const closedSlices = isPlainObject(module?.closedWith) && Array.isArray(module.closedWith.slices)
      ? module.closedWith.slices
      : []
    const force = isPlainObject(module?.closedWith) && module.closedWith.force === true
    lifeLines.push(`模块状态：已结束（${module.closedAt}${force ? '，用户决定直接结束' : ''}）`
      + (closedSlices.length === 0
        ? ''
        : `；结束时记为放弃：${closedSlices.map((item) => String(item?.id ?? '')).join('、')}`))
  } else {
    lifeLines.push('模块状态：进行中')
  }
  if (isPlainObject(module?.replannedFrom)) {
    const archiveDir = String(module.replannedFrom.archiveDir ?? '')
    lifeLines.push(`重新规划：${String(module.replannedFrom.at ?? '')} 从旧模块重开`
      + (archiveDir === '' ? '' : `，旧模块归档在 ${archiveDir}`))
  }
  const lines = [
    `模块：${module?.title ?? module?.module ?? '未命名模块'}（${module?.module ?? ''}），版本 ${module?.revision ?? '?'}`,
    ...lifeLines,
    `契约版本：${asOf}`,
    // Which kinds the discussion already covered belongs to the same summary as the contract version:
    // the Lead decides whether another round of questions is worth it before dispatching a Designer.
    ...(decisionIndex === null ? [] : [decisionIndex]),
    modeLineOf(module),
    // Which Slices run the review-convergence protocol and which ones finish under the old one. The
    // line owns that judgement so `status`, `module.md` and the report cannot disagree about it.
    ...(reviewFlowLineOf(module) === null ? [] : [reviewFlowLineOf(module)]),
    ...(originalRequestLineOf(module) === null ? [] : [originalRequestLineOf(module)]),
    ...(skipRulesLineOf(module) === null ? [] : [skipRulesLineOf(module)]),
    `大纲：${outlineStateTextOf(module)}`,
    waiverCountLineOf(waiver),
    ...moduleClLines(module),
    // What is still out with a subagent belongs to the module summary: "现在卡在哪" is answered here,
    // without waiting for the next action to carry the banner.
    ...(typeof extra.dispatchWatchLine === 'string' ? [extra.dispatchWatchLine] : []),
    // The team delivery attempts have their own line: their numbers, the passed moments and the
    // attempts whose start is not proven are not subagent names, so they are not mixed into the line
    // above. A module that only carries old-flow Slices never produces this line.
    ...(typeof extra.deliveryAttemptLine === 'string' ? [extra.deliveryAttemptLine] : [])
  ]
  if (slices.length === 0) {
    lines.push('', '还没有导入 Slice。')
  } else {
    lines.push('', ...slices.map((slice) => sliceStatusLine(module, slice, byId, config, slices)))
  }
  if (extra.snapshotWarning !== null && extra.snapshotWarning !== undefined) {
    lines.push('', extra.snapshotWarning)
  }
  lines.push('', `建议下一步：${suggestNext(module, slices, byId)}`)
  return lines.join('\n')
}

/**
 * Check that a project-local module directory is isolated before anything is written to it, and say
 * in the result what was done about the ignore rule.
 *
 * A git host gets one rule in its own `.git/info/exclude` (through `ensureProjectModuleExcluded`) and
 * then the real state is read back with `productIsolationProblem`, because a `.gitignore` reverse rule
 * or an already staged path can defeat a rule that was just written. A P4 host has no ignore file; the
 * equivalent question is whether a pending changelist already holds a module path.
 * @param options - `{ projectLocal, host, context }`
 * @returns `{ exclude, p4Isolation }`; `exclude` is null unless a git rule was handled
 * @throws when isolation cannot be guaranteed, before any module file is created
 */
async function ensureProjectIsolation({ projectLocal, host, context }) {
  const rule = `/${PRODUCT_ROOT_NAME}/${projectLocal.moduleName}/`
  if (host?.vcs === 'git') {
    const written = await ensureProjectModuleExcluded({
      workspaceRoot: host.root,
      moduleName: projectLocal.moduleName,
      probe: context?.gitProbe
    })
    const isolation = await productIsolationProblem({ workspace: host, excludes: [projectLocal.relDir] })
    if (written.problem !== null && isolation.problem !== null) {
      fail(`无法保证项目内模块目录被仓库忽略，本次没有创建模块。${written.problem}；`
        + `另外核对结果：${isolation.problem}。请修好排除文件权限或先手动把 ${rule} 加入忽略规则，再重新调用 init`)
    }
    if (written.problem !== null) {
      return {
        exclude: {
          changed: false, path: written.path, rule, problem: written.problem, fallbackIgnored: true
        },
        p4Isolation: null
      }
    }
    if (isolation.problem !== null) {
      fail(`仓库当前还没有把项目内模块目录隔离干净，本次没有创建模块：${isolation.problem}。`
        + '请先处理干净（例如去掉 .gitignore 里的反向规则，或取消暂存/移出跟踪并保留磁盘文件），再重新调用 init')
    }
    return {
      exclude: { changed: written.changed, path: written.path, rule },
      p4Isolation: null
    }
  }
  if (host?.vcs === 'p4') {
    const isolation = await productIsolationProblem({
      workspace: host, excludes: [projectLocal.relDir], p4: context?.p4
    })
    if (isolation.problem !== null) {
      fail(`P4 工作区当前还没有把项目内模块目录隔离干净，本次没有创建模块：${isolation.problem}。`
        + '请先按提示把这些模块路径移出 changelist，再重新调用 init')
    }
    return { exclude: null, p4Isolation: { checked: true, path: projectLocal.relDir } }
  }
  return { exclude: null, p4Isolation: null }
}

/** One sentence about the exclude state of a project-local git module, or null when there is none. */
function excludeSummary(exclude) {
  if (exclude === null || exclude === undefined) return null
  if (exclude.fallbackIgnored === true) {
    return `提醒：未能写入排除文件（${exclude.problem}），但当前仓库已通过 .gitignore 或全局 excludesFile `
      + `按目录忽略了 ${exclude.rule.replace(/^\/|\/$/g, '')}，模块已建好；`
      + '如果之后去掉了那些忽略规则，后续检查会被拦下。'
  }
  if (exclude.changed === true) {
    return `已写入仓库排除规则 ${exclude.rule}（${exclude.path}），不会改动项目的 .gitignore。`
  }
  return `仓库排除文件（${exclude.path}）里已有等价的忽略规则，未重复写入。`
}

/**
 * Read the flow mode of `init`: the parameter wins, then the plugin setting, then `C`.
 *
 * `C` is the fallback for a config projection that carries no `defaultWorkflow` key at all (a host
 * older than this setting, or a test seam): such a host keeps exactly the flow it always had, the same
 * way a module document without a `workflow` field keeps it.
 * @param params - tool parameters
 * @param config - plugin config
 * @returns one of `WORKFLOW_MODES`
 */
function initWorkflowOf(params, config) {
  const raw = params?.workflow
  if (raw !== undefined && raw !== null && raw !== '') {
    const explicit = normalizeMode(raw)
    if (explicit === null) fail('参数 workflow 只能是 auto / A1 / A2 / B / C 之一')
    return explicit
  }
  // A projection that has no `defaultWorkflow` key at all predates the setting (or is a test seam):
  // it keeps the full flow, exactly like a module document without a `workflow` field.
  if (config !== null && typeof config === 'object' && config.defaultWorkflow !== undefined) {
    return normalizeMode(config.defaultWorkflow) ?? normalizeMode(DEFAULT_WORKFLOW) ?? 'C'
  }
  return 'C'
}

/**
 * Read the optional `paths` of `init`: the range a Slice started without a design will use.
 * @param value - raw parameter
 * @returns the workspace-relative paths, or null when the caller named none
 */
function initPathsOf(value) {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value)) fail('参数 paths 必须是字符串数组')
  const paths = []
  for (const item of value) {
    if (typeof item !== 'string' || item.trim() === '') fail('参数 paths 里每一项都必须是非空字符串')
    const text = toSlash(item.trim())
    if (isAbsolutePath(text)) fail(`参数 paths 里的 ${text} 必须是工作区相对路径，不能是绝对路径`)
    if (!paths.includes(text)) paths.push(text)
  }
  return paths
}

/**
 * Read the optional `focus` and `reviewTier` of a direct start.
 * @param params - tool parameters
 * @returns `{ focus, reviewTier }`; the focus defaults to `plugin-dev`
 */
function initDirectOptionsOf(params) {
  const focus = params?.focus
  if (focus !== undefined && focus !== null && (typeof focus !== 'string' || focus.trim() === '')) {
    fail('参数 focus 必须是非空字符串')
  }
  const reviewTier = params?.reviewTier
  if (reviewTier !== undefined && reviewTier !== null && reviewTier !== ''
    && !REVIEW_TIER_KEYS.includes(reviewTier)) {
    fail(`参数 reviewTier 只能是 ${REVIEW_TIER_KEYS.join(' / ')} 之一`)
  }
  return {
    focus: typeof focus === 'string' && focus.trim() !== '' ? focus.trim() : DEFAULT_SLICE_FOCUS,
    reviewTier: typeof reviewTier === 'string' && reviewTier.trim() !== '' ? reviewTier.trim() : null
  }
}

/**
 * Read the optional skip preset of `init`: stages the user wants skipped from the beginning.
 * @param params - tool parameters
 * @returns `{ stages, scope }`, or null when the caller named no stage
 */
function initSkipPresetOf(params) {
  const raw = params?.stages
  if (raw === undefined || raw === null) return null
  if (!Array.isArray(raw)) fail('参数 stages 必须是阶段名数组')
  const stages = []
  for (const item of raw) {
    const stage = typeof item === 'string' ? item.trim() : ''
    if (!STAGES.includes(stage)) {
      fail(`参数 stages 里的「${String(item)}」不是阶段名；可选：${STAGES.map((name) => `${name}（${stageTextOf(name)}）`).join('、')}`)
    }
    if (!stages.includes(stage)) stages.push(stage)
  }
  if (stages.length === 0) fail('参数 stages 不能为空：至少要写一个要跳过的阶段')
  const rawScope = params?.skipScope
  if (rawScope !== undefined && rawScope !== null && rawScope !== '' && !SKIP_SCOPES.includes(rawScope)) {
    fail(`参数 skipScope 只能是 ${SKIP_SCOPES.join(' / ')} 之一`)
  }
  return { stages, scope: rawScope === undefined || rawScope === null || rawScope === '' ? 'once' : rawScope }
}

/**
 * The one Slice a module started outside `C` begins with. It carries the user's real range and goal,
 * so nothing about it is a placeholder: a Designer still writes the detail, and a mode that skips the
 * design goes straight to implementation with this range.
 * @param options - `{ title, goal, acceptance, paths, focus, reviewTier, workspace }`
 * @returns the Slice record
 */
export function directSliceOf({ title, goal, acceptance, paths, focus, reviewTier, workspace }) {
  return {
    id: 'S01',
    generation: 1,
    title,
    delivers: goal,
    acceptance: acceptance.length > 0 ? [...acceptance] : [goal],
    dependsOn: [],
    size: 'medium',
    focus,
    reviewTier,
    workspace,
    status: 'planned',
    blockedReason: null,
    contractAsOf: null,
    designStale: false,
    decisions: [],
    design: null,
    scope: paths,
    snapshots: null,
    checks: [],
    verifications: [],
    board: null,
    dispatches: 0,
    report: null,
    acceptedAt: null,
    acceptQuote: null,
    userConfirmed: []
  }
}

/**
 * The stages that belong to the module itself rather than to one Slice. `alignment` is a discussion
 * stage with no document of its own; `outline` and `outline-approve` decide whether a staged plan
 * exists at all. Their state lives on `module.outline`, never on a Slice.
 */
export const MODULE_STAGES = ['alignment', 'outline', 'outline-approve']

/**
 * Whether one stage is decided by the module rather than by a Slice.
 * @param stage - stage name
 * @returns true for the stages of `MODULE_STAGES`
 */
export function isModuleStage(stage) {
  return MODULE_STAGES.includes(String(stage ?? ''))
}

/**
 * The start state a mode without an outline (and a `C` module whose outline stage the user skipped)
 * begins with: no outline to approve, one Slice built from the contract, and the direct options.
 * `approvalQuote` is deliberately null: a synthetic `approved` says "no outline is needed", and no
 * user ever approved an outline here.
 * @param options - `{ title, goal, acceptance, paths, focus, reviewTier, workspace, at, source,
 *   generation }`
 * @returns `{ outline, slice, directStart }`
 */
export function directStartStateOf({
  title, goal, acceptance = [], paths = [], focus = DEFAULT_SLICE_FOCUS, reviewTier = null,
  workspace, at = '', source = 'workflow', generation = null
}) {
  const slice = directSliceOf({ title, goal, acceptance, paths, focus, reviewTier, workspace })
  if (Number.isInteger(generation)) slice.generation = generation
  return {
    outline: { status: 'approved', approvedAt: String(at ?? ''), approvalQuote: null, source },
    slice,
    directStart: { paths: [...paths], focus, reviewTier }
  }
}

/**
 * The start options of a module: what the caller passed, then the direct start it already recorded (or
 * the one a mode change put aside), then the contract and the primary workspace.
 * @param draft - the module document or draft
 * @param options - override options from the calling action, or null
 * @returns the normalized options `directStartStateOf` takes
 */
function startOptionsOf(draft, options = null) {
  const given = isPlainObject(options) ? options : {}
  const recorded = isPlainObject(draft?.directStart)
    ? draft.directStart
    : (isPlainObject(draft?.directStartArchive) ? draft.directStartArchive : {})
  const paths = Array.isArray(given.paths)
    ? given.paths
    : (Array.isArray(recorded.paths) ? recorded.paths : [])
  const acceptance = Array.isArray(given.acceptance)
    ? given.acceptance
    : (Array.isArray(draft?.contract?.acceptance) ? draft.contract.acceptance : [])
  return {
    title: String(given.title ?? draft?.title ?? draft?.module ?? '未命名模块'),
    goal: String(given.goal ?? draft?.contract?.goal ?? ''),
    acceptance: [...acceptance],
    paths: paths.filter((item) => typeof item === 'string' && item !== ''),
    focus: typeof given.focus === 'string' && given.focus !== ''
      ? given.focus
      : (typeof recorded.focus === 'string' && recorded.focus !== '' ? recorded.focus : DEFAULT_SLICE_FOCUS),
    reviewTier: given.reviewTier === undefined ? (recorded.reviewTier ?? null) : given.reviewTier,
    workspace: String(given.workspace ?? draft?.primaryWorkspace ?? ''),
    generation: Number.isInteger(given.generation)
      ? given.generation
      : (Number.isInteger(draft?.planGeneration) ? draft.planGeneration : null)
  }
}

/**
 * The active skip records of one module that speak about module-level stages, optionally narrowed to
 * some stages or record ids. The rules are read directly instead of through `skips`, because the
 * module stages have no Slice to ask the question about.
 * @param draft - the module document or draft
 * @param stages - the stages to look at, or null for every module-level stage
 * @param ruleIds - the record ids to look at, or null for every active rule
 * @returns the matching records, in stored order
 */
function moduleStageRulesOf(draft, stages = null, ruleIds = null) {
  const wanted = Array.isArray(stages) ? stages.map(String) : null
  const ids = Array.isArray(ruleIds) ? new Set(ruleIds.map(String)) : null
  return (Array.isArray(draft?.skipRules) ? draft.skipRules : []).filter((rule) => {
    if (rule?.active === false) return false
    if (!isModuleStage(rule?.stage)) return false
    if (wanted !== null && !wanted.includes(String(rule.stage))) return false
    if (ids !== null && !ids.has(String(rule?.id ?? ''))) return false
    return true
  })
}

/**
 * Mark one module-level skip record as used. Module stages have no Slice to consume the rule against,
 * so the record is spent with `consumedBy: null`: the stage it spoke about has been decided.
 * @param rule - one skip record
 * @param at - clock value
 */
function consumeModuleStageRule(rule, at) {
  if (!isPlainObject(rule)) return
  rule.consumedAt = String(at ?? '')
  rule.consumedBy = null
}

/** Start a C module without a stage outline: the plan is one Slice built from the contract. */
function markOutlineSkipped(draft, { rule, at, userQuote, options }) {
  const built = directStartStateOf({ ...startOptionsOf(draft, options), at, source: 'skip' })
  draft.outline = {
    status: 'skipped',
    approvedAt: null,
    approvalQuote: null,
    source: 'skip',
    skippedAt: String(at ?? ''),
    skipRuleId: typeof rule?.id === 'string' ? rule.id : null,
    skipQuote: String(rule?.userQuote ?? userQuote ?? '')
  }
  draft.directStart = built.directStart
  if (!Array.isArray(draft.slices)) draft.slices = []
  if (draft.slices.length === 0) draft.slices.push(built.slice)
  return true
}

/** Keep the imported outline as a draft, but record that its approval was skipped, not given. */
function markOutlineApprovalSkipped(draft, { rule, at, userQuote }) {
  const outline = isPlainObject(draft.outline) ? draft.outline : {}
  draft.outline = {
    ...outline,
    status: 'draft',
    approvalSkipped: true,
    approvalSkippedAt: String(at ?? ''),
    approvalSkipRuleId: typeof rule?.id === 'string' ? rule.id : null,
    approvalSkipQuote: String(rule?.userQuote ?? userQuote ?? '')
  }
  return true
}

/** The Slice ids that already left the planned state, which a module-level change must not rewrite. */
function startedSlicesOf(draft) {
  return (Array.isArray(draft?.slices) ? draft.slices : [])
    .filter((slice) => String(slice?.status ?? 'planned') !== 'planned')
    .map((slice) => String(slice?.id ?? ''))
    .filter((id) => id !== '')
}

/** The next step one module-level skip leaves, in one short sentence. */
function moduleStageNextOf(draft) {
  const outline = isPlainObject(draft?.outline) ? draft.outline : {}
  if (outline.status === 'skipped' || outline.approvalSkipped === true) {
    return '下一步直接 slice-start 开始第一片（不用再走 outline-approve）'
  }
  if (outline.status === 'draft') return '下一步和用户确认大纲后调用 outline-approve 批准'
  if (outline.status === 'approved') return ''
  return '下一步让 Designer 写阶段大纲，然后 outline-ingest 导入'
}

/**
 * Apply the module-level skip records that are due: `outline`, `outline-approve` and `alignment`.
 *
 * This is a synchronous mutator for the caller's `updateModule` draft: it only brings the module
 * states in line with decisions already on record. Skipping the outline stage of `C` is not an
 * approval — the outline becomes `skipped` and the module starts from one Slice built out of the
 * contract. Skipping the approval of an imported outline keeps it a draft and marks the approval as
 * skipped, so nothing downstream reads a user approval that never happened. Existing Slices, an
 * approved outline and started work are never rewritten: those cases only produce a note.
 * @param draft - the module draft inside an `updateModule` mutation
 * @param options - `{ stages, ruleIds, userQuote, at, options }`; `stages: null` applies whatever
 *   module-level rule is due, which lets the progress supervisor call it without knowing the rules
 * @returns `{ changed, notes, warnings, next }`; the notes and `next` are Chinese sentences
 */
export function applyModuleStageSkip(draft, {
  stages = null, ruleIds = null, userQuote = '', at = '', options = null
} = {}) {
  const notes = []
  const warnings = []
  if (!isPlainObject(draft)) return { changed: false, notes, warnings, next: '' }
  const wanted = Array.isArray(stages) ? stages.map(String).filter(isModuleStage) : null
  if (Array.isArray(stages) && wanted.length === 0) return { changed: false, notes, warnings, next: '' }
  const rules = moduleStageRulesOf(draft, wanted, ruleIds)
  const order = new Map(MODULE_STAGES.map((stage, index) => [stage, index]))
  const byStage = new Map()
  for (const rule of rules) {
    const stage = String(rule.stage)
    const list = byStage.get(stage) ?? []
    list.push(rule)
    byStage.set(stage, list)
  }
  let changed = false
  for (const stage of [...byStage.keys()].sort((left, right) => order.get(left) - order.get(right))) {
    const list = byStage.get(stage)
    const rule = list[0]
    if (stage === 'alignment') {
      // Alignment is a discussion check: `slice-start` only prints a reminder, so skipping it has no
      // state to write and the records are simply spent.
      for (const record of list) consumeModuleStageRule(record, at)
      changed = true
      notes.push('对齐阶段只是提醒，不拦流程：这条跳过已经记下，不需要改状态')
      continue
    }
    const outline = isPlainObject(draft.outline) ? draft.outline : {}
    const status = String(outline.status ?? 'none')
    const slices = Array.isArray(draft.slices) ? draft.slices : []
    let applied = false
    if (status === 'skipped') {
      consumeModuleStageRule(rule, at)
      applied = true
      notes.push('阶段大纲已经按用户要求跳过，这条跳过记录也用掉了')
    } else if (status === 'approved') {
      if (outline.source === 'workflow' || outline.source === 'skip') {
        consumeModuleStageRule(rule, at)
        applied = true
        notes.push('这个模块按模式本来就不写阶段大纲，跳过记录已经记下')
      } else {
        warnings.push('阶段大纲已经由用户批准，跳过不会撤掉已经批准的大纲；后面的 Slice 照常按大纲走')
      }
    } else if (stage === 'outline') {
      if (status === 'draft') {
        // The plan already exists. Nothing is rewritten; the stage skip can only lift the approval
        // gate, so the imported outline stays a draft with its approval marked as skipped.
        applied = outline.approvalSkipped === true
          ? false
          : markOutlineApprovalSkipped(draft, { rule, at, userQuote })
        if (applied) {
          notes.push('阶段大纲已经导入，跳过不会删掉已有的 Slice；这次按「批准已跳过」处理，大纲仍是草稿')
        } else {
          warnings.push('阶段大纲已经导入且批准已跳过，这次跳过没有新的可生效内容')
        }
      } else if (slices.length > 0) {
        // A plan exists without a stored outline (nothing to rewrite): record that no outline was written.
        draft.outline = {
          status: 'skipped',
          approvedAt: null,
          approvalQuote: null,
          source: 'skip',
          skippedAt: String(at ?? ''),
          skipRuleId: typeof rule?.id === 'string' ? rule.id : null,
          skipQuote: String(rule?.userQuote ?? userQuote ?? '')
        }
        applied = true
        notes.push('阶段大纲按用户要求跳过；已有的 Slice 保持原样，不会被删掉')
      } else {
        applied = markOutlineSkipped(draft, { rule, at, userQuote, options })
        if (applied) {
          notes.push('阶段大纲按用户要求跳过：没有大纲可写，已经按契约准备好 S01（下一步 slice-start 直接开始）')
        }
      }
    } else if (status === 'draft') {
      applied = outline.approvalSkipped === true
        ? false
        : markOutlineApprovalSkipped(draft, { rule, at, userQuote })
      if (applied) {
        notes.push('大纲批准按用户要求跳过：大纲仍是草稿，没有记成用户批准；下一步直接 slice-start 开始 S01')
      } else {
        warnings.push('大纲批准已经按用户要求跳过，这次没有新的可生效内容')
      }
    } else {
      notes.push('大纲还没有导入，跳过已经登记；导入大纲后批准环节会直接跳过')
    }
    if (applied) {
      changed = true
      for (const record of list) consumeModuleStageRule(record, at)
      if (stage === 'outline') {
        // Nothing is left to approve once the outline stage itself is skipped.
        for (const record of moduleStageRulesOf(draft, ['outline-approve'])) consumeModuleStageRule(record, at)
      }
    }
  }
  return { changed, notes, warnings, next: changed ? moduleStageNextOf(draft) : '' }
}

/**
 * Fill the module-level stages a new flow mode needs. A direct mode needs its single Slice and no
 * outline approval; `C` needs the outline stage in front of the plan, unless the user explicitly
 * skipped it. Work that already started, baselines, acceptances and earlier skip records are never
 * rewritten: only a plan that never started is replaced.
 *
 * The caller writes `module.workflow` and `workflowHistory`; this function writes `outline`, `slices`,
 * `directStart` / `directStartArchive` and, when it fills the missing approval stage, one skip record
 * with `source: 'upgrade'` (so switching back to `C` can take it back).
 * @param draft - the module draft inside an `updateModule` mutation
 * @param options - `{ from, to, userQuote, at }`
 * @returns `{ changed, notes, warnings, directStart }`
 */
export function applyWorkflowUpgrade(draft, { from = null, to = null, userQuote = '', at = '' } = {}) {
  const notes = []
  const warnings = []
  const target = normalizeMode(to)
  if (!isPlainObject(draft) || target === null) {
    return { changed: false, notes, warnings, directStart: false }
  }
  const slices = Array.isArray(draft.slices) ? draft.slices : []
  const outline = isPlainObject(draft.outline) ? draft.outline : { status: 'none' }
  const outlineReady = outlineReadyForSlices(draft)
  const started = startedSlicesOf(draft)
  let changed = false
  let directStart = false
  if (target !== 'C') {
    if (slices.length === 0 && !outlineReady) {
      const built = directStartStateOf({ ...startOptionsOf(draft), at, source: 'workflow' })
      draft.outline = built.outline
      draft.slices = [built.slice]
      draft.directStart = built.directStart
      delete draft.directStartArchive
      directStart = true
      changed = true
      notes.push('这个模块还没有大纲和 Slice，已经按新模式准备好 S01：不用再写阶段大纲，直接 slice-start 开始这一片')
    } else if (!outlineReady) {
      // A `C` draft exists and nothing started: the missing approval stage is filled with the user's
      // own words for this mode change, recorded as a skip, never as an approval.
      const [rule] = recordSkip(draft, {
        stages: ['outline-approve'], scope: 'module', userQuote, at, source: 'upgrade'
      })
      changed = markOutlineApprovalSkipped(draft, { rule: rule ?? null, at, userQuote })
      notes.push('大纲草稿保留着，改走直接流程后不再需要用户批准：批准环节按用户这次换模式的要求记为跳过（不是批准）')
    }
    if (started.length > 0) {
      warnings.push(`已经开始的部分保持现状：${started.join('、')}；新模式只决定还没到的阶段`)
    }
  } else {
    const upgradeRule = moduleStageRulesOf(draft, ['outline-approve'])
      .find((rule) => rule?.source === 'upgrade')
    if (outline.approvalSkipped === true && upgradeRule !== undefined) {
      // Switching back to `C` restores the approval stage this mode change filled in: the generated
      // rule is revoked with the user's words, and the outline is a draft again.
      revokeSkip(draft, { ruleId: String(upgradeRule.id ?? ''), userQuote, at })
      const restored = { ...outline }
      delete restored.approvalSkipped
      delete restored.approvalSkippedAt
      delete restored.approvalSkipRuleId
      delete restored.approvalSkipQuote
      draft.outline = restored
      changed = true
      notes.push('换回 C 之后大纲批准重新需要用户确认：上次换模式顺手跳过的那条记录已经按用户要求撤销')
    } else if ((outline.status === 'approved' && (outline.source === 'workflow' || outline.source === 'skip'))
      || outline.status === 'skipped') {
      if (started.length === 0) {
        if (isPlainObject(draft.directStart)) draft.directStartArchive = draft.directStart
        draft.outline = { status: 'none', approvedAt: null, approvalQuote: null }
        draft.slices = []
        delete draft.directStart
        // The old direct start said "no outline"; `C` needs one again, so the module-level rules that
        // skipped it are taken back with the user's words for this change.
        for (const rule of moduleStageRulesOf(draft, ['outline', 'outline-approve'])) {
          revokeSkip(draft, { ruleId: String(rule.id ?? ''), userQuote, at })
        }
        changed = true
        notes.push('换成 C 之后要重新写阶段大纲：原来直接开始的那一片还没开工，已经清掉；下一步让 Designer 写大纲')
      } else {
        warnings.push(`已经开工的 ${started.join('、')} 保持现状：C 的阶段大纲不能补在已经开始的工作前面`)
      }
    }
  }
  return { changed, notes, warnings, directStart }
}

/**
 * Action `init`: create the module directory with `module.json` and `module.md`.
 *
 * A module started in `C` keeps the flow it always had: an outline is imported and approved before the
 * first Slice. Every other mode starts directly at `S01`, whose range comes from `paths` / `focus` /
 * `reviewTier`; no stage outline is invented for it, and a mode that chooses `C` later replaces this
 * single Slice with the outline the Designer returns.
 * @param params - tool parameters (`moduleDir`, `title`, `goal`, `workspaces`, `projectRoot`, optional
 *   `workflow`, `paths`, `focus`, `reviewTier`, `userQuote`, `stages`, `skipScope`, ...)
 * @param context - action context (`now`, `config`, optional `git` / `insideGit` / `p4` probes, and
 *   `moduleDirSource` from the tool call)
 * @returns the action result with a Chinese summary, the flow mode, the main workspace and the exclude state
 */
export async function init(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const title = requireText(params, 'title')
  const goal = requireText(params, 'goal')
  const nonGoals = params.nonGoals === undefined ? [] : [...requireStringList(params.nonGoals, 'nonGoals')]
  const acceptance = params.acceptance === undefined ? [] : [...requireStringList(params.acceptance, 'acceptance')]
  const workflow = initWorkflowOf(params, context?.config)
  const originalRequest = typeof params.userQuote === 'string' && params.userQuote.trim() !== ''
    ? params.userQuote.trim()
    : null
  const directPaths = initPathsOf(params.paths)
  const directOptions = initDirectOptionsOf(params)
  const skipPreset = initSkipPresetOf(params)
  if (skipPreset !== null && originalRequest === null) {
    fail('参数 stages 是用户要求跳过阶段的记录，必须同时传 userQuote 记下用户原话')
  }
  const normalized = await normalizeWorkspaces(params.workspaces, context, moduleDir, {
    projectRoot: params.projectRoot,
    primaryWorkspace: params.primaryWorkspace,
    moduleDirSource: context?.moduleDirSource
  })
  const workspaces = normalized.workspaces
  const at = currentTime(context)
  const moduleName = basename(toSlash(resolveAbsolute(moduleDir)))
  // Isolation stands before the first module file: a directory that is not ignored yet would show up
  // in the product repository the moment module.json lands, and a refusal here leaves nothing behind.
  const isolation = normalized.projectLocal === null
    ? { exclude: null, p4Isolation: null }
    : await ensureProjectIsolation({
      projectLocal: normalized.projectLocal, host: normalized.hostWorkspace, context
    })
  const direct = workflow !== 'C'
  const startState = direct
    ? directStartStateOf({
      title,
      goal,
      acceptance,
      paths: directPaths ?? [],
      focus: directOptions.focus,
      reviewTier: directOptions.reviewTier,
      workspace: normalized.primaryWorkspace,
      at,
      source: 'workflow'
    })
    : null
  const draft = {
    schemaVersion: 1,
    module: moduleName,
    primaryWorkspace: normalized.primaryWorkspace,
    title,
    createdAt: at,
    updatedAt: at,
    contract: { goal, nonGoals, acceptance, asOf: null, decisions: [] },
    workspaces: Object.fromEntries(workspaces.map((workspace) => [workspace.name, workspace])),
    // A direct mode needs no stage outline: the one Slice is the plan. Its synthetic `approved` carries
    // no approval quote, because nobody approved an outline. `C` keeps the old empty outline and waits
    // for the Designer, unless the user already said the outline stage is not needed.
    outline: startState === null
      ? { status: 'none', approvedAt: null, approvalQuote: null }
      : startState.outline,
    workflow,
    originalRequest,
    ...(startState === null ? {} : { directStart: startState.directStart }),
    slices: startState === null ? [] : [startState.slice],
    backlog: []
  }
  const presetNotes = []
  if (skipPreset !== null) {
    // A `slice` scope needs a Slice to name. Before an outline exists there is none, and storing the
    // rule with no slice id would silently make it speak about every Slice of the module.
    if (skipPreset.scope === 'slice' && startState === null) {
      fail('init 时模块还没有 Slice，skipScope 不能用「这一片」：要整份计划跳过请用 skipScope: module，'
        + '或者等大纲导入后用 skip 带 sliceId')
    }
    const moduleStages = skipPreset.stages.filter(isModuleStage)
    const sliceStages = skipPreset.stages.filter((stage) => !isModuleStage(stage))
    const moduleRuleIds = []
    if (moduleStages.length > 0) {
      // A module-level stage has no Slice to belong to, so its record never names one. The requested
      // scope is kept (`once` stays one occurrence), except for `slice`, which cannot bind a Slice here.
      moduleRuleIds.push(...recordSkip(draft, {
        stages: moduleStages,
        scope: skipPreset.scope === 'slice' ? 'module' : skipPreset.scope,
        userQuote: originalRequest,
        at,
        source: 'init'
      }).map((rule) => rule.id))
    }
    if (sliceStages.length > 0) {
      recordSkip(draft, {
        stages: sliceStages,
        scope: skipPreset.scope,
        sliceId: skipPreset.scope === 'module' || startState === null ? null : 'S01',
        userQuote: originalRequest,
        at,
        source: 'init'
      })
    }
    // `auto` may still decide the work needs the full flow: its module-level rules stay pending so a
    // generated `C` outline can honour them. Every other mode decides the module stages right here.
    if (moduleStages.length > 0 && workflow !== 'auto') {
      const applied = applyModuleStageSkip(draft, {
        stages: moduleStages,
        ruleIds: moduleRuleIds,
        userQuote: originalRequest,
        at,
        options: {
          title,
          goal,
          acceptance,
          paths: directPaths ?? [],
          focus: directOptions.focus,
          reviewTier: directOptions.reviewTier,
          workspace: normalized.primaryWorkspace
        }
      })
      presetNotes.push(...applied.notes, ...applied.warnings.map((warning) => `提醒：${warning}`))
    }
  }
  const created = await createModule(moduleDir, draft)
  const workspaceText = workspaces.map((workspace) => `${workspace.name}（${workspace.vcs}）`).join('、')
  const lines = [
    `已建好模块「${title}」（目录：${moduleDir}；工作区：${workspaceText}；主工作区：${normalized.primaryWorkspace}）。`
  ]
  const excludeLine = excludeSummary(isolation.exclude)
  if (excludeLine !== null) lines.push(excludeLine)
  if (isolation.p4Isolation !== null) {
    lines.push(`提醒：P4 工作区没有可写的忽略文件，请不要对 ${normalized.projectLocal.relDir} 执行 p4 add 或 reconcile；`
      + '插件会在取基线和检查时用 p4 opened 拦下已经打开进 changelist 的模块路径。')
  }
  lines.push(`流程模式：${modeTextOf(workflow)}。`)
  const outlineSkipped = draft.outline?.status === 'skipped'
  if (direct || outlineSkipped) {
    const described = [
      directPaths === null || directPaths.length === 0 ? null : `范围 ${directPaths.join('、')}`,
      `侧重 ${directOptions.focus}`,
      directOptions.reviewTier === null ? null : `审查档位 ${directOptions.reviewTier}`
    ].filter((item) => item !== null)
    lines.push(`已经准备好 S01（${described.join('，')}）；阶段大纲${outlineSkipped ? '按用户要求跳过' : '不用写'}，`
      + '下一步直接调用 slice-start 开始这一片。')
  } else {
    lines.push('下一步：让 Designer 写阶段大纲，然后调用 outline-ingest 导入。')
    if (directPaths !== null || params.focus !== undefined || params.reviewTier !== undefined) {
      lines.push('提醒：paths / focus / reviewTier 只在非 C 模式的直接开始里生效，C 模式按大纲走，这几个参数没有使用。')
    }
    if (skipPreset !== null && skipPreset.stages.includes('outline-approve')) {
      lines.push('已按用户原话登记跳过大纲批准：大纲导入后批准环节直接跳过，不用再调用 outline-approve。')
    }
  }
  if (skipPreset !== null) {
    lines.push(`已按用户原话登记预设跳过：${skipPreset.stages.map((stage) => stageTextOf(stage)).join('、')}`
      + `（${skipPreset.scope === 'module' ? '整个模块' : skipPreset.scope === 'slice' ? '这一片' : '只这一次'}）。`)
  }
  lines.push(...presetNotes)
  return {
    ok: true,
    action: 'init',
    moduleDir,
    revision: created.module.revision,
    workflow,
    originalRequest,
    primaryWorkspace: normalized.primaryWorkspace,
    outline: draft.outline,
    outlineReady: outlineReadyForSlices(draft),
    exclude: isolation.exclude,
    ...(isolation.p4Isolation === null ? {} : { p4Isolation: isolation.p4Isolation }),
    text: withDocWarning(lines.join(''), created.docWarning)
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
  // A waived Slice never had a Designer task: rebuilding one would hand out a task whose task book
  // was never written, so the board is left alone until the design is handed in.
  if (status === 'designing' && isWaivedSlice(slice)) return null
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
  // A Slice on the delivery protocol is coordinated on the native team board by the Lead: `status`
  // neither rebuilds the old fixed chain for it nor retries a completion on it. A record that exists
  // but cannot be read is reported instead of being treated as an old Slice.
  const collaboration = collaborationPlanOf(module)
  const boardNotes = []
  const boards = new Map()
  const boardsBefore = new Map()
  // Rebuilding the tasks that are still needed is best effort: a missing board or a disabled team
  // mode only becomes a note in the summary, never an error. Only a module that still has an old Slice
  // asks the old board anything: a module made of delivery Slice records is coordinated by the Lead on
  // the native board, so it neither probes the team switch nor reports an old-board warning.
  const agent = context?.exec?.agent
  const teams = context?.teams
  const probesLegacyBoard = collaboration.legacy.length > 0
  let teamEnabled = false
  let teamChecked = false
  if (probesLegacyBoard && agent !== undefined && agent !== null && teams !== null && typeof teams === 'object'
    && typeof teams.isEnabled === 'function') {
    try {
      teamEnabled = (await teams.isEnabled(agent)) === true
      teamChecked = true
    } catch (error) {
      boardNotes.push(`任务板这次没接上（${String(error?.message ?? error)}）；任务还能继续，修好后重新调用会再补任务。`)
    }
  }
  if (teamChecked && teamEnabled) {
    for (const slice of collaboration.legacy) {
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
  } else if (probesLegacyBoard && teamChecked) {
    boardNotes.push('团队模式还没开：下一次派发时会自动打开。')
  }
  for (const entry of collaboration.broken) boardNotes.push(entry.problem)
  // A result that was taken back but whose team task could not be completed is finished here: only the
  // completion is retried, never the result itself, and only for the session that took it back.
  const retriedPending = []
  if (teamChecked && teamEnabled) {
    for (const slice of collaboration.legacy) {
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
  const watchReport = dispatchWatchReportOf(module, config, currentTime(context))
  const attemptReport = attemptObservationReportOf(module, config, currentTime(context))
  const attemptLine = attemptObservationStatusText(attemptReport)
  // A module whose delivery attempts are all it has out must not also read "nothing is out" from the
  // old subagent line: that line only knows the old-flow watches, so it is left out when it has none
  // and the delivery line already answers what is running.
  const watchLine = watchReport.watches.length === 0 && attemptLine !== null
    ? null
    : dispatchWatchStatusText(watchReport)
  let text = renderStatus(module, config, {
    snapshotWarning,
    ...(watchLine === null ? {} : { dispatchWatchLine: watchLine }),
    ...(attemptLine === null ? {} : { deliveryAttemptLine: attemptLine })
  })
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
  const waiver = waiverSummaryOf(module)
  return {
    ok: true,
    action: 'status',
    revision,
    waiver: {
      moduleWaiver: waiver.moduleWaiver,
      moduleWaiverState: waiver.moduleWaiverState,
      waivedCount: waiver.waivedCount,
      revertedCount: waiver.revertedCount,
      waivedSlices: waiver.waivedSlices
    },
    text
  }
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

/** The next waiver number, counting both the current waiver and every one kept in the history. */
function nextWaiverIdOf(module) {
  const records = [
    ...(Array.isArray(module?.waiverHistory) ? module.waiverHistory : []),
    ...(module?.waiver !== null && typeof module?.waiver === 'object' ? [module.waiver] : [])
  ]
  let highest = 0
  for (const record of records) {
    const match = /^W(\d+)$/.exec(String(record?.id ?? ''))
    if (match !== null) highest = Math.max(highest, Number(match[1]))
  }
  return `W${String(highest + 1).padStart(2, '0')}`
}

/**
 * Read the optional `kind` of a decision. An unknown value is rejected instead of stored, because the
 * alignment check reads this one field; omitting it stores an empty string, so a decision that was
 * never classified stays readable and simply does not count as coverage.
 * @param params - the tool parameters
 * @returns one of `DECISION_KINDS`, or '' when the caller did not classify the decision
 */
function decisionKindParamOf(params) {
  const raw = params?.kind
  if (raw === undefined || raw === null || raw === '') return ''
  if (typeof raw !== 'string' || !DECISION_KINDS.includes(raw)) {
    fail(`参数 kind 只能是 ${DECISION_KINDS.join(' / ')} 之一；不传就按没有分类存`)
  }
  return raw
}

/**
 * Whether one recorded decision reaches a Slice, by the one scope rule `module-doc.js` owns: no
 * `affects` reaches every Slice, a named `affects` reaches only the ones it names. Asking that file for
 * the Slice decision list, instead of testing `affects` here, is what keeps the design-staleness flag,
 * the coverage count and the task books from ever disagreeing about which Slices a decision is about.
 * @param module - the module document or draft
 * @param sliceId - the Slice id
 * @param decisionId - the decision id to look for
 * @returns true when the decision is in the Slice scope
 */
function decisionReachesSlice(module, sliceId, decisionId) {
  const id = String(decisionId ?? '')
  return sliceDecisionsOf(module, sliceId).some((decision) => String(decision?.id ?? '') === id)
}

function contractTextOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * Bind the V2 contract stop(s) a decision explicitly proposes to resolve.
 *
 * Only an active `blocked` contract stop of an affected V2 Slice binds. A review stop binds the
 * contract-category issues of its active verification round; a drift stop binds the frozen basis; a
 * check-time contract question binds the stop itself. No other slice/issue is touched.
 * @param options - `{ module, affects, previousAsOf }`
 * @returns one binding per bound stop
 */
function contractStopBindingsOf({ module, affects, previousAsOf }) {
  const bindings = []
  for (const slice of Array.isArray(module?.slices) ? module.slices : []) {
    if (!isPlainObject(slice) || !affects.includes(slice.id) || !isTeamDelivery(slice)) continue
    if (slice.status !== 'blocked' || slice.blockedReason?.kind !== 'contract') continue
    const stop = isPlainObject(slice.blockedReason) ? slice.blockedReason : {}
    const verify = isPlainObject(slice.verify) && Array.isArray(slice.verify.groups) ? slice.verify : null
    const part = contractTextOf(verify?.part) || usageKey(slice)
    const round = Number.isInteger(verify?.round) ? verify.round : null
    const fromStatus = contractTextOf(stop.fromStatus)
    const reviewStop = fromStatus === 'verifying' && verify !== null
    const fixBasis = isPlainObject(slice.fixBasis) ? slice.fixBasis : null
    const frozen = isPlainObject(slice.frozenCases) ? slice.frozenCases : null
    const driftStop = !reviewStop && (fixBasis !== null || frozen !== null)
      && (fromStatus === 'checked' || fromStatus === 'reviewing')
    const boundIssues = reviewStop
      ? (Array.isArray(slice.issues) ? slice.issues : []).filter((issue) => isPlainObject(issue)
        && contractTextOf(issue.category) === 'contract'
        && !userContractDecidedOf(issue)
        && (contractTextOf(issue.part) === '' || contractTextOf(issue.part) === part))
        .map((issue) => ({
          id: contractTextOf(issue.id),
          status: contractTextOf(issue.status),
          issue: contractTextOf(issue.issue)
        }))
      : []
    bindings.push({
      sliceId: contractTextOf(slice.id),
      part,
      round,
      fromStatus,
      detail: contractTextOf(stop.detail),
      mode: reviewStop ? 'review' : driftStop ? 'drift' : 'check',
      reviewStop,
      issues: boundIssues,
      basis: {
        currentAsOf: previousAsOf ?? null,
        decisionBasisDecisionId: isPlainObject(slice.contractDecisionBasis)
          ? (contractTextOf(slice.contractDecisionBasis.decisionId) || null) : null,
        fixBasisContractAsOf: fixBasis !== null && Object.hasOwn(fixBasis, 'contractAsOf')
          ? (fixBasis.contractAsOf ?? null) : null,
        frozenContractAsOf: frozen !== null && Object.hasOwn(frozen, 'contractAsOf')
          ? (frozen.contractAsOf ?? null) : null,
        decisionBasisAsOf: isPlainObject(slice.contractDecisionBasis)
          ? (contractTextOf(slice.contractDecisionBasis.asOf) || null) : null
      },
      verifyGeneration: Number.isInteger(verify?.generation) ? verify.generation : null,
      verifyEvidenceVersion: contractTextOf(verify?.evidenceVersion)
    })
  }
  return bindings
}

/** Stable signature of the bound stops/issues/basis, compared again after the host answer. */
function contractBindingSignatureOf(bindings) {
  return JSON.stringify(bindings.map((binding) => ({
    sliceId: binding.sliceId,
    part: binding.part,
    round: binding.round,
    fromStatus: binding.fromStatus,
    detail: binding.detail,
    mode: binding.mode,
    issues: binding.issues,
    basis: binding.basis
  })))
}

/**
 * Split the bound stops into the concrete items the user has to decide one by one.
 *
 * A review stop with structured contract issues gets one target per issue, so approving one item can
 * never quietly stamp another one in the same part. A drift or check stop, or a review stop that did not
 * name any structured issue, gets one target for the stop itself. Only the bound stop is split; no
 * other slice or issue is ever added.
 * @param bindings - the bound stops returned by `contractStopBindingsOf`
 * @returns the approval targets in binding order
 */
function contractApprovalTargetsOf(bindings) {
  const targets = []
  for (const binding of bindings) {
    if (binding.mode === 'review' && binding.issues.length > 0) {
      for (const issue of binding.issues) {
        targets.push({ binding, issueId: issue.id === '' ? null : issue.id, issue })
      }
      continue
    }
    targets.push({ binding, issueId: null, issue: null })
  }
  return targets
}

/** The human-readable reference to one approval target: its concrete issue or the stop itself. */
function contractTargetRefOf(target) {
  return target.issueId === null ? '契约停' : `契约项 ${target.issueId}`
}

/** One line naming what the chosen target really is, with the stored issue text when there is one. */
function contractTargetTextOf(target) {
  if (target.issue === null) return '没有结构化到具体编号的契约项，这次只就这条契约停本身征求同意（以停因详情和旧依据为准）'
  return `${target.issueId}${target.issue.status === 'closed' ? '（已关闭）' : ''}：${target.issue.issue || '（没有写问题描述）'}`
}

/** The complete applied `replaces` relation: the replaced decision id and, when readable, its own text. */
function contractReplacesTextOf({ module, replaces }) {
  if (replaces === null || replaces === undefined || replaces === '') return '无'
  const prior = (Array.isArray(module?.contract?.decisions) ? module.contract.decisions : [])
    .find((item) => isPlainObject(item) && String(item?.id ?? '') === String(replaces))
  const oldText = isPlainObject(prior) && typeof prior.text === 'string' && prior.text.trim() !== ''
    ? `（旧决定正文：${prior.text}）`
    : ''
  return `${String(replaces)}${oldText}`
}

/**
 * The complete proposal as the human sees it: full decision body, full replacement relation, reason,
 * quote, scope and classification. Nothing here is shortened: the approval has to authorize exactly the
 * content that is recorded.
 * @param options - `{ module, moduleDir, revision, decision, nextId, replacesText }`
 * @returns the proposal lines
 */
function contractProposalLinesOf({ module, moduleDir, revision, decision, nextId, replacesText }) {
  const kindText = typeof decision.kind === 'string' && decision.kind.trim() !== ''
    ? decision.kind.trim()
    : '（未分类）'
  const exceptions = Array.isArray(decision.leakExceptions) && decision.leakExceptions.length > 0
    ? decision.leakExceptions.join('、')
    : '无'
  return [
    `模块：${String(module?.name ?? '')}（${moduleDir}）`,
    `计划代次：${Number.isInteger(module?.planGeneration) ? module.planGeneration : 1}`,
    `当前版本：${revision}（写入后成为 ${revision + 1}）`,
    `本次决定：${nextId}`,
    '本次决定正文（完整，不截断）：',
    String(decision.text ?? ''),
    `关联替代：${replacesText}`,
    `决定理由：${decision.reason}`,
    `用户原话：${decision.userQuote}`,
    `影响片：${decision.affects.length === 0 ? '（未指定，模块级）' : decision.affects.join('、')}`,
    `决定分类：${kindText}`,
    `编号例外：${exceptions}`
  ]
}

/** The bound stop and the pending contract basis, shown in both steps of the approval. */
function contractPendingBasisLinesOf(binding) {
  return [
    `受影响的 V2 契约停：${binding.sliceId}（第 ${binding.part}${binding.round === null ? '' : ` R${binding.round}`}，`
      + `停前状态 ${binding.fromStatus || '未知'}，停因：${binding.detail || '契约停'}）`,
    `待解契约依据：当前模块契约截至 ${binding.basis.currentAsOf ?? '尚未建立'}；`
      + `此前已批准的契约决定 ${binding.basis.decisionBasisDecisionId ?? '无'}（截至 ${binding.basis.decisionBasisAsOf ?? '无'}）；`
      + `修复冻结依据 ${binding.basis.fixBasisContractAsOf ?? '无'}；冻结用例依据 ${binding.basis.frozenContractAsOf ?? '无'}`
  ]
}

/**
 * The trusted non-approval single-select that names the scope when one stop has several pending items.
 *
 * The real host accepts exactly one blocking approval question per request and no multi-select. A
 * decision that would release several items therefore asks one plain single-select for the range first
 * (one concrete item, or the whole batch), and only then asks the one real approval for that exact range.
 * The selector shows the same complete proposal and every pending item, but it is not an approval: it
 * decides no content by itself.
 * @param options - `{ module, moduleDir, revision, decision, targets, callId, nextId, replacesText,
 *   indivisibleReplacement }`; when the proposal replaces an old decision of this Slice and several
 *   items are pending, the whole replacement cannot be split: only the explicit batch is allowed
 * @returns the generic single-select question
 */
function contractApprovalScopeQuestionOf({
  module, moduleDir, revision, decision, targets, callId, nextId, replacesText,
  indivisibleReplacement = false
}) {
  const options = targets.map((target) => {
    const base = target.issueId === null
      ? '只就这条契约停本身征求同意'
      : `${target.issueId}：${target.issue.issue || '（没有写问题描述）'}`
    return {
      label: `只批准${contractTargetRefOf(target)}`,
      description: indivisibleReplacement ? `${base}（本提案整体替代旧决定，单选会被拒绝）` : base
    }
  })
  options.push({
    label: `整批批准全部 ${targets.length} 项`,
    description: `一次授权全部 ${targets.length} 个待决项；只有在这里明确选择整批才会整批处理`
  })
  const itemLines = targets.map((target, index) => (
    `- 选项 ${index + 1}：${contractTargetRefOf(target)}（${contractTargetTextOf(target)}）`
  ))
  return {
    id: `${callId}#scope`,
    header: '契约决定范围',
    question: `这份契约决定要先明确范围：同段还有 ${targets.length} 个待决契约项，这次批准哪一项，或者整批？`,
    detail: [
      ...contractProposalLinesOf({ module, moduleDir, revision, decision, nextId, replacesText }),
      '',
      ...contractPendingBasisLinesOf(targets[0].binding),
      '',
      `同段待决项（共 ${targets.length} 个）：`,
      ...itemLines,
      `- 整批：一次授权全部 ${targets.length} 个待决项`,
      '',
      '这道题只选范围，不是审批本身；后面还会就选中的准确范围再问一次真实 approval。',
      ...(indivisibleReplacement
        ? [
          `注意：这份决定带 replaces（整体替代 ${replacesText}），同片还有 ${targets.length} 个待决项，整体替代不可拆分：`,
          `只允许明确选择“整批批准全部 ${targets.length} 项”再批准；单选某一项会被拒绝，未选中的项不会失去旧约。`,
          '要单项批准，请另提一份不带 replaces、范围独立的提案。'
        ]
        : ['选一项时，未选中的项保持待决，不会因为这份提案被关闭、盖章或替换；之后可以再用一份不同的提案单独审批。'])
    ].join('\n'),
    options
  }
}

/**
 * The one non-timed approval question for the chosen range, authorizing the exact complete proposal.
 *
 * The question carries the full target, the untruncated decision body and the full replacement relation
 * (one explicit range: the stop itself, one selected item, or the whole batch). Its approve/reject labels
 * are specific to that range, so an answer borrowed from another purpose or another range cannot match.
 * A single-target stop keeps the host call id as its question id; the two-step multi-item flow uses
 * `${callId}#contract` for its one approval question.
 * @param options - `{ module, moduleDir, revision, decision, targets, callId, nextId, replacesText, scopeKind }`
 * @returns the single approval question
 */
function contractApprovalQuestionOf({
  module, moduleDir, revision, decision, targets, callId, nextId, replacesText, scopeKind
}) {
  const first = targets[0]
  const single = scopeKind === 'single'
  const batch = scopeKind === 'batch'
  const targetRef = batch ? `本片全部 ${targets.length} 个待决契约项` : contractTargetRefOf(first)
  const approveLabel = batch ? `同意批准本片待决契约项整批（${targets.length} 项）` : `同意批准 ${targetRef}`
  const rejectLabel = batch ? `暂不批准本片待决契约项整批（${targets.length} 项）` : `暂不批准 ${targetRef}`
  const where = `${first.binding.sliceId}（第 ${first.binding.part}${first.binding.round === null ? '' : ` R${first.binding.round}`}，`
    + `停前状态 ${first.binding.fromStatus || '未知'}，停因：${first.binding.detail || '契约停'}）`
  const scopeLine = batch
    ? `本次批准范围：${first.binding.sliceId} 的全部 ${targets.length} 个待决契约项（整批，一次授权全部）。`
    : `本次批准范围：${first.binding.sliceId} 的${targetRef}（只针对这一项，不是整批）。`
  const effectLine = batch
    ? '获批后：这一片同段全部待决契约项一起关闭；旧轮结论作废并按新契约依据重新 check / review。'
    : first.binding.mode === 'review'
      ? '获批后：只关闭这一项；同段全部契约项都获批后才作废旧轮并按新依据重新 check / review。其余待决项保持待决，可之后再用另一份提案单独审批。'
      : first.binding.mode === 'drift'
        ? '获批后：只关闭这项契约停；旧冻结依据保留，按新依据重新 check 并重验本次修复。'
        : '获批后：按原恢复路径继续。'
  const targetLines = targets.map((target) => `这一项：${contractTargetTextOf(target)}`)
  const detail = [
    ...contractProposalLinesOf({ module, moduleDir, revision, decision, nextId, replacesText }),
    '',
    `受影响的 V2 契约停：${where}`,
    ...contractPendingBasisLinesOf(first.binding).slice(1),
    '',
    scopeLine,
    ...targetLines,
    effectLine,
    '以上目标、决定正文和关联替代就是写入后的全部内容：不会截断正文，也不会只写入一部分。',
    '只有明确同意才写入这条决定并解除范围内的契约项；弃答、拒绝、中断或期间现场变化都不写、不复用。',
    ...(single ? [] : ['这一步只处理上面选中的准确范围；没有选中的待决项本次不会被关闭、盖章或替换。'])
  ].join('\n')
  const question = batch
    ? `是否同意用这份完整决定一次批准 ${first.binding.sliceId} 的全部 ${targets.length} 个待决契约项（整批）？`
    : single
      ? '是否同意用本次决定解除上述 V2 契约停，并按新契约依据重新核实？'
      : `是否同意用本次决定只解除 ${first.binding.sliceId} 的${targetRef}（只针对这一项）？`
  return {
    id: single ? callId : `${callId}#contract`,
    header: '契约决定',
    question,
    detail,
    options: [
      {
        label: approveLabel,
        description: batch
          ? '同意并写入这次契约决定；同段全部待决项一起关闭'
          : `同意写入这次契约决定，并把${targetRef}记为已获用户决定；未选中的项不受影响`
      },
      {
        label: rejectLabel,
        description: batch
          ? '不同意；不写决定，全部待决项保持原样'
          : `本次不批准${targetRef}；这一项保持待决，不写决定`
      }
    ],
    intent: { kind: 'approval', approve: approveLabel, reject: rejectLabel }
  }
}

/** A human-readable refusal when the host approval call itself failed or was interrupted. */
function contractApprovalAskFailureOf(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = String(error?.message ?? error ?? '').trim()
  const suffix = message === '' ? '' : `（${message}）`
  if (code === 'DELEGATED_CALLER') {
    return '宿主认为这次调用来自委派/子智能体，不能替当前活根会话审批；不写契约决定'
  }
  if (code === 'CALLER_NOT_LIVE') {
    return '调用者不是当前活的根会话，宿主拒绝了这次人工审批；不写契约决定'
  }
  if (code === 'ASK_ABORTED' || code === 'ASK_CANCELLED' || code === 'ASK_TIMED_OUT') {
    return `审批没有拿到明确同意${suffix}；不写契约决定，也不解除停因`
  }
  return `宿主没能完成这次契约决定审批${suffix}；不写契约决定，也不解除停因`
}

/**
 * Read the answer to the non-approval scope selector strictly.
 *
 * The answer has to name the exact selector question once, with exactly one offered label and no extra
 * text. Missing, extra, duplicated, foreign or custom answers are ambiguous and refuse the whole call
 * before any real approval is asked; no natural-language text is ever parsed.
 * @param options - `{ selector, targets, answer }`
 * @returns `{ ok, batch, index, problem }`; `index` names the chosen target when not batch
 */
function contractScopeAnswerOf({ selector, targets, answer }) {
  if (!isPlainObject(answer) || !Array.isArray(answer.answers)) {
    return { ok: false, batch: false, index: null, problem: '宿主返回的范围答复格式不对；不写契约决定' }
  }
  if (answer.pending === true) {
    return { ok: false, batch: false, index: null, problem: '范围选择没有在本次调用里完成（没有返回明确答复）；不写契约决定' }
  }
  if (answer.answers.length === 0) {
    return { ok: false, batch: false, index: null, problem: '范围选择没有回答本次问题（弃答）；不写契约决定' }
  }
  if (answer.answers.length !== 1) {
    return { ok: false, batch: false, index: null, problem: '范围答复必须只对应本次唯一问题的一条回答（多答无效）；不写契约决定' }
  }
  const item = answer.answers[0]
  if (!isPlainObject(item) || item.id !== selector.id) {
    return { ok: false, batch: false, index: null, problem: '范围答复不是针对本次唯一问题；不写契约决定' }
  }
  const custom = item.custom
  if (custom !== undefined && custom !== null && (typeof custom !== 'string' || custom.trim() !== '')) {
    return { ok: false, batch: false, index: null, problem: '范围答复带了额外文字，不是这道单选题的明确选项；不写契约决定' }
  }
  if (!Array.isArray(item.selected) || item.selected.length !== 1) {
    return { ok: false, batch: false, index: null, problem: '范围答复必须明确单选一项，不能多选、空选或自相矛盾；不写契约决定' }
  }
  const chosen = item.selected[0]
  const labels = (Array.isArray(selector.options) ? selector.options : []).map((option) => option.label)
  const index = labels.indexOf(chosen)
  if (index < 0) {
    return { ok: false, batch: false, index: null, problem: '范围答复选择了这道题没有提供的选项；不写契约决定' }
  }
  if (index < targets.length) return { ok: true, batch: false, index, problem: '' }
  return { ok: true, batch: true, index: null, problem: '' }
}

/**
 * Read the answer to the one real approval question strictly.
 *
 * The answer has to name that exact question once, with exactly one of its own two labels and no extra
 * text. Missing, extra, duplicated, foreign, rejected or pending answers write nothing; one approval
 * question never carries a partial approval of some larger set.
 * @param question - the one approval question this call asked
 * @param answer - the host answer object
 * @returns `{ approved, problem }`
 */
function contractApprovalAnswerOf(question, answer) {
  if (!isPlainObject(answer) || !Array.isArray(answer.answers)) {
    return { approved: false, problem: '宿主返回的审批答复格式不对；不写契约决定' }
  }
  if (answer.pending === true) {
    return { approved: false, problem: '审批没有在本次调用里完成（没有返回明确答复）；不写契约决定' }
  }
  if (answer.answers.length === 0) {
    return { approved: false, problem: '审批没有回答本次问题（弃答）；不写契约决定，也不解除停因' }
  }
  if (answer.answers.length !== 1) {
    return { approved: false, problem: '审批答复必须只对应本次唯一问题的一条回答（多答无效）；不写契约决定' }
  }
  const item = answer.answers[0]
  if (!isPlainObject(item) || item.id !== question.id) {
    return { approved: false, problem: '审批答复不是针对本次唯一问题；不写契约决定' }
  }
  const custom = item.custom
  if (custom !== undefined && custom !== null && (typeof custom !== 'string' || custom.trim() !== '')) {
    return { approved: false, problem: '审批答复带了额外文字，不是这道审批问题的明确选项；不写契约决定' }
  }
  if (!Array.isArray(item.selected) || item.selected.length !== 1) {
    return { approved: false, problem: '审批答复必须明确二选一，不能多选、空选或自相矛盾；不写契约决定' }
  }
  const chosen = item.selected[0]
  if (chosen === question.intent.approve) return { approved: true, problem: '' }
  if (chosen === question.intent.reject) {
    return { approved: false, problem: '用户没有同意这次契约决定；不写契约决定，也不解除停因' }
  }
  return { approved: false, problem: '审批答复选择了这道问题没有提供的选项（不能借用别的用途的答复）；不写契约决定' }
}

/** The open stop record of one Slice, so a partial approval can keep its wording in sync. */
function openContractStopRecordOf(draft, sliceId) {
  const stops = Array.isArray(draft?.stops) ? draft.stops : []
  for (let index = stops.length - 1; index >= 0; index -= 1) {
    const stop = stops[index]
    if (isPlainObject(stop) && stop.resolvedAt == null
      && (stop.sliceId === undefined || stop.sliceId === sliceId)) return stop
  }
  return null
}

/**
 * Apply one approved decision to the bound V2 stop on the draft.
 *
 * Only the items the human explicitly approved are stamped with the new contract decision. When a review
 * stop still has items that were not approved, the stop stays in place (with its verification round and
 * its old evidence untouched) so each remaining item can be approved by a later decision; once every
 * item of the stop is approved the whole part's old review conclusions are voided (records kept as
 * history) and the Slice is parked for a full re-verification under the new contract. A drift stop keeps
 * the completed review that issued the fix and re-verifies the fix under the new basis. The old
 * evidence, review records and fix basis stay on record.
 */
function applyApprovedContractBinding({ draft, binding, decisionId, at, previousAsOf, callId, revision, approved }) {
  const target = (Array.isArray(draft?.slices) ? draft.slices : [])
    .find((slice) => isPlainObject(slice) && slice.id === binding.sliceId)
  if (!isPlainObject(target)) fail(`审批绑定的片 ${binding.sliceId} 在写入时找不到了；这次答复作废，不写契约决定`)
  if (target.status !== 'blocked' || target.blockedReason?.kind !== 'contract') {
    fail(`${binding.sliceId} 的契约停因在审批期间变化了；这次答复作废，不写契约决定`)
  }
  const priorBasis = isPlainObject(target.contractDecisionBasis) ? target.contractDecisionBasis : null
  if (priorBasis !== null) {
    target.contractDecisionHistory = [
      ...(Array.isArray(target.contractDecisionHistory) ? target.contractDecisionHistory : []), priorBasis
    ]
  }
  const fixBasis = isPlainObject(target.fixBasis) ? target.fixBasis : null
  target.contractDecisionBasis = {
    decisionId,
    asOf: decisionId,
    previousAsOf,
    at,
    ...(fixBasis !== null && Object.hasOwn(fixBasis, 'contractAsOf')
      ? { fixBasisContractAsOf: fixBasis.contractAsOf ?? null }
      : {})
  }
  const approvedIds = new Set((approved?.issueIds instanceof Set ? [...approved.issueIds] : [])
    .map(contractTextOf).filter((id) => id !== ''))
  const boundIds = new Set(binding.issues.map((issue) => issue.id).filter((id) => id !== ''))
  const stampIds = new Set([...boundIds].filter((id) => approvedIds.has(id)))
  if (stampIds.size > 0) {
    target.issues = (Array.isArray(target.issues) ? target.issues : []).map((issue) => {
      if (!isPlainObject(issue) || !stampIds.has(contractTextOf(issue.id))) return issue
      const decisionRecord = { decisionId, asOf: decisionId, at, previousAsOf }
      const priorDecision = isPlainObject(issue.contractDecision) ? issue.contractDecision : null
      const history = priorDecision === null
        ? (Array.isArray(issue.contractDecisionHistory) ? issue.contractDecisionHistory : [])
        : [...(Array.isArray(issue.contractDecisionHistory) ? issue.contractDecisionHistory : []), priorDecision]
      if (issue.status === 'closed') {
        return {
          ...issue,
          contractDecision: decisionRecord,
          ...(history.length > 0 ? { contractDecisionHistory: history } : {})
        }
      }
      return {
        ...issue,
        status: 'closed',
        outcome: 'user-decided',
        contractDecision: decisionRecord,
        ...(history.length > 0 ? { contractDecisionHistory: history } : {})
      }
    })
  }
  const allApproved = binding.mode !== 'review' || binding.issues.every((issue) => approvedIds.has(issue.id))
  if (binding.mode === 'review' && !allApproved) {
    // An explicit, item-level choice approved only part of the stop: the stop and its verification round
    // stay exactly where they are, and every remaining item can be decided on its own later. The open
    // stop record names what is still pending so the next call sees the same list.
    const remaining = [...boundIds].filter((id) => !approvedIds.has(id))
    const detail = `${contractTextOf(target.blockedReason?.detail) || binding.detail || '契约停'}；`
      + `用户已批准部分契约项，仍有契约项 ${remaining.join('、')} 待逐项确认`
    target.blockedReason = { ...target.blockedReason, detail }
    const openStop = openContractStopRecordOf(draft, binding.sliceId)
    if (openStop !== null) openStop.detail = detail
    return
  }
  if (binding.mode === 'review') {
    // The approved decision replaces the contract basis the whole part was reviewed against: every live
    // review round of this part becomes history (its evidence and grading stay on record), so the next
    // review starts as a full re-verification instead of taking an older round as its increment baseline.
    target.reviews = (Array.isArray(target.reviews) ? target.reviews : []).map((review) => {
      if (!isPlainObject(review) || review.invalidated === true) return review
      if (contractTextOf(review.part) !== binding.part) return review
      return {
        ...review,
        invalidated: true,
        invalidatedAt: at,
        invalidatedReason: '用户明确决定新契约，这一段的旧轮结论作废并按新依据重新核实'
      }
    })
    delete target.verify
    const lastCheck = (Array.isArray(target.checks) ? target.checks : []).at(-1) ?? null
    target.status = lastCheck?.passed === true ? 'checked' : 'review-ready'
    target.contractReverify = { decisionId, part: binding.part, at, mode: 'review' }
  } else if (binding.mode === 'drift') {
    target.reviews = (Array.isArray(target.reviews) ? target.reviews : []).map((review) => {
      if (!isPlainObject(review) || review.invalidated === true) return review
      if (contractTextOf(review.part) !== binding.part || review.ingestedAt != null) return review
      return {
        ...review,
        invalidated: true,
        invalidatedAt: at,
        invalidatedReason: '用户明确决定新契约，在途的原审查作废并按新依据重新审查'
      }
    })
    delete target.verify
    const lastCheck = (Array.isArray(target.checks) ? target.checks : []).at(-1) ?? null
    target.status = lastCheck?.passed === true ? 'checked' : 'review-ready'
    target.contractReverify = { decisionId, part: binding.part, at, mode: 'drift' }
  } else {
    target.status = binding.fromStatus === 'fixing' ? 'fixing' : 'implementing'
  }
  const resolved = resolveStop(
    draft, binding.sliceId,
    `记下决定 ${decisionId}（受信审批 ${callId}，版本 ${revision}）`, at
  )
  if (binding.mode === 'check' && resolved?.fromStatus !== undefined && resolved.fromStatus !== null) {
    target.status = resolved.fromStatus
  }
  target.blockedReason = null
}

/**
 * Action `decide`: append a decision and move the contract version. With `waiveDesign: true` the same
 * decision also switches on a module-level Designer waiver; with `waiveDesign: false` it revokes the
 * active one. Both write through the normal decision path, so the number and the user quote stay.
 * @param params - tool parameters (`moduleDir`, `text`, `reason`, `userQuote`, `affects`, `replaces`,
 *   optional `kind`, optional `leakExceptions`, optional `waiveDesign`)
 * @param context - action context
 * @returns the action result with the new decision id and the waiver state
 */
export async function decide(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const text = requireText(params, 'text')
  const reason = requireText(params, 'reason')
  const userQuote = requireText(params, 'userQuote')
  const kind = decisionKindParamOf(params)
  const affects = params.affects === undefined ? [] : [...requireStringList(params.affects, 'affects')]
  const replaces = params.replaces === undefined ? null : requireText(params, 'replaces')
  const leakExceptions = validateLeakExceptions(params.leakExceptions)
  const waiveDesign = params.waiveDesign
  if (waiveDesign !== undefined && typeof waiveDesign !== 'boolean') {
    fail('参数 waiveDesign 必须是 true 或 false')
  }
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
  const activeWaiver = activeModuleWaiverOf(current)
  // Turning a waiver on while one is still in force is only allowed when the caller names that very
  // decision in `replaces`: the old record is then revoked by the new decision instead of being
  // dropped, so the number and the user's own words stay in the history.
  const replacesActiveWaiver = activeWaiver !== null && replaces !== null
    && replaces === activeWaiver.decisionId
  if (waiveDesign === true && activeWaiver !== null && !replacesActiveWaiver) {
    fail(`这个模块已经有生效中的模块级豁免（${String(activeWaiver.id ?? '')}，决定 ${String(activeWaiver.decisionId ?? '')}）；`
      + `要换一条就传 replaces: '${String(activeWaiver.decisionId ?? '')}'，要取消就传 waiveDesign: false。`)
  }
  if (waiveDesign === false && activeWaiver === null) {
    fail('这个模块当前没有生效中的模块级豁免，不需要撤销。')
  }
  const exec = isPlainObject(context?.exec) ? context.exec : {}
  // The timestamp of an ordinary decision is read before the write; an approved contract decision moves
  // it to the moment the human really answered, after the host approval returns (never the moment the
  // question was asked, which would be wrong for a delayed answer).
  let at = currentTime(context)
  const previousAsOf = typeof current.contract?.asOf === 'string' && current.contract.asOf !== ''
    ? current.contract.asOf
    : null
  // A decision only releases a V2 contract stop through the trusted host approval seam, and only when
  // that stop, its specific issues and the pending contract basis are all bound into the question. A
  // bare `affects` or a normal decision is recorded without touching any stop. `waiveDesign` decisions
  // are ordinary decisions and are not gated or used to clear contract stops.
  const contractStopsBefore = waiveDesign === undefined
    ? contractStopBindingsOf({ module: current, affects, previousAsOf })
    : []
  let approvedBindings = []
  let approval = null
  let approvalWarning = null
  let deliveryGate = null
  if (contractStopsBefore.length > 0) {
    // One decision may not free several contract-stopped Slices at once: an `affects` list that reaches
    // more than one of them would turn one approval into a batch stamp. Each Slice needs its own
    // item-by-item decision.
    if (contractStopsBefore.length > 1) {
      fail(`这次决定的 affects 同时命中了多个片的 V2 契约停（${contractStopsBefore.map((binding) => binding.sliceId).join('、')}）：`
        + '一次决定只能为一个片逐项审批，不能拿一个批准或裸 affects 给多个片批量盖章；请分开记录决定')
    }
    const service = isPlainObject(context?.deliveryChoice) && typeof context.deliveryChoice.ask === 'function'
      ? context.deliveryChoice
      : null
    const callId = typeof exec.callId === 'string' ? exec.callId.trim() : ''
    const agent = isPlainObject(exec.agent) && typeof exec.agent.id === 'string' && exec.agent.id.trim() !== ''
      ? exec.agent
      : null
    if (service !== null && callId !== '' && agent !== null) {
      const targetSlice = (Array.isArray(current.slices) ? current.slices : [])
        .find((item) => isPlainObject(item) && item.id === contractStopsBefore[0].sliceId) ?? null
      // The human approval is not a project permission: the same synchronous, trusted project
      // authorization gate the controlled delivery writes use is asked at the entrance, with the real
      // caller/root identity and this target Slice. A missing or revoked grant refuses before any
      // question is asked; the entrance answer is checked again in the store's final synchronous select.
      const businessGrant = await deliveryBusinessGrantOf({ moduleDir, module: current, slice: targetSlice, context })
      if (businessGrant.problem !== '') {
        fail(`这次契约决定没有通过项目授权入口核对（${businessGrant.problem}）；这次没有发起契约审批，也没有写契约决定`)
      }
      if (businessGrant.gate === null) {
        fail('这次契约决定找不到可核对的受控片授权门；这次没有发起契约审批，也没有写契约决定')
      }
      deliveryGate = businessGrant.gate
      if (exec.signal?.aborted === true) fail('这次调用在发起契约审批前已经中断；不写契约决定')
      const nextId = nextDecisionId(current.contract?.decisions ?? [])
      const decisionProposal = { text, reason, userQuote, affects, replaces, kind, leakExceptions }
      const replacesText = contractReplacesTextOf({ module: current, replaces })
      const targets = contractApprovalTargetsOf(contractStopsBefore)
      // A decision that takes back an old decision of this Slice replaces it for the whole Slice; with
      // several items still pending that replacement is indivisible. Approving only one item would let
      // the whole-slice `replaces` revoke the old agreement for the items never approved, so only an
      // explicit whole-batch approval is accepted; a single item needs an independent proposal that does
      // not replace the old decision. A `replaces` naming a decision outside this Slice's scope does not
      // take anything back here and stays independent.
      const replacingDecision = replaces !== null
        && sliceDecisionsOf(current, contractStopsBefore[0].sliceId)
          .some((decision) => String(decision?.id ?? '') === replaces)
      const indivisibleReplacement = targets.length > 1 && replacingDecision
      let chosenTargets = targets
      let scopeKind = 'single'
      if (targets.length > 1) {
        // The real host accepts only one approval question per request, so a multi-item stop first asks
        // one trusted non-approval single-select for the range (one concrete item or the whole batch);
        // the one real approval then authorizes exactly that range and the complete proposal.
        const selector = contractApprovalScopeQuestionOf({
          module: current, moduleDir, revision: current.revision,
          decision: decisionProposal, targets, callId, nextId, replacesText, indivisibleReplacement
        })
        let scopeAnswer
        try {
          scopeAnswer = await service.ask({ agent, signal: exec.signal, questions: [selector] })
        } catch (error) {
          fail(contractApprovalAskFailureOf(error))
        }
        if (exec.signal?.aborted === true) {
          fail('选择契约范围时这次调用被中断（signal 已中止）；这次答复作废，不写契约决定')
        }
        const scoped = contractScopeAnswerOf({ selector, targets, answer: scopeAnswer })
        if (!scoped.ok) fail(scoped.problem)
        if (!scoped.batch && indivisibleReplacement) {
          fail(`这份契约决定带 replaces，整体替代同片尚未关闭的旧决定（${replaces}）：同段还有 ${targets.length} 个待决契约项时不可拆分，`
            + `只能明确选择“整批批准全部 ${targets.length} 项”后再批准；只批其中一项会让未选中的项也因整片撤销旧决定而失去旧约。`
            + '要单项批准，请另提一份不带 replaces、范围独立的提案。这次没有写入，旧决定仍生效')
        }
        chosenTargets = scoped.batch ? targets : [targets[scoped.index]]
        scopeKind = scoped.batch ? 'batch' : 'item'
      }
      const approvalQuestion = contractApprovalQuestionOf({
        module: current, moduleDir, revision: current.revision,
        decision: decisionProposal, targets: chosenTargets, callId, nextId, replacesText, scopeKind
      })
      if (exec.signal?.aborted === true) fail('这次调用在发起契约审批前已经中断；不写契约决定')
      let answer
      try {
        answer = await service.ask({ agent, signal: exec.signal, questions: [approvalQuestion] })
      } catch (error) {
        fail(contractApprovalAskFailureOf(error))
      }
      if (exec.signal?.aborted === true) {
        fail('审批过程中这次调用被中断（signal 已中止）；这次答复作废，不写契约决定')
      }
      const verdict = contractApprovalAnswerOf(approvalQuestion, answer)
      if (!verdict.approved) fail(verdict.problem)
      // The human really answered now: this is the approval time the decision and its basis record.
      at = currentTime(context)
      let after
      try {
        after = await readModule(moduleDir)
      } catch (error) {
        fail(`审批期间读不到模块状态（${String(error?.message ?? error)}）；这次答复作废，不写契约决定`)
      }
      if (after.revision !== current.revision) {
        fail(`审批期间模块版本发生了变化（${current.revision} → ${after.revision}）；这次答复作废，不写契约决定，也不复用`)
      }
      if (exec.signal?.aborted === true) {
        fail('审批结束后这次调用被中断（signal 已中止）；这次答复作废，不写契约决定')
      }
      const afterBindings = contractStopBindingsOf({ module: after, affects, previousAsOf })
      if (contractBindingSignatureOf(afterBindings) !== contractBindingSignatureOf(contractStopsBefore)) {
        fail('审批期间契约停因、具体问题或待解契约依据发生了变化；这次答复作废，不写契约决定')
      }
      approvedBindings = afterBindings
      const chosen = new Set(chosenTargets.map((target) => (
        target.issueId === null ? `stop:${target.binding.sliceId}` : `item:${target.binding.sliceId}:${target.issueId}`
      )))
      approval = {
        callId,
        revision: current.revision,
        decisionId: nextId,
        bindingSignature: contractBindingSignatureOf(afterBindings),
        scopeKind,
        targets: targets.map((target) => ({
          sliceId: target.binding.sliceId,
          issueId: target.issueId,
          approved: chosen.has(target.issueId === null
            ? `stop:${target.binding.sliceId}` : `item:${target.binding.sliceId}:${target.issueId}`)
        }))
      }
    } else {
      approvalWarning = {
        ids: contractStopsBefore.map((binding) => binding.sliceId),
        why: callId === ''
          ? '宿主没有给出本次调用的 callId'
          : (agent === null ? '拿不到当前根会话身份' : '当前工具实例没有安装受信审批能力')
      }
    }
  }
  // The approved items of one Slice, grouped for the write. A rejected item stays pending; at least one
  // item is approved when `approval` is set (the answer parser refuses an all-rejected answer; a stop
  // without structured issues is approved through its own stop-level target).
  const approvedBySlice = new Map()
  if (approval !== null) {
    for (const target of approval.targets) {
      if (!target.approved || target.issueId === null) continue
      const ids = approvedBySlice.get(target.sliceId) ?? new Set()
      ids.add(target.issueId)
      approvedBySlice.set(target.sliceId, ids)
    }
  }
  let updated
  try {
    updated = await updateModule(moduleDir, current.revision, (draft) => {
      if (!Array.isArray(draft.contract?.decisions)) {
        draft.contract = { ...(draft.contract ?? {}), decisions: [] }
      }
      const id = nextDecisionId(draft.contract.decisions)
      if (approval !== null && id !== approval.decisionId) {
        fail(`审批绑定的决定编号（${approval.decisionId}）和写入时的编号（${id}）对不上；这次答复作废，不写契约决定`)
      }
      draft.contract.decisions.push({
        id, text, reason, userQuote, kind, at, affects, replaces, leakExceptions
      })
      draft.contract.asOf = id
      let waiver = null
      if (waiveDesign === true) {
        const history = Array.isArray(draft.waiverHistory) ? [...draft.waiverHistory] : []
        const previous = draft.waiver !== null && typeof draft.waiver === 'object' && !Array.isArray(draft.waiver)
          ? draft.waiver
          : null
        if (previous !== null) {
          // Naming the decision that opened the old waiver revokes it: the record keeps the time, the
          // quote and the decision that ended it, and the new waiver is opened on top.
          history.push(replaces !== null && replaces === previous.decisionId
            ? {
              ...previous,
              active: false,
              revokedAt: at,
              revokeQuote: userQuote,
              revokedByDecisionId: id
            }
            : previous)
        }
        draft.waiverHistory = history
        waiver = {
          id: nextWaiverIdOf(draft),
          byUser: true,
          scope: 'all-slices',
          quote: userQuote,
          at,
          decisionId: id,
          active: true,
          revokedAt: null,
          revokeQuote: null,
          revokedByDecisionId: null
        }
        draft.waiver = waiver
      } else if (waiveDesign === false) {
        waiver = {
          ...draft.waiver,
          active: false,
          revokedAt: at,
          revokeQuote: userQuote,
          revokedByDecisionId: id
        }
        draft.waiver = waiver
      }
      for (const slice of draft.slices ?? []) {
        if (decisionReachesSlice(draft, slice?.id, id)
          && (slice.status === 'designing' || slice.status === 'designed')) {
          slice.designStale = true
        }
        // Releasing a contract stop deliberately reads a named `affects` only, which is not the scope the
        // staleness check above uses: a module-level decision that silently resumed every stopped Slice
        // would push a design nobody re-reviewed back into work, so the Lead releases those by hand.
        if (!affects.includes(slice?.id)) continue
        if (isTeamDelivery(slice)) {
          // A V2 contract stop is released only by an approved binding captured before this write; a
          // normal decision, a bare affects list or an unrelated decision never stamps or clears items.
          if (approval !== null) {
            const binding = approvedBindings.find((item) => item.sliceId === slice.id)
            if (binding !== undefined) {
              applyApprovedContractBinding({
                draft, binding, decisionId: id, at, previousAsOf,
                callId: approval.callId, revision: approval.revision,
                approved: { issueIds: approvedBySlice.get(slice.id) ?? new Set() }
              })
            }
          }
          continue
        }
        // The old generations and check-time contract questions keep their existing release path.
        if (slice.status === 'blocked' && slice.blockedReason?.kind === 'contract') {
          const resolved = resolveStop(draft, slice.id, `记下决定 ${id}`, at)
          slice.status = resolved?.fromStatus ?? slice.blockedReason?.fromStatus ?? 'implementing'
          slice.blockedReason = null
        }
      }
      return { id, waiver }
    }, approval === null || deliveryGate === null
      ? undefined
      : deliveryGate.optionsOf({
        // The last gate before the state write is the store's own synchronous select: it runs in the same
        // tick as the rename and is asked again before every retry. The same trusted project
        // authorization gate the controlled delivery writes use is asked again here on the locked source
        // record (the real caller/root and this target Slice), so a grant taken back while the approval
        // question was open stops publication without any interruption. After it, the cancellation and
        // the approval binding are checked against the locked original in that same last tick.
        select: (selection = {}) => {
          if (exec.signal?.aborted === true) {
            fail('契约决定发布前这次调用被中断（signal 已中止）；这次答复作废，不写契约决定')
          }
          const locked = contractStopBindingsOf({ module: selection?.original ?? null, affects, previousAsOf })
          if (contractBindingSignatureOf(locked) !== approval.bindingSignature) {
            fail('契约决定发布前受信绑定核对失败（停因、具体问题或待解契约依据变了）；这次答复作废，不写契约决定')
          }
          return 0
        }
      }))
  } catch (error) {
    if (approval !== null && error?.code === 'ERR_DELIVERY_BUSINESS_GATE') {
      fail(`契约决定发布前项目授权末核没通过（${String(error?.message ?? '')}）；这次答复作废，不写契约决定`)
    }
    if (approval !== null && /别的会话刚改过这个模块/.test(String(error?.message ?? ''))) {
      fail('审批后写入时发现模块又被别的会话改过（版本冲突）；这次答复作废，不复用；请重新读取 status 后再发起契约决定')
    }
    throw error
  }
  const { id, waiver } = updated.result
  const stale = (updated.module.slices ?? [])
    .filter((slice) => decisionReachesSlice(updated.module, slice?.id, id) && slice?.designStale === true)
  const parts = [
    `已记下决定 ${decisionIdTextOf({ id, kind })}：${text}。`,
    `契约版本现在是截至 ${id}。`
  ]
  if (waiveDesign === true && waiver !== null) {
    parts.push(`模块级设计豁免已经打开（${waiver.id}）：后面的 Slice 不传 userQuote 也可以跳过 Designer 派发，仍然要走 design-ingest、design-confirm 和检查审查。`)
    if (replacesActiveWaiver) {
      parts.push(`旧的模块级豁免 ${String(activeWaiver.id ?? '')} 已经按 replaces 撤销（由 ${id} 撤销），记录留在 waiverHistory 里。`)
    }
  }
  if (waiveDesign === false && waiver !== null) {
    parts.push(`模块级设计豁免 ${waiver.id} 已经撤销：后面的 Slice 恢复派 Designer，已经豁免过的片保留原记录。`)
  }
  if (approval !== null) {
    const approvedText = approval.targets
      .filter((target) => target.approved)
      .map((target) => `${target.sliceId}${target.issueId === null ? ' 的契约停' : ` 的 ${target.issueId}`}`)
    const pendingText = approval.targets
      .filter((target) => !target.approved && target.issueId !== null)
      .map((target) => target.issueId)
    const pendingStop = approval.targets.some((target) => !target.approved && target.issueId === null)
    const scopeText = approval.scopeKind === 'batch' ? '整批批准' : (approval.scopeKind === 'item' ? '按所选单项批准' : '逐项批准')
    parts.push(`已按宿主审批（callId ${approval.callId}，版本 ${approval.revision}）${scopeText} `
      + `${approvedText.join('、')}：`)
    if (pendingText.length > 0) {
      parts.push(`本次只批准所选范围；仍有契约项 ${pendingText.join('、')} 待用户逐项确认，V2 契约停保持；之后可以再用一份不同的提案单独审批这些未决项，已批准的项不再重复询问。`)
    } else if (pendingStop) {
      parts.push('契约停保持；之后再 decide 会重新就这条停审批。')
    } else if (approval.scopeKind === 'batch') {
      parts.push('整批待决契约项均已获批：旧轮结论作废或按新依据重新核实，下一步重新 check / review。')
    } else {
      parts.push('本片同段全部契约项均已获批：旧轮结论作废或按新依据重新核实，下一步重新 check / review。')
    }
  } else if (approvalWarning !== null) {
    parts.push(`注意：${approvalWarning.ids.join('、')} 仍在 V2 契约停；${approvalWarning.why}，`
      + '这次决定已照常记下，但没有解除停因，也没有给契约项盖章。')
  }
  if (stale.length > 0) {
    parts.push(`受影响的 ${stale.length} 个 Slice 需要重新出设计稿，等 Designer 更新后再 design-ingest。`)
  }
  parts.push('下一步：status 看看现在能做什么。')
  return {
    ok: true,
    action: 'decide',
    id,
    revision: updated.module.revision,
    waiver,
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

/**
 * Validate one incoming outline slice and expand it to the stored shape.
 *
 * This is exported because an `auto` Designer can answer with the whole staged outline instead of a
 * single design: the delivery side then stores exactly these records, so an outline that came out of
 * one automatic pass is validated by the same rules as a hand-written `outline-ingest` file.
 * @param raw - one incoming outline slice
 * @param index - position in the incoming list, which fixes its id
 * @param outline - `{ slices }` of the Slice records accepted so far, for the dependency check
 * @param workspaces - the module workspaces, by name
 * @param context - action context
 * @param generation - plan generation the Slice belongs to
 * @returns the stored Slice record
 */
export function normalizeOutlineSlice(raw, index, outline, workspaces, context, generation = 1) {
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
    // Which plan this Slice belongs to; a restarted module numbers its Slices from the first one again, and
    // the generation is what keeps the old child's name and the new one apart.
    generation,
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
 * Normalize a whole outline: the same rules as `normalizeOutlineSlice`, applied left to right so every
 * Slice can only depend on the ones before it.
 * @param source - `{ slices }` of the incoming outline
 * @param workspaces - the module workspaces, by name
 * @param context - action context
 * @param generation - plan generation the Slices belong to
 * @returns the stored Slice records
 */
function normalizeOutlineSlices(source, workspaces, context, generation = 1) {
  const raw = Array.isArray(source?.slices) ? source.slices : []
  if (raw.length === 0) fail('大纲里的 slices 不能为空')
  // The dependency check needs the whole incoming list: a Slice that names a later one must get the
  // specific "only earlier Slices" sentence, not "not in the outline".
  const view = { slices: raw.map((item) => ({ id: item?.id })) }
  return raw.map((item, index) => normalizeOutlineSlice(item, index, view, workspaces, context, generation))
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
  if (!isAbsolutePath(outlinePathParam)) fail('参数 outlinePath 必须是绝对路径')
  const outlinePath = resolveAbsolute(outlinePathParam)
  if (!isInside(outlinePath, moduleDir)) fail(`大纲文件必须放在模块目录里面：${moduleDir}`)
  const current = await readModule(moduleDir)
  if (current.outline?.status === 'approved') fail('大纲已经批准，不能再导入；要改大纲请开一个新的模块')
  if (current.outline?.status === 'skipped') {
    fail('大纲已经按用户要求跳过（这个模块按直接开始走）：要改回写大纲请新开一个模块，或者先用 unskip 撤销跳过再 replan')
  }
  // Importing replaces the whole plan, so it must never land on top of a Slice that already started.
  const started = startedSlicesOf(current)
  if (started.length > 0) {
    fail(`已经有 Slice 开工（${started.join('、')}），不能再导入大纲把它换掉；要改大纲请新开一个模块`)
  }
  const outline = await readOutline(outlinePath)
  if (!Array.isArray(outline?.slices) || outline.slices.length === 0) fail('大纲里的 slices 不能为空')
  const workspaces = isPlainObject(current.workspaces) ? current.workspaces : {}
  const generation = Number.isInteger(current.planGeneration) ? current.planGeneration : 1
  const slices = normalizeOutlineSlices(outline, workspaces, context, generation)
  const at = currentTime(context)
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    draft.slices = slices
    draft.outline = { status: 'draft', approvedAt: null, approvalQuote: null }
    // A skip the user registered before the outline existed (a preset, or a running `skip`) is due the
    // moment the draft lands: the approval stage is lifted here instead of waiting for another action.
    const applied = applyModuleStageSkip(draft, { stages: null, at })
    return { ids: slices.map((slice) => slice.id), notes: applied.notes, warnings: applied.warnings }
  })
  const result = isPlainObject(updated.result) ? updated.result : {}
  const after = updated.module
  const outside = slices.filter((slice) => slice.status === 'accepted')
  const approvalSkipped = after.outline?.approvalSkipped === true
  const parts = [
    `已导入 ${slices.length} 个 Slice：${slices.map((slice) => `${slice.id} ${slice.title}`).join('、')}。`,
    approvalSkipped
      ? '大纲还是草稿，但批准环节已经按用户要求跳过（没有记成用户批准）。'
      : '大纲状态是草稿。'
  ]
  if (outside.length > 0) {
    parts.push(`其中 ${outside.length} 个已经在大纲外做完，直接算验收：${outside.map((slice) => slice.id).join('、')}。`)
  }
  if (approvalSkipped) {
    parts.push('下一步：直接调用 slice-start 开始第一个 Slice。')
  } else {
    parts.push('下一步：和用户确认大纲后调用 outline-approve 批准。')
  }
  for (const note of Array.isArray(result.notes) ? result.notes : []) parts.push(`${note}。`)
  for (const warning of Array.isArray(result.warnings) ? result.warnings : []) parts.push(`提醒：${warning}。`)
  return {
    ok: true,
    action: 'outline-ingest',
    ids: result.ids ?? [],
    revision: after.revision,
    outline: after.outline ?? null,
    approvalSkipped,
    outlineReady: outlineReadyForSlices(after),
    notes: result.notes ?? [],
    text: withDocWarning(parts.join(''), updated.docWarning)
  }
}

/**
 * Action `outline-approve`: move the outline from draft to approved.
 *
 * A draft whose approval was skipped can still be approved for real: the user's words are recorded and
 * the skip record that the mode change generated is taken back. An outline the user skipped entirely
 * (`status: 'skipped'`) has nothing to approve and is refused.
 * @param params - tool parameters (`moduleDir`, `userQuote`)
 * @param context - action context
 * @returns the action result with a Chinese summary
 */
export async function outlineApprove(params = {}, context = {}) {
  const moduleDir = requireModuleDir(params)
  const userQuote = requireText(params, 'userQuote')
  const current = await readModule(moduleDir)
  const outlineStatus = current.outline?.status
  if (outlineStatus === 'skipped') {
    fail('大纲已经按用户要求跳过，没有可批准的大纲；要写大纲请新开一个模块，或者先 unskip 再 replan')
  }
  if (outlineStatus !== 'draft') {
    fail(`大纲现在还不能批准（状态：${outlineStateTextOf(current)}）；请先调用 outline-ingest 导入草稿`)
  }
  const at = currentTime(context)
  const updated = await updateModule(moduleDir, current.revision, (draft) => {
    const outline = { ...(draft.outline ?? {}), status: 'approved', approvedAt: at, approvalQuote: userQuote }
    // A real approval replaces any skipped approval: the markers and the record that produced them are
    // not kept as if the skip was still in force.
    delete outline.approvalSkipped
    delete outline.approvalSkippedAt
    delete outline.approvalSkipRuleId
    delete outline.approvalSkipQuote
    draft.outline = outline
    const revoked = revokeSkip(draft, { stages: ['outline-approve'], userQuote, at })
    return { revoked: revoked.map((rule) => String(rule.id ?? '')) }
  })
  const count = Array.isArray(current.slices) ? current.slices.length : 0
  const parts = [`大纲已批准（${count} 个 Slice）。下一步：用 slice-start 开始第一个 Slice。`]
  const revoked = Array.isArray(updated.result?.revoked) ? updated.result.revoked.filter((id) => id !== '') : []
  if (revoked.length > 0) parts.push(`原来登记的大纲批准跳过（${revoked.join('、')}）已经按这次批准撤销。`)
  return {
    ok: true,
    action: 'outline-approve',
    revision: updated.module.revision,
    text: withDocWarning(parts.join(''), updated.docWarning)
  }
}
/**
 * Store the staged outline an `auto` Designer answered with, as a draft. `auto` is the one mode whose
 * first design pass may decide that the work needs the full flow: the answer then carries
 * `{ workflow: 'C', slices: [...] }` instead of a single design.
 *
 * The module keeps the mode the Designer chose, so every later stage is judged by the same rules the
 * user originally delegated to; the Slices of the direct start are replaced by the real outline. A plan
 * that already left `planned` / `designing` is never overwritten. Module-level skips the user
 * registered earlier are applied in the same write, so a skipped approval starts the first Slice
 * directly; the answer says which case it is.
 *
 * The caller has already checked that the design belongs to this module state, so the revision it read
 * is passed in: a document another session changed meanwhile (a skip, an upgrade) is not overwritten by
 * a late outline, and the stale answer is refused instead.
 * @param moduleDir - absolute module directory
 * @param rawSlices - `slices` of the Designer's answer
 * @param options - `{ workflow, context, expectedRevision }`; `workflow` is the mode the Designer chose,
 *   `expectedRevision` the module revision the design was checked against
 * @returns `{ ids, workflow, revision, notes, warnings, approvalSkipped, outlineReady }`
 */
export async function applyGeneratedOutline(moduleDir, rawSlices, {
  workflow = 'C', context = {}, expectedRevision = null, deliveryGate = null
} = {}) {
  const mode = normalizeMode(workflow) ?? 'C'
  const current = await readModule(moduleDir)
  const revision = Number.isInteger(expectedRevision) ? expectedRevision : current.revision
  if (revision !== current.revision) {
    fail(`别的会话刚改过这个模块（版本 ${revision} → ${current.revision}），这份大纲对不上原来核对过的状态，没有收；`
      + '先调用 status 看现在的情况，再决定这份大纲还要不要')
  }
  if (typeof current.closedAt === 'string' && current.closedAt !== '') {
    fail(`这个模块已经结束了（${current.closedAt}）；要重新开始请用 replan`)
  }
  const started = (Array.isArray(current.slices) ? current.slices : [])
    .filter((slice) => !['planned', 'designing'].includes(String(slice?.status ?? 'planned')))
    .map((slice) => String(slice?.id ?? ''))
    .filter((id) => id !== '')
  if (started.length > 0) {
    fail(`已经有 Slice 真正开工（${started.join('、')}），不能再换成待批准大纲；要继续用 C 请先和用户商量怎么接`)
  }
  const workspaces = isPlainObject(current.workspaces) ? current.workspaces : {}
  const generation = Number.isInteger(current.planGeneration) ? current.planGeneration : 1
  const slices = normalizeOutlineSlices({ slices: rawSlices }, workspaces, context, generation)
  const at = currentTime(context)
  const updated = await updateModule(moduleDir, revision, (draft) => {
    draft.slices = slices
    draft.outline = { status: 'draft', approvedAt: null, approvalQuote: null, source: 'auto' }
    draft.workflow = mode
    const applied = applyModuleStageSkip(draft, { stages: null, at })
    return {
      ids: slices.map((slice) => slice.id),
      notes: applied.notes,
      warnings: applied.warnings
    }
  }, deliveryGate === null ? undefined : deliveryGate.optionsOf())
  const result = isPlainObject(updated.result) ? updated.result : {}
  const after = updated.module
  return {
    ids: result.ids ?? [],
    workflow: mode,
    revision: after.revision,
    notes: result.notes ?? [],
    warnings: result.warnings ?? [],
    approvalSkipped: after.outline?.approvalSkipped === true,
    outlineReady: outlineReadyForSlices(after),
    docWarning: updated.docWarning
  }
}
