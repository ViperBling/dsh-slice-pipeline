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
import { DOMAIN_KEYS, domainOfFocus, extractFocusCoreRules, loadFocus } from './focus.js'
import { toSlash } from './fs-utils.js'
import { INCLUDE_FILE } from './include-order.js'

export {
  BUILTIN_STANDARDS, CODE_PROFILE_NONE_STANDARD, DEFAULT_CODE_PROFILES, GENERAL_STANDARD_PATH,
  codeProfilePlan, effectiveCodeProfiles
}

/** Keys of the language standards the plugin ships with, in the order a task book lists them. */
export const STANDARD_KEYS = ['cpp', 'csharp', 'shader']

/**
 * The thin architecture and delivery core every language and domain shares. It deliberately holds
 * no runtime performance clause (frame budget, per-frame allocation, GPU pipeline): those belong to
 * the runtime focus files, and no editor rule is repeated here either.
 */
export const GENERAL_CORE_RULES = Object.freeze([
  '依赖方向单一：上层依赖下层、实现依赖抽象，模块之间禁止循环依赖。',
  '职责单一、接口最小：公开接口只放调用方需要的声明，不为想象需求加抽象层。',
  '同类逻辑出现三处真实重复才抽公共抽象，只有一处时保持直白。',
  '尽早报错、错误信息说清原因，不静默吞错，也不偷偷换一条路继续。',
  '避免无上限的 O(n²) 与循环内的隐藏线性扫描，查找用哈希或索引。',
  '外部资源在确定的点释放，缓存写清失效策略与上限，未知大小的大文件分块读写。',
  '改动只含源码变更，代码未验证就如实写「未验证编译」，不声称可编译。',
  '严禁跨领域套用规则：运行时性能条款与编辑器易用性条款只在各自领域生效。'
])

/** The inline hard rules of each shipped language standard, consistent with `docs/coding/*.md`. */
export const BUILTIN_STANDARD_CORE_RULES = Object.freeze({
  cpp: Object.freeze([
    '内嵌类型在使用前声明，本片新增项按字典序排列。',
    '新增函数与变量放进语义对应的既有分块，不就近追加。',
    '实现顺序与头文件声明顺序一致。',
    '实现文件第一个 include 是本类头文件，include 按项目 / 第三方 / 系统三块分组、块内字典序。'
  ]),
  csharp: Object.freeze([
    '一个文件只承担一个职责，大文件按职责拆成 partial 分片，不用 #region 代替拆分。',
    '命名空间与目录结构一一对应，编辑器代码留在 Editor/ 目录或编辑器条件编译分片内。',
    'MonoBehaviour 生命周期方法连续排布，顺序固定为 Awake → OnEnable → Start → FixedUpdate → Update → '
      + 'LateUpdate → OnDisable → OnDestroy；不实现的省略，其余回调排在固定序列之后，中间不穿插业务方法、属性或字段。',
    '不套用 C++ 的 include 顺序与声明字典序要求。'
  ]),
  shader: Object.freeze([
    'GPU 开销（指令数、采样次数、带宽、变体数）改前改后要有对比。',
    '移动端低精度下排查色带、闪烁与接缝。',
    '新增循环或分支必须给理由，或改成 lerp / step 等无分支写法。',
    '新 pass 与新关键字路径的公共计算抽成公共函数或公共 include。',
    '不适用 C++ 的 include 顺序要求。'
  ])
})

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
 * @returns `{ file, ext, focus, focusSource, focusKey, domain, standards, standardKeys, warnings }`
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
    domain: domainOfFocus(focus),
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
 * @returns `Array<{ key, focus, domain, standardKeys, standards, files, exts }>`
 */
export function groupForReview(fileProfiles) {
  const groups = new Map()
  for (const profile of Array.isArray(fileProfiles) ? fileProfiles : []) {
    const standardKeys = Array.isArray(profile?.standardKeys) ? profile.standardKeys : []
    const focus = typeof profile?.focus === 'string' ? profile.focus : ''
    const key = `${standardKeys.join('+')}|${focus}`
    let group = groups.get(key)
    if (group === undefined) {
      group = {
        key,
        focus,
        // A profile may carry the domain a loaded focus file declares, which is not always the
        // domain its focus key maps to; that declared value wins.
        domain: DOMAIN_KEYS.includes(profile?.domain) ? profile.domain : domainOfFocus(focus),
        standardKeys,
        standards: profile.standards ?? [],
        files: [],
        exts: []
      }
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
 *   unresolvedDirs, domains, hasRuntime, hasEditor, hasCpp, hasCsharp, hasShader, warnings }`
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
  const domains = []
  for (const profile of fileProfiles) {
    pushUnique(focuses, profile.focus)
    pushUnique(domains, domainOfFocus(profile))
  }
  if (fileProfiles.length === 0) {
    domains.push(defaultFocus === '' ? 'general' : domainOfFocus(defaultFocus))
  }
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
    domains,
    hasRuntime: domains.includes('runtime'),
    hasEditor: domains.includes('editor'),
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

/**
 * Index the loaded focus documents by focus key, accepting either shape a caller may hold.
 * @param focusDocs - `{ [focusKey]: loadedFocus }` or `Array<loadedFocus>`
 * @returns a `Map` from focus key to the loaded focus
 */
function focusDocsByKey(focusDocs) {
  const byKey = new Map()
  if (Array.isArray(focusDocs)) {
    for (const doc of focusDocs) {
      const key = String(doc?.key ?? '')
      if (key !== '') byKey.set(key, doc)
    }
    return byKey
  }
  if (focusDocs !== null && typeof focusDocs === 'object') {
    for (const [key, doc] of Object.entries(focusDocs)) {
      if (doc !== null && typeof doc === 'object') byKey.set(key, doc)
    }
  }
  return byKey
}

/**
 * Turn the aggregated standards of one resolution into the rows a task book lists: a shipped
 * language carries its inline rules, a project standard carries its one-line summary. `builtin` tells
 * a renderer whether the rules are the whole standard or only a summary it cannot stand in for.
 * @param standards - `profileResult.standards`
 * @returns `Array<{ key, label, path, exists, builtin, files, exts, summary, rules }>`
 */
function languageEntriesOf(standards) {
  return (Array.isArray(standards) ? standards : []).map((standard) => {
    const builtin = standard.builtin === true
    const builtinRules = builtin ? BUILTIN_STANDARD_CORE_RULES[standard.key] : undefined
    const summary = typeof standard.summary === 'string' ? standard.summary : ''
    return {
      key: standard.key,
      label: standard.label,
      path: standard.path,
      exists: standard.exists,
      builtin,
      files: Array.isArray(standard.files) ? standard.files : [],
      exts: Array.isArray(standard.exts) ? standard.exts : [],
      summary,
      rules: Array.isArray(builtinRules) ? [...builtinRules] : (summary === '' ? [] : [summary])
    }
  })
}

/**
 * The domain of one file profile, preferring what its loaded focus file declares. A user focus file
 * can declare a domain the key-based mapping does not know, or override the shipped one. A profile
 * with no focus of its own belongs to the Slice default focus.
 * @param profile - one `resolveFileProfile` result; its key lives in `focus`, not `key`
 * @param docs - loaded focus documents indexed by focus key
 * @param fallbackFocus - the Slice default focus, used when the profile names none
 * @returns `'runtime'`, `'editor'` or `'general'`
 */
function domainOfProfile(profile, docs, fallbackFocus = '') {
  const key = (typeof profile?.focus === 'string' ? profile.focus : '') || fallbackFocus
  const doc = key === '' ? undefined : docs.get(key)
  if (doc !== undefined) return domainOfFocus(doc)
  // A profile may carry the domain a previous resolution wrote back; without it, the focus key
  // decides (`focus` is the profile field that holds the key).
  if (DOMAIN_KEYS.includes(profile?.domain)) return profile.domain
  return domainOfFocus(key)
}

/**
 * The self-contained rule set a review package inlines: the shared thin core, one entry per focus
 * the changed files really belong to (each with the rules of that focus and its split checks) and
 * the language rules. Nothing from a focus that no changed file hit is mixed in.
 * @param options - `{ profileResult, focusDocs, pluginRoot, defaultFocus, maxItemsPerSection }`;
 *   `focusDocs` is `{ [focusKey]: loadedFocus }` or `Array<loadedFocus>`; `defaultFocus` is the Slice
 *   focus, which supplies the rules when no changed file names a concrete focus; `maxItemsPerSection`
 *   is the rule-supply cap of the review tier, `0` meaning every item
 * @returns `{ domains, general, domainFocuses, languages, specificChecks, advisoryChecks, warnings }`
 */
export function buildInlineRuleSet({
  profileResult, focusDocs, pluginRoot = '', defaultFocus = '', maxItemsPerSection = 0
} = {}) {
  const result = profileResult !== null && typeof profileResult === 'object' ? profileResult : {}
  const fileProfiles = Array.isArray(result.fileProfiles) ? result.fileProfiles : []
  const docs = focusDocsByKey(focusDocs)
  const fallbackFocus = typeof defaultFocus === 'string' ? defaultFocus.trim() : ''
  const filesByFocus = new Map()
  for (const profile of fileProfiles) {
    const key = (typeof profile?.focus === 'string' ? profile.focus : '') || fallbackFocus
    if (key === '') continue
    if (!filesByFocus.has(key)) filesByFocus.set(key, [])
    pushUnique(filesByFocus.get(key), normalizeRelPath(profile.file))
  }
  const warnings = Array.isArray(result.warnings) ? [...result.warnings] : []
  const domainFocuses = []
  for (const [key, files] of filesByFocus) {
    const doc = docs.get(key)
    if (doc === undefined) {
      warnings.push(`侧重文件缺失：${key}`)
      continue
    }
    domainFocuses.push({ ...extractFocusCoreRules(doc, { files, maxItemsPerSection }), files })
  }
  // The Slice default focus supplies the inline rules when no changed file names one, so a
  // directory-only scope does not lose the loaded document. It must not be mixed in when the files
  // did hit a concrete focus; a missing document is reported instead of silently dropped.
  if (filesByFocus.size === 0 && fallbackFocus !== '') {
    const doc = docs.get(fallbackFocus)
    if (doc === undefined) {
      warnings.push(`侧重文件缺失：${fallbackFocus}`)
    } else {
      domainFocuses.push({ ...extractFocusCoreRules(doc, { files: [], maxItemsPerSection }), files: [] })
    }
  }
  const specificChecks = []
  const specificQuestions = new Set()
  const advisoryChecks = []
  const advisoryQuestions = new Set()
  for (const focus of domainFocuses) {
    for (const check of focus.specificChecks) {
      if (specificQuestions.has(check.question)) continue
      specificQuestions.add(check.question)
      specificChecks.push({ glob: check.glob, question: check.question, focusKey: focus.key, domain: focus.domain })
    }
  }
  for (const focus of domainFocuses) {
    for (const check of focus.advisoryChecks) {
      if (specificQuestions.has(check.question) || advisoryQuestions.has(check.question)) continue
      advisoryQuestions.add(check.question)
      advisoryChecks.push({ glob: check.glob, question: check.question, focusKey: focus.key, domain: focus.domain })
    }
  }
  // The domains come from the files and the loaded focus documents, not from the key-based list the
  // resolution produced before those documents existed.
  const domains = []
  for (const profile of fileProfiles) pushUnique(domains, domainOfProfile(profile, docs, fallbackFocus))
  if (domains.length === 0) {
    const fallbackDoc = fallbackFocus === '' ? undefined : docs.get(fallbackFocus)
    if (fallbackDoc !== undefined) {
      pushUnique(domains, domainOfFocus(fallbackDoc))
    } else {
      for (const domain of Array.isArray(result.domains) ? result.domains : []) pushUnique(domains, domain)
    }
  }
  if (domains.length === 0) domains.push('general')
  const generalPath = typeof pluginRoot === 'string' && pluginRoot !== ''
    ? toSlash(resolve(pluginRoot, GENERAL_STANDARD_PATH))
    : GENERAL_STANDARD_PATH
  return {
    domains,
    general: { path: generalPath, rules: [...GENERAL_CORE_RULES] },
    domainFocuses,
    languages: languageEntriesOf(result.standards),
    specificChecks,
    advisoryChecks,
    warnings
  }
}

/**
 * Resolve the self-contained rules of one Slice or review round: which domains the changed files
 * touch, and the inline rules and split checks of every focus they really belong to. A focus the
 * files did not hit is never loaded, even when the Slice names it as its default.
 *
 * A loaded focus file may declare a domain the key-based mapping does not know, or override the
 * shipped one, so the declared domains are written back into `profileResult` (its `domains`,
 * `hasRuntime`, `hasEditor`, the file profiles and the review groups) before the rule set is built.
 * @param options - `{ scope, patchFiles, files, profiles, defaultFocus, pluginRoot, moduleDir, config,
 *   mode, exists, loadFocusFn, maxItemsPerSection }`; `maxItemsPerSection` is the rule-supply cap of the
 *   review tier (`0` keeps every item)
 * @returns the `buildInlineRuleSet` result plus `profileResult`
 * @throws when a focus file that is needed cannot be loaded or does not follow the format
 */
export async function resolveDomainRules({
  scope, patchFiles, files, profiles, defaultFocus, pluginRoot = '', moduleDir = '', config,
  mode = 'review', exists, loadFocusFn, maxItemsPerSection = 0
} = {}) {
  const profileResult = resolveProfiles({ scope, patchFiles, files, profiles, defaultFocus, pluginRoot, mode, exists })
  const fallbackFocus = typeof defaultFocus === 'string' ? defaultFocus.trim() : ''
  const focusKeys = []
  if (profileResult.fileProfiles.length > 0) {
    for (const profile of profileResult.fileProfiles) {
      const focus = typeof profile?.focus === 'string' ? profile.focus : ''
      pushUnique(focusKeys, focus !== '' ? focus : fallbackFocus)
    }
  } else {
    pushUnique(focusKeys, fallbackFocus)
  }
  const loader = typeof loadFocusFn === 'function' ? loadFocusFn : loadFocus
  const focusDocs = {}
  const declaredDomains = new Map()
  for (const key of focusKeys) {
    const doc = await loader(key, { pluginRoot, moduleDir, config })
    focusDocs[key] = doc
    declaredDomains.set(key, domainOfFocus(doc))
  }
  const fileDomains = []
  for (const profile of profileResult.fileProfiles) {
    const focus = typeof profile?.focus === 'string' ? profile.focus : ''
    const domain = declaredDomains.get(focus) ?? domainOfFocus(profile)
    profile.domain = domain
    pushUnique(fileDomains, domain)
  }
  if (fileDomains.length === 0) {
    if (fallbackFocus !== '') fileDomains.push(declaredDomains.get(fallbackFocus) ?? domainOfFocus(fallbackFocus))
    else for (const domain of profileResult.domains) pushUnique(fileDomains, domain)
    if (fileDomains.length === 0) fileDomains.push('general')
  }
  profileResult.domains = fileDomains
  profileResult.hasRuntime = fileDomains.includes('runtime')
  profileResult.hasEditor = fileDomains.includes('editor')
  for (const group of profileResult.groups) {
    group.domain = declaredDomains.get(String(group?.focus ?? '')) ?? domainOfFocus(group?.focus)
  }
  return {
    ...buildInlineRuleSet({ profileResult, focusDocs, pluginRoot, defaultFocus: fallbackFocus, maxItemsPerSection }),
    profileResult
  }
}
