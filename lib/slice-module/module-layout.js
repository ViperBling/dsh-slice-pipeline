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
import { basename, dirname, isAbsolute, join, resolve } from 'node:path'
import { pathKey, toSlash } from './fs-utils.js'
import { runGit } from './git.js'
import { MODULE_NAME, WINDOWS_RESERVED_NAME } from './module-root.js'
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
  if (raw === '' || !isAbsolute(raw)) {
    throw new Error(`需要绝对路径才能判断位置：${raw}`)
  }
  const input = toSlash(resolve(raw))
  const missing = []
  let current = input
  let found = null
  for (;;) {
    const kind = await statKind(current)
    if (kind.kind !== 'missing') {
      found = { path: current, kind: kind.kind }
      break
    }
    const parent = dirname(current)
    if (parent === current) {
      throw new Error(`从根目录一路都不存在，没法判断位置：${input}`)
    }
    missing.unshift(basename(current))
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
function isSamePlace(probe) {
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

/** Whether one workspace of a module document is a git workspace at the given real top level. */
function hasGitWorkspaceAt(module, topKey) {
  const workspaces = module?.workspaces
  if (workspaces === null || typeof workspaces !== 'object' || Array.isArray(workspaces)) return false
  return Object.values(workspaces).some((workspace) => workspace?.vcs === 'git'
    && typeof workspace?.root === 'string' && workspace.root.trim() !== ''
    && pathKey(workspace.root.trim()) === topKey)
}

/**
 * Module directories of the product repository behind one workspace record.
 *
 * A workspace that is not a git repository has no git top level to ask, so the answer is "nothing to
 * exclude" - the range decides what enters the snapshot, exactly as before.
 * @param workspace - workspace record of the module (`{ vcs, root }`)
 * @param options - `{ currentModuleDir }`, the module directory this call works for
 * @returns the same shape as `productModuleDirs`
 */
export async function productModuleDirsOfWorkspace(workspace, { currentModuleDir = '' } = {}) {
  if (workspace?.vcs !== 'git') {
    return { top: null, excludes: [], modules: [], skipped: [], note: null }
  }
  return productModuleDirs({ workspaceRoot: workspace.root, currentModuleDir })
}

/**
 * Module directories of the product repository behind one work tree.
 *
 * Only first-level directories below the real `AIOut` folder of the real git top level are looked at,
 * and a directory counts only when it is a real directory (not a link), its name is a legal module
 * name, and it holds readable module state whose recorded name is that directory name and which has a
 * git workspace at this same top level. Anything else is not a module directory: an ordinary file, a
 * directory with a lookalike name, a link to another repository, or unrelated data that merely has a
 * `module.json` in it.
 *
 * Nothing here can widen the answer by guessing: a folder that cannot be judged is reported in
 * `skipped` and is **not** excluded, so the caller can tell the person that a neighbour was not
 * identified instead of silently covering or uncovering product files.
 * The module directory this call works for is taken as a module as soon as it really sits at
 * `<top>/AIOut/<name>`, whether or not its state reads back: a module whose own state is unreadable is
 * refused instead of being quietly left out of the exclusion list, because guessing there would mean
 * letting its files into the product snapshot.
 * @param options - `{ workspaceRoot, currentModuleDir }`
 * @returns `{Promise<{ top: string|null, excludes: string[], modules: object[], skipped: object[],
 *   note: string|null }>}`; `excludes` are workspace-relative directory paths
 * @throws when the repository or its `AIOut` folder cannot be read at all, or when the module this call
 *   works for sits below `AIOut` and its own state cannot be read
 */
export async function productModuleDirs({ workspaceRoot, currentModuleDir = '' } = {}) {
  const root = toSlash(String(workspaceRoot ?? ''))
  if (root === '') {
    return { top: null, excludes: [], modules: [], skipped: [], note: null }
  }
  const top = await gitTopLevel(root)
  const layoutProbe = await probePath(join(top, PRODUCT_ROOT_NAME))
  if (!layoutProbe.exists) {
    return { top, excludes: [], modules: [], skipped: [], note: null }
  }
  if (layoutProbe.kind !== 'directory' || !isSamePlace(layoutProbe)) {
    // A link or a plain file on that name is not a place modules live in, and its content is not part of
    // the product tree either, so there is nothing to exclude.
    return {
      top,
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
  const layoutKey = pathKey(join(top, PRODUCT_ROOT_NAME))
  const topKey = pathKey(top)
  const excludes = []
  const modules = []
  const skipped = []
  const known = new Set()
  const current = toSlash(String(currentModuleDir ?? ''))
  if (current !== '') {
    const probe = await probePath(current)
    const atLayout = probe.exists && probe.kind === 'directory' && isSamePlace(probe)
      && pathKey(dirname(probe.real)) === layoutKey
    const name = atLayout ? basename(probe.real) : ''
    if (atLayout && MODULE_NAME.test(name) && !WINDOWS_RESERVED_NAME.test(name)) {
      try {
        await readModule(probe.real)
      } catch (error) {
        throw new Error(`${probe.real} 就在仓库的 ${PRODUCT_ROOT_NAME} 下面，但它的模块状态读不出来`
          + `（${String(error?.message ?? error)}）。读不出自己是不是模块，就没法保证它的文件不会进产品快照；`
          + '请先把这个模块的 module.json 修好再继续')
      }
      excludes.push(`${PRODUCT_ROOT_NAME}/${name}`)
      modules.push({ dir: toSlash(probe.real), name })
      known.add(name)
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
    const probe = await probePath(dir)
    if (!probe.exists || probe.kind !== 'directory' || !isSamePlace(probe)) {
      skipped.push({ dir: toSlash(dir), reason: '不是一个真实目录，没有当成模块目录' })
      continue
    }
    const stateKind = await statKind(join(probe.real, 'module.json'))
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
      module = await readModule(probe.real)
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
    if (!hasGitWorkspaceAt(module, topKey)) {
      skipped.push({ dir: toSlash(dir), reason: '这个模块的工作区不是当前仓库的顶层目录' })
      continue
    }
    excludes.push(`${PRODUCT_ROOT_NAME}/${name}`)
    modules.push({ dir: toSlash(probe.real), name })
  }
  return { top, excludes, modules, skipped, note: null }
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
 * @param options - `{ workspace, excludes }`
 * @returns `{Promise<{ problem: string|null }>}`
 */
export async function productIsolationProblem({ workspace, excludes } = {}) {
  const guarded = (Array.isArray(excludes) ? excludes : [])
    .filter((item) => typeof item === 'string' && item !== '')
  if (workspace?.vcs !== 'git' || guarded.length === 0) return { problem: null }
  const root = toSlash(String(workspace.root ?? ''))
  const run = async (args, options = {}) => {
    try {
      return await runGit(args, { cwd: root, ...options })
    } catch (error) {
      return { failed: String(error?.message ?? error) }
    }
  }
  for (const dir of guarded) {
    const outcome = await run(['check-ignore', '--no-index', '--', `${dir}/`], {
      env: { GIT_LITERAL_PATHSPECS: '0' }, allowExitCodes: [0, 1]
    })
    if (outcome.failed !== undefined) {
      return { problem: await productReadProblem(workspace, `查不出 ${dir} 现在是不是还被按目录忽略（${outcome.failed}）`) }
    }
    if (outcome.code !== 0) {
      return {
        problem: `${root} 里的 ${dir} 现在没有被按目录忽略（.gitignore 里应该有 ${dir}/ 这一行），`
          + '模块自己的文件会跟着产品文件一起进快照'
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
