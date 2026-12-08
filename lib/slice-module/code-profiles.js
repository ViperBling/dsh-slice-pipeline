/**
 * Code profiles: for one workspace-relative path, decide which focus file applies (what the work
 * cares about) and which language standards apply (how the code is written), then aggregate that
 * decision for a whole Slice or review round.
 *
 * The rules themselves live in `lib/config.js` (`DEFAULT_CODE_PROFILES`, `BUILTIN_STANDARDS`,
 * `effectiveCodeProfiles`); this module only resolves them. Nothing here reads the workspace: whether
 * a standard file exists is answered by the `exists` probe the caller passes in, so every branch can
 * be unit tested without a checkout on disk.
 */

import { existsSync } from 'node:fs'
import { homedir } from 'node:os'
import { join, resolve } from 'node:path'
import {
  BUILTIN_STANDARDS, CODE_PROFILE_NONE_STANDARD, DEFAULT_CODE_PROFILES, GENERAL_STANDARD_PATH,
  codeProfilePlan, effectiveCodeProfiles, isAbsolutePath
} from '../config.js'
import { toSlash } from './fs-utils.js'
import { INCLUDE_FILE } from './include-order.js'

export {
  BUILTIN_STANDARDS, CODE_PROFILE_NONE_STANDARD, DEFAULT_CODE_PROFILES, GENERAL_STANDARD_PATH,
  codeProfilePlan, effectiveCodeProfiles
}

/** Keys of the language standards the plugin ships with, in the order a task book lists them. */
export const STANDARD_KEYS = ['cpp', 'csharp', 'shader']

/**
 * Files the Shader standard is written for. The rules may leave these extensions unbound (a project
 * that moved the Shader standard somewhere else), so the boundary sentence still has to see them.
 */
const SHADER_FILE = /\.(?:shader|hlsl|cginc|compute)$/i

/** Pure extension glob: optional leading `**\/`, then `*.` and an extension with no slash or wildcard. */
const EXT_GLOB_PATTERN = /^(?:\*\*\/)?\*\.[^/*?{}[\]]+$/i
/** Syntax `globToRegExp` cannot expand; such a rule still runs but the Lead is told it will not match. */
const UNSUPPORTED_GLOB_SYNTAX = /[{}\[\]]/

/** The wording `resolveStandardRef` gives a project standard that is not one of the shipped ones. */
const CUSTOM_STANDARD_SUMMARY = '项目自定义编码标准（详见该文件）'

/** Normalize to forward slashes and strip the leading `./`. */
export function normalizeRelPath(raw) {
  return toSlash(String(raw ?? '').trim()).replace(/^\.\//, '')
}

/** One scope entry that may be a string, `{ path }` or `{ file }`; anything else means "no path". */
function scopePathOf(entry) {
  if (typeof entry === 'string') return entry
  if (entry === null || typeof entry !== 'object') return ''
  if (typeof entry.path === 'string') return entry.path
  if (typeof entry.file === 'string') return entry.file
  return ''
}

/** True when a scope entry names a directory prefix rather than one concrete file. */
export function isDirectoryEntry(normPath) {
  if (normPath === '' || normPath.endsWith('/')) return true
  const base = normPath.slice(normPath.lastIndexOf('/') + 1)
  return !base.includes('.')
}

/** The lower-case extension of a path, `''` for a directory, a dotfile or a name without a dot. */
export function extensionOf(relPath) {
  const file = normalizeRelPath(relPath)
  const base = file.slice(file.lastIndexOf('/') + 1)
  const index = base.lastIndexOf('.')
  return index <= 0 ? '' : base.slice(index).toLowerCase()
}

/** Last path segment, used as the label of a project standard. */
function baseNameOf(filePath) {
  const text = toSlash(String(filePath ?? ''))
  return text.slice(text.lastIndexOf('/') + 1)
}

/** Paths that are the same file compare equal here: forward slashes are already normal, case is not. */
function canonicalKeyOf(filePath) {
  return toSlash(String(filePath ?? '')).toLowerCase()
}

/**
 * Turn a rule glob into a regular expression. `**` matches any number of path segments (including
 * none), `*` matches inside one segment, `?` matches one character and everything else is literal.
 * @param glob - the glob part of a rule, e.g. `**\/*.shader`
 * @param options - `{ caseInsensitive }`; extension rules match case-insensitively (`.CPP`, `.HLSL`)
 * @returns a regular expression anchored at both ends
 */
export function globToRegExp(glob, { caseInsensitive = false } = {}) {
  const text = normalizeRelPath(glob)
  let pattern = ''
  for (let index = 0; index < text.length; index += 1) {
    const char = text[index]
    if (char === '*') {
      if (text[index + 1] === '*') {
        index += 1
        if (text[index + 1] === '/') {
          index += 1
          pattern += '(?:[^/]+/)*'
        } else {
          pattern += '.*'
        }
      } else {
        pattern += '[^/]*'
      }
      continue
    }
    if (char === '?') {
      pattern += '[^/]'
      continue
    }
    pattern += char.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
  }
  return new RegExp(`^${pattern}$`, caseInsensitive ? 'i' : '')
}

/**
 * Split rules into path rules and extension rules, keeping the declared order inside each layer.
 * A rule that decides nothing (no focus, no standard) or has an unusable glob is dropped with a
 * warning instead of stopping the flow.
 * @param rawProfiles - `Array<{ glob, focus, standard }>` from the config
 * @returns `{ pathRules, extRules, warnings }`, every rule carries its compiled `regex` and `isExt`
 */
export function partitionProfiles(rawProfiles) {
  const pathRules = []
  const extRules = []
  const warnings = []
  const list = Array.isArray(rawProfiles) ? rawProfiles : []
  for (let index = 0; index < list.length; index += 1) {
    const item = list[index]
    const glob = normalizeRelPath(item?.glob)
    const focus = typeof item?.focus === 'string' ? item.focus.trim() : ''
    const standard = typeof item?.standard === 'string' ? item.standard.trim() : ''
    if (glob === '' || /\s/.test(glob)) {
      warnings.push(`codeProfiles 第 ${index + 1} 条的 glob 无效，已跳过`)
      continue
    }
    if (focus === '' && standard === '') {
      warnings.push(`codeProfiles 第 ${index + 1} 条（${glob}）未指定 focus 或 standard，已跳过`)
      continue
    }
    if (UNSUPPORTED_GLOB_SYNTAX.test(glob)) {
      warnings.push(`codeProfiles 第 ${index + 1} 条（${glob}）包含花括号或方括号，当前不支持展开，请拆成多条规则`)
    }
    const isExt = EXT_GLOB_PATTERN.test(glob)
    // Extension matching ignores case so `.CPP` and `.HLSL` resolve the same way on Windows.
    const compiled = { glob, focus, standard, isExt, regex: globToRegExp(glob, { caseInsensitive: isExt }) }
    if (isExt) extRules.push(compiled)
    else pathRules.push(compiled)
  }
  return { pathRules, extRules, warnings }
}

/** Expand `~/` and relative standard paths; an absolute path is kept as written. */
function expandStandardPath(token, pluginRoot) {
  const text = normalizeRelPath(token)
  if (text === '') return ''
  if (text.startsWith('~/')) return toSlash(join(homedir(), text.slice(2)))
  if (isAbsolutePath(text)) return text
  // Without a plugin root a relative path cannot become absolute; keeping it relative still lets two
  // rules name the same standard, which is what de-duplication keys on.
  if (pluginRoot === '') return text
  return toSlash(resolve(pluginRoot, text))
}

/**
 * Whether a standard file is there, or `null` when nobody can tell. A relative path is only meaningful
 * against the current working directory, which is not where the plugin lives, so probing it would
 * answer "missing" or "present" depending on where the process was started. `null` reads as "unknown":
 * no missing note, no missing-file warning, and the caller sees an honest answer instead.
 * @param path - the standard path
 * @param exists - the caller's probe
 * @returns true, false, or null when the path is empty or relative
 */
function standardIsThere(path, exists) {
  if (path === '' || !isAbsolutePath(path)) return null
  return exists(path)
}

/**
 * Resolve one `standard` token (`'cpp'` | `'csharp'` | `'shader'` | doc path) to a descriptor.
 * @param token - the value stored in a rule
 * @param options - `{ pluginRoot, exists }`, `exists` answers "is that file on disk?"
 * @returns `{ key, label, path, canonicalKey, exists, summary, builtin }`; `exists` is null when the
 *   path is relative and therefore cannot be probed
 */
export function resolveStandardRef(token, { pluginRoot = '', exists = existsSync } = {}) {
  const text = typeof token === 'string' ? token.trim() : ''
  const builtin = BUILTIN_STANDARDS[text]
  if (builtin !== undefined) {
    const path = pluginRoot === '' ? builtin.path : toSlash(resolve(pluginRoot, builtin.path))
    return {
      key: builtin.key,
      label: builtin.label,
      path,
      canonicalKey: canonicalKeyOf(path),
      exists: standardIsThere(path, exists),
      summary: builtin.summary,
      builtin: true
    }
  }
  const path = expandStandardPath(text, pluginRoot)
  return {
    key: path,
    label: baseNameOf(path),
    path,
    canonicalKey: canonicalKeyOf(path),
    exists: standardIsThere(path, exists),
    summary: CUSTOM_STANDARD_SUMMARY,
    builtin: false
  }
}

/**
 * The rule layers one resolution runs on. Callers may hand over an already partitioned pair (the
 * task book passes the layers of one config) or the raw `codeProfiles` list.
 */
function layersOf(options) {
  if (Array.isArray(options.pathRules) || Array.isArray(options.extRules)) {
    return {
      pathRules: Array.isArray(options.pathRules) ? options.pathRules : [],
      extRules: Array.isArray(options.extRules) ? options.extRules : [],
      warnings: []
    }
  }
  return partitionProfiles(options.profiles ?? DEFAULT_CODE_PROFILES)
}

/** Accept both call shapes: `(relPath, options)` and `({ relPath, profiles })`. */
function fileCallOf(relPath, options) {
  if (relPath !== null && typeof relPath === 'object' && !Array.isArray(relPath)) return relPath
  return { ...options, relPath }
}

/**
 * Resolve the focus and the ordered standards of one workspace-relative file.
 *
 * The focus is a single winner: the first matching path rule, else the first matching extension rule,
 * else `defaultFocus`. Standards are merged: path rules first, then extension rules, de-duplicated by
 * canonical path, so a `.h` and a `.cpp` of one class end up on one C/C++ standard.
 *
 * @param relPath - workspace-relative path, or `{ relPath, profiles }` as one object
 * @param options - `{ pathRules, extRules }` or `{ profiles, defaultFocus, pluginRoot, exists }`
 * @returns `{ file, ext, focus, focusSource, focusKey, standards, standardKeys, warnings }`
 */
export function resolveFileProfile(relPath, options = {}) {
  const call = fileCallOf(relPath, options)
  const { pathRules, extRules, warnings } = layersOf(call)
  const file = normalizeRelPath(call.relPath)
  const ext = extensionOf(file)
  const defaultFocus = typeof call.defaultFocus === 'string' ? call.defaultFocus : ''
  const pluginRoot = typeof call.pluginRoot === 'string' ? call.pluginRoot : ''
  const exists = typeof call.exists === 'function' ? call.exists : existsSync

  // Focus: one winner, path rules before extension rules, slice default last.
  let focus = defaultFocus
  let focusSource = 'default'
  for (const rule of pathRules) {
    if (rule.focus !== '' && rule.regex.test(file)) {
      focus = rule.focus
      focusSource = 'path'
      break
    }
  }
  if (focusSource === 'default') {
    for (const rule of extRules) {
      if (rule.focus !== '' && rule.regex.test(file)) {
        focus = rule.focus
        focusSource = 'ext'
        break
      }
    }
  }

  // Standards: path rules first, then extension rules, `none` on a matching path rule stops the
  // extension layer (a third-party directory that must not inherit the language standard).
  const standards = []
  const seen = new Set()
  let stopped = false
  const collect = (rules, source) => {
    for (const rule of rules) {
      if (rule.standard === '' || !rule.regex.test(file)) continue
      if (rule.standard === CODE_PROFILE_NONE_STANDARD) {
        stopped = true
        break
      }
      const ref = resolveStandardRef(rule.standard, { pluginRoot, exists })
      if (ref.path === '' || seen.has(ref.canonicalKey)) continue
      seen.add(ref.canonicalKey)
      standards.push({ ...ref, source })
    }
  }
  collect(pathRules, 'path')
  if (!stopped) collect(extRules, 'ext')

  return {
    file,
    ext,
    focus,
    focusSource,
    focusKey: focus === '' ? null : focus,
    standards,
    standardKeys: standards.map((ref) => ref.key),
    warnings
  }
}

/** Add one value to a list that keeps insertion order and never repeats. */
function pushUnique(list, value) {
  if (value !== '' && !list.includes(value)) list.push(value)
  return list
}

/**
 * Group resolved files the way the review package lists them: one row per standard combination and
 * focus, so `.h` and `.cpp` of the same class share a row instead of each taking one.
 * @param fileProfiles - results of `resolveFileProfile`
 * @returns `Array<{ key, focus, standardKeys, standards, files, exts }>`
 */
export function groupForReview(fileProfiles) {
  const groups = new Map()
  for (const profile of Array.isArray(fileProfiles) ? fileProfiles : []) {
    const standardKeys = Array.isArray(profile?.standardKeys) ? profile.standardKeys : []
    const focus = typeof profile?.focus === 'string' ? profile.focus : ''
    const key = `${standardKeys.join('+')}|${focus}`
    let group = groups.get(key)
    if (group === undefined) {
      group = { key, focus, standardKeys, standards: profile.standards ?? [], files: [], exts: [] }
      groups.set(key, group)
    }
    pushUnique(group.files, profile.file ?? '')
    pushUnique(group.exts, profile.ext ?? '')
  }
  return [...groups.values()]
}

/**
 * Aggregate the profiles of a Slice (`mode: 'tasker'`) or of one review round (`mode: 'review'`).
 * - `tasker`: unions the concrete `scope` files with `patchFiles` and reports directories separately,
 *   because at design time the patch does not exist yet.
 * - `review`: trusts the actual `patchFiles` and falls back to the concrete `scope` files.
 * @param input - `{ scope, patchFiles, profiles, defaultFocus, pluginRoot, mode, exists }`; `files` is
 *   accepted as a synonym of `scope` for callers that only have a flat file list
 * @returns `{ fileProfiles, standards, standardKeys, focuses, groups, otherFoci, multiStandardFiles,
 *   unresolvedDirs, hasCpp, hasCsharp, hasShader, warnings }`
 */
export function resolveProfiles(input = {}) {
  const call = input === null || typeof input !== 'object' ? {} : input
  const mode = call.mode === 'review' ? 'review' : 'tasker'
  const defaultFocus = typeof call.defaultFocus === 'string' ? call.defaultFocus : ''
  const scopeEntries = (Array.isArray(call.scope) ? call.scope : []).concat(Array.isArray(call.files) ? call.files : [])
  const { pathRules, extRules, warnings } = partitionProfiles(call.profiles ?? DEFAULT_CODE_PROFILES)
  const exists = typeof call.exists === 'function' ? call.exists : existsSync
  const resolveOptions = {
    pathRules,
    extRules,
    defaultFocus,
    pluginRoot: typeof call.pluginRoot === 'string' ? call.pluginRoot : '',
    exists
  }

  const normPatch = [...new Set((Array.isArray(call.patchFiles) ? call.patchFiles : [])
    .map((entry) => normalizeRelPath(scopePathOf(entry))).filter((entry) => entry !== ''))]
  const normScope = [...new Set(scopeEntries
    .map((entry) => normalizeRelPath(scopePathOf(entry))).filter((entry) => entry !== ''))]
  const scopeFiles = normScope.filter((entry) => !isDirectoryEntry(entry))
  const unresolvedDirs = normScope.filter((entry) => isDirectoryEntry(entry))
  const targetFiles = mode === 'review'
    ? (normPatch.length > 0 ? normPatch : scopeFiles)
    : [...new Set([...normPatch, ...scopeFiles])]

  const fileProfiles = targetFiles.map((file) => resolveFileProfile(file, resolveOptions))

  // One entry per standard: `.h` and `.cpp` land on the same canonical path and merge here.
  const byStandard = new Map()
  for (const profile of fileProfiles) {
    for (const standard of profile.standards) {
      if (!byStandard.has(standard.canonicalKey)) {
        byStandard.set(standard.canonicalKey, { ...standard, files: [], exts: [] })
      }
      const entry = byStandard.get(standard.canonicalKey)
      pushUnique(entry.files, profile.file)
      pushUnique(entry.exts, profile.ext)
    }
  }
  const standards = [...byStandard.values()]
  for (const standard of standards) {
    if (standard.exists === false) warnings.push(`标准文件缺失：${standard.path}`)
  }

  const focuses = []
  for (const profile of fileProfiles) pushUnique(focuses, profile.focus)
  const otherFoci = fileProfiles.filter((profile) => profile.focus !== '' && profile.focus !== defaultFocus)
  const multiStandardFiles = fileProfiles.filter((profile) => profile.standards.length > 1)

  return {
    fileProfiles,
    standards,
    standardKeys: standards.map((standard) => standard.key),
    focuses,
    groups: groupForReview(fileProfiles),
    otherFoci,
    multiStandardFiles,
    unresolvedDirs: mode === 'review' ? [] : unresolvedDirs,
    // A language is "in this Slice" when a rule binds its standard or when a file of that language is
    // among the files. It has to be the extension, because a project that moved the standard to its own
    // path leaves the shipped key unbound: a `.cpp` file must still keep the C/C++ rules, and a C#
    // sentence that claims there is no C++ in a mixed Slice is worse than no sentence at all.
    hasCpp: standards.some((standard) => standard.key === 'cpp')
      || targetFiles.some((file) => INCLUDE_FILE.test(file)),
    hasCsharp: standards.some((standard) => standard.key === 'csharp')
      || targetFiles.some((file) => extensionOf(file) === '.cs'),
    hasShader: standards.some((standard) => standard.key === 'shader')
      || targetFiles.some((file) => SHADER_FILE.test(file)),
    warnings
  }
}
