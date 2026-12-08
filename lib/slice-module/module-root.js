/**
 * Turn an explicit `moduleDir`, or a `module` name plus a project root or the configured fallback root,
 * into the absolute module directory the actions work with.
 *
 * The order is fixed: an explicit `moduleDir` always wins, a project-local location comes next, the
 * configured `aiOutRoot` is only a fallback, and when none of them can name a place the call stops
 * with a sentence that says what to pass instead of guessing from the process working directory.
 */

import { stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { DEFAULT_AI_OUT_ROOT, isAbsolutePath, resolveAiOutRoot } from '../config.js'
import { pathKey, resolveAbsolute, toSlash } from './fs-utils.js'
import { MODULE_NAME, WINDOWS_RESERVED_NAME } from './ids.js'
import {
  PRODUCT_ROOT_NAME, isSamePlace, probePath, tryGitTopLevel, workspaceModulesRoot
} from './module-layout.js'

export { MODULE_NAME, WINDOWS_RESERVED_NAME }

const PREFIX = 'slice_module：'

/** Throw a user-facing error; every message starts with the tool name. */
function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

/** Trimmed string value of a parameter, or '' when it is missing or not a string. */
function optionalText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The configured module root, falling back to the shipped default when the field is missing.
 * An empty string is a real setting that says "no root configured", so it is kept as is.
 * @param config - plugin config (`aiOutRoot` may be missing)
 * @returns `{ path, error }` from `resolveAiOutRoot`
 */
export function configuredRoot(config) {
  return resolveAiOutRoot(config?.aiOutRoot ?? DEFAULT_AI_OUT_ROOT)
}

/**
 * The directory every module lives in when no project places it.
 * @param config - plugin config (`aiOutRoot` may be missing)
 * @param moduleDir - module directory in use; its parent is the root when none is configured
 * @returns the slash-normalized root, or '' when neither source provides one
 */
export function modulesRootOf(config, moduleDir) {
  const configured = configuredRoot(config)
  if (configured.path !== '') return configured.path
  const dir = optionalText(moduleDir).replace(/\/+$/, '')
  if (dir === '') return ''
  return toSlash(dirname(toSlash(dir)))
}

/**
 * The workspace `init` uses as the host of a project-local module when none is named.
 *
 * A `primaryWorkspace` that is not in the list is refused by name, with the names that would have
 * worked. An empty or missing list cannot name a root at all, so the sentence says what to pass.
 * @param params - tool parameters (`workspaces`, `primaryWorkspace`)
 * @returns `{ index, name, root }`; `root` may be '' when the chosen entry has none
 */
function pickInitPrimaryWorkspace(params) {
  const workspaces = Array.isArray(params?.workspaces) ? params.workspaces : []
  const wanted = optionalText(params?.primaryWorkspace)
  if (workspaces.length === 0) {
    if (wanted !== '') {
      fail(`参数 primaryWorkspace 指定的「${wanted}」不在 workspaces 列表里；`
        + 'init 需要至少一个工作区来确定项目内模块目录，请先补上 workspaces')
    }
    fail('参数 workspaces 必须是 1 到 4 个：init 需要至少一个工作区来确定项目内模块目录，'
      + '也可以改传 projectRoot 或 moduleDir 绝对路径')
  }
  const names = workspaces.map((item) => optionalText(item?.name)).filter((name) => name !== '')
  if (wanted !== '') {
    const index = workspaces.findIndex((item) => optionalText(item?.name) === wanted)
    if (index < 0) {
      fail(`参数 primaryWorkspace 指定的「${wanted}」不在 workspaces 列表里`
        + `（可选：${names.length > 0 ? names.join('、') : '无'}）；`
        + '请改成其中的工作区名字，或省略它默认取第一个工作区')
    }
    return { index, name: wanted, root: optionalText(workspaces[index]?.root) }
  }
  return { index: 0, name: names[0] ?? '', root: optionalText(workspaces[0]?.root) }
}

/**
 * Whether `<candidateDir>/module.json` is a regular file, used to accept a registered P4 module
 * directory for a non-init action without calling `p4 info`.
 * @param candidateDir - absolute module directory candidate
 * @returns true when the state file is there
 */
async function hasModuleFile(candidateDir) {
  const info = await stat(join(candidateDir, 'module.json')).catch(() => null)
  return info !== null && info.isFile()
}

/**
 * Resolve the module directory of one tool call.
 *
 * Priorities, highest first:
 * 1. an explicit `moduleDir` (must be absolute and, when both are given, name the same module);
 * 2. a project-local place derived from `projectRoot` or, for `init`, from the main workspace root;
 * 3. the configured fallback root (`aiOutRoot`), which is empty by default;
 * 4. a refusal that names every way to fix the call.
 *
 * A `projectRoot` inside a git repository is resolved to that repository's real top level, so any
 * directory of the repository works. Outside git it is taken as a P4 workspace root, which must be
 * the exact directory registered at `init`; a non-init call is only accepted when the module state
 * file is really there, and no parent directory is ever searched for one.
 * @param params - tool parameters (`moduleDir`, `module`, `projectRoot`, `primaryWorkspace`,
 *   `workspaces`, `action`)
 * @param config - plugin config
 * @returns the absolute module directory, with forward slashes
 * @throws an error starting with `slice_module：` when the parameters or the configured root are
 *   unusable
 */
export async function resolveModuleDir(params, config) {
  const moduleDir = optionalText(params?.moduleDir)
  const module = optionalText(params?.module)
  const projectRoot = optionalText(params?.projectRoot)
  const action = optionalText(params?.action)

  // P1: explicit moduleDir wins, exactly as it did before.
  if (moduleDir !== '') {
    if (!isAbsolutePath(moduleDir)) {
      fail('参数 moduleDir 必须是绝对路径，例如 D:/repo/AIOut/模块名')
    }
    if (module !== '' && basename(toSlash(moduleDir)) !== module) {
      fail(`moduleDir 和 module 指的不是同一个模块：${moduleDir} 的最后一级不是 ${module}`)
    }
    // Resolved once here, so every later step (the workspace check, the create call) works on the one
    // spelling: a lexical `..` above a link would otherwise create a folder nobody named.
    return toSlash(resolveAbsolute(moduleDir))
  }

  // The module name is checked before any file-system or git probe reads anything.
  if (module === '') fail('需要 module（模块名）或 moduleDir（模块目录的绝对路径）')
  if (!MODULE_NAME.test(module)) {
    fail(`参数 module 不是合法的模块名：${module}；只填模块目录的最后一级名字，以字母或数字开头和结尾，只含字母、数字、点、下划线和短横线`)
  }
  if (WINDOWS_RESERVED_NAME.test(module)) {
    fail(`参数 module 不能是 Windows 的保留设备名：${module}`)
  }

  // P2: project-local resolution, from an explicit projectRoot or from init's main workspace.
  let candidateRoot = projectRoot
  let inferredFromInit = false
  if (candidateRoot === '' && action === 'init') {
    const picked = pickInitPrimaryWorkspace(params)
    candidateRoot = picked.root
    inferredFromInit = true
    if (candidateRoot === '') {
      fail(`workspaces[${picked.index}].root 不能为空：init 需要工作区根目录来确定项目内模块目录`)
    }
  }
  if (candidateRoot !== '') {
    if (!isAbsolutePath(candidateRoot)) {
      fail(inferredFromInit
        ? `工作区根目录必须是绝对路径：${candidateRoot}`
        : `参数 projectRoot 必须是绝对路径，例如 D:/repo 或 /path/to/repo`)
    }
    let rootProbe
    try {
      rootProbe = await probePath(candidateRoot)
    } catch (error) {
      fail(inferredFromInit
        ? `工作区根目录不存在或不是目录：${candidateRoot}；请检查 workspaces 里的 root（${String(error?.message ?? error)}）`
        : `参数 projectRoot 不存在或不是目录：${candidateRoot}；请传真实存在的项目目录路径（${String(error?.message ?? error)}）`)
    }
    // A link is looked through for git, because git itself answers the real top level and no project
    // path is derived from the link. Outside git it is refused below instead of being followed.
    if (!rootProbe.exists || (rootProbe.kind !== 'directory' && rootProbe.kind !== 'link')) {
      fail(inferredFromInit
        ? `工作区根目录不存在或不是目录：${candidateRoot}；请检查 workspaces 里的 root`
        : `参数 projectRoot 不存在或不是目录：${candidateRoot}；请传真实存在的项目目录路径`)
    }
    // A link is only a stand-in for a directory. Handing the path of a plain file to git would surface
    // as a spawn failure and be reported as "git is missing", so the target is asked here first.
    if (rootProbe.kind === 'link') {
      const target = await stat(rootProbe.real).catch(() => null)
      if (target === null || !target.isDirectory()) {
        fail(inferredFromInit
          ? `工作区根目录不是目录：${candidateRoot} 是符号链接或目录联接，它实际指向的 ${rootProbe.real} 不是目录；`
            + '请检查 workspaces 里的 root，改成真实存在的目录'
          : `参数 projectRoot 不是目录：${candidateRoot} 是符号链接或目录联接，它实际指向的 ${rootProbe.real} 不是目录；`
            + '请传真实存在的项目目录路径')
      }
    }

    const gitProbe = await tryGitTopLevel(rootProbe.real)
    if (gitProbe.inside) {
      return toSlash(join(gitProbe.top, PRODUCT_ROOT_NAME, module))
    }

    // Not a git repository: the only other host this design knows is a P4 workspace root.
    if (!isSamePlace(rootProbe)) {
      fail(inferredFromInit
        ? `工作区根目录不能是符号链接或目录联接：${candidateRoot}；请检查 workspaces 里的 root，改成真实目录路径`
        : `参数 projectRoot 不能是符号链接或目录联接：${candidateRoot}；请传真实目录路径`)
    }
    const candidateDir = toSlash(join(rootProbe.real, PRODUCT_ROOT_NAME, module))
    if (action === 'init') {
      // normalizeWorkspaces tells a P4 root from a git one and keeps the old git error order.
      return candidateDir
    }
    if (await hasModuleFile(candidateDir)) return candidateDir
    fail(`projectRoot（${candidateRoot}）不是 git 仓库，其下也找不到 ${PRODUCT_ROOT_NAME}/${module}/module.json；`
      + 'git 项目请传仓库内目录，P4 项目请传 init 时登记的精确工作区根目录，或直接传 moduleDir 绝对路径')
  }

  // P3: the configured fallback root.
  const root = configuredRoot(config)
  if (root.error !== null) {
    fail(`插件设置里的备用模块根目录（aiOutRoot）有误：${root.error}；`
      + '请改成绝对路径或 ~/ 开头，或者留空改用项目内目录')
  }
  if (root.path !== '') return toSlash(join(root.path, module))

  // P4: nothing can locate the module, so the call is refused with every way to fix it.
  fail(`只传了 module（${module}），但没传 projectRoot，插件设置里也没有模块根目录（aiOutRoot）。`
    + `请补传 projectRoot（项目目录的绝对路径）以定位 <项目>/${PRODUCT_ROOT_NAME}/${module}，`
    + '或直接传 moduleDir 绝对路径；旧模块或跨仓模块也可以在插件设置里填写备用模块根目录（aiOutRoot）')
}

/**
 * Ordered, de-duplicated roots a cross-module reminder scans for modules of the same work tree.
 *
 * A project-local module lives below `<host>/AIOut`, so that folder is the main root and the configured
 * `aiOutRoot` is only a secondary one. A module outside its project keeps the configured root (or its
 * own parent folder) as the main root and looks at the project folder as a secondary one. Plain product
 * subdirectories below `AIOut` are ignored on the `AIOut` roots only, because that folder is also where
 * products keep ordinary files.
 * @param options - `{ workspace, moduleDir, config }`
 * @returns `{Promise<Array<{ root: string, ignorePlainDirs: boolean, optional: boolean }>>}`; an empty
 *   list when there is nothing to scan
 */
export async function crossModuleRootsOf({ workspace, moduleDir, config } = {}) {
  const dir = optionalText(moduleDir)
  const vcs = workspace?.vcs
  const configured = configuredRoot(config)
  const configuredPath = configured.error === null ? configured.path : ''
  const roots = []
  const add = (value, ignorePlainDirs, optional) => {
    const text = toSlash(String(value ?? '')).replace(/\/+$/, '')
    if (text === '') return
    const key = pathKey(text)
    const existing = roots.find((item) => pathKey(item.root) === key)
    if (existing === undefined) {
      roots.push({ root: text, ignorePlainDirs, optional })
      return
    }
    // The same folder reached twice stays one entry: a required scan stays required, and an `AIOut`
    // root keeps the rule that plain product subdirectories are not reported.
    if (ignorePlainDirs) existing.ignorePlainDirs = true
    if (!optional) existing.optional = false
  }
  if ((vcs === 'git' || vcs === 'p4') && optionalText(workspace?.root) !== '') {
    let projectRoot = ''
    try {
      projectRoot = await workspaceModulesRoot(workspace)
    } catch {
      projectRoot = ''
    }
    const inProject = projectRoot !== '' && dir !== ''
      && pathKey(dirname(toSlash(resolve(dir)))) === pathKey(projectRoot)
    if (inProject) {
      add(projectRoot, true, false)
      add(configuredPath, false, true)
    } else {
      add(modulesRootOf(config, dir), false, false)
      add(projectRoot, true, true)
    }
  } else {
    add(modulesRootOf(config, dir), false, false)
  }
  return roots
}
