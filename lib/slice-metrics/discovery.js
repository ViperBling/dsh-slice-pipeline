/**
 * Discovery and ownership layer of the development-statistics query.
 *
 * A query names one registered workspace and nothing else. The browser never sends a directory, so
 * this layer derives every candidate directory from the registry record of that workspace and then
 * proves the module really belongs to it before a single field is projected:
 *
 * - the project-local source is only the direct first-level directories below the real
 *   `<workspace>/AIOut` folder of the registered workspace;
 * - the fallback source is only the direct first-level directories below the configured fallback
 *   root, and only when that root is a different real directory;
 * - a candidate is a module only when `module.json` has the documented module shape, the recorded
 *   name is the directory name, and its owning workspace (`primaryWorkspace`) names a real
 *   directory that is exactly the registered workspace;
 * - a record whose ownership cannot be proved is reported without its name, and a record that is
 *   proved to belong to another workspace is skipped silently.
 *
 * No command and no subprocess is used: the registered workspace path is already canonical, and a
 * directory is judged by its real path and its segment containment. Symbolic links, junctions and
 * multiply-linked records are refused instead of followed.
 */

import { opendir } from 'node:fs/promises'
import { basename, join } from 'node:path'

import { DEFAULT_AI_OUT_ROOT, isAbsolutePath, resolveAiOutRoot } from '../config.js'
import { pathKey, toSlash } from '../slice-module/fs-utils.js'
import { PRODUCT_ROOT_NAME, isSamePlace, probePath } from '../slice-module/module-layout.js'
import { PATH_KIND, isPlainObject, readJsonFile, samePathIdentity, statIdentityOf } from './budget.js'
import {
  ERROR_CODES, LIMITS, MODULE_NAME, WARNING_CODES, WINDOWS_RESERVED_NAME, safeText
} from './contract.js'
import { moduleRowOfRecord } from './stats.js'

/** A business failure that the route turns into a fixed error envelope. */
export class MetricsError extends Error {
  /**
   * @param code - one of `ERROR_CODES`
   */
  constructor(code) {
    super(code)
    this.name = 'MetricsError'
    this.code = code
  }
}

/**
 * Whether a parsed document has the shape `init` writes for a module.
 * @param record - parsed `module.json`
 * @returns true when the document is recognisably module state
 */
export function isModuleState(record) {
  const contract = record?.contract
  return record?.schemaVersion === 1
    && Number.isSafeInteger(record?.revision) && record.revision >= 1
    && Array.isArray(record?.slices)
    && isPlainObject(contract)
}

/**
 * The module name a record declares, or '' when it declares none.
 * @param record - parsed `module.json`
 * @returns the trimmed name
 */
function recordedModuleName(record) {
  return typeof record?.module === 'string' ? record.module.trim() : ''
}

/**
 * Resolve one registered workspace into the two roots a query may inspect.
 *
 * The registered path must be a real directory (a link is refused), because every later containment
 * decision stands on it. The fallback root is optional and is only read from the current plugin
 * configuration.
 * @param registry - host workspace registry (`get(id)` and `list()`)
 * @param workspaceId - identifier the browser sent
 * @param config - plugin config (only `aiOutRoot` is read)
 * @param budget - request budget, told about an unreadable fallback root
 * @returns `{Promise<{ id, title, hostRoot, hostIdentity, projectRoot, fallbackRoot }>}`; `fallbackRoot` may be ''
 * @throws MetricsError `workspace-not-found` / `workspace-unreadable`
 */
export async function workspaceTargetOf(registry, workspaceId, config, budget) {
  // The same stopping rule as every later step: once the request is cancelled or out of time, no new
  // path is looked at and the route reports the fixed budget failure.
  if (budget && !budget.allowsIo()) throw new MetricsError(ERROR_CODES.limitExceeded)
  const workspace = registry.get(workspaceId)
  if (workspace === undefined || workspace === null) throw new MetricsError(ERROR_CODES.workspaceNotFound)
  const path = typeof workspace.path === 'string' ? workspace.path : ''
  if (!isAbsolutePath(path)) throw new MetricsError(ERROR_CODES.workspaceUnreadable)
  let probe
  try {
    probe = await probePath(path)
  } catch {
    throw new MetricsError(ERROR_CODES.workspaceUnreadable)
  }
  if (!probe.exists || probe.kind !== 'directory' || !isSamePlace(probe)) {
    throw new MetricsError(ERROR_CODES.workspaceUnreadable)
  }
  const hostRoot = toSlash(probe.real)
  const hostIdentity = await statIdentityOf(budget, probe.real)
  if (hostIdentity.kind === PATH_KIND.stopped) throw new MetricsError(ERROR_CODES.limitExceeded)
  if (hostIdentity.kind !== PATH_KIND.directory) throw new MetricsError(ERROR_CODES.workspaceUnreadable)
  const title = safeText(workspace.title) ?? ''
  const target = {
    id: workspaceId,
    title,
    hostRoot,
    hostIdentity,
    projectRoot: toSlash(join(hostRoot, PRODUCT_ROOT_NAME)),
    fallbackRoot: ''
  }
  const configured = resolveAiOutRoot(config?.aiOutRoot ?? DEFAULT_AI_OUT_ROOT)
  if (configured.error !== null) {
    // A broken setting is reported as an unreadable source instead of silently inspecting nothing.
    budget?.addWarning(WARNING_CODES.sourceUnavailable)
  } else if (configured.path !== '') {
    let fallback
    try {
      fallback = await probePath(configured.path)
    } catch {
      fallback = null
    }
    if (fallback !== null && fallback.exists && fallback.kind === 'directory' && isSamePlace(fallback)) {
      const real = toSlash(fallback.real)
      // The same real directory reached twice stays one root; the project source wins.
      if (pathKey(real) !== pathKey(target.projectRoot)) target.fallbackRoot = real
    } else if (fallback !== null && fallback.exists) {
      budget?.addWarning(WARNING_CODES.sourceUnavailable)
    }
  }
  return target
}

/**
 * The result of judging one candidate directory as a module of this workspace.
 *
 * - `owned`: the record is a module of this workspace and may be projected;
 * - `other`: the record is a module of another workspace and must be skipped silently;
 * - `bad`: a module record exists but its ownership cannot be proved — only a nameless warning;
 * - `not-module`: there is no module record there;
 * - `limit`: the request budget stopped the read.
 */
const CANDIDATE = Object.freeze({
  owned: 'owned',
  other: 'other',
  bad: 'bad',
  notModule: 'not-module',
  limit: 'limit',
  replaced: 'replaced'
})

/**
 * Whether one stored workspace record describes a real directory at the same place.
 * @param entry - one entry of `module.workspaces`
 * @returns `{Promise<'same'|'different'|'unknown'>}` relative to the caller's registered root
 */
async function workspaceRootProbe(entry) {
  if (!isPlainObject(entry)) return { kind: 'unknown', real: '' }
  if (entry.vcs !== 'git' && entry.vcs !== 'p4') return { kind: 'unknown', real: '' }
  const root = typeof entry.root === 'string' ? entry.root.trim() : ''
  if (!isAbsolutePath(root)) return { kind: 'unknown', real: '' }
  let probe
  try {
    probe = await probePath(root)
  } catch {
    return { kind: 'unknown', real: '' }
  }
  if (!probe.exists || probe.kind !== 'directory') return { kind: 'unknown', real: '' }
  // A module workspace root that is itself a link cannot be compared by the place it names: the
  // stored path is the only thing the module declared, and it does not name a real directory.
  if (!isSamePlace(probe)) return { kind: 'unknown', real: '' }
  return { kind: 'real', real: toSlash(probe.real) }
}

/**
 * Prove whether one parsed module record belongs to the registered workspace.
 * @param record - parsed `module.json`
 * @param dirName - directory name the record was found in
 * @param hostRoot - canonical real path of the registered workspace
 * @returns `{Promise<'owned'|'other'|'unverified'>}`
 */
async function ownershipOf(record, dirName, hostRoot) {
  const workspaces = record?.workspaces
  if (!isPlainObject(workspaces)) return 'unverified'
  const names = Object.keys(workspaces)
  if (names.length === 0) return 'unverified'
  const declared = typeof record?.primaryWorkspace === 'string' ? record.primaryWorkspace.trim() : ''
  let ownerName = ''
  if (declared !== '') {
    if (!Object.hasOwn(workspaces, declared)) return 'unverified'
    ownerName = declared
  } else {
    // An older record without `primaryWorkspace` is accepted only when exactly one workspace is
    // recorded: then the only candidate is also the only possible owner.
    if (names.length !== 1) return 'unverified'
    ownerName = names[0]
  }
  const name = recordedModuleName(record)
  if (name === '' || name !== dirName) return 'unverified'
  const probe = await workspaceRootProbe(workspaces[ownerName])
  if (probe.kind !== 'real') return 'unverified'
  if (pathKey(probe.real) === pathKey(hostRoot)) return 'owned'
  return 'other'
}

/**
 * Judge one directory as a candidate module of the registered workspace.
 * @param options - `{ dir, dirName, hostRoot, budget }`
 * @returns the candidate verdict with its parsed record when there is one
 */
async function inspectCandidate({ dir, dirName, hostRoot, budget }) {
  if (!budget.allowsIo()) return { kind: CANDIDATE.limit }
  const before = await statIdentityOf(budget, dir)
  if (before.kind === PATH_KIND.stopped) return { kind: CANDIDATE.limit }
  // The enumerated entry was a directory a moment ago; anything else now is a replacement or a link.
  if (before.kind !== PATH_KIND.directory) return { kind: CANDIDATE.replaced }
  const read = await readJsonFile(budget, join(dir, 'module.json'), LIMITS.moduleFileBytes)
  if (!read.ok) {
    if (read.reason === 'missing') return { kind: CANDIDATE.notModule }
    if (read.reason === 'limit' || read.reason === 'stopped') return { kind: CANDIDATE.limit }
    if (read.reason === 'too-large') {
      budget.noteLimit()
      return { kind: CANDIDATE.bad }
    }
    return { kind: CANDIDATE.bad }
  }
  // The record has to come from the very directory that was looked at before it was opened.
  const after = await statIdentityOf(budget, dir)
  if (after.kind === PATH_KIND.stopped) return { kind: CANDIDATE.limit }
  if (!samePathIdentity(before, after)) return { kind: CANDIDATE.replaced }
  if (!isPlainObject(read.value)) return { kind: CANDIDATE.bad }
  if (!isModuleState(read.value)) {
    // A file that does not even have the module shape is not evidence of which workspace owns the
    // directory, so it becomes the nameless warning instead of a row.
    return { kind: CANDIDATE.bad }
  }
  const verdict = await ownershipOf(read.value, dirName, hostRoot)
  if (verdict === 'other') return { kind: CANDIDATE.other }
  if (verdict !== 'owned') return { kind: CANDIDATE.bad }
  // Confirm the candidate directory is still the exact same object after async ownership checks.
  const final = await statIdentityOf(budget, dir)
  if (final.kind === PATH_KIND.stopped) return { kind: CANDIDATE.limit }
  if (!samePathIdentity(before, final)) return { kind: CANDIDATE.replaced }
  return { kind: CANDIDATE.owned, record: read.value }
}

/** Sort key of a module row: project first, newest first, then by name. */
function compareRows(left, right) {
  if (left.row.source !== right.row.source) return left.row.source === 'project' ? -1 : 1
  const leftTime = left.row.updatedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(left.row.updatedAt)
  const rightTime = right.row.updatedAt === null ? Number.NEGATIVE_INFINITY : Date.parse(right.row.updatedAt)
  if (leftTime !== rightTime) return rightTime - leftTime
  return left.row.module.localeCompare(right.row.module)
}

/**
 * List the modules of one registered workspace.
 * @param options - `{ registry, workspaceId, config, budget }`
 * @returns `{Promise<{ workspace, modules, truncated, warningCodes }>}`
 * @throws MetricsError when the workspace cannot be used
 */
export async function discoverModules({ registry, workspaceId, config, budget }) {
  const target = await workspaceTargetOf(registry, workspaceId, config, budget)
  const sources = [
    { source: 'project', root: target.projectRoot },
    { source: 'fallback', root: target.fallbackRoot }
  ]
  const discovered = []
  const seen = new Set()
  let stopped = false
  for (const { source, root } of sources) {
    if (root === '' || stopped) continue
    if (!budget.allowsIo()) {
      budget.noteLimit()
      break
    }
    const hostBefore = await statIdentityOf(budget, target.hostRoot)
    if (hostBefore.kind === PATH_KIND.stopped) {
      budget.noteLimit()
      stopped = true
      break
    }
    if (!samePathIdentity(target.hostIdentity, hostBefore)) {
      budget.addWarning(WARNING_CODES.sourceUnavailable)
      budget.noteLimit()
      stopped = true
      break
    }
    let probe
    try {
      probe = await probePath(root)
    } catch {
      budget.addWarning(WARNING_CODES.sourceUnavailable)
      continue
    }
    if (!probe.exists) continue
    if (probe.kind !== 'directory' || !isSamePlace(probe)) {
      budget.addWarning(WARNING_CODES.sourceUnavailable)
      continue
    }
    const rootIdentity = await statIdentityOf(budget, probe.real)
    if (rootIdentity.kind === PATH_KIND.stopped) {
      budget.noteLimit()
      stopped = true
      break
    }
    if (rootIdentity.kind !== PATH_KIND.directory) {
      budget.addWarning(WARNING_CODES.sourceUnavailable)
      continue
    }
    let folder
    try {
      folder = await opendir(probe.real)
    } catch {
      budget.addWarning(WARNING_CODES.sourceUnavailable)
      continue
    }
    const sourceDiscovered = []
    const sourceSeen = new Set()
    let sourceBroken = false
    // The folder is walked incrementally: the entry budget stops the walk, so a directory with many
    // thousands of names is never listed in full first.
    for await (const entry of folder) {
      if (!budget.takeDiscoveryEntry()) {
        stopped = true
        break
      }
      if (!MODULE_NAME.test(entry.name) || WINDOWS_RESERVED_NAME.test(entry.name)) continue
      if (entry.isSymbolicLink() || !entry.isDirectory()) continue
      const dir = join(probe.real, entry.name)
      const inspected = await inspectCandidate({
        dir, dirName: entry.name, hostRoot: target.hostRoot, budget
      })
      if (inspected.kind === CANDIDATE.limit) {
        budget.noteLimit()
        stopped = true
        break
      }
      // Both the source folder and the registered workspace must still be the exact objects that
      // opened this scan before any candidate from it can be accepted.
      const rootNow = await statIdentityOf(budget, probe.real)
      if (rootNow.kind === PATH_KIND.stopped) {
        budget.noteLimit()
        stopped = true
        break
      }
      const hostNow = await statIdentityOf(budget, target.hostRoot)
      if (hostNow.kind === PATH_KIND.stopped) {
        budget.noteLimit()
        stopped = true
        break
      }
      if (!samePathIdentity(rootIdentity, rootNow) || !samePathIdentity(target.hostIdentity, hostNow)) {
        sourceBroken = true
        budget.addWarning(WARNING_CODES.sourceUnavailable)
        budget.noteLimit()
        stopped = true
        break
      }
      if (inspected.kind === CANDIDATE.replaced || inspected.kind === CANDIDATE.bad) {
        budget.addWarning(WARNING_CODES.recordUnavailable)
        continue
      }
      // A record that is proved to be another workspace's module is skipped without a trace.
      if (inspected.kind !== CANDIDATE.owned) continue
      const key = pathKey(dir)
      if (seen.has(key) || sourceSeen.has(key)) continue
      sourceSeen.add(key)
      if (discovered.length + sourceDiscovered.length >= LIMITS.listModules) {
        budget.noteLimit()
        stopped = true
        break
      }
      sourceDiscovered.push({
        key,
        dir: toSlash(dir),
        row: moduleRowOfRecord(inspected.record, entry.name, source)
      })
    }
    // A source folder or registered workspace replaced while this source was walked discards the
    // records collected from it instead of surfacing them.
    if (!sourceBroken) {
      const afterRoot = await statIdentityOf(budget, probe.real)
      if (afterRoot.kind === PATH_KIND.stopped) {
        budget.noteLimit()
        stopped = true
      } else {
        const afterHost = await statIdentityOf(budget, target.hostRoot)
        if (afterHost.kind === PATH_KIND.stopped) {
          budget.noteLimit()
          stopped = true
        } else if (!samePathIdentity(rootIdentity, afterRoot) || !samePathIdentity(target.hostIdentity, afterHost)) {
          sourceBroken = true
          budget.addWarning(WARNING_CODES.sourceUnavailable)
          budget.noteLimit()
          stopped = true
        }
      }
    }
    if (!sourceBroken) {
      for (const item of sourceDiscovered) {
        seen.add(item.key)
        discovered.push({ dir: item.dir, row: item.row })
      }
    }
  }
  discovered.sort(compareRows)
  return {
    workspace: { id: target.id, title: target.title },
    modules: discovered.map((item) => item.row),
    truncated: budget.truncated,
    warningCodes: budget.warningCodes()
  }
}

/**
 * Ensure every verified directory object still keeps its original identity.
 * @param budget - request budget
 * @param checks - `[path, identity]` pairs to verify
 * @throws MetricsError `limit-exceeded` / `module-not-found`
 */
async function assertAncestorsIntact(budget, checks) {
  for (const [dir, expected] of checks) {
    const current = await statIdentityOf(budget, dir)
    if (current.kind === PATH_KIND.stopped) throw new MetricsError(ERROR_CODES.limitExceeded)
    if (!samePathIdentity(expected, current)) throw new MetricsError(ERROR_CODES.moduleNotFound)
  }
}

/**
 * Resolve the one module directory a detail query names, after proving its ownership again.
 *
 * Nothing from the list response is trusted: the directory is rebuilt from the registered workspace
 * and the current configuration, and the same `module.json` checks run again.
 * @param options - `{ registry, workspaceId, config, budget, module: moduleName, source }`
 * @returns `{Promise<{ workspace, moduleDir, record, guard }>}`
 * @throws MetricsError `module-not-found` / `module-corrupted`
 */
export async function resolveModuleDetail({ registry, workspaceId, config, budget, module: moduleName, source }) {
  const target = await workspaceTargetOf(registry, workspaceId, config, budget)
  const root = source === 'project' ? target.projectRoot : target.fallbackRoot
  // A source that is not configured cannot hold a module for this workspace.
  if (root === '') throw new MetricsError(ERROR_CODES.moduleNotFound)
  let rootProbe
  try {
    rootProbe = await probePath(root)
  } catch {
    throw new MetricsError(ERROR_CODES.moduleNotFound)
  }
  if (!rootProbe.exists || rootProbe.kind !== 'directory' || !isSamePlace(rootProbe)) {
    throw new MetricsError(ERROR_CODES.moduleNotFound)
  }
  const rootIdentity = await statIdentityOf(budget, rootProbe.real)
  if (rootIdentity.kind !== PATH_KIND.directory) {
    if (rootIdentity.kind === PATH_KIND.stopped) throw new MetricsError(ERROR_CODES.limitExceeded)
    throw new MetricsError(ERROR_CODES.moduleNotFound)
  }
  const dir = join(rootProbe.real, moduleName)
  let dirProbe
  try {
    dirProbe = await probePath(dir)
  } catch {
    throw new MetricsError(ERROR_CODES.moduleNotFound)
  }
  if (!dirProbe.exists || dirProbe.kind !== 'directory' || !isSamePlace(dirProbe)) {
    throw new MetricsError(ERROR_CODES.moduleNotFound)
  }
  // The directory has to be a direct child of the authorised root; a deeper path is never a target.
  if (pathKey(dirProbe.real) !== pathKey(join(rootProbe.real, moduleName))
    || basename(dirProbe.real) !== moduleName) {
    throw new MetricsError(ERROR_CODES.moduleNotFound)
  }
  const dirIdentity = await statIdentityOf(budget, dirProbe.real)
  if (dirIdentity.kind !== PATH_KIND.directory) {
    if (dirIdentity.kind === PATH_KIND.stopped) throw new MetricsError(ERROR_CODES.limitExceeded)
    throw new MetricsError(ERROR_CODES.moduleNotFound)
  }
  const read = await readJsonFile(budget, join(dirProbe.real, 'module.json'), LIMITS.moduleFileBytes)
  if (!read.ok) {
    if (read.reason === 'limit' || read.reason === 'stopped') throw new MetricsError(ERROR_CODES.limitExceeded)
    throw new MetricsError(ERROR_CODES.moduleNotFound)
  }
  const ancestorChecks = [
    [dirProbe.real, dirIdentity],
    [rootProbe.real, rootIdentity],
    [target.hostRoot, target.hostIdentity]
  ]
  // All three directory objects must still be identical before and after ownership verification.
  await assertAncestorsIntact(budget, ancestorChecks)
  const record = read.value
  if (!isPlainObject(record)) throw new MetricsError(ERROR_CODES.moduleNotFound)
  const verdict = await ownershipOf(record, moduleName, target.hostRoot)
  if (verdict !== 'owned') throw new MetricsError(ERROR_CODES.moduleNotFound)
  if (!isModuleState(record)) throw new MetricsError(ERROR_CODES.moduleCorrupted)
  await assertAncestorsIntact(budget, ancestorChecks)
  return {
    workspace: { id: target.id, title: target.title },
    moduleDir: toSlash(dirProbe.real),
    record,
    // The verified ancestor chain travels with the record: every later read of Slice material or old
    // check evidence has to prove it is still under these very directory objects.
    guard: {
      hostDir: target.hostRoot,
      hostIdentity: target.hostIdentity,
      rootDir: toSlash(rootProbe.real),
      rootIdentity,
      moduleDir: toSlash(dirProbe.real),
      moduleIdentity: dirIdentity
    }
  }
}
