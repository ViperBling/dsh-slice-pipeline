/**
 * Tool-channel classification for the live controlled writer.
 *
 * The live host can only observe and seal what goes through the DSH tool pipeline. A controlled
 * writer is therefore opened exactly the channels this module can account for: read-only tools and the
 * file mutation tools whose target paths can be resolved and checked synchronously against the real
 * writable roots. Everything else - shells, terminals, background jobs, PTC programs, subagent
 * dispatch, workflow, MCP/web/CUA and the flow tool itself - is refused instead of being claimed as
 * covered. Path checks resolve links of the existing path prefix, so a symlink or junction that leads
 * out of the declared roots is refused as well.
 *
 * This module is pure: it never writes, never registers anything and never grants anything by itself.
 * @module dsh-slice-pipeline/slice-module/live-tools
 */

import { lstatSync, readlinkSync, realpathSync, statSync } from 'node:fs'
import { basename, dirname, isAbsolute, join, relative, resolve, sep } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { inScope, isInside, pathKey, resolveAbsolute } from './fs-utils.js'
import { inScopeWithMeta } from './p4-rules.js'

/** Read-only tools that stay available to a controlled writer. */
export const LIVE_READ_TOOLS = Object.freeze(['read', 'read_image', 'glob', 'grep'])

/** File mutation tools whose every target path the guard can resolve and check synchronously. */
export const LIVE_WRITE_TOOLS = Object.freeze(['write', 'edit', 'apply_patch', 'str_replace_editor'])

/** Channels that spawn a process or otherwise escape the observable file operations. */
const SUBPROCESS_TOOLS = new Set([
  'bash', 'pwsh', 'terminal_open', 'terminal_send', 'terminal_signal', 'terminal_close', 'terminal_list',
  'terminal_read', 'job_kill', 'job_list', 'job_output', 'user_terminal_list', 'user_terminal_read'
])

/** Channels that derive another writer, run arbitrary code or act on other sessions/attempts. */
const ESCAPE_TOOLS = new Set([
  'subagent', 'subagent_fork', 'subagent_oar', 'workflow', 'ralph', 'run_code', 'cua_run_code',
  'send_message', 'interrupt_agent', 'list_agents', 'wait_agent', 'team_task_create', 'team_task_get',
  'team_task_list', 'team_task_update', 'slice_module', 'present', 'plugin_manager', 'schedule_create',
  'schedule_edit', 'schedule_list', 'schedule_view', 'create_goal', 'get_goal', 'update_goal'
])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The tool name one execution names, from the call name or its resolved definition.
 * @param exec - a ToolExecution / ToolDispatchExecution
 * @returns the trimmed name or ''
 */
export function liveToolNameOf(exec) {
  return textOf(exec?.name) || textOf(exec?.definition?.name)
}

/**
 * Resolve the physical path of a target synchronously: existing links are resolved and a missing
 * tail is kept as spelled. The guard is synchronous by contract, so this cannot await.
 * @param target - absolute path
 * @returns the resolved physical path, or '' when it cannot be read
 */
export function liveRealPathOf(target) {
  const text = textOf(target)
  if (text === '' || !isAbsolutePath(text)) return ''
  let current = resolveAbsolute(text)
  const tail = []
  for (let depth = 0; depth < 256; depth += 1) {
    let real = ''
    try {
      real = realpathSync(current)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') return ''
      // A dangling symlink is still a link: follow its own target instead of treating the link path as
      // an ordinary missing file inside the allowed root.
      try {
        const info = lstatSync(current)
        if (info.isSymbolicLink()) {
          const link = readlinkSync(current)
          current = isAbsolute(link)
            ? resolveAbsolute(link)
            : resolveAbsolute(resolve(dirname(current), link))
          continue
        }
      } catch {
        /* not a link (or unreadable): walk up to the nearest existing ancestor */
      }
      const parent = dirname(current)
      if (parent === current) return ''
      tail.push(basename(current))
      current = parent
      continue
    }
    const base = resolveAbsolute(real)
    return tail.length === 0 ? base : resolveAbsolute(join(base, ...tail.reverse()))
  }
  return ''
}

/** Whether one path has a protected segment anywhere in its spelling. */
function hasSegmentOf(target, segment) {
  return resolveAbsolute(target).split(/[\\/]+/).some((part) => part.toLowerCase() === segment)
}

/** Whether one target is the exact own artifact file of this run (no link/alias spelling). */
function isOwnArtifactOf(target, ownArtifactPath) {
  const own = textOf(ownArtifactPath)
  if (own === '') return false
  if (pathKey(target) !== pathKey(own)) return false
  try {
    const info = lstatSync(target)
    if (info.isSymbolicLink()) return false
  } catch {
    /* a missing artifact file is the normal first write */
  }
  return true
}

/**
 * Why one existing write target cannot be safely written as a plain file.
 *
 * A hard link inside the workspace can name the same inode as a file outside it, so writing "inside
 * the allowed root" would really change an outside file. Existing targets therefore have to be plain
 * regular files with a single link; links, directories, devices and unreadable targets are refused.
 * This is a tool-level shape check, not a complete OS-level isolation guarantee.
 * @param absolute - the resolved absolute target path as written by the tool
 * @param real - its resolved physical path
 * @returns a Chinese reason, or '' for a new file or a plain single-link regular file
 */
function targetShapeProblemOf(absolute, real) {
  let info = null
  try {
    info = lstatSync(absolute)
  } catch (error) {
    if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return ''
    return `读不清写入目标 ${absolute} 的现状（${error?.code ?? error?.message ?? '未知错误'}）：拒绝写入`
  }
  if (info.isSymbolicLink()) return `写入目标是符号链接/目录联接（${absolute}）：受控写者不能通过链接改写目标`
  if (!info.isFile()) return `写入目标不是普通文件（${absolute}）：拒绝写入目录、设备或其他特殊文件`
  let followed = null
  try {
    followed = statSync(real)
  } catch (error) {
    return `读不清写入目标 ${absolute} 的真实文件状态（${error?.code ?? error?.message ?? '未知错误'}）：拒绝写入`
  }
  if (!followed.isFile()) return `写入目标不是普通文件（${absolute}）：拒绝写入`
  if (Number.isInteger(followed.nlink) && followed.nlink > 1) {
    return `写入目标有多个硬链接（nlink=${followed.nlink}，${absolute}）：硬链接可能改到区外同一文件，拒绝写入`
  }
  return ''
}

/**
 * Whether a resolved write target is one of the exact extra files this role may write besides its own
 * original (a Designer's explicit same-slice design.md).
 * @param target - resolved real path of the target
 * @param allowedExactPaths - exact absolute paths the frozen role/scope policy allows
 * @returns true when the target is exactly one of them
 */
function isExactAllowedPathOf(target, allowedExactPaths) {
  const key = pathKey(target)
  for (const item of Array.isArray(allowedExactPaths) ? allowedExactPaths : []) {
    const text = textOf(item)
    if (text !== '' && pathKey(text) === key) {
      try {
        const info = lstatSync(target)
        if (info.isSymbolicLink()) return false
      } catch {
        /* a missing companion file is the normal first write */
      }
      return true
    }
  }
  return false
}

/**
 * Whether a resolved write target is protected metadata, a host record or another run's original.
 * @param target - real path of the write target
 * @param options - `{ moduleDir, storageDir, registryDir, ownArtifactPath, allowedRoots, allowedExactPaths }`
 * @returns a Chinese reason when protected, or ''
 */
function protectedTargetProblemOf(target, {
  moduleDir = '', storageDir = '', registryDir = '', ownArtifactPath = '', allowedRoots = [], allowedExactPaths = []
} = {}) {
  const real = resolveAbsolute(target)
  if (hasSegmentOf(real, '.git')) return `写入目标在 .git 元数据里，受控写者不能改版本库事实：${real}`
  if (hasSegmentOf(real, '.snapshots')) return `写入目标在快照库（.snapshots）里，受控写者不能改原件：${real}`
  const allowedOriginal = () => isOwnArtifactOf(real, ownArtifactPath) || isExactAllowedPathOf(real, allowedExactPaths)
  for (const root of Array.isArray(allowedRoots) ? allowedRoots : []) {
    const rootText = textOf(root)
    if (rootText === '' || !isAbsolutePath(rootText)) continue
    const aiout = liveRealPathOf(join(rootText, 'AIOut'))
    if (aiout !== '' && isInside(real, aiout) && !allowedOriginal()) {
      return `写入目标在模块输出/原件目录（AIOut）里，且不是本次尝试自己的原件：${real}`
    }
  }
  for (const [label, dir] of [['宿主记录', storageDir], ['写区权威记录', registryDir]]) {
    const text = textOf(dir)
    if (text !== '' && isAbsolutePath(text)) {
      const realDir = liveRealPathOf(text)
      if (realDir !== '' && isInside(real, realDir)) return `写入目标在${label}目录里，受控写者不能改宿主记录：${real}`
    }
  }
  const moduleDirText = textOf(moduleDir)
  if (moduleDirText !== '' && isAbsolutePath(moduleDirText)) {
    const realModule = liveRealPathOf(moduleDirText)
    if (realModule !== '' && isInside(real, realModule) && !allowedOriginal()) {
      return `写入目标在模块事实目录里，且不是本次尝试自己的原件：${real}`
    }
  }
  return ''
}

/**
 * Whether one resolved write target matches the frozen V2 role/scope policy of the controlled writer.
 *
 * The policy is derived once from the real attempt and module record and is never taken from the tool
 * request. Every role may write exactly this attempt's official original. Only a Tasker in an
 * implementation/fix stage may also write product files, and only inside the Slice's own registered
 * workspace and the frozen scope (Git `inScope`; P4 `inScopeWithMeta` as before). A designer at the
 * design stage may additionally write the explicit same-slice `design.md` companion when the Slice's
 * flow mode calls for one. Reviewer and any other role never write product files.
 * @param options - `{ real, absolute, policy, roots }`
 * @returns `null` when the legacy root rule should decide, or `{ allowed, reason?, kind? }`
 */
function writePolicyVerdictOf({ real, absolute, policy, roots = [] }) {
  if (!isPlainObject(policy)) return null
  const artifact = textOf(policy.artifactPath) === '' ? '' : liveRealPathOf(policy.artifactPath)
  if (artifact !== '' && pathKey(real) === pathKey(artifact)) return { allowed: true, kind: 'artifact' }
  const design = textOf(policy.designPath) === '' ? '' : liveRealPathOf(policy.designPath)
  if (design !== '' && pathKey(real) === pathKey(design)) return { allowed: true, kind: 'design' }
  const role = textOf(policy.role)
  const stage = textOf(policy.stage)
  if (role !== 'tasker') {
    const why = role === 'reviewer'
      ? 'Reviewer 是只读审查角色：只能写本次正式原件，不能写产品文件'
      : (role === 'designer'
        ? 'Designer 只能写本次正式原件与明确要求的同片 design.md，不能写产品文件'
        : `角色「${role || '未写'}」只能写本次正式原件，不能写产品文件`)
    return { allowed: false, reason: `${why}：${absolute}` }
  }
  if (stage !== 'implementation' && stage !== 'fix') {
    return { allowed: false, reason: `Tasker 只有在执行/修复阶段可以改授权路径（当前阶段 ${stage || '未写'}）：拒绝写入 ${absolute}` }
  }
  const productRoots = (Array.isArray(policy.productRoots) ? policy.productRoots : [])
    .map((item) => textOf(item)).filter((item) => item !== '' && isAbsolutePath(item))
    .map((item) => liveRealPathOf(item)).filter((item) => item !== '')
  const root = productRoots.find((item) => isInside(real, item)) ?? ''
  if (root === '') {
    const insideAny = (Array.isArray(roots) ? roots : []).some((item) => isInside(real, item))
    return insideAny
      ? { allowed: false, reason: `写入目标不在本片所属工作区的授权路径内（跨区写入）：${absolute}` }
      : null
  }
  const rel = relative(root, real).split(sep).join('/')
  if (rel === '' || rel === '..' || rel.startsWith('../') || isAbsolute(rel)) {
    return { allowed: false, reason: `写入目标不在本片所属工作区的授权路径内（跨区写入）：${absolute}` }
  }
  const scope = Array.isArray(policy.scope) ? policy.scope : []
  const covered = textOf(policy.vcs) === 'p4' ? inScopeWithMeta(rel, scope) : inScope(rel, scope)
  if (!covered) {
    return { allowed: false, reason: `写入路径 ${rel} 不在本片冻结的授权范围（scope）内：拒绝写入 ${absolute}` }
  }
  return { allowed: true, kind: 'product' }
}

/**
 * Resolve one tool path argument against the session working directory.
 * @param cwd - absolute session working directory
 * @param value - the argument as the model wrote it
 * @returns the absolute normalized path, or ''
 */
export function liveResolveToolPath(cwd, value) {
  const text = textOf(value)
  if (text === '') return ''
  if (isAbsolutePath(text)) return resolveAbsolute(text)
  const base = textOf(cwd)
  if (base === '' || !isAbsolutePath(base)) return ''
  return resolveAbsolute(resolve(base, text))
}

/**
 * Every target path a patch input names.
 * @param input - the `apply_patch` input text
 * @returns `{ paths, problem }`; a patch with no recognised header is refused
 */
export function livePatchPathsOf(input) {
  const text = typeof input === 'string' ? input : ''
  if (text.trim() === '') return { paths: [], problem: '补丁没有给出内容，读不出要写的文件路径' }
  const paths = []
  const header = /^\*\*\* (Add File|Update File|Delete File|Move to):[ \t]*(.+?)[ \t]*$/gm
  let match
  while ((match = header.exec(text)) !== null) {
    const value = textOf(match[2])
    if (value !== '') paths.push(value)
  }
  if (paths.length === 0) return { paths: [], problem: '补丁里没有可核对的 Add/Update/Delete/Move 文件头，不能确认写入范围' }
  return { paths, problem: '' }
}

/**
 * The write targets of one allowed file tool, or why they cannot be read.
 * @param name - tool name
 * @param args - parsed call arguments
 * @returns `{ write, paths, problem }`; `write:false` is a read-only command of a mutation tool
 */
export function liveWriteTargetsOf(name, args) {
  const callArgs = args !== null && typeof args === 'object' && !Array.isArray(args) ? args : {}
  if (name === 'write' || name === 'edit') {
    const path = textOf(callArgs.file_path)
    return path === ''
      ? { write: true, paths: [], problem: `${name} 没有给出要写的文件路径（file_path）` }
      : { write: true, paths: [path], problem: '' }
  }
  if (name === 'apply_patch') {
    const parsed = livePatchPathsOf(callArgs.input)
    return { write: true, paths: parsed.paths, problem: parsed.problem }
  }
  if (name === 'str_replace_editor') {
    const command = textOf(callArgs.command)
    if (command === 'view') return { write: false, paths: [], problem: '' }
    if (command !== 'create' && command !== 'str_replace' && command !== 'insert') {
      return { write: true, paths: [], problem: `str_replace_editor 的命令不明（${command || '未写'}），不能确认是只读还是写入` }
    }
    const path = textOf(callArgs.path)
    return path === ''
      ? { write: true, paths: [], problem: 'str_replace_editor 没有给出要写的文件路径（path）' }
      : { write: true, paths: [path], problem: '' }
  }
  return { write: false, paths: [], problem: '' }
}

/**
 * Classify one tool call of a controlled writer.
 *
 * @param exec - the pending tool execution
 * @param options - `{ cwd, allowedRoots, moduleDir?, storageDir?, registryDir?, ownArtifactPath?,
 *   writePolicy? }`: the session directory, the real writable roots, the protected metadata/record
 *   locations and the frozen role/scope policy of a V2 writer (absent for the legacy path)
 * @returns `{ kind: 'allow' | 'deny', write, reason?, paths? }`; `kind: 'deny'` always carries a reason
 */
export function liveClassifyToolCall(exec, {
  cwd = '', allowedRoots = [], moduleDir = '', storageDir = '', registryDir = '', ownArtifactPath = '',
  writePolicy = null
} = {}) {
  const name = liveToolNameOf(exec)
  if (name === '') return { kind: 'deny', write: false, reason: '这次工具调用没有可核对的工具名，不在受控写者的允许清单内' }
  const args = exec?.arguments
  if (LIVE_READ_TOOLS.includes(name)) return { kind: 'allow', write: false }
  if (name === 'str_replace_editor') {
    const targets = liveWriteTargetsOf(name, args)
    if (targets.write === false && targets.problem === '') return { kind: 'allow', write: false }
  }
  if (LIVE_WRITE_TOOLS.includes(name)) {
    const targets = liveWriteTargetsOf(name, args)
    if (targets.problem !== '') return { kind: 'deny', write: true, reason: targets.problem }
    if (targets.write === false) return { kind: 'allow', write: false }
    const base = textOf(cwd)
    if (base === '' || !isAbsolutePath(base)) {
      return { kind: 'deny', write: true, reason: '读不出这次子会话的工作目录，不能解析写入路径' }
    }
    const roots = []
    for (const root of Array.isArray(allowedRoots) ? allowedRoots : []) {
      const real = liveRealPathOf(root)
      if (real !== '') roots.push(real)
    }
    const policy = isPlainObject(writePolicy) ? writePolicy : null
    if (roots.length === 0 && policy === null) {
      return { kind: 'deny', write: true, reason: '受控执行没有可核对的可写根，不能写入' }
    }
    const resolved = []
    for (const raw of targets.paths) {
      const absolute = liveResolveToolPath(base, raw)
      if (absolute === '') {
        return { kind: 'deny', write: true, reason: `写入路径不是可核对的绝对路径或相对路径：「${raw}」` }
      }
      const real = liveRealPathOf(absolute)
      if (real === '') {
        return { kind: 'deny', write: true, reason: `解析不了写入目标的真实路径（${absolute}），不能确认它没有越出受控写区` }
      }
      // Every target of the call is checked against the frozen role/scope policy before anything is
      // allowed; one forbidden target refuses the whole call (multi-target patch cannot smuggle one).
      if (policy !== null) {
        const verdict = writePolicyVerdictOf({ real, absolute, policy, roots })
        if (verdict !== null && verdict.allowed !== true) {
          return { kind: 'deny', write: true, reason: verdict.reason }
        }
        if (verdict === null && !roots.some((root) => isInside(real, root))) {
          return {
            kind: 'deny',
            write: true,
            reason: `写入目标越出受控写区：${absolute}（真实路径 ${real}）不在允许的可写根里（含链接/别名逃逸）`
          }
        }
      } else if (!roots.some((root) => isInside(real, root))) {
        return {
          kind: 'deny',
          write: true,
          reason: `写入目标越出受控写区：${absolute}（真实路径 ${real}）不在允许的可写根里（含链接/别名逃逸）`
        }
      }
      const shapeProblem = targetShapeProblemOf(absolute, real)
      if (shapeProblem !== '') return { kind: 'deny', write: true, reason: shapeProblem }
      const artifactReal = policy === null || textOf(policy.artifactPath) === '' ? '' : liveRealPathOf(policy.artifactPath)
      const designReal = policy === null || textOf(policy.designPath) === '' ? '' : liveRealPathOf(policy.designPath)
      const allowedExactPaths = [artifactReal, designReal].filter((item) => item !== '')
      const protectedProblem = protectedTargetProblemOf(real, {
        moduleDir, storageDir, registryDir, ownArtifactPath, allowedRoots: roots, allowedExactPaths
      })
      if (protectedProblem !== '') return { kind: 'deny', write: true, reason: protectedProblem }
      resolved.push(real)
    }
    return { kind: 'allow', write: true, paths: resolved }
  }
  if (SUBPROCESS_TOOLS.has(name)) {
    return { kind: 'deny', write: true, reason: `受控写者不能使用子进程/终端/后台通道（${name}）：这些写入口无法被同步 guard 观察和封闭` }
  }
  if (ESCAPE_TOOLS.has(name)) {
    return { kind: 'deny', write: true, reason: `受控写者不能使用派生或越权通道（${name}）：不允许派生写者、运行任意代码或串用其他会话/尝试的动作` }
  }
  return { kind: 'deny', write: false, reason: `工具 ${name} 不在受控写者的允许清单内（只允许可核对路径的文件写入与只读通道）` }
}

/**
 * Whether one path is the same as or inside any of the given roots (comparison keys).
 * @param target - path to test
 * @param roots - containing roots
 * @returns true when inside
 */
export function livePathInsideAny(target, roots) {
  const key = pathKey(target)
  return (Array.isArray(roots) ? roots : []).some((root) => isInside(key, root))
}
