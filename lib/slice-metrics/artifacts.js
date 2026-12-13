/**
 * Material measurement of one Slice directory.
 *
 * The workflow material of a Slice is a set of files below the Slice directory (`tasks/`,
 * `results/`, `verify/`, review packages, patches, reports, external dispatch folders). A Slice that
 * predates the capture marker keeps the historical answer: a bounded directory walk measures what is
 * there through `lstat` metadata only, so no file content is ever read.
 *
 * A Slice carrying the capture marker is measured by publication instead of by containment: only the
 * materials the workflow itself published count, at the size recorded when it published them, and a
 * current file at the same path is never measured again - a later replacement without a new
 * publication is not this Slice's material. A material the committed state proves was published but
 * whose size was never recorded stays unknown; it is not re-derived from the file system and never
 * turns into a confident zero.
 *
 * In the historical walk every entry that is inspected counts against the request budget (empty
 * directories, ordinary files, links and skipped entries alike). A scan that stops early reports
 * itself as partial instead of pretending the remaining bytes are zero; a directory that could not
 * be read and a directory that really does not exist are two different answers. The publication-based
 * answer opens no material file at all, so it cannot spend that budget on content.
 *
 * A review package is a file the module record names: either the `packagePath` of a recorded review
 * round, or the standard `<part>-R<round>-package.md` name of a recorded round. A leftover file that
 * merely looks like a package is not counted as one, and every recorded package that could not be
 * measured keeps the category partial.
 */

import { lstat, opendir } from 'node:fs/promises'
import { dirname, join, relative } from 'node:path'

import { isAbsolutePath } from '../config.js'
import { isInside, pathKey, resolveAbsolute, toSlash } from '../slice-module/fs-utils.js'
import { isSamePlace, probePath } from '../slice-module/module-layout.js'
import {
  LIMITS, ARTIFACT_CATEGORIES, COMPLETENESS, WARNING_CODES, partBelongsToSlice, safeCount, safeSliceId
} from './contract.js'
import { PATH_KIND, guardIntact, isPlainObject, samePathIdentity, statIdentityOf } from './budget.js'

/** Directories whose content is not workflow material and is never walked. */
const SKIPPED_DIRECTORIES = new Set(['.snapshots', '.archive', '.git', 'node_modules'])

/** One category entry with no measurement at all: numbers are unknown, not zero. */
function missingCategory() {
  return { bytes: null, fileCount: null, completeness: COMPLETENESS.missing }
}

/** Every category in the same state. */
function emptyCategories(completeness) {
  const result = {}
  for (const key of ARTIFACT_CATEGORIES) {
    result[key] = completeness === COMPLETENESS.missing
      ? missingCategory()
      : { bytes: 0, fileCount: 0, completeness }
  }
  return result
}

/** The result when the Slice directory cannot be measured at all. */
function unmeasurableResult(completeness = COMPLETENESS.missing) {
  return {
    byCategory: emptyCategories(completeness),
    totalBytes: null,
    fileCount: null,
    truncated: false,
    completeness: COMPLETENESS.missing
  }
}

function relativeKeyOf(relativePath) {
  const clean = toSlash(String(relativePath ?? '')).replace(/^\.\//, '').replace(/\/+$/, '')
  return process.platform === 'win32' ? clean.toLowerCase() : clean
}

function collapseCapturedArtifacts(capturedArtifacts) {
  const map = new Map()
  if (!Array.isArray(capturedArtifacts) || capturedArtifacts.length === 0) return map
  for (const item of capturedArtifacts) {
    if (!isPlainObject(item)) continue
    if (!ARTIFACT_CATEGORIES.includes(item.category)) continue
    const bytes = safeCount(item.bytes)
    if (bytes === null) continue
    const cleanRel = toSlash(String(item.relPath ?? '')).replace(/^\.\//, '').replace(/\/+$/, '')
    const key = relativeKeyOf(cleanRel)
    if (key === '') continue
    map.set(key, { category: item.category, relPath: cleanRel, bytes })
  }
  return map
}

function applyRecoveredArtifacts({ byCategory, liveFiles, capturedMap, budget, sliceMissing = false }) {
  const recoveredCategories = new Set()
  for (const [key, saved] of capturedMap.entries()) {
    if (liveFiles.has(key)) continue
    const target = byCategory[saved.category]
    if (target.bytes === null || sliceMissing && !recoveredCategories.has(saved.category) && target.fileCount === null) {
      target.bytes = 0
      target.fileCount = 0
    }
    target.bytes += saved.bytes
    target.fileCount += 1
    target.completeness = COMPLETENESS.partial
    recoveredCategories.add(saved.category)
  }
  if (recoveredCategories.size > 0) {
    budget?.addWarning?.(WARNING_CODES.evidenceIncomplete)
  }
  return recoveredCategories
}

/**
 * Rebuild a partial material summary exclusively from sidecar-recorded artifacts when disk cannot be read.
 * @param options - `{ capturedArtifacts, budget, truncated }`
 * @returns wire material summary
 */
export function recoveredOnlyMaterials({ capturedArtifacts, budget, truncated = false } = {}) {
  const capturedMap = collapseCapturedArtifacts(capturedArtifacts)
  if (capturedMap.size === 0) return { ...unmeasurableResult(), truncated }
  const byCategory = emptyCategories(COMPLETENESS.missing)
  const recoveredCategories = applyRecoveredArtifacts({
    byCategory,
    liveFiles: new Map(),
    capturedMap,
    budget,
    sliceMissing: true
  })
  const wire = {}
  let totalBytes = null
  let fileCount = null
  for (const key of ARTIFACT_CATEGORIES) {
    const entry = finalCategory(byCategory[key], byCategory[key].completeness)
    wire[key] = entry
    if (entry.bytes !== null) totalBytes = (totalBytes ?? 0) + entry.bytes
    if (entry.fileCount !== null) fileCount = (fileCount ?? 0) + entry.fileCount
  }
  return {
    byCategory: wire,
    totalBytes,
    fileCount,
    truncated,
    completeness: recoveredCategories.size > 0 ? COMPLETENESS.partial : COMPLETENESS.missing
  }
}

/**
 * Turn one scanned category into its wire shape: an unmeasured category reports null numbers, while a
 * measured one (even partially) reports what was really added up.
 * @param category - scanned category
 * @param completeness - completeness decided for it
 * @returns the wire category
 */
function finalCategory(category, completeness) {
  if (completeness === COMPLETENESS.missing) return missingCategory()
  return { bytes: category.bytes, fileCount: category.fileCount, completeness }
}

/**
 * Category of one file inside a Slice directory, judged by its path only. Package-looking names are
 * `other` here: only a recorded package may enter the review-package category.
 * @param relativePath - path below the Slice directory, with `/` separators
 * @returns one of `ARTIFACT_CATEGORIES`
 */
export function categoryOf(relativePath) {
  const segments = relativePath.split('/')
  const top = segments[0]
  const base = segments[segments.length - 1]
  if (top === 'external-dispatch') return 'externalDispatch'
  if (top === 'tasks') return 'tasks'
  if (top === 'verify') return 'checks'
  if (top === 'results') {
    if (/-R\d+-(?:review|fix)\.json$/.test(base) || /-review\.json$/.test(base)) return 'reviews'
    return 'other'
  }
  if (segments.length !== 1) return 'other'
  if (/^check-\d+\..+\.json$/.test(base)) return 'checks'
  if (/^patch-\d+\..+\.patch$/.test(base)) return 'checks'
  if (/-R\d+-(?:full|increment|human)\.patch$/.test(base)) return 'reviews'
  if (/-R\d+-issues\.json$/.test(base)) return 'reviews'
  if (base === 'report.md' || base === 'report-human.patch') return 'report'
  if (base === 'design.md' || base === 'design.json') return 'design'
  return 'other'
}

/**
 * The review packages the module record names, one entry each so a missing one stays identifiable.
 *
 * A package is only what a completed or skipped review round names; a round that was skipped names
 * no package and is not treated as a missing one. A path outside the Slice directory can never be
 * measured here and stays unresolved.
 * @param reviews - stored review records of one Slice
 * @param sliceReal - verified real directory of the Slice
 * @param sliceId - validated Slice id that owns these reviews
 * @returns `{ expected, unresolved }`; `unresolved` counts records that name no usable package
 */
function expectedPackagesOf(reviews, sliceReal, sliceId) {
  const expected = []
  let unresolved = 0
  for (const review of Array.isArray(reviews) ? reviews : []) {
    if (!isPlainObject(review) || review.skipped === true) continue
    const part = safeSliceId(review.part)
    const round = safeCount(review.round)
    if (part === null || !partBelongsToSlice(part, sliceId)) {
      unresolved += 1
      continue
    }
    if (typeof review.packagePath === 'string' && review.packagePath.trim() !== '') {
      const spelled = toSlash(review.packagePath.trim())
      if (!isInside(spelled, sliceReal)) {
        unresolved += 1
        continue
      }
      expected.push({ kind: 'path', key: pathKey(spelled), resolved: false })
      continue
    }
    if (round !== null && round >= 1) {
      expected.push({ kind: 'name', name: `${part}-R${round}-package.md`, resolved: false })
      continue
    }
    unresolved += 1
  }
  return { expected, unresolved }
}

/**
 * Statistic key of one directory entry; size only for an ordinary file.
 * @param budget - request budget
 * @param path - absolute entry path
 * @returns `{ size, regular, dev, ino }` or `{ skipped: true }`
 */
async function entryInfo(budget, path) {
  if (!budget.allowsIo()) return { skipped: true }
  try {
    const info = await lstat(path)
    return {
      size: info.size,
      regular: info.isFile() && !info.isSymbolicLink(),
      dev: info.dev,
      ino: info.ino
    }
  } catch {
    return { skipped: true }
  }
}

function isSafeSliceRelative(rel) {
  if (typeof rel !== 'string' || rel === '' || rel.includes('\0') || isAbsolutePath(rel)) return false
  const clean = toSlash(rel).replace(/^\.\//, '').replace(/\/+$/, '')
  if (clean === '' || clean === '.') return false
  const parts = clean.split('/')
  if (parts.length > LIMITS.materialDepth) return false
  return parts.every((seg) => seg !== '' && seg !== '.' && seg !== '..')
}

async function confirmedRelPathOf(rawPath, sliceReal, validId, aliasState) {
  if (typeof rawPath !== 'string') return null
  const trimmed = rawPath.trim()
  if (trimmed === '') return null
  const normalized = toSlash(trimmed).replace(/^\.\//, '').replace(/\/+$/, '')
  if (!isAbsolutePath(normalized)) {
    return isSafeSliceRelative(normalized) ? normalized : null
  }
  const abs = resolveAbsolute(normalized)
  if (isInside(abs, sliceReal)) {
    const rel = toSlash(relative(sliceReal, abs)).replace(/\/+$/, '')
    return isSafeSliceRelative(rel) ? rel : null
  }
  // Support platform parent symlinks (e.g. macOS /var -> /private/var) by verifying the slice root prefix.
  const marker = `/${validId}/`
  const markerPos = abs.lastIndexOf(marker)
  if (markerPos < 0) return null
  const prefix = abs.slice(0, markerPos + validId.length + 1)
  const prefixKey = pathKey(prefix)
  let matched = aliasState.get(prefixKey)
  if (matched === undefined) {
    try {
      const probe = await probePath(prefix)
      matched = Boolean(probe.exists && probe.kind === 'directory' && pathKey(probe.real) === pathKey(sliceReal))
    } catch {
      matched = false
    }
    aliasState.set(prefixKey, matched)
  }
  if (!matched) return null
  const rel = abs.slice(markerPos + validId.length + 2).replace(/\/+$/, '')
  return isSafeSliceRelative(rel) ? rel : null
}

/**
 * Whether the workflow published the implementation task book of this Slice.
 *
 * A non-manual implementation dispatch writes the book before the state says the Slice is being
 * implemented, so every later status (or a tasker dispatch watch, a delivered check or a review)
 * proves that `tasks/<id>-impl.md` exists as a published material. A manual implementation publishes
 * no book at all.
 * @param slice - stored Slice record
 * @returns true when the implementation task book was published
 */
const IMPLEMENTED_STATUSES = new Set([
  'implementing', 'fixing', 'checking', 'checked', 'reviewing', 'verifying', 'reviewed',
  'report-ready', 'delivered', 'accept-ready', 'accepted', 'submitted', 'finished'
])

function implementationBookPublished(slice) {
  if (!isPlainObject(slice) || slice.manualImplementation === true) return false
  // The part list is written together with the implementation dispatch, so it proves the book exists
  // even when the Slice later stops before its first check.
  if (Array.isArray(slice.parts) && slice.parts.length > 0) return true
  if (isPlainObject(slice.dispatchWatch) && slice.dispatchWatch.role === 'tasker') return true
  if (Array.isArray(slice.checks) && slice.checks.length > 0) return true
  if ((Array.isArray(slice.reviews) ? slice.reviews : []).some((review) => isPlainObject(review) && review.skipped !== true)) {
    return true
  }
  if (typeof slice.snapshots?.base === 'string' && slice.snapshots.base !== '') return true
  return IMPLEMENTED_STATUSES.has(String(slice.status ?? ''))
}

/**
 * The materials the committed state itself proves were published for one captured Slice.
 *
 * Only paths the flow writes at a known place are derived here; a path that merely exists in the Slice
 * directory is never added. Each entry keeps the category the material belongs to and whether its
 * published size has to be known for the category to be complete.
 * @param options - `{ slice, validId, sliceReal }`
 * @returns Map of relative-path key to `{ relPath, category, required }`
 */
async function collectConfirmedSliceRefs({ slice, validId, sliceReal }) {
  const refs = new Map()
  if (!isPlainObject(slice)) return refs
  const aliasState = new Map()
  const add = async (rawPath, opts = {}) => {
    const relPath = await confirmedRelPathOf(rawPath, sliceReal, validId, aliasState)
    if (relPath === null) return
    const key = relativeKeyOf(relPath)
    if (key === '') return
    const prev = refs.get(key)
    refs.set(key, {
      relPath,
      category: opts.category ?? prev?.category ?? null,
      required: opts.required !== undefined ? opts.required : (prev?.required ?? true)
    })
  }

  if (isPlainObject(slice.design)) {
    await add(slice.design.md, { category: 'design' })
    await add(slice.design.json, { category: 'design' })
  }
  const waived = isPlainObject(slice.waiver) && slice.waiver.byUser === true
  if (isPlainObject(slice.designDispatch)) {
    // An external dispatch names its own book; a built-in Designer always writes the fixed one.
    await add(slice.designDispatch.taskBookPath)
  } else if (isPlainObject(slice.design) && !waived) {
    // A waived design is written by the Lead: nobody dispatched a Designer, so no book exists for it.
    await add(`tasks/${validId}-design.md`, { category: 'tasks' })
  }
  if (implementationBookPublished(slice)) {
    await add(`tasks/${validId}-impl.md`, { category: 'tasks' })
  }
  for (const check of Array.isArray(slice.checks) ? slice.checks : []) {
    if (!isPlainObject(check)) continue
    await add(check.checkFile, { category: 'checks' })
    await add(check.patchPath, { category: 'checks', required: false })
    if (Number.isSafeInteger(check.n) && typeof check.runId === 'string' && /^[A-Za-z0-9._-]+$/.test(check.runId)) {
      await add(`patch-${check.n}.${check.runId}.patch`, { category: 'checks', required: false })
    }
    await add(check.resultPath)
  }
  for (const verif of Array.isArray(slice.verifications) ? slice.verifications : []) {
    if (!isPlainObject(verif)) continue
    await add(verif.logPath, { category: 'checks' })
    for (const file of Array.isArray(verif.files) ? verif.files : []) {
      await add(file, { category: 'other' })
    }
  }
  for (const review of Array.isArray(slice.reviews) ? slice.reviews : []) {
    if (!isPlainObject(review) || review.skipped === true) continue
    const fallbackPkg = partBelongsToSlice(safeSliceId(review.part), validId) && safeCount(review.round) >= 1
      ? `${review.part}-R${review.round}-package.md`
      : null
    await add(review.packagePath ?? fallbackPkg, { category: 'reviewPackage' })
    await add(review.taskBookPath, { required: false })
    if (isPlainObject(review.builtinDispatch)) await add(review.builtinDispatch.taskBookPath, { required: false })
    if (isPlainObject(review.dispatch)) await add(review.dispatch.taskBookPath, { required: false })
    if (review.ingestedAt != null) {
      await add(review.resultPath)
    }
  }
  if (typeof slice.report === 'string' && slice.report.trim() !== '') {
    await add(slice.report, { category: 'report' })
  }
  if (isPlainObject(slice.reverted) && Array.isArray(slice.reverted.files) && slice.reverted.files.length > 0) {
    await add(slice.reverted.patchPath ?? `${validId}-revert.patch`, { category: 'other' })
  }
  return refs
}

function finalizeMaterialWire({
  byCategory,
  liveFiles,
  capturedMap,
  packages,
  budget,
  truncated = false,
  readIncomplete = false,
  missingCategories = null
}) {
  const recoveredCategories = applyRecoveredArtifacts({ byCategory, liveFiles, capturedMap, budget })
  if (truncated || readIncomplete) degradeCategories(byCategory)
  if (missingCategories !== null) {
    for (const cat of missingCategories) {
      if (byCategory[cat].fileCount === 0 && !recoveredCategories.has(cat)) {
        byCategory[cat].completeness = COMPLETENESS.missing
      } else if (byCategory[cat].completeness === COMPLETENESS.complete) {
        byCategory[cat].completeness = COMPLETENESS.partial
      }
    }
  }
  // The review package category reports exactly the recorded packages it could not measure: a partial
  // measurement when some were found, a missing one when none of them was.
  const unresolvedCount = packages.unresolved + packages.expected.filter((entry) => !entry.resolved).length
  if (unresolvedCount > 0) {
    const resolvedCount = packages.expected.filter((entry) => entry.resolved).length
    byCategory.reviewPackage.completeness = (resolvedCount > 0 || recoveredCategories.has('reviewPackage'))
      ? COMPLETENESS.partial
      : COMPLETENESS.missing
  }
  const wire = {}
  let totalBytes = null
  let fileCount = null
  for (const key of ARTIFACT_CATEGORIES) {
    const category = finalCategory(byCategory[key], byCategory[key].completeness)
    wire[key] = category
    if (category.bytes !== null) totalBytes = (totalBytes ?? 0) + category.bytes
    if (category.fileCount !== null) fileCount = (fileCount ?? 0) + category.fileCount
  }
  const values = ARTIFACT_CATEGORIES.map((key) => wire[key].completeness)
  const complete = !truncated && !readIncomplete && recoveredCategories.size === 0
    && (missingCategories === null || missingCategories.size === 0)
    && values.every((value) => value === COMPLETENESS.complete)
  return {
    byCategory: wire,
    totalBytes,
    fileCount,
    truncated,
    completeness: complete
      ? COMPLETENESS.complete
      : (values.every((value) => value === COMPLETENESS.missing) ? COMPLETENESS.missing : COMPLETENESS.partial)
  }
}

/**
 * Turn the published-material evidence of one captured Slice into its wire shape.
 *
 * Only sizes recorded when the workflow published a material are counted, so a file that merely sits
 * at a published path today cannot replace the recorded size. A category whose published material has
 * no recorded size is partial (or missing when nothing in it is known); a sidecar gap keeps no
 * category complete, and a category with no proven byte at all is left out of the totals instead of
 * being reported as a confident zero.
 * @param options - `{ byCategory, missingCategories, partialCategories, captureIncomplete,
 *   captureTruncated, packages, budget }`
 * @returns wire material summary
 */
function finalizeConfirmedMaterials({
  byCategory,
  missingCategories,
  partialCategories,
  captureIncomplete,
  captureTruncated,
  packages,
  budget
}) {
  // A recorded review round whose package was never measured keeps the package category partial (or
  // missing when no package was measured at all).
  const unresolvedPackages = packages.unresolved + packages.expected.filter((entry) => !entry.resolved).length
  if (unresolvedPackages > 0) missingCategories.add('reviewPackage')
  if (captureIncomplete) degradeCategories(byCategory)
  for (const category of partialCategories) {
    const target = byCategory[category]
    if (target.completeness === COMPLETENESS.complete) target.completeness = COMPLETENESS.partial
  }
  for (const category of missingCategories) {
    const target = byCategory[category]
    target.completeness = target.fileCount === 0 ? COMPLETENESS.missing : COMPLETENESS.partial
  }
  if (missingCategories.size > 0) budget.addWarning(WARNING_CODES.evidenceIncomplete)

  // When anything about this Slice's materials is unknown, an empty category no longer proves a zero:
  // only files that were really measured make the totals known, and with none of them the total stays
  // blank instead of reading 0.
  const unknownPresent = captureIncomplete || missingCategories.size > 0 || partialCategories.size > 0
  const wire = {}
  let totalBytes = null
  let fileCount = null
  for (const key of ARTIFACT_CATEGORIES) {
    const category = finalCategory(byCategory[key], byCategory[key].completeness)
    wire[key] = category
    const proven = category.completeness === COMPLETENESS.complete
      ? (category.fileCount > 0 || !unknownPresent)
      : (category.completeness === COMPLETENESS.partial && category.fileCount > 0)
    if (!proven) continue
    totalBytes = (totalBytes ?? 0) + category.bytes
    fileCount = (fileCount ?? 0) + category.fileCount
  }
  const values = ARTIFACT_CATEGORIES.map((key) => wire[key].completeness)
  const complete = !captureIncomplete && missingCategories.size === 0
    && values.every((value) => value === COMPLETENESS.complete)
  return {
    byCategory: wire,
    totalBytes,
    fileCount,
    truncated: captureTruncated,
    completeness: complete
      ? COMPLETENESS.complete
      : (values.every((value) => value === COMPLETENESS.missing) ? COMPLETENESS.missing : COMPLETENESS.partial)
  }
}

/**
 * Measure a captured Slice by what its workflow published instead of by what its directory holds.
 *
 * Every sidecar artifact record is a material the flow published for this very capture at a revision
 * the verified state already knows; the recorded size is the answer, and the material content is never
 * read. The committed Slice record supplies the materials whose publication is proved but whose size
 * may be missing - those stay unknown rather than being re-measured from a same-path replacement.
 * @param options - `{ slice, validId, sliceReal, directoryIdentity, packages, capturedMap, budget,
 *   captureIncomplete, captureTruncated }`
 * @returns wire material summary
 */
async function measureConfirmedOnlyMaterials({
  slice,
  validId,
  sliceReal,
  directoryIdentity,
  packages,
  capturedMap,
  budget,
  captureIncomplete = false,
  captureTruncated = false
}) {
  const byCategory = emptyCategories(COMPLETENESS.complete)
  const missingCategories = new Set()
  const partialCategories = new Set()
  const confirmedRefs = await collectConfirmedSliceRefs({ slice, validId, sliceReal })

  // A published material may only be looked at through directories that are still the verified real
  // ones: the Slice root and every parent directory have to be the same objects, walkable without a
  // link. Otherwise a directory swapped for a link could make an unrelated file stand in for the
  // published material and change this Slice's completeness.
  const verifiedDirs = new Map()
  let rootChecked = false
  let rootState = null
  let lookupsStopped = false

  const rootDirStateOf = async () => {
    if (rootChecked) return rootState
    rootChecked = true
    if (!budget.allowsIo()) {
      lookupsStopped = true
      return null
    }
    const verified = await verifyWalkDir(
      { dir: sliceReal, relative: '', ancestors: [], expectedIdentity: directoryIdentity },
      sliceReal,
      budget
    )
    if (verified.stopped) {
      lookupsStopped = true
      return null
    }
    rootState = verified.ok ? { dir: sliceReal, identity: verified.identity, ancestors: [] } : null
    return rootState
  }

  const parentDirStateOf = async (relativeDir) => {
    if (relativeDir === '') return rootDirStateOf()
    if (verifiedDirs.has(relativeDir)) return verifiedDirs.get(relativeDir)
    const parts = relativeDir.split('/')
    const parent = await parentDirStateOf(parts.slice(0, -1).join('/'))
    if (parent === null) {
      verifiedDirs.set(relativeDir, null)
      return null
    }
    if (!budget.allowsIo() || !budget.takeMaterialEntry()) {
      lookupsStopped = true
      verifiedDirs.set(relativeDir, null)
      return null
    }
    const dir = join(parent.dir, parts[parts.length - 1])
    const expected = await statIdentityOf(budget, dir)
    if (expected.kind === PATH_KIND.stopped) {
      lookupsStopped = true
      verifiedDirs.set(relativeDir, null)
      return null
    }
    if (expected.kind !== PATH_KIND.directory || expected.identity === null) {
      verifiedDirs.set(relativeDir, null)
      return null
    }
    const ancestors = [...parent.ancestors, { dir: parent.dir, identity: parent.identity }]
    const verified = await verifyWalkDir({ dir, relative: relativeDir, ancestors, expectedIdentity: expected }, sliceReal, budget)
    if (verified.stopped) lookupsStopped = true
    const state = verified.ok ? { dir, identity: verified.identity, ancestors } : null
    verifiedDirs.set(relativeDir, state)
    return state
  }

  const allKeys = new Set([...confirmedRefs.keys(), ...capturedMap.keys()])
  for (const key of allKeys) {
    const ref = confirmedRefs.get(key) ?? null
    const saved = capturedMap.get(key) ?? null
    const relPath = ref?.relPath ?? saved?.relPath ?? ''
    if (!isSafeSliceRelative(relPath)) continue
    if (saved === null) {
      // The state proves this material was published, but no size was recorded for it: the category
      // stays unknown instead of being measured again from whatever now sits at that path.
      if (ref?.required === true) missingCategories.add(ref.category ?? categoryOf(relPath))
      continue
    }
    const segments = relPath.split('/')
    let matchedPackageIdx = -1
    for (let idx = 0; idx < packages.expected.length; idx += 1) {
      const expected = packages.expected[idx]
      if (expected.resolved) continue
      if (expected.kind === 'path' && expected.key === pathKey(join(sliceReal, relPath))) {
        matchedPackageIdx = idx
        break
      }
      if (expected.kind === 'name' && segments.length === 1 && expected.name === segments[0]) {
        matchedPackageIdx = idx
        break
      }
    }
    if (matchedPackageIdx >= 0) packages.expected[matchedPackageIdx].resolved = true
    const category = matchedPackageIdx >= 0
      ? 'reviewPackage'
      : (ref?.category ?? saved.category ?? categoryOf(relPath))
    const bytes = Math.max(0, safeCount(saved.bytes) ?? 0)
    byCategory[category].bytes += bytes
    byCategory[category].fileCount += 1
    // The recorded publish metadata is checked against the ordinary file at that path when the request
    // can still look, but only through directories that are still the verified real ones. A file that
    // is gone, changed its kind or holds another size than the published version keeps its recorded
    // size, but the category may no longer claim to be complete; when the look itself cannot be proven
    // (or cannot be made), the file adds no completeness either.
    if (!lookupsStopped && budget.allowsIo()) {
      const parentRel = segments.length > 1 ? segments.slice(0, -1).join('/') : ''
      const dirState = await parentDirStateOf(parentRel)
      let currentProven = false
      if (dirState !== null) {
        if (!budget.allowsIo() || !budget.takeMaterialEntry()) {
          lookupsStopped = true
        } else {
          const info = await entryInfo(budget, join(dirState.dir, segments[segments.length - 1]))
          const after = await verifyWalkDir({
            dir: dirState.dir,
            relative: parentRel,
            ancestors: dirState.ancestors,
            expectedIdentity: dirState.identity
          }, sliceReal, budget)
          if (after.stopped) lookupsStopped = true
          currentProven = after.ok && info.skipped !== true && info.regular === true && info.size === bytes
        }
      }
      if (!currentProven && !lookupsStopped) partialCategories.add(category)
    }
  }
  return finalizeConfirmedMaterials({
    byCategory,
    missingCategories,
    partialCategories,
    captureIncomplete,
    captureTruncated,
    packages,
    budget
  })
}

/**
 * Verify one queued directory before opening or adopting what was read from it: every ancestor
 * below the Slice root must still have the same object identity, no link may lie along the path,
 * the directory must stay inside the Slice root, and its own object identity must match.
 * @param current - `{ dir, relative, ancestors, expectedIdentity }`
 * @param sliceReal - verified real Slice directory
 * @param budget - request budget
 * @returns `{ ok, stopped, identity }`
 */
async function verifyWalkDir(current, sliceReal, budget) {
  if (!budget.allowsIo()) return { ok: false, stopped: true, identity: null }
  for (const ancestor of current.ancestors) {
    const currentAncestor = await statIdentityOf(budget, ancestor.dir)
    if (currentAncestor.kind === PATH_KIND.stopped) return { ok: false, stopped: true, identity: null }
    if (!samePathIdentity(ancestor.identity, currentAncestor)) {
      return { ok: false, stopped: false, identity: null }
    }
  }
  let probe
  try {
    probe = await probePath(current.dir)
  } catch {
    return { ok: false, stopped: false, identity: null }
  }
  if (!probe.exists || probe.kind !== 'directory' || !isSamePlace(probe)) {
    return { ok: false, stopped: false, identity: null }
  }
  if (current.relative === '') {
    if (pathKey(probe.real) !== pathKey(sliceReal)) return { ok: false, stopped: false, identity: null }
  } else if (!isInside(probe.real, sliceReal) || pathKey(probe.real) === pathKey(sliceReal)) {
    return { ok: false, stopped: false, identity: null }
  }
  const identity = await statIdentityOf(budget, current.dir)
  if (identity.kind === PATH_KIND.stopped) return { ok: false, stopped: true, identity: null }
  if (identity.kind !== PATH_KIND.directory || identity.identity === null) {
    return { ok: false, stopped: false, identity: null }
  }
  if (current.expectedIdentity !== null && !samePathIdentity(current.expectedIdentity, identity)) {
    return { ok: false, stopped: false, identity: null }
  }
  return { ok: true, stopped: false, identity }
}

/**
 * Mark every category that is still complete as partial.
 * @param byCategory - category record to change in place
 */
function degradeCategories(byCategory) {
  for (const key of ARTIFACT_CATEGORIES) {
    if (byCategory[key].completeness === COMPLETENESS.complete) byCategory[key].completeness = COMPLETENESS.partial
  }
}

/**
 * Measure the workflow material of one Slice.
 *
 * A Slice without the capture marker is measured by the historical directory walk; a captured one is
 * measured by the published materials its sidecar recorded, and `captureIncomplete`/`captureTruncated`
 * say whether that sidecar evidence for this Slice was itself incomplete.
 * @param options - `{ moduleDirReal, sliceId, slice, reviews, budget, guard, capturedArtifacts,
 *   confirmedOnly, captureIncomplete, captureTruncated }`; the module directory must already be the
 *   verified real directory, the Slice id must be a legal one, and the verified ancestor chain travels
 *   with every read so bytes of a replaced module are never attributed to it
 * @returns `{Promise<{ byCategory, totalBytes, fileCount, truncated, completeness }>}`; an unmeasured
 *   category reports null numbers, never zero
 */
export async function measureSliceMaterials({
  moduleDirReal,
  sliceId,
  slice = null,
  reviews,
  budget,
  guard = null,
  capturedArtifacts = null,
  confirmedOnly = false,
  captureIncomplete = false,
  captureTruncated = false
}) {
  const capturedMap = collapseCapturedArtifacts(capturedArtifacts)
  const moduleDir = toSlash(String(moduleDirReal ?? ''))
  const validId = safeSliceId(String(sliceId ?? ''))
  if (moduleDir === '' || validId === null) {
    // An invalid Slice id has no directory of its own; falling back to the module root would measure
    // the module's own files as that Slice's material.
    return unmeasurableResult()
  }
  if (!budget.allowsIo()) {
    budget.noteLimit()
    return recoveredOnlyMaterials({ capturedArtifacts, budget, truncated: true })
  }
  const before = await guardIntact(guard, budget)
  if (!before.ok) {
    if (before.stopped) budget.noteLimit()
    budget.addWarning(WARNING_CODES.evidenceIncomplete)
    return recoveredOnlyMaterials({ capturedArtifacts, budget, truncated: before.stopped })
  }
  const sliceDir = toSlash(join(moduleDir, validId))
  let sliceProbe
  try {
    sliceProbe = await probePath(sliceDir)
  } catch {
    // The directory could not be judged at all: this is a read failure, not an empty directory.
    return recoveredOnlyMaterials({ capturedArtifacts, budget, truncated: false })
  }
  const packages = expectedPackagesOf(reviews, sliceProbe.real ?? sliceDir, validId)
  if (!sliceProbe.exists) {
    if (capturedMap.size > 0) {
      return recoveredOnlyMaterials({ capturedArtifacts, budget, truncated: false })
    }
    // A Slice that never opened a directory has no material yet. A package the record names but the
    // directory does not hold is a missing measurement, never a zero-byte package.
    const byCategory = emptyCategories(COMPLETENESS.complete)
    if (confirmedOnly && isPlainObject(slice)) {
      // The captured Slice is measured by what its state proves was published: a directory that is
      // gone changes nothing about those materials, and none of them may turn into a confident zero.
      const missingCategories = new Set()
      if (packages.expected.length > 0 || packages.unresolved > 0) missingCategories.add('reviewPackage')
      const refs = await collectConfirmedSliceRefs({ slice, validId, sliceReal: sliceDir })
      for (const ref of refs.values()) {
        if (!ref.required) continue
        missingCategories.add(ref.category ?? categoryOf(ref.relPath))
      }
      return finalizeConfirmedMaterials({
        byCategory,
        missingCategories,
        partialCategories: new Set(),
        captureIncomplete,
        captureTruncated,
        packages,
        budget
      })
    }
    const expectedMissing = packages.expected.length > 0 || packages.unresolved > 0
    if (expectedMissing) byCategory.reviewPackage = missingCategory()
    return {
      byCategory,
      totalBytes: 0,
      fileCount: 0,
      truncated: false,
      completeness: expectedMissing ? COMPLETENESS.partial : COMPLETENESS.complete
    }
  }
  // The Slice directory has to be the direct real child it was derived as; an in-module link to
  // another Slice is not this Slice's directory.
  if (sliceProbe.kind !== 'directory'
    || !isSamePlace(sliceProbe)
    || pathKey(sliceProbe.real) !== pathKey(sliceDir)
    || pathKey(dirname(sliceProbe.real)) !== pathKey(moduleDir)) {
    return unmeasurableResult()
  }
  const directoryIdentity = await statIdentityOf(budget, sliceDir)
  if (directoryIdentity.kind === PATH_KIND.stopped) {
    budget.noteLimit()
    return recoveredOnlyMaterials({ capturedArtifacts, budget, truncated: true })
  }
  if (directoryIdentity.kind !== PATH_KIND.directory) {
    return recoveredOnlyMaterials({ capturedArtifacts, budget, truncated: false })
  }
  const sliceReal = sliceProbe.real
  if (confirmedOnly) {
    return measureConfirmedOnlyMaterials({
      slice,
      validId,
      sliceReal,
      directoryIdentity,
      packages,
      capturedMap,
      budget,
      captureIncomplete,
      captureTruncated
    })
  }
  const byCategory = emptyCategories(COMPLETENESS.complete)
  const liveFiles = new Map()
  let truncated = false
  let readIncomplete = false
  let stopped = false
  let sliceEntries = 0
  const stack = [{ dir: sliceReal, relative: '', depth: 0, ancestors: [], expectedIdentity: directoryIdentity }]
  while (stack.length > 0) {
    const current = stack.pop()
    if (!budget.allowsIo()) {
      truncated = true
      budget.noteLimit()
      break
    }
    let dirIdentity = directoryIdentity
    if (current.relative !== '') {
      // Every queued subdirectory is re-verified without following links before opening it, so a
      // directory replaced after enumeration is never traversed.
      const beforeDir = await verifyWalkDir(current, sliceReal, budget)
      if (!beforeDir.ok) {
        if (beforeDir.stopped) {
          truncated = true
          budget.noteLimit()
          break
        }
        readIncomplete = true
        budget.addWarning(WARNING_CODES.evidenceIncomplete)
        continue
      }
      dirIdentity = beforeDir.identity
    }
    let folder
    try {
      folder = await opendir(current.dir)
    } catch {
      if (current.relative === '' && sliceEntries === 0) {
        // The material root itself could not be opened: nothing of this Slice was measured, so the
        // numbers are unknown at both the category and the total level.
        budget.addWarning(WARNING_CODES.evidenceIncomplete)
        return unmeasurableResult()
      }
      readIncomplete = true
      budget.addWarning(WARNING_CODES.evidenceIncomplete)
      continue
    }
    const localAdds = []
    const localResolved = new Set()
    const localSubdirs = []
    // Incremental iteration: the entry budgets stop the walk, so one folder with many names is never
    // read into memory whole; measurements stay staged until the directory identity is confirmed again.
    for await (const entry of folder) {
      sliceEntries += 1
      if (sliceEntries > LIMITS.sliceMaterialEntries) {
        truncated = true
        stopped = true
        budget.noteLimit()
        break
      }
      if (!budget.takeMaterialEntry()) {
        truncated = true
        stopped = true
        break
      }
      const relative = current.relative === '' ? entry.name : `${current.relative}/${entry.name}`
      if (entry.isSymbolicLink()) continue
      // Entries below the allowed depth are not measured; the categories affected become partial.
      if (current.depth + 1 > LIMITS.materialDepth) {
        truncated = true
        budget.noteLimit()
        continue
      }
      if (entry.isDirectory()) {
        if (SKIPPED_DIRECTORIES.has(entry.name)) continue
        const subDir = join(current.dir, entry.name)
        const subIdentity = await statIdentityOf(budget, subDir)
        if (subIdentity.kind === PATH_KIND.stopped) {
          truncated = true
          stopped = true
          budget.noteLimit()
          break
        }
        if (subIdentity.kind !== PATH_KIND.directory || subIdentity.identity === null) {
          readIncomplete = true
          budget.addWarning(WARNING_CODES.evidenceIncomplete)
          continue
        }
        localSubdirs.push({
          dir: subDir,
          relative,
          depth: current.depth + 1,
          ancestors: [...current.ancestors, { dir: current.dir, identity: dirIdentity }],
          expectedIdentity: subIdentity
        })
        continue
      }
      if (!entry.isFile()) continue
      const absolute = join(current.dir, entry.name)
      const info = await entryInfo(budget, absolute)
      if (info.skipped === true) {
        if (!budget.allowsIo()) {
          truncated = true
          stopped = true
          budget.noteLimit()
          break
        }
        readIncomplete = true
        budget.addWarning(WARNING_CODES.evidenceIncomplete)
        continue
      }
      if (info.regular !== true) continue
      // A recorded package wins over the name-based category, and the record it satisfies is marked
      // so a second package that was never found keeps the category partial.
      let isPackage = false
      for (let idx = 0; idx < packages.expected.length; idx += 1) {
        const expected = packages.expected[idx]
        if (expected.resolved || localResolved.has(idx)) continue
        if (expected.kind === 'path' && expected.key === pathKey(absolute)) {
          localResolved.add(idx)
          isPackage = true
          break
        }
        if (expected.kind === 'name' && current.relative === '' && expected.name === entry.name) {
          localResolved.add(idx)
          isPackage = true
          break
        }
      }
      const category = isPackage ? 'reviewPackage' : categoryOf(relative)
      localAdds.push({ category, relPath: relative, bytes: Math.max(0, safeCount(info.size) ?? 0) })
    }
    const afterDir = await verifyWalkDir({ ...current, expectedIdentity: dirIdentity }, sliceReal, budget)
    if (!afterDir.ok) {
      if (current.relative === '') {
        if (afterDir.stopped) budget.noteLimit()
        budget.addWarning(WARNING_CODES.evidenceIncomplete)
        return recoveredOnlyMaterials({ capturedArtifacts, budget, truncated: afterDir.stopped })
      }
      if (afterDir.stopped) {
        truncated = true
        budget.noteLimit()
        break
      }
      readIncomplete = true
      budget.addWarning(WARNING_CODES.evidenceIncomplete)
      if (stopped) break
      continue
    }
    for (const add of localAdds) {
      const target = byCategory[add.category]
      target.bytes += add.bytes
      target.fileCount += 1
      liveFiles.set(relativeKeyOf(add.relPath), add.bytes)
    }
    for (const idx of localResolved) packages.expected[idx].resolved = true
    if (stopped) break
    for (const subdir of localSubdirs) stack.push(subdir)
  }
  // The directory and its ancestors must still be the exact objects they were when the walk started;
  // otherwise the measurement is dropped instead of being attributed to this Slice.
  const ancestorsAfter = await guardIntact(guard, budget)
  if (!ancestorsAfter.ok) {
    if (ancestorsAfter.stopped) budget.noteLimit()
    budget.addWarning(WARNING_CODES.evidenceIncomplete)
    return recoveredOnlyMaterials({ capturedArtifacts, budget, truncated: ancestorsAfter.stopped })
  }
  const after = await statIdentityOf(budget, sliceDir)
  if (after.kind === PATH_KIND.stopped || !samePathIdentity(directoryIdentity, after)) {
    if (after.kind === PATH_KIND.stopped) budget.noteLimit()
    budget.addWarning(WARNING_CODES.evidenceIncomplete)
    return recoveredOnlyMaterials({ capturedArtifacts, budget, truncated: after.kind === PATH_KIND.stopped })
  }
  return finalizeMaterialWire({
    byCategory,
    liveFiles,
    capturedMap,
    packages,
    budget,
    truncated,
    readIncomplete
  })
}
