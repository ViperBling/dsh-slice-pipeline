/**
 * Cross-module overlap warning: which other modules' live slices already changed some of the same
 * files. The answer is advisory only. Every problem met while scanning (a broken module file, an
 * unreadable directory) is collected in `skipped`, never thrown, because the design and check
 * actions must keep working even when a neighbouring module directory is damaged.
 */

import { readdir, stat } from 'node:fs/promises'
import { join } from 'node:path'
import { parsePatchStats } from '../review-package.js'
import { checkViewOf, readCheckRecord, readVerifiedPatch } from './check-record.js'
import { inScope, pathKey, toSlash } from './fs-utils.js'
import { readModule } from './store.js'

/**
 * Slice states whose files may still be uncommitted, i.e. worth warning about. `abandoned` is in here too:
 * the user gave up on the Slice, not on its files, which stay in the work tree. A Slice that recorded a
 * commit is left out below, whatever its state says, because committing is what this warning is about.
 */
export const LIVE_STATUSES = [
  'implementing', 'checked', 'reviewing', 'verifying', 'fixing', 'reviewed', 'delivered', 'accepted', 'blocked',
  // The states a skipped stage leads to: the Slice is not finished, its files are still uncommitted, and a
  // neighbouring module touching the same files still deserves the warning.
  'review-ready', 'report-ready', 'accept-ready', 'finished',
  'abandoned'
]

/** Never look at more module directories than this: a warning is not worth an unbounded scan. */
const MAX_MODULES = 200

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function optionalText(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function reasonOf(error) {
  return String((error && error.message) || error)
}

/** A `rename from <path>` line names the old side of a rename, which the file headers do not carry. */
const RENAME_FROM = /^rename from (.+)$/

/** Old paths of the renames a patch contains, with quoted paths kept as they are written. */
function renameSourcesOf(text) {
  const result = []
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = rawLine.endsWith('\r') ? rawLine.slice(0, -1) : rawLine
    const match = RENAME_FROM.exec(line)
    if (match !== null) result.push(match[1].trim())
  }
  return result
}

/**
 * Files one patch text changes, decoded back to UTF-8 first.
 * @param decoded - patch text
 * @returns workspace-relative paths; a rename contributes both sides, so an overlap with the old
 *   name is reported too. Empty when the text has no file header.
 */
function filesOfPatchText(decoded) {
  const text = String(decoded ?? '')
  return [...parsePatchStats(text).files.map((file) => file.path), ...renameSourcesOf(text)]
}

/** Files one check recorded as touched, normalized the same way patches are. */
function filesOfCheck(check) {
  const touched = Array.isArray(check?.filesTouched) ? check.filesTouched : []
  return touched
    .map((item) => toSlash(optionalText(item)))
    .filter((item) => item !== '')
}

/**
 * Files the last check of one Slice changed.
 *
 * The patch is found the way every reader of evidence finds it: through the pointer the module
 * publishes. The `checks` entry names the record, the record names the patch, and both have to agree
 * on the check number and the run mark before the bytes are read. No stable file name is assumed —
 * a check writes its patch under a name only that run knows.
 *
 * Nothing here is allowed to stop the caller: this answer is a warning about a neighbouring module,
 * so a record that cannot be read, a digest that does not match or a patch that is gone all fall
 * back to the files the check itself recorded as touched.
 * @param moduleDir - module directory of the other module
 * @param slice - one Slice record of that module
 * @returns {Promise<string[]>} workspace-relative paths, de-duplicated, or `[]`
 */
export async function checkFilesOf(moduleDir, slice) {
  const sliceId = optionalText(slice?.id)
  if (sliceId === '') return []
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  if (checks.length === 0) return []
  const index = checks.length - 1
  const check = checks[index]
  try {
    const read = await readCheckRecord({
      sliceDir: join(moduleDir, sliceId), check, index, sliceId, status: slice.status
    })
    const view = checkViewOf(slice, check, read.record)
    const patch = await readVerifiedPatch({ sliceId, status: slice.status, view, checkFilePath: read.path })
    const files = filesOfPatchText(patch?.decoded)
    if (files.length > 0) return [...new Set(files)]
  } catch {
    // Fall through to what the module remembers about this check.
  }
  return [...new Set(filesOfCheck(check))]
}

/** Whether any workspace of the module points at the work tree being checked. */
function sharesWorkspace(module, workspaceKey) {
  const workspaces = isPlainObject(module?.workspaces) ? Object.values(module.workspaces) : []
  return workspaces.some((workspace) => {
    const root = optionalText(workspace?.root)
    return root !== '' && pathKey(root) === workspaceKey
  })
}

/** The module name stored in `module.json`, with the directory name as fallback. */
function moduleNameOf(module, dirName) {
  const name = optionalText(module?.module)
  return name === '' ? dirName : name
}

/** The human title stored in `module.json`, or '' when it has none. */
function titleOf(module) {
  return typeof module?.title === 'string' ? module.title : ''
}

/** Whether a directory holds no `module.json` at all, which a plain product folder never does. */
async function hasNoStateFile(dir) {
  try {
    await stat(join(dir, 'module.json'))
    return false
  } catch (error) {
    return error?.code === 'ENOENT' || error?.code === 'ENOTDIR'
  }
}

/**
 * Live slices of every other module that works in the same work tree, with the files they changed.
 * @param options - `{ modulesRoot, selfDir, workspaceRoot, ignorePlainDirs }`; `ignorePlainDirs` says
 *   that a subdirectory without `module.json` is ordinary product content of that root and must not be
 *   reported as an unreadable module
 * @returns {Promise<{ entries: Array<{ module: string, title: string, sliceId: string,
 *   status: string, files: string[] }>, skipped: Array<{ dir: string, reason: string }> }>}
 *   one entry per live slice; `skipped` names the directories that could not be read
 */
export async function otherModuleFiles({ modulesRoot, selfDir, workspaceRoot, ignorePlainDirs = false } = {}) {
  const entries = []
  const skipped = []
  const root = optionalText(modulesRoot)
  const workspace = optionalText(workspaceRoot)
  if (root === '' || workspace === '') return { entries, skipped }

  let all
  try {
    all = (await readdir(root, { withFileTypes: true }))
      // A linked module directory (a junction or a symlink) is a real directory too, although the
      // directory entry itself does not say so.
      .filter((item) => item.isDirectory() || item.isSymbolicLink())
      .map((item) => item.name)
      .sort()
  } catch (error) {
    skipped.push({ dir: toSlash(root), reason: reasonOf(error) })
    return { entries, skipped }
  }
  const names = all.slice(0, MAX_MODULES)
  if (all.length > names.length) {
    skipped.push({
      dir: toSlash(root),
      reason: `只看了前 ${MAX_MODULES} 个目录，还有 ${all.length - names.length} 个没看`
    })
  }

  const selfKey = optionalText(selfDir) === '' ? '' : pathKey(optionalText(selfDir))
  const workspaceKey = pathKey(workspace)
  for (const name of names) {
    const dir = join(root, name)
    if (selfKey !== '' && pathKey(dir) === selfKey) continue
    let module
    try {
      module = await readModule(dir)
    } catch (error) {
      // A plain product subdirectory of an `AIOut` folder has no module state; the caller asked for
      // those to be left out of the report. A state file that exists but is broken still counts.
      if (ignorePlainDirs && await hasNoStateFile(dir)) continue
      skipped.push({ dir: toSlash(dir), reason: reasonOf(error) })
      continue
    }
    if (!sharesWorkspace(module, workspaceKey)) continue
    const slices = Array.isArray(module?.slices) ? module.slices : []
    for (const slice of slices) {
      const sliceId = optionalText(slice?.id)
      if (sliceId === '' || !LIVE_STATUSES.includes(slice?.status)) continue
      // A Slice whose commit was registered is no longer uncommitted work, whatever its state.
      if (isPlainObject(slice?.commit)) continue
      const checks = Array.isArray(slice?.checks) ? slice.checks : []
      if (checks.length === 0) continue
      const files = await checkFilesOf(dir, slice)
      if (files.length === 0) continue
      entries.push({
        module: moduleNameOf(module, name),
        title: titleOf(module),
        sliceId,
        status: slice.status,
        files
      })
    }
  }
  return { entries, skipped }
}

/**
 * Which files of the other modules fall inside this module's own paths.
 * @param paths - workspace-relative paths or directories from the design scope or the checked patch
 * @param entries - entries returned by `otherModuleFiles`
 * @returns {Array<{ path: string, module: string, sliceId: string, status: string }>} one item per
 *   overlapping file and slice
 */
export function findOverlaps(paths, entries) {
  const wanted = Array.isArray(paths) ? paths : []
  const overlaps = []
  for (const entry of Array.isArray(entries) ? entries : []) {
    const files = Array.isArray(entry?.files) ? entry.files : []
    for (const file of files) {
      if (!inScope(file, wanted)) continue
      overlaps.push({ path: file, module: entry.module, sliceId: entry.sliceId, status: entry.status })
    }
  }
  return overlaps
}
