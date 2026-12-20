/**
 * Where a module may live, and which directories of a product repository belong to modules instead of
 * to the product. Both answers come from read-only probes of the file system and of the real git top
 * level, so a caller can decide before it writes anything.
 *
 * Two things are deliberately separate here:
 *
 * - `probePath` answers "is this the same place I was told, without going through a link". A path that
 *   only looks like the expected one - a different case, a link, a junction, a short name - is never
 *   fixed up into an allowed place; the caller refuses instead.
 * - `productModuleDirs` answers "which first-level directories below the real `AIOut` folder of this
 *   repository are modules". The answer is a list of directories to keep out of a product snapshot,
 *   and it never depends on the repository's ignore rules: a rule that was just removed must not make
 *   a module directory look like product content.
 */

import { lstat, readdir, realpath, stat } from 'node:fs/promises'
import { basename, dirname, isAbsolute, join, resolve, win32 } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { pathKey, toSlash } from './fs-utils.js'
import { runGit } from './git.js'
import { MODULE_NAME, WINDOWS_RESERVED_NAME } from './ids.js'
import { p4Opened, p4Settings } from './p4.js'
import { resolveOpened } from './delivery-p4.js'
import { readModule } from './store.js'

/** Folder that holds project-local modules inside a product repository. */
export const PRODUCT_ROOT_NAME = 'AIOut'

/**
 * What one path really is, without following a link at the last segment.
 * @param absolutePath - path to look at
 * @returns `{ kind: 'directory' | 'file' | 'link' | 'other' | 'missing' }`
 * @throws when the file system refuses to answer for a reason other than "nothing there"
 */
async function statKind(absolutePath) {
  try {
    const info = await lstat(absolutePath)
    if (info.isSymbolicLink()) return { kind: 'link' }
    if (info.isDirectory()) return { kind: 'directory' }
    if (info.isFile()) return { kind: 'file' }
    return { kind: 'other' }
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { kind: 'missing' }
    throw error
  }
}

/**
 * Compare key of one workspace-relative path: forward slashes, no leading `./`, no trailing slash, and
 * lower case on Windows, where two spellings of one name are the same directory.
 * @param value - workspace-relative path
 * @returns the comparison key ('' when there is nothing left)
 */
function relativeKey(value) {
  const text = String(value ?? '').replace(/^\.\//, '').replace(/\/+$/, '')
  if (text === '') return ''
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * Which entry of `directories` holds `relativePath`, comparing whole path segments.
 *
 * Both sides are workspace-relative paths, so nothing here is resolved against the file system and no
 * spelling is repaired: an alias is simply not the module directory, and a name that merely starts with
 * the same letters (`mod` and `module`) is a different directory.
 *
 * Only `/` separates segments here, in **both** arguments. That matters for names git reports verbatim:
 * on a file system where a backslash may appear inside a name, `mod-a\manual.txt` is one product file
 * called that, not a file inside `mod-a`. A path a person wrote is normalized by the caller before it
 * gets here, so the slash a person types as a separator has already become `/`.
 * @param relativePath - workspace-relative path to test
 * @param directories - workspace-relative directories
 * @returns the matching directory, or null
 */
export function coversProtected(relativePath, directories) {
  const target = relativeKey(relativePath)
  if (target === '') return null
  for (const raw of Array.isArray(directories) ? directories : []) {
    const dir = relativeKey(raw)
    if (dir === '') continue
    if (target === dir || target.startsWith(`${dir}/`)) return raw
  }
  return null
}

/**
 * Which protected directory a file name would get in the way of by being its ancestor.
 *
 * This is a different question from `coversProtected`: a file recorded as `AIOut` sits **above** the
 * module directory `AIOut/mod-a` and would block that whole location, while `AIOut/product-notes.md`
 * and a range that names `AIOut/` are perfectly good product paths. Only the product index and the
 * product commit are asked this question - a range a person wrote keeps reaching the product files
 * below a parent directory.
 * @param name - one work-tree relative file name, exactly as git reported it
 * @param directories - workspace-relative directories
 * @returns the blocked directory, or null
 */
export function blocksProtected(name, directories) {
  const target = relativeKey(name)
  if (target === '') return null
  for (const raw of Array.isArray(directories) ? directories : []) {
    const dir = relativeKey(raw)
    if (dir === '') continue
    if (dir.startsWith(`${target}/`)) return raw
  }
  return null
}

/**
 * Where a path really is, including the segments that do not exist yet.
 *
 * The last segment is looked at without following a link, so a link is reported as a link and never as
 * the directory it points at. Missing segments are rebuilt on top of the real path of the nearest
 * directory that does exist; anything that is not "nothing there" - a broken link, no permission, a
 * file in the middle of the path - is an error, because treating such a segment as missing would let a
 * caller continue with a path it has not proved.
 * @param value - absolute path to probe
 * @returns `{Promise<{ input: string, real: string, exists: boolean, kind: string | null }>}`;
 *   `input` keeps the spelling it was given, `real` is the resolved spelling
 * @throws when the path is not absolute, or when a segment cannot be judged
 */
export async function probePath(value) {
  const raw = toSlash(String(value ?? ''))
  if (raw === '' || !isAbsolutePath(raw)) {
    throw new Error(`需要绝对路径才能判断位置：${raw}`)
  }
  // A Windows drive or UNC path on a POSIX host is walked with the Windows rules: the native
  // `dirname` would turn `D:` into the current directory instead of stopping at the drive root.
  const winStyle = !isAbsolute(raw)
  const input = toSlash(winStyle ? win32.resolve(raw) : resolve(raw))
  const missing = []
  let current = input
  let found = null
  for (;;) {
    const kind = await statKind(current)
    if (kind.kind !== 'missing') {
      found = { path: current, kind: kind.kind }
      break
    }
    const parent = winStyle ? toSlash(win32.dirname(current)) : dirname(current)
    if (parent === current) {
      throw new Error(`从根目录一路都不存在，没法判断位置：${input}`)
    }
    missing.unshift(winStyle ? win32.basename(current) : basename(current))
    current = parent
  }
  if (missing.length > 0 && found.kind !== 'directory' && found.kind !== 'link') {
    throw new Error(`${found.path} 不是目录，它下面的 ${missing.join('/')} 不可能是正常的路径`)
  }
  let real = toSlash(await realpath(found.path))
  if (missing.length > 0) {
    const info = await stat(real).catch(() => null)
    if (info === null || !info.isDirectory()) {
      throw new Error(`${found.path} 实际指向的 ${real} 不是目录，它下面的 ${missing.join('/')} 不可能是正常的路径`)
    }
    for (const segment of missing) {
      const next = `${real}/${segment}`
      if ((await statKind(next)).kind !== 'missing') {
        throw new Error(`${next} 已经存在，不能当成还没创建的位置`)
      }
      real = next
    }
  }
  return {
    input,
    real,
    exists: missing.length === 0,
    kind: missing.length === 0 ? found.kind : null
  }
}

/**
 * Whether a path is exactly the place it was named as, with no link or alias in between.
 *
 * This is the only form the project-local exception is granted in: a spelling change (`\` versus `/`,
 * a trailing slash) is fine because it names the same place, but a link, a junction or a name that
 * resolves somewhere else is not, even when it resolves to a directory that would otherwise be
 * allowed.
 * @param probe - value returned by `probePath`
 * @returns true when the named path and the real path are the same place
 */
export function isSamePlace(probe) {
  return pathKey(probe?.input ?? '') === pathKey(probe?.real ?? '')
}

/**
 * Real top level of the repository a work tree belongs to, as git itself reports it.
 * @param workTree - any directory inside the repository
 * @returns the top level directory, with forward slashes
 * @throws when git is missing or the directory is not inside a repository
 */
export async function gitTopLevel(workTree) {
  const root = toSlash(String(workTree ?? ''))
  let stdout
  try {
    ({ stdout } = await runGit(['rev-parse', '--show-toplevel'], { cwd: root }))
  } catch (error) {
    throw new Error(`读不出 ${root} 所在的 git 仓库顶层（${String(error?.message ?? error)}）；`
      + '没法判断这个仓库里有哪些模块目录，这一次不猜')
  }
  const top = toSlash(String(stdout ?? '').trim())
  if (top === '') {
    throw new Error(`${root} 没有可用的 git 顶层目录；没法判断这个仓库里有哪些模块目录，这一次不猜`)
  }
  return top
}

/**
 * What git says about a directory that is not inside a repository at all.
 *
 * Read from the English wording on purpose (`LC_ALL=C` below), so a translated git cannot turn a real
 * failure into this answer.
 */
const NOT_A_REPOSITORY = 'not a git repository'

/**
 * Ask git whether a directory is inside a repository, without failing when it is not.
 *
 * This is the question the parameter reader asks about a `projectRoot`: a directory that is not a
 * repository may still be a P4 workspace, so "not a repository" is an answer and not an error.
 *
 * Everything else is a real failure and has to reach the caller: a missing git executable (no git
 * project can be judged at all then), and any exit code 128 that is not git saying "this is not a
 * repository" - a repository git refuses to read because of its owner, a broken git directory, a bad
 * configuration. Such a directory may well be inside a repository, so reading it as "no repository"
 * would silently pick another module location; it is reported instead.
 * @param workTree - directory to ask about
 * @returns `{Promise<{ inside: boolean, top: string }>}`; `top` is '' when `inside` is false
 * @throws when git is missing, cannot start, or fails for a reason other than "not a repository"
 */
export async function tryGitTopLevel(workTree) {
  const root = toSlash(String(workTree ?? ''))
  let outcome
  try {
    outcome = await runGit(['rev-parse', '--show-toplevel'], {
      cwd: root, allowExitCodes: [0, 128], env: { LC_ALL: 'C' }
    })
  } catch (error) {
    throw new Error(`slice_module：问不出 ${root} 所在的 git 仓库顶层`
      + `（${String(error?.message ?? error)}）；没法判断项目目录在不在 git 仓库里，这一次不猜`)
  }
  if (outcome.code !== 0) {
    const detail = String(outcome.stderr ?? '').trim()
    if (detail.includes(NOT_A_REPOSITORY)) return { inside: false, top: '' }
    throw new Error(`slice_module：问不出 ${root} 所在的 git 仓库顶层`
      + `（git rev-parse --show-toplevel 退出码 ${outcome.code}${detail === '' ? '' : `：${detail}`}）；`
      + '没法判断项目目录在不在 git 仓库里，这一次不猜')
  }
  const top = toSlash(String(outcome.stdout ?? '').trim())
  if (top === '') return { inside: false, top: '' }
  return { inside: true, top }
}

/**
 * Real host directory of one workspace, without the `AIOut` part.
 *
 * A git workspace is asked for its own top level, so any directory of the repository answers the same
 * place. A P4 workspace answers the real path of its registered root, because P4 does not report a
 * useful client root here and the root may be a subdirectory of it.
 * @param workspace - workspace record of the module (`{ vcs, root }`)
 * @returns `<host root>` with forward slashes, or '' when the workspace has no root or no known vcs
 * @throws when a git top level or a P4 real directory cannot be read
 */
async function workspaceHostRoot(workspace) {
  const vcs = workspace?.vcs
  const root = toSlash(String(workspace?.root ?? '')).trim()
  if (root === '' || (vcs !== 'git' && vcs !== 'p4')) return ''
  if (vcs === 'git') return toSlash(await gitTopLevel(root))
  const probe = await probePath(root)
  if (probe.exists && probe.kind === 'directory' && isSamePlace(probe)) return probe.real
  throw new Error(`slice_module：P4 工作区根目录 ${probe.input} 不是一个真实存在的目录`
    + '（不能经过符号链接或目录联接）；没法判断项目内模块目录')
}

/**
 * Canonical `<hostRoot>/AIOut` folder of one workspace (git or p4).
 *
 * - git: `<gitTopLevel(root)>/AIOut`
 * - p4:  `<probePath(root).real>/AIOut` (requires an existing real directory that is the same place)
 * - empty root: ''
 * @param workspace - workspace record of the module (`{ vcs, root }`)
 * @returns the folder that holds project-local modules, or '' when the workspace has no root
 * @throws when the host root cannot be read
 */
export async function workspaceModulesRoot(workspace) {
  const hostRoot = await workspaceHostRoot(workspace)
  if (hostRoot === '') return ''
  return toSlash(join(hostRoot, PRODUCT_ROOT_NAME))
}

/**
 * Folder that holds project-local modules of the repository a work tree belongs to.
 *
 * The answer comes from git's own top level, never from the path that was handed in, so a caller
 * standing in a subdirectory of the repository still gets the one folder that belongs to it. A
 * workspace with no path has no repository to ask, and answers '' instead of guessing.
 * @param workspaceRoot - any directory inside the repository, or '' when there is none
 * @returns `<real top level>/AIOut`, with forward slashes and no trailing slash; '' for an empty
 *   workspace
 * @throws when git is missing or the directory is not inside a repository
 */
export async function projectModulesRoot(workspaceRoot) {
  const root = toSlash(String(workspaceRoot ?? ''))
  if (root === '') return ''
  return toSlash(join(await gitTopLevel(root), PRODUCT_ROOT_NAME))
}

/**
 * Single source of truth for "is `moduleDir` in the exact allowed project-local layout
 * `<hostRoot>/AIOut/<moduleName>` of `workspace`?".
 *
 * Both the parameter check of `init` (`requireExisting: false`) and the directory scan of a snapshot
 * (`requireExisting: true`) call this, so neither can grow a rule of its own.
 *
 * Checks, in order: the host root of the workspace (git top level, or the real P4 root), the
 * `<hostRoot>/AIOut` folder (real directory, not a link), the module directory (real directory, not a
 * link), an exact one-level parent, and a legal module name.
 * @param options - `{ workspace, moduleDir, requireExisting }`; `workspace` is a record with `vcs`
 *   and `root`, `requireExisting` says whether the `AIOut` folder and the module directory must
 *   already be on disk
 * @returns `{ allowed, hostRoot, layoutRoot, moduleDir, moduleName, relDir, code, reason }`; on
 *   refusal `moduleName` and `relDir` are '' and `reason` is a Chinese sentence a person can act on
 * @throws when the file system refuses to answer for a reason other than "nothing there"
 */
export async function assessProjectLocalModuleDir({
  workspace, moduleDir, requireExisting = false
} = {}) {
  const refuse = (code, reason, extra = {}) => ({
    allowed: false,
    hostRoot: extra.hostRoot ?? '',
    layoutRoot: extra.layoutRoot ?? '',
    moduleDir: extra.moduleDir ?? '',
    moduleName: '',
    relDir: '',
    code,
    reason
  })
  const vcs = workspace?.vcs
  if (vcs !== 'git' && vcs !== 'p4') {
    return refuse('vcs-unsupported', '只有 git 或 p4 工作区才有项目内模块目录')
  }
  const root = toSlash(String(workspace?.root ?? '')).trim()
  if (root === '') return refuse('root-missing', '工作区没有根目录，判断不了项目内模块目录')
  let hostRoot
  try {
    hostRoot = await workspaceHostRoot(workspace)
  } catch (error) {
    return refuse('root-unreadable', String(error?.message ?? error), { hostRoot: root })
  }
  if (hostRoot === '') return refuse('root-missing', '工作区没有根目录，判断不了项目内模块目录', { hostRoot: root })
  const layoutRoot = toSlash(join(hostRoot, PRODUCT_ROOT_NAME))
  let layoutProbe
  try {
    layoutProbe = await probePath(layoutRoot)
  } catch (error) {
    return refuse('layout-unreadable', `${layoutRoot} 没法判断：${String(error?.message ?? error)}`, {
      hostRoot, layoutRoot
    })
  }
  if (!isSamePlace(layoutProbe)) {
    return refuse('layout-link', `${layoutProbe.input} 不是真实目录，它实际指向 ${layoutProbe.real}；`
      + '项目内模块目录不能经过符号链接或目录联接', { hostRoot, layoutRoot: layoutProbe.real })
  }
  if (layoutProbe.exists && layoutProbe.kind !== 'directory') {
    return refuse('layout-not-directory', `${layoutProbe.input} 是普通文件，不是模块目录所在的文件夹`, {
      hostRoot, layoutRoot: layoutProbe.real
    })
  }
  if (requireExisting && !layoutProbe.exists) {
    return refuse('layout-missing', `${layoutProbe.input} 还没有创建`, { hostRoot, layoutRoot: layoutProbe.real })
  }
  const dir = toSlash(String(moduleDir ?? '')).trim()
  if (dir === '') return refuse('dir-missing', '没有给出模块目录', { hostRoot, layoutRoot: layoutProbe.real })
  let dirProbe
  try {
    dirProbe = await probePath(dir)
  } catch (error) {
    return refuse('dir-unreadable', `${dir} 没法判断：${String(error?.message ?? error)}`, {
      hostRoot, layoutRoot: layoutProbe.real
    })
  }
  if (!isSamePlace(dirProbe)) {
    return refuse('dir-link', `${dirProbe.input} 经过符号链接或目录联接，它实际指向 ${dirProbe.real}；`
      + '项目内模块目录必须是真实目录', { hostRoot, layoutRoot: layoutProbe.real, moduleDir: dirProbe.real })
  }
  if (dirProbe.exists && dirProbe.kind !== 'directory') {
    return refuse('dir-not-directory', `${dirProbe.input} 不是目录`, {
      hostRoot, layoutRoot: layoutProbe.real, moduleDir: dirProbe.real
    })
  }
  if (requireExisting && !dirProbe.exists) {
    return refuse('dir-missing', `${dirProbe.input} 还没有创建`, {
      hostRoot, layoutRoot: layoutProbe.real, moduleDir: dirProbe.real
    })
  }
  if (pathKey(dirname(dirProbe.real)) !== pathKey(layoutProbe.real)) {
    return refuse('not-one-level', `${dirProbe.real} 不在 ${layoutProbe.real} 的直接下一级；`
      + `项目内模块目录只能是 ${PRODUCT_ROOT_NAME}/<模块名> 这一层`, {
      hostRoot, layoutRoot: layoutProbe.real, moduleDir: dirProbe.real
    })
  }
  const name = basename(dirProbe.real)
  if (!MODULE_NAME.test(name)) {
    return refuse('bad-name', `模块目录名字「${name}」不是合法模块名：`
      + '以字母或数字开头和结尾，只含字母、数字、点、下划线和短横线', {
      hostRoot, layoutRoot: layoutProbe.real, moduleDir: dirProbe.real
    })
  }
  if (WINDOWS_RESERVED_NAME.test(name)) {
    return refuse('reserved-name', `模块目录名字「${name}」是 Windows 的保留设备名`, {
      hostRoot, layoutRoot: layoutProbe.real, moduleDir: dirProbe.real
    })
  }
  return {
    allowed: true,
    hostRoot,
    layoutRoot: layoutProbe.real,
    moduleDir: dirProbe.real,
    moduleName: name,
    relDir: `${PRODUCT_ROOT_NAME}/${name}`,
    code: null,
    reason: null
  }
}

/**
 * Whether a document really is a module state file, judged by the structure `init` writes: the format
 * version, a written revision, the contract and the Slice list. A JSON file that merely happens to hold
 * a `module` field and a workspace is not one, and must not be enough to make a whole directory vanish
 * from the product snapshot.
 * @param module - parsed `module.json`
 * @returns true when the document has the shape of a module state
 */
function isModuleState(module) {
  const contract = module?.contract
  return module?.schemaVersion === 1
    && Number.isInteger(module?.revision) && module.revision >= 1
    && Array.isArray(module?.slices)
    && contract !== null && typeof contract === 'object' && !Array.isArray(contract)
}

/** The module name a module document records, or '' when it records none. */
function storedModuleName(module) {
  const name = module?.module
  return typeof name === 'string' ? name.trim() : ''
}

/**
 * Whether one workspace of a module document is the same host as the one being scanned.
 *
 * A git workspace matches when its root is the same real top level. A P4 workspace matches when its
 * registered root is the same real directory, and the two recorded clients do not contradict each
 * other when both sides name one.
 * @param module - parsed `module.json`
 * @param vcs - 'git' or 'p4'
 * @param rootKey - `pathKey` of the host root being scanned
 * @param p4Client - client of the workspace being scanned, or ''
 * @returns true when the module document records this host
 */
function hasMatchingWorkspaceAt(module, vcs, rootKey, p4Client = '') {
  const workspaces = module?.workspaces
  if (workspaces === null || typeof workspaces !== 'object' || Array.isArray(workspaces)) return false
  const wantedClient = String(p4Client ?? '').trim().toLowerCase()
  return Object.values(workspaces).some((workspace) => {
    if (workspace?.vcs !== vcs) return false
    const root = typeof workspace?.root === 'string' ? workspace.root.trim() : ''
    if (root === '' || pathKey(root) !== rootKey) return false
    if (vcs !== 'p4') return true
    const recorded = typeof workspace?.p4?.client === 'string' ? workspace.p4.client.trim().toLowerCase() : ''
    return recorded === '' || wantedClient === '' || recorded === wantedClient
  })
}

/** An empty product path rule: no module directory was found. */
function emptyProductRule(top = null) {
  return { top, excludes: [], modules: [], skipped: [], note: null }
}

/**
 * Module directories of the host behind one workspace record.
 *
 * A git workspace asks its own top level, and a P4 workspace asks the real path of its registered
 * root. A workspace of any other kind has no host to scan, so the answer is "nothing to exclude" -
 * the range decides what enters the snapshot, exactly as before.
 * @param workspace - workspace record of the module (`{ vcs, root, p4? }`)
 * @param options - `{ currentModuleDir }`, the module directory this call works for
 * @returns the same shape as `productModuleDirs`
 */
export async function productModuleDirsOfWorkspace(workspace, { currentModuleDir = '' } = {}) {
  const vcs = workspace?.vcs
  if (vcs === 'git') {
    return productModuleDirs({ workspaceRoot: workspace.root, currentModuleDir })
  }
  if (vcs === 'p4') {
    const hostRoot = await workspaceHostRoot(workspace)
    if (hostRoot === '') return emptyProductRule()
    return scanProjectModules({
      hostRoot, vcs: 'p4', p4Client: workspace?.p4?.client ?? '', currentModuleDir
    })
  }
  return emptyProductRule()
}

/**
 * Module directories of the product repository behind one work tree.
 * @param options - `{ workspaceRoot, currentModuleDir }`
 * @returns the same shape as `scanProjectModules`
 * @throws when the repository or its `AIOut` folder cannot be read at all
 */
export async function productModuleDirs({ workspaceRoot, currentModuleDir = '' } = {}) {
  const root = toSlash(String(workspaceRoot ?? ''))
  if (root === '') return emptyProductRule()
  const top = await gitTopLevel(root)
  return scanProjectModules({ hostRoot: top, vcs: 'git', currentModuleDir })
}

/**
 * Module directories below `<hostRoot>/AIOut` of one workspace, shared by git and P4.
 *
 * Only first-level directories below the real `AIOut` folder are looked at, and every one of them is
 * judged with `assessProjectLocalModuleDir`, the same rule `init` uses. A directory counts only when
 * that rule allows it and it holds readable module state whose recorded name is the directory name and
 * which records a workspace at this same host.
 *
 * Nothing here can widen the answer by guessing: a folder that cannot be judged is reported in
 * `skipped` and is **not** excluded, so the caller can tell the person that a neighbour was not
 * identified instead of silently covering or uncovering product files.
 * The module directory this call works for is taken as a module as soon as it really sits at
 * `<hostRoot>/AIOut/<name>`, whether or not its state reads back: a module whose own state is
 * unreadable is refused instead of being quietly left out of the exclusion list, because guessing
 * there would mean letting its files into the product snapshot.
 * @param options - `{ hostRoot, vcs, p4Client, currentModuleDir }`
 * @returns `{Promise<{ top: string|null, excludes: string[], modules: object[], skipped: object[],
 *   note: string|null }>}`; `excludes` are workspace-relative directory paths
 * @throws when the host root or its `AIOut` folder cannot be read at all, or when the module this call
 *   works for sits below `AIOut` and its own state cannot be read
 */
async function scanProjectModules({ hostRoot, vcs, p4Client = '', currentModuleDir = '' } = {}) {
  const workspace = { vcs, root: hostRoot, p4: vcs === 'p4' ? { client: p4Client } : undefined }
  const layoutRoot = toSlash(join(String(hostRoot ?? ''), PRODUCT_ROOT_NAME))
  const layoutProbe = await probePath(layoutRoot)
  if (!layoutProbe.exists) {
    return emptyProductRule(toSlash(String(hostRoot ?? '')))
  }
  if (layoutProbe.kind !== 'directory' || !isSamePlace(layoutProbe)) {
    // A link or a plain file on that name is not a place modules live in, and its content is not part of
    // the product tree either, so there is nothing to exclude.
    return {
      top: toSlash(String(hostRoot ?? '')),
      excludes: [],
      modules: [],
      skipped: [],
      note: `${layoutProbe.input} 不是真实目录（可能是链接或普通文件），没有把它下面的东西当成模块目录`
    }
  }
  let listing
  try {
    listing = await readdir(layoutProbe.real, { withFileTypes: true })
  } catch (error) {
    throw new Error(`读不出仓库里的 ${layoutProbe.input}：${String(error?.message ?? error)}；`
      + '没法判断哪些目录是模块，这次不猜，也不开始写快照')
  }
  const layoutKey = pathKey(layoutProbe.real)
  const topKey = pathKey(hostRoot)
  const excludes = []
  const modules = []
  const skipped = []
  const known = new Set()
  const current = toSlash(String(currentModuleDir ?? ''))
  if (current !== '') {
    const assessment = await assessProjectLocalModuleDir({
      workspace, moduleDir: current, requireExisting: true
    })
    if (assessment.allowed) {
      try {
        await readModule(assessment.moduleDir)
      } catch (error) {
        throw new Error(`${assessment.moduleDir} 就在仓库的 ${PRODUCT_ROOT_NAME} 下面，但它的模块状态读不出来`
          + `（${String(error?.message ?? error)}）。读不出自己是不是模块，就没法保证它的文件不会进产品快照；`
          + '请先把这个模块的 module.json 修好再继续')
      }
      excludes.push(assessment.relDir)
      modules.push({ dir: assessment.moduleDir, name: assessment.moduleName })
      known.add(assessment.moduleName)
    }
  }
  for (const entry of [...listing].sort((left, right) => left.name.localeCompare(right.name))) {
    const name = entry.name
    if (!MODULE_NAME.test(name) || WINDOWS_RESERVED_NAME.test(name)) continue
    if (known.has(name)) continue
    const dir = join(layoutProbe.real, name)
    if (entry.isSymbolicLink()) {
      skipped.push({ dir: toSlash(dir), reason: '是链接或目录联接，没有当成模块目录' })
      continue
    }
    if (!entry.isDirectory()) continue
    const assessment = await assessProjectLocalModuleDir({ workspace, moduleDir: dir, requireExisting: true })
    if (!assessment.allowed) {
      if (assessment.code === 'dir-missing') continue
      skipped.push({ dir: toSlash(dir), reason: assessment.reason })
      continue
    }
    if (pathKey(dirname(assessment.moduleDir)) !== layoutKey) {
      skipped.push({ dir: toSlash(dir), reason: '不在 AIOut 的直接下一级，没有当成模块目录' })
      continue
    }
    const stateKind = await statKind(join(assessment.moduleDir, 'module.json'))
    if (stateKind.kind === 'missing') continue
    if (stateKind.kind !== 'file') {
      // Reading through a link would let data from outside decide that this product directory is a module,
      // and its real files would then disappear from the snapshot.
      skipped.push({
        dir: toSlash(dir),
        reason: 'module.json 不是这一层里的普通文件（可能是链接），没有当成模块目录'
      })
      continue
    }
    let module
    try {
      module = await readModule(assessment.moduleDir)
    } catch (error) {
      skipped.push({ dir: toSlash(dir), reason: String(error?.message ?? error) })
      continue
    }
    if (!isModuleState(module)) {
      skipped.push({
        dir: toSlash(dir),
        reason: 'module.json 不像模块状态（缺 schemaVersion、revision、contract 或 slices），没有当成模块目录'
      })
      continue
    }
    const recorded = storedModuleName(module)
    const sameName = process.platform === 'win32'
      ? recorded.toLowerCase() === name.toLowerCase()
      : recorded === name
    if (!sameName) {
      skipped.push({ dir: toSlash(dir), reason: `module.json 里记的模块名是「${recorded}」，和目录名不一样` })
      continue
    }
    if (!hasMatchingWorkspaceAt(module, vcs, topKey, p4Client)) {
      skipped.push({
        dir: toSlash(dir),
        reason: vcs === 'p4'
          ? '这个模块的工作区不是当前 P4 工作区根目录'
          : '这个模块的工作区不是当前仓库的顶层目录'
      })
      continue
    }
    excludes.push(`${PRODUCT_ROOT_NAME}/${name}`)
    modules.push({ dir: assessment.moduleDir, name })
  }
  return { top: toSlash(String(hostRoot ?? '')), excludes, modules, skipped, note: null }
}

/**
 * What the product repository says right now about the module directories a snapshot keeps out.
 *
 * Recognising a directory is not enough: the whole arrangement rests on that directory being ignored as
 * a whole, and on the product not already recording its content. Three questions are asked here, each
 * with a read-only git command, because each of them alone would let a real problem through:
 *
 * - is the ignore rule for the directory itself still in force? A rule for `*.log` or for a file inside
 *   the directory does not count, so the directory is asked for with a trailing slash;
 * - does the product **index** already record something below it? That catches content that was staged,
 *   whether on purpose or by accident;
 * - does the **current commit** already record it? That catches content that was committed and then
 *   removed from the index again, which the index alone cannot show.
 *
 * Nothing here writes: no staging, no commit, no ignore rule is repaired. The caller gets a sentence to
 * show the person, or null when everything is in order.
 *
 * A P4 workspace has no ignore rules to ask, so its equivalent question is asked instead: does any
 * pending changelist of the client already hold a module path, or a path above one? The command is the
 * read-only `p4 opened` the plugin already uses, and a failure to read it is reported instead of being
 * taken as "nothing is open" (fail-closed).
 * @param options - `{ workspace, excludes, p4, strict }`; `p4` is the test seam that replaces the p4
 *   command line, `strict` (`{ settings, trusted }`) makes the P4 branch read through the strict reader
 * @returns `{Promise<{ problem: string|null }>}`
 */
export async function productIsolationProblem({ workspace, excludes, p4, strict = null } = {}) {
  const guarded = (Array.isArray(excludes) ? excludes : [])
    .filter((item) => typeof item === 'string' && item !== '')
  if (guarded.length === 0) return { problem: null }
  if (workspace?.vcs === 'p4') return p4IsolationProblem({ workspace, guarded, p4, strict })
  if (workspace?.vcs !== 'git') return { problem: null }
  const root = toSlash(String(workspace.root ?? ''))
  const run = async (args, options = {}) => {
    try {
      return await runGit(args, { cwd: root, ...options })
    } catch (error) {
      return { failed: String(error?.message ?? error) }
    }
  }
  for (const dir of guarded) {
    // Both the directory and a path inside it have to be ignored: a `.gitignore` reverse rule can
    // leave the directory itself matching a parent rule while letting its content back in.
    for (const probe of [`${dir}/`, `${dir}/__slice_module_ignore_probe__`]) {
      const outcome = await run(['check-ignore', '--no-index', '--', probe], {
        env: { GIT_LITERAL_PATHSPECS: '0' }, allowExitCodes: [0, 1]
      })
      if (outcome.failed !== undefined) {
        return {
          problem: await productReadProblem(workspace, `查不出 ${dir} 现在是不是还被按目录忽略（${outcome.failed}）`)
        }
      }
      if (outcome.code !== 0) {
        return {
          problem: `${root} 里的 ${dir} 现在没有被按目录忽略（.git/info/exclude 或 .gitignore 里应该有 /${dir}/ 这一行），`
            + '模块自己的文件会跟着产品文件一起进快照'
        }
      }
    }
  }
  const index = await run(['ls-files', '-z', '--cached'])
  if (index.failed !== undefined) {
    return {
      problem: await productReadProblem(workspace, `读不出产品索引（${index.failed}），没法确认模块路径有没有被暂存`)
    }
  }
  const staged = splitNul(index.stdout).filter((name) => coversProtected(name, guarded) !== null
    || blocksProtected(name, guarded) !== null)
  if (staged.length > 0) {
    return {
      problem: `产品索引里还记着 ${listedForMessage(staged)}，请取消这些路径的暂存并保留磁盘上的文件`
    }
  }
  // A repository without a first commit has nothing to compare against; anything else that cannot be read
  // is reported instead of being taken as "no commits yet".
  const head = await run(['rev-parse', '--verify', '--quiet', 'HEAD'], { allowExitCodes: [0, 1] })
  if (head.failed !== undefined) {
    return { problem: await productReadProblem(workspace, `读不出当前提交（${head.failed}），没法确认模块路径有没有被提交`) }
  }
  if (head.code === 0) {
    const tree = await run(['ls-tree', '-r', '--name-only', '-z', 'HEAD'])
    if (tree.failed !== undefined) {
      return {
        problem: await productReadProblem(workspace, `读不出当前提交里的文件名（${tree.failed}），没法确认模块路径有没有被提交`)
      }
    }
    const committed = splitNul(tree.stdout).filter((name) => coversProtected(name, guarded) !== null
      || blocksProtected(name, guarded) !== null)
    if (committed.length > 0) {
      return {
        problem: `当前提交里还记着 ${listedForMessage(committed)}，请先把它从产品跟踪里移出去`
      }
    }
  }
  return { problem: null }
}

/**
 * The P4 equivalent of the isolation questions: is any module path opened in a pending changelist?
 *
 * P4 has no ignore file, so the risk is different: the module directory is safe on disk but its files
 * were opened with `p4 add`/`p4 edit`/`p4 reconcile` and would be submitted with the product. Every
 * pending record is looked at, whichever changelist it is in - `default`, the module's own changelist or
 * any other number - and both a module path and a path above it count. A read that fails is reported
 * rather than read as "nothing is open".
 * The isolated exercise passes `strict` (`{ settings, trusted }`): the table is then read through the
 * strict reader, so the identity of the command, the actual owner of every record and the real mapping
 * are proven first, and an empty table that was never proven stays unknown instead of "nothing is open".
 * @param options - `{ workspace, guarded, p4, strict }`
 * @returns `{Promise<{ problem: string|null }>}`
 */
async function p4IsolationProblem({ workspace, guarded, p4, strict = null }) {
  let records = []
  if (strict !== null && typeof strict === 'object') {
    const opened = await resolveOpened({ workspace, settings: strict.settings, trusted: strict.trusted ?? {} })
    if (!opened.ok) {
      return {
        problem: `读不出 P4 的待提交列表（${opened.problems.join('；')}），`
          + '没法确认仓库内模块路径有没有被打开进 changelist；请检查 P4 连接和工作区配置后重试'
      }
    }
    if (opened.records.length === 0 && opened.emptyProof !== 'explicit') {
      return {
        problem: 'P4 的待提交列表是空的，但没有被证明是服务端明确说没有打开的文件：'
          + '没法确认仓库内模块路径没有被打开进 changelist'
      }
    }
    records = opened.records
  } else {
    let opened
    try {
      opened = await p4Opened(p4Settings(workspace, p4), workspace)
    } catch (error) {
      return {
        problem: `读不出 P4 的待提交列表（${String(error?.message ?? error)}），`
          + '没法确认仓库内模块路径有没有被打开进 changelist；请检查 P4 连接和工作区配置后重试'
      }
    }
    records = Array.isArray(opened) ? opened : []
  }
  const hits = []
  for (const record of records) {
    const rel = typeof record?.rel === 'string' ? record.rel : ''
    if (rel === '') continue
    if (coversProtected(rel, guarded) === null && blocksProtected(rel, guarded) === null) continue
    const change = String(record?.change ?? '').trim()
    hits.push(`${rel}（CL ${change === '' ? '未知' : change}）`)
  }
  if (hits.length === 0) return { problem: null }
  const shown = hits.slice(0, 3).join('、')
  return {
    problem: `P4 工作区的待提交列表里出现了仓库内模块自己的路径：`
      + `${hits.length > 3 ? `${shown} 等 ${hits.length} 个` : shown}。`
      + '请先用 p4 revert -k 把这些模块路径从 changelist 移出（-k 会保留磁盘上的模块文件），'
      + '不要把模块目录提交进 P4'
  }
}

/**
 * Sentence for a read of the product repository that failed.
 *
 * A read can fail because the work tree stopped being a repository at all, not because of the question
 * that was asked. In that case what could not be read is the repository top level, and naming it is both
 * the fact a person can act on and a sentence that stays the same whichever question failed first.
 * @param workspace - workspace record of the module (`{ vcs, root }`)
 * @param detail - message of the failed read
 * @returns a sentence to show the person
 */
export async function productReadProblem(workspace, detail) {
  const root = toSlash(String(workspace?.root ?? ''))
  if (workspace?.vcs === 'git' && root !== '') {
    try {
      await gitTopLevel(root)
    } catch (error) {
      return String(error?.message ?? error)
    }
  }
  return String(detail ?? '')
}

/** NUL separated output of a `-z` git command, without the empty tail. */
function splitNul(text) {
  return String(text ?? '').split('\0').filter((item) => item !== '')
}

/** A short, countable path list for a sentence a person reads. */
function listedForMessage(paths, limit = 3) {
  const shown = paths.slice(0, limit).join('、')
  return paths.length > limit ? `${shown} 等 ${paths.length} 个路径` : shown
}
