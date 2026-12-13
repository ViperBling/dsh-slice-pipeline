/**
 * Material measurement of one Slice directory.
 *
 * The workflow material of a Slice is a set of files below the Slice directory (`tasks/`,
 * `results/`, `verify/`, review packages, patches, reports, external dispatch folders). Their size is
 * measured with `lstat` metadata only: no file content is ever read, so a large log can never be
 * pulled into memory just to report how large it is.
 *
 * Every entry that is inspected counts against the request budget (empty directories, ordinary
 * files, links and skipped entries alike). A scan that stops early reports itself as partial
 * instead of pretending the remaining bytes are zero; a directory that could not be read and a
 * directory that really does not exist are two different answers.
 *
 * A review package is a file the module record names: either the `packagePath` of a recorded review
 * round, or the standard `<part>-R<round>-package.md` name of a recorded round. A leftover file that
 * merely looks like a package is not counted as one, and every recorded package that could not be
 * measured keeps the category partial.
 */

import { lstat, opendir } from 'node:fs/promises'
import { dirname, join } from 'node:path'

import { isInside, pathKey, toSlash } from '../slice-module/fs-utils.js'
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
function categoryOf(relativePath) {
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
 * @returns `{ size, regular }` or `{ skipped: true }`
 */
async function entryInfo(budget, path) {
  if (!budget.allowsIo()) return { skipped: true }
  try {
    const info = await lstat(path)
    return { size: info.size, regular: info.isFile() && !info.isSymbolicLink() }
  } catch {
    return { skipped: true }
  }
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
 * Measure every material file of one Slice.
 * @param options - `{ moduleDirReal, sliceId, reviews, budget, guard }`; the module directory must
 *   already be the verified real directory, the Slice id must be a legal one, and the verified
 *   ancestor chain travels with every read so bytes of a replaced module are never attributed to it
 * @returns `{Promise<{ byCategory, totalBytes, fileCount, truncated, completeness }>}`; an unmeasured
 *   category reports null numbers, never zero
 */
export async function measureSliceMaterials({ moduleDirReal, sliceId, reviews, budget, guard = null }) {
  const moduleDir = toSlash(String(moduleDirReal ?? ''))
  const validId = safeSliceId(String(sliceId ?? ''))
  if (moduleDir === '' || validId === null) {
    // An invalid Slice id has no directory of its own; falling back to the module root would measure
    // the module's own files as that Slice's material.
    return unmeasurableResult()
  }
  if (!budget.allowsIo()) {
    budget.noteLimit()
    return { ...unmeasurableResult(), truncated: true }
  }
  const before = await guardIntact(guard, budget)
  if (!before.ok) {
    if (before.stopped) budget.noteLimit()
    budget.addWarning(WARNING_CODES.evidenceIncomplete)
    return { ...unmeasurableResult(), truncated: before.stopped }
  }
  const sliceDir = toSlash(join(moduleDir, validId))
  let sliceProbe
  try {
    sliceProbe = await probePath(sliceDir)
  } catch {
    // The directory could not be judged at all: this is a read failure, not an empty directory.
    return unmeasurableResult()
  }
  const packages = expectedPackagesOf(reviews, sliceProbe.real ?? sliceDir, validId)
  if (!sliceProbe.exists) {
    // A Slice that never opened a directory has no material yet. A package the record names but the
    // directory does not hold is a missing measurement, never a zero-byte package.
    const byCategory = emptyCategories(COMPLETENESS.complete)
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
    return { ...unmeasurableResult(), truncated: true }
  }
  if (directoryIdentity.kind !== PATH_KIND.directory) return unmeasurableResult()
  const sliceReal = sliceProbe.real
  const byCategory = emptyCategories(COMPLETENESS.complete)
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
      localAdds.push({ category, bytes: Math.max(0, safeCount(info.size) ?? 0) })
    }
    const afterDir = await verifyWalkDir({ ...current, expectedIdentity: dirIdentity }, sliceReal, budget)
    if (!afterDir.ok) {
      if (current.relative === '') {
        if (afterDir.stopped) budget.noteLimit()
        budget.addWarning(WARNING_CODES.evidenceIncomplete)
        return { ...unmeasurableResult(), truncated: afterDir.stopped }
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
    return { ...unmeasurableResult(), truncated: ancestorsAfter.stopped }
  }
  const after = await statIdentityOf(budget, sliceDir)
  if (after.kind === PATH_KIND.stopped || !samePathIdentity(directoryIdentity, after)) {
    if (after.kind === PATH_KIND.stopped) budget.noteLimit()
    budget.addWarning(WARNING_CODES.evidenceIncomplete)
    return { ...unmeasurableResult(), truncated: after.kind === PATH_KIND.stopped }
  }
  if (truncated || readIncomplete) degradeCategories(byCategory)
  // The review package category reports exactly the recorded packages it could not measure: a partial
  // measurement when some were found, a missing one when none of them was.
  const unresolvedCount = packages.unresolved + packages.expected.filter((entry) => !entry.resolved).length
  if (unresolvedCount > 0) {
    const resolvedCount = packages.expected.filter((entry) => entry.resolved).length
    byCategory.reviewPackage.completeness = resolvedCount > 0 ? COMPLETENESS.partial : COMPLETENESS.missing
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
  const complete = !truncated && !readIncomplete && values.every((value) => value === COMPLETENESS.complete)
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
