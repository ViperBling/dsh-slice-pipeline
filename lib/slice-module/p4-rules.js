/**
 * P4 rules: which files may be changed, how `.meta` companions are handled, the change-list
 * checks and the change-list description. The functions here are pure or read only the local
 * workspace; the action wiring happens elsewhere.
 */

import { stat } from 'node:fs/promises'
import { join } from 'node:path'
import { DEFAULT_P4_CODE_EXTENSIONS } from '../config.js'
import { deriveHumanReviewPatch } from '../review-package.js'
import { inScope, toSlash } from './fs-utils.js'
import { leakExceptionsOf, usedIds } from './ids.js'
import { findIdLeaks } from './leak.js'

export { DEFAULT_P4_CODE_EXTENSIONS }

/** Extensions of the files a P4 workspace may change, lower-cased from the plugin config. */
export function codeExtensionsOf(config) {
  const configured = Array.isArray(config?.p4CodeExtensions) ? config.p4CodeExtensions : DEFAULT_P4_CODE_EXTENSIONS
  return configured.map((value) => String(value).toLowerCase())
}

/**
 * Scope entries plus the `.meta` companions that P4 needs for every changed file or folder.
 * @param paths - scope entries (a trailing `/` marks a directory)
 * @returns the entries with companions, de-duplicated in order
 */
export function withMetaCompanions(paths) {
  const result = []
  const seen = new Set()
  const push = (value) => {
    if (typeof value !== 'string' || value === '' || seen.has(value)) return
    seen.add(value)
    result.push(value)
  }
  for (const item of Array.isArray(paths) ? paths : []) {
    if (typeof item !== 'string' || item === '') continue
    push(item)
    push(`${toSlash(item).replace(/\/+$/, '')}.meta`)
  }
  return result
}

/**
 * Whether a workspace-relative path is in scope, also accepting the `.meta` companion of an
 * in-scope file or directory.
 * @param relPath - workspace-relative path
 * @param scope - scope entries from `module.json`
 * @returns true when the path may be changed
 */
export function inScopeWithMeta(relPath, scope) {
  const text = toSlash(String(relPath ?? ''))
  if (inScope(text, scope)) return true
  if (!text.toLowerCase().endsWith('.meta')) return false
  const base = text.slice(0, -5)
  if (inScope(base, scope)) return true
  return (Array.isArray(scope) ? scope : []).some((item) => {
    const entry = toSlash(String(item ?? ''))
    return entry.endsWith('/') && entry === `${base}/`
  })
}

/** Lower-cased extension of a slashed path, with the dot, or an empty string. */
function extensionOf(path) {
  const text = toSlash(String(path ?? ''))
  const slash = text.lastIndexOf('/')
  const dot = text.lastIndexOf('.')
  return dot > slash ? text.slice(dot).toLowerCase() : ''
}

/** Absolute local path of a workspace-relative path. */
function diskPath(root, relPath) {
  const text = toSlash(String(relPath ?? ''))
  if (root === null || root === undefined || root === '') return text
  return join(String(root), ...text.split('/').filter((part) => part !== ''))
}

/**
 * Classify one changed file of a P4 workspace.
 * @param relPath - workspace-relative path
 * @param options - `root` (workspace root) and `codeExtensions`
 * @returns `'code'`, `'meta'` or `'other'`
 */
export async function classifyFile(relPath, { root, codeExtensions }) {
  const text = toSlash(String(relPath ?? ''))
  const extensions = Array.isArray(codeExtensions) ? codeExtensions : DEFAULT_P4_CODE_EXTENSIONS
  if (extensions.includes(extensionOf(text))) return 'code'
  if (!text.toLowerCase().endsWith('.meta')) return 'other'
  const base = text.slice(0, -5)
  if (extensions.includes(extensionOf(base))) return 'meta'
  if (extensionOf(base) === '') return 'meta'
  try {
    const info = await stat(diskPath(root, base))
    if (info.isDirectory()) return 'meta'
  } catch {
    // A missing companion file is not a directory; classify it by its extension.
  }
  return 'other'
}

/** Path identity used only for preserving explicitly named evidence, not for widening scope. */
function sameNamedPath(left, right) {
  const a = toSlash(String(left ?? ''))
  const b = toSlash(String(right ?? ''))
  return a === b || (process.platform === 'win32' && a.toLowerCase() === b.toLowerCase())
}

/** Whether the design or a numbered requirement explicitly names this path. */
function explicitlyInScope(relPath, scope) {
  return (Array.isArray(scope) ? scope : []).some((item) => sameNamedPath(relPath, item))
}

/** Case-insensitive evidence keys on Windows; exact path spelling everywhere else. */
function evidenceKey(relPath) {
  const text = toSlash(String(relPath ?? ''))
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * Index exact-range evidence once. Directory answers are keyed by ancestor and side, so a candidate
 * never rescans the whole deletion list and old-side additions cannot prove an older directory.
 */
function evidenceIndexOf(changes) {
  const byPath = new Map()
  const oldDirectories = new Set()
  const newDirectories = new Set()
  for (const change of Array.isArray(changes) ? changes : []) {
    const path = toSlash(String(change?.path ?? ''))
    const status = String(change?.status ?? '')
    if (path === '' || !['A', 'D', 'M'].includes(status)) continue
    const key = evidenceKey(path)
    const previous = byPath.get(key)
    byPath.set(key, previous !== undefined && previous !== status ? 'M' : status)
    const parts = path.split('/')
    for (let index = 1; index < parts.length; index += 1) {
      const directory = evidenceKey(parts.slice(0, index).join('/'))
      if (status === 'D' || status === 'M') oldDirectories.add(directory)
      if (status === 'A' || status === 'M') newDirectories.add(directory)
    }
  }
  return { byPath, oldDirectories, newDirectories }
}

/** Stat each possible companion at most once; only an expected missing path is treated as absent. */
function companionKindReader(root) {
  const cache = new Map()
  return async (base) => {
    const key = evidenceKey(base)
    if (!cache.has(key)) {
      cache.set(key, (async () => {
        try {
          const info = await stat(diskPath(root, base))
          return { file: info.isFile(), directory: info.isDirectory() }
        } catch (error) {
          if (error?.code === 'ENOENT' || error?.code === 'ENOTDIR') return { file: false, directory: false }
          throw error
        }
      })())
    }
    return cache.get(key)
  }
}

/**
 * Derive the P4 human-review view. A code-looking suffix is not evidence by itself: each side needs
 * a real code file, a directory, or exact-range change evidence. Additions use only the new side,
 * deletions only the old side, and modifications or renames need both. Unknown sections stay intact.
 * @param patchInput - original patch bytes or their latin1 representation
 * @param options - `root`, `scope`, optional supplemental `changes`, `codeExtensions`, `preservedPaths`
 * @returns the shared human-review derivation result
 */
export async function deriveP4HumanReviewPatch(patchInput, {
  root, scope, changes, codeExtensions, preservedPaths
} = {}) {
  const extensions = Array.isArray(codeExtensions) ? codeExtensions : DEFAULT_P4_CODE_EXTENSIONS
  const readKind = companionKindReader(root)
  const supplemental = Array.isArray(changes) ? changes : []
  let evidence = null
  const companionExists = async (base, side) => {
    const key = evidenceKey(base)
    const status = evidence.byPath.get(key)
    if (extensions.includes(extensionOf(base))) {
      if (side === 'old') {
        if (status === 'D' || status === 'M') return true
      } else {
        if (status === 'A' || status === 'M') return true
      }
      if (status === undefined && (await readKind(base)).file) return true
    }
    if (side === 'old') return evidence.oldDirectories.has(key)
    return evidence.newDirectories.has(key) || (await readKind(base)).directory
  }
  const automaticMeta = async (relPath, side) => {
    const text = toSlash(String(relPath ?? ''))
    if (!text.toLowerCase().endsWith('.meta')) return false
    if (explicitlyInScope(text, scope) || explicitlyInScope(text, preservedPaths)) return false
    if (!inScopeWithMeta(text, scope)) return false
    return companionExists(text.slice(0, -5), side)
  }
  return deriveHumanReviewPatch(patchInput, async (section, localChanges) => {
    if (evidence === null) evidence = evidenceIndexOf([...localChanges, ...supplemental])
    if (section.status === 'A') return automaticMeta(section.to, 'new')
    if (section.status === 'D') return automaticMeta(section.from, 'old')
    return await automaticMeta(section.from, 'old') && await automaticMeta(section.to, 'new')
  })
}

/** Whether the P4 action one of the addition actions puts a new file in the changelist. */
function actionMismatch(status, action) {
  const text = String(action ?? '').toLowerCase()
  if (status === 'A') return !['add', 'move/add', 'branch'].includes(text)
  if (status === 'D') return !['delete', 'move/delete'].includes(text)
  if (status === 'M') return text === 'delete' || text === 'move/delete'
  return false
}

/** Index opened files by lower-cased workspace-relative path. */
function openedIndex(opened) {
  const index = new Map()
  for (const record of Array.isArray(opened) ? opened : []) {
    if (record === null || typeof record !== 'object' || typeof record.rel !== 'string') continue
    index.set(toSlash(record.rel).toLowerCase(), record)
  }
  return index
}

/**
 * Check the changed files of one P4 workspace against the opened files.
 *
 * Two modes share this check. With a non-empty `moduleCl` (the old strict / V2 flow) every changed file
 * has to be open in exactly that pending changelist with a matching action, and default or foreign
 * changelists fail or stop the check. With an empty `moduleCl` (the ordinary native flow) no fixed
 * changelist is required: any opened record accepts the changed file, whatever its pending changelist,
 * default state or action, and no stop is ever produced; the code-extension limit and the `.meta` /
 * unchanged hints stay.
 * @param options - `changes` (`[{ status, path }]`), `opened` (from `p4Opened`), `moduleCl`,
 *   `root`, `scope`, `codeExtensions`
 * @returns `{ failures, stops, hints }`; stops mean "ask the user", hints only inform
 */
export async function checkP4Changes({ changes, opened, moduleCl, root, scope, codeExtensions }) {
  const failures = []
  const stops = []
  const hints = []
  const cl = String(moduleCl ?? '')
  const strict = moduleCl !== null && moduleCl !== undefined && String(moduleCl).trim() !== ''
  const index = openedIndex(opened)
  const changesByPath = new Map()

  for (const change of Array.isArray(changes) ? changes : []) {
    const rel = toSlash(String(change?.path ?? ''))
    if (rel === '') continue
    changesByPath.set(rel.toLowerCase(), change)
    let kind = await classifyFile(rel, { root, codeExtensions })
    if (kind === 'other' && String(change?.status) === 'D' && rel.toLowerCase().endsWith('.meta')) {
      // A deleted folder whose name contains a dot leaves its `<folder>.meta` behind without a
      // directory to stat; a deleted child under that folder proves it used to be a folder.
      const base = rel.toLowerCase().slice(0, -5)
      const folderDeleted = (Array.isArray(changes) ? changes : []).some((item) => (
        String(item?.status) === 'D'
        && toSlash(String(item?.path ?? '')).toLowerCase().startsWith(`${base}/`)
      ))
      if (folderDeleted) kind = 'meta'
    }
    if (kind === 'other') {
      failures.push(`改了非代码文件 ${rel}：场景和资产不能改，需要的话写进交付文件的 assetRequests 交给用户`)
      continue
    }
    const record = index.get(rel.toLowerCase())
    if (record === undefined) {
      failures.push(strict
        ? `${rel} 改了但没有 check out 到模块 CL ${cl}（已有文件用 p4 edit -c ${cl}，新文件用 p4 add -c ${cl}）`
        : `${rel} 改了但没有 check out 到 P4（已有文件用 p4 edit，新文件用 p4 add；任意 pending CL 或 default 都可以）`)
      continue
    }
    if (strict) {
      if (String(record.change) === 'default') {
        failures.push(`${rel} 开在 default CL 里，用 p4 reopen -c ${cl} ${rel} 挪到模块 CL`)
        continue
      }
      if (String(record.change) !== cl) {
        stops.push(`${rel} 已经在 CL ${record.change} 里（别的工作），按约定停下问用户`)
        continue
      }
      if (actionMismatch(change?.status, record.action)) {
        failures.push(`${rel} 的 P4 操作是 ${record.action}，和实际改动（新增 / 删除 / 修改）对不上`)
        continue
      }
    }
    if (kind === 'code' && change?.status === 'A') {
      const metaRel = `${rel}.meta`
      try {
        const info = await stat(diskPath(root, metaRel))
        if (!info.isFile()) throw new Error('not a file')
      } catch {
        hints.push(strict
          ? `${rel} 还没有 .meta：让 Unity 刷新一次生成 .meta，再 p4 add -c ${cl} ${metaRel}，然后重新 check`
          : `${rel} 还没有 .meta：让 Unity 刷新一次生成 .meta，再 p4 add ${metaRel}（代码文件已开在某个旧 CL 就加 -c <旧 CL>，否则进 default），然后重新 check`)
      }
    }
  }

  for (const record of Array.isArray(opened) ? opened : []) {
    if (record === null || typeof record !== 'object' || typeof record.rel !== 'string') continue
    if (strict && String(record.change) !== cl) continue
    const rel = toSlash(record.rel)
    if (!inScopeWithMeta(rel, scope)) continue
    if (changesByPath.has(rel.toLowerCase())) continue
    hints.push(strict
      ? `${rel} check out 了但没改，可以让 Tasker 用 p4 revert -a -c ${cl} ${rel} 撤掉`
      : `${rel} check out 了但没改，可以在 P4 里撤销这个打开状态`)
  }

  return { failures, stops, hints }
}

/**
 * Description of the module changelist: the module title, its goal and the slices it contains.
 * Lines carrying a used slice or decision id are dropped (a changelist description never shows
 * internal numbers), and the drop count is reported to the caller.
 * @param module - module document
 * @param workspaceName - workspace name used by `module.cls`
 * @param currentSlice - slice record being delivered
 * @returns `{ text, removedLines }`
 */
export function clDescription(module, workspaceName, currentSlice) {
  const contract = module?.contract ?? {}
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const cls = module?.cls?.[workspaceName] ?? {}
  const files = cls?.files !== null && typeof cls?.files === 'object' ? cls.files : {}
  const included = new Set()
  for (const ids of Object.values(files)) {
    for (const id of Array.isArray(ids) ? ids : [ids]) {
      if (typeof id === 'string' && id !== '') included.add(id)
    }
  }
  if (typeof currentSlice?.id === 'string' && currentSlice.id !== '') included.add(currentSlice.id)
  const listed = slices
    .filter((slice) => typeof slice?.id === 'string' && included.has(slice.id))
    .flatMap((slice) => {
      const text = String(`- ${slice.title ?? slice.id}：${slice.delivers ?? ''}`).split('\n')
      return [text[0], ...text.slice(1).map((line) => `  ${line}`)]
    })

  const goalLines = String(contract.goal ?? '').split('\n')
  const lines = [
    ...String(module?.title ?? '').split('\n'),
    '',
    `目标：${goalLines[0]}`,
    ...goalLines.slice(1),
    '',
    '这个 CL 包含：',
    ...(listed.length > 0 ? listed : ['- （这一版还没有 Slice）'])
  ]
  const needles = usedIds(module)
  const patch = [
    'diff --git a/CL b/CL',
    '--- a/CL',
    '+++ b/CL',
    `@@ -1,1 +1,${lines.length} @@`,
    ...lines.map((line) => `+${line}`)
  ].join('\n')
  const hits = findIdLeaks(patch, needles, leakExceptionsOf(module))
  const removed = new Set(hits.map((hit) => hit.line - 5))
  return {
    text: lines.filter((_, index) => !removed.has(index)).join('\n'),
    removedLines: removed.size
  }
}
