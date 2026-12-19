/**
 * Internal filesystem helpers shared by the delivery policy resolver and the entries that re-check one
 * frozen policy before review, report and acceptance.
 *
 * The pure policy layer stays free of disk reads. This module owns the only I/O around standard files
 * and the real patch path list: it records the approved profile basis, replays that basis on concrete
 * files, reads current standard digests, and compares both effective matches without inventing a
 * second rule engine.
 */

import { createHash } from 'node:crypto'
import { readFile } from 'node:fs/promises'
import { isAbsolutePath } from '../config.js'
import {
  CODE_PROFILE_NONE_STANDARD, normalizeRelPath, partitionProfiles, resolveProfiles, resolveStandardRef
} from './code-profiles.js'
import { deliveryPolicyShapeOf, policyRuleBasisValidOf } from './delivery-contract.js'

/** Prefix of one policy rule id naming a standard; the part after it is the standard key. */
export const POLICY_RULE_PREFIX = 'code-standard:'

/** The standard key one policy rule identity names, or '' for an identity this version does not own. */
export function ruleKeyOf(ruleId) {
  if (typeof ruleId !== 'string' || !ruleId.startsWith(POLICY_RULE_PREFIX)) return ''
  return ruleId.slice(POLICY_RULE_PREFIX.length).trim()
}

/** SHA-256 digest of one standard file's bytes. */
function sha256OfBytes(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/**
 * Normalize one list of scope or patch paths for deterministic matching. The two lists stay separate:
 * `patchFiles` names concrete files from the real change, including extensionless ones that the legacy
 * scope heuristic would mistake for directories.
 */
function normalizedPathsOf(value) {
  const paths = []
  for (const item of Array.isArray(value) ? value : []) {
    let raw = ''
    if (typeof item === 'string') raw = item
    else if (item !== null && typeof item === 'object') {
      if (typeof item.path === 'string') raw = item.path
      else if (typeof item.file === 'string') raw = item.file
    }
    const normalized = normalizeRelPath(raw)
    if (normalized !== '') paths.push(normalized)
  }
  return [...new Set(paths)].sort((left, right) => (left < right ? -1 : (left > right ? 1 : 0)))
}

/**
 * The standard-binding profile rules of one configuration, split into its path and extension layers.
 * Focus-only rules do not bind a standard and are left out of the basis.
 * @param profiles - effective `codeProfiles` rules
 * @returns `{ path, ext }`
 */
export function policyRuleBasisProfilesOf(profiles) {
  const { pathRules, extRules } = partitionProfiles(profiles)
  const pick = (rule) => ({ glob: rule.glob, standard: rule.standard })
  return {
    path: pathRules.filter((rule) => rule.standard !== '').map(pick),
    ext: extRules.filter((rule) => rule.standard !== '').map(pick)
  }
}

/**
 * The approved standard-matching basis of one policy: which configured profile rules bind a standard,
 * and the real content digest of every readable standard they name.
 *
 * The basis is a minimal credential kept beside the frozen requirements; it is not part of `policyId`
 * and unreadable optional standards are left out, so an unrelated or missing optional standard never
 * changes the effective policy identity or blocks a start. At later entries it lets the original
 * approved mapping be replayed on the concrete files and checked against the real bytes.
 * @param profiles - effective `codeProfiles` rules
 * @param pluginRoot - plugin directory used to resolve shipped standards
 * @returns `{ profiles: { path, ext }, standards: [{ key, version }] }`
 */
export async function policyRuleBasisOf(profiles, pluginRoot) {
  const profilesBasis = policyRuleBasisProfilesOf(profiles)
  const tokens = [...new Set([...profilesBasis.path, ...profilesBasis.ext].map((rule) => rule.standard))]
  const standards = []
  for (const token of tokens) {
    if (token === CODE_PROFILE_NONE_STANDARD) continue
    const ref = resolveStandardRef(token, { pluginRoot })
    if (ref.path === '' || !isAbsolutePath(ref.path)) continue
    let bytes
    try {
      bytes = await readFile(ref.path)
    } catch {
      continue
    }
    if (standards.some((item) => item.key === ref.key)) continue
    standards.push({ key: ref.key, version: sha256OfBytes(bytes) })
  }
  standards.sort((left, right) => (left.key < right.key ? -1 : (left.key > right.key ? 1 : 0)))
  return { profiles: profilesBasis, standards }
}

/**
 * Match the project standards that apply to concrete workspace-relative files.
 *
 * `patchFiles` carries the real patch path list so an extensionless file is judged as a file; `scope`
 * keeps the old scope semantics, where a directory and an extensionless entry are not expanded into
 * guessed files. Every matched standard file is read and its real bytes hashed; an unreadable matched
 * standard fails instead of being dropped.
 * @param options - `{ scope, patchFiles, profiles, pluginRoot, focus }`
 * @returns `{ ok: true, rules, profileResult }` or `{ ok: false, problem }`
 */
export async function matchedPolicyRulesOf({
  scope = [], patchFiles = [], profiles, pluginRoot = '', focus = ''
} = {}) {
  let profileResult
  try {
    profileResult = resolveProfiles({
      scope: normalizedPathsOf(scope),
      patchFiles: normalizedPathsOf(patchFiles),
      profiles,
      defaultFocus: typeof focus === 'string' ? focus : '',
      pluginRoot
    })
  } catch (error) {
    return { ok: false, problem: String(error?.message ?? error) }
  }
  const rules = []
  for (const standard of profileResult.standards) {
    const standardPath = typeof standard?.path === 'string' ? standard.path : ''
    if (standardPath === '' || !isAbsolutePath(standardPath)) {
      return {
        ok: false,
        problem: `命中的项目标准「${String(standard?.label ?? standard?.key ?? '')}」没有可读的绝对路径`
      }
    }
    let bytes
    try {
      bytes = await readFile(standardPath)
    } catch {
      return {
        ok: false,
        problem: `命中的项目标准「${String(standard?.label ?? standard?.key ?? '')}」读不到或缺失：${standardPath}`
      }
    }
    const id = `${POLICY_RULE_PREFIX}${standard.key}`
    if (rules.some((rule) => rule.id === id)) continue
    rules.push({ id, version: sha256OfBytes(bytes), matched: true })
  }
  return { ok: true, rules, profileResult }
}

/**
 * Read the current bytes of one standard named by a policy rule id.
 * @param ruleId - `code-standard:<key>`
 * @param options - `{ pluginRoot }`
 * @returns `{ known, readable, version, path }`
 */
export async function currentRuleVersionOf(ruleId, { pluginRoot = '' } = {}) {
  const key = ruleKeyOf(ruleId)
  if (key === '') return { known: false, readable: false, version: '', path: '' }
  const ref = resolveStandardRef(key, { pluginRoot })
  if (ref.path === '' || !isAbsolutePath(ref.path)) {
    return { known: false, readable: false, version: '', path: ref.path }
  }
  try {
    const bytes = await readFile(ref.path)
    return { known: true, readable: true, version: sha256OfBytes(bytes), path: ref.path }
  } catch {
    return { known: true, readable: false, version: '', path: ref.path }
  }
}

/**
 * Carry the approved standard-matching profiles forward with the versions the next policy binds.
 *
 * The profiles are the original approval: an authorized update may advance the real content digest of a
 * standard that was re-read, but it never takes the mutable configuration's mappings in place of the
 * approved ones. Later files are still matched against the approved profiles, so one authorization cannot
 * swallow a directory's future hits or silently drop a mapping that has not been exercised yet.
 * @param basis - the previous policy's approved basis
 * @param rules - the rules the next policy binds (`{ id, version }`)
 * @returns the next basis with the same approved profiles and updated versions, or null when the old
 *   basis is damaged
 */
export function carriedPolicyRuleBasisOf(basis, rules) {
  if (!policyRuleBasisValidOf(basis)) return null
  const versions = new Map()
  for (const rule of Array.isArray(rules) ? rules : []) {
    const key = ruleKeyOf(rule?.id)
    const version = typeof rule?.version === 'string' ? rule.version.trim() : ''
    if (key !== '' && /^[0-9a-fA-F]{64}$/.test(version)) versions.set(key, version)
  }
  const profiles = {
    path: basis.profiles.path.map((rule) => ({ glob: rule.glob, standard: rule.standard })),
    ext: basis.profiles.ext.map((rule) => ({ glob: rule.glob, standard: rule.standard }))
  }
  const standards = basis.standards.map((item) => {
    const version = versions.get(item.key)
    return version === undefined
      ? { ...item }
      : { ...item, version }
  })
  return { profiles, standards }
}

/**
 * Replay the original approved profile rules on the same concrete files and read their frozen versions.
 *
 * The frozen profiles are the credential, not the current configuration: a later configuration change
 * cannot make an approved hit disappear. When a frozen rule matches a standard whose digest was not
 * recorded at approval, the basis cannot be verified and the caller has to stop.
 * @param options - `{ basis, scope, patchFiles, pluginRoot, focus }`
 * @returns `{ ok: true, rules, profileResult }` or `{ ok: false, problem, missing? }`
 */
export async function replayPolicyRulesOf({
  basis, scope = [], patchFiles = [], pluginRoot = '', focus = ''
} = {}) {
  if (!policyRuleBasisValidOf(basis)) {
    return { ok: false, problem: '原批准规则映射的依据缺失或已损坏，不能重放原匹配' }
  }
  const frozenProfiles = [
    ...basis.profiles.path.map((rule) => ({ glob: rule.glob, focus: '', standard: rule.standard })),
    ...basis.profiles.ext.map((rule) => ({ glob: rule.glob, focus: '', standard: rule.standard }))
  ]
  let profileResult
  try {
    profileResult = resolveProfiles({
      scope: normalizedPathsOf(scope),
      patchFiles: normalizedPathsOf(patchFiles),
      profiles: frozenProfiles,
      defaultFocus: typeof focus === 'string' ? focus : '',
      pluginRoot
    })
  } catch (error) {
    return { ok: false, problem: `原批准规则映射重放失败：${String(error?.message ?? error)}` }
  }
  const rules = []
  const missing = []
  for (const standard of profileResult.standards) {
    const recorded = basis.standards.find((item) => item?.key === standard.key)
    const version = typeof recorded?.version === 'string' ? recorded.version : ''
    if (version === '') {
      missing.push({ key: standard.key, label: String(standard.label ?? standard.key) })
      continue
    }
    const id = `${POLICY_RULE_PREFIX}${standard.key}`
    if (rules.some((rule) => rule.id === id)) continue
    rules.push({ id, version, matched: true })
  }
  if (missing.length > 0) {
    return {
      ok: false,
      missing,
      problem: `原批准映射在真实文件上命中的标准「${missing.map((item) => item.key).join('、')}」`
        + '缺少冻结版本，不能核对是否仍是同一版'
    }
  }
  return { ok: true, rules, profileResult }
}

/** Whether a value is a plain record; the profile results are records with a `fileProfiles` array. */
function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The ordered standard keys each concrete file matched in one resolved profile set.
 * @param profileResult - result of `resolveProfiles`
 * @returns a Map from file path to ordered standard keys, or null when the result cannot answer
 */
function fileStandardHitsOf(profileResult) {
  if (!isPlainObject(profileResult) || !Array.isArray(profileResult.fileProfiles)) return null
  const hits = new Map()
  for (const profile of profileResult.fileProfiles) {
    if (!isPlainObject(profile)) return null
    const file = typeof profile.file === 'string' ? profile.file.trim() : ''
    if (file === '') continue
    const keys = Array.isArray(profile.standardKeys)
      ? profile.standardKeys.filter((key) => typeof key === 'string' && key !== '')
      : []
    hits.set(file, keys)
  }
  return hits
}

/**
 * Compare the effective standard hits of the originally approved mapping and the current configuration
 * on every concrete file.
 *
 * The whole-batch rule list is de-duplicated by standard, so one standard hit on two files hides one
 * file losing its hit (for example one exact `none` path rule). This compares the ordered keys per
 * file instead, keeping path-before-extension priority and `none` stopping the extension layer. Order
 * counts because it is the priority the mapping resolved to; versions are judged separately by the
 * callers, so a same-mapping standard version change still goes through the version authorization.
 * @param options - `{ approved, current }`; each is a `resolveProfiles` result
 * @returns `[{ file, approved, current }]` for every differing file, or null when either cannot answer
 */
export function policyRuleFileDiffsOf({ approved, current } = {}) {
  const left = fileStandardHitsOf(approved)
  const right = fileStandardHitsOf(current)
  if (left === null || right === null) return null
  const files = [...new Set([...left.keys(), ...right.keys()])]
    .sort((first, second) => (first < second ? -1 : (first > second ? 1 : 0)))
  const diffs = []
  for (const file of files) {
    const before = left.get(file) ?? []
    const after = right.get(file) ?? []
    if (before.length === after.length && before.every((key, index) => key === after[index])) continue
    diffs.push({ file, approved: [...before], current: [...after] })
  }
  return diffs
}

/**
 * One Chinese description of a per-file mapping difference, naming the file and both effective hits.
 * @param diff - one entry of `policyRuleFileDiffsOf`
 * @returns the description
 */
export function policyRuleFileDiffTextOf(diff) {
  const labelsOf = (keys) => {
    const list = (Array.isArray(keys) ? keys : [])
      .filter((key) => typeof key === 'string' && key !== '')
      .map((key) => `${POLICY_RULE_PREFIX}${key}`)
    return list.length > 0 ? list.join('、') : '无'
  }
  const file = typeof diff?.file === 'string' ? diff.file : ''
  return `${file}：原批准命中 ${labelsOf(diff?.approved)}，当前配置命中 ${labelsOf(diff?.current)}`
}

/** One rule identity/version map from a resolved list. */
function ruleMapOf(rules) {
  return new Map((Array.isArray(rules) ? rules : [])
    .filter((rule) => rule !== null && typeof rule === 'object')
    .map((rule) => [String(rule.id ?? ''), String(rule.version ?? '')]))
}

/**
 * Re-check one frozen V2 policy against the current configuration, the real standard files and the
 * concrete files of the round.
 *
 * This is the gate shared by review-render, report and acceptance: it does not rewrite the policy or
 * pick a newer standard version. It verifies that every policy rule still names its frozen bytes, that
 * the original approved mapping and the current configuration still hit the same effective rules on
 * these files, and that every such hit is bound by the policy. Any difference keeps the old facts and
 * stops the current candidate so the formal check path can re-freeze a new candidate.
 * @param options - `{ policy, profiles, pluginRoot, scope, patchFiles, focus }`
 * @returns `{ ok, legacy, gaps, frozenRules, currentRules }`
 */
export async function policyRuleVerificationOf({
  policy, profiles, pluginRoot = '', scope = [], patchFiles = [], focus = ''
} = {}) {
  const shape = deliveryPolicyShapeOf(policy)
  if (shape === 'legacy') return { ok: true, legacy: true, gaps: [], frozenRules: [], currentRules: [] }
  if (shape === 'broken') {
    return {
      ok: false,
      legacy: false,
      gaps: ['这一片的交付政策记录已损坏（缺少或读不出新增的来源字段）；不能按旧实验数据放行，先核对 module.json'],
      frozenRules: [],
      currentRules: []
    }
  }
  const gaps = []
  const frozen = await replayPolicyRulesOf({ basis: policy.ruleBasis, scope, patchFiles, pluginRoot, focus })
  const current = await matchedPolicyRulesOf({ scope, patchFiles, profiles, pluginRoot, focus })
  if (!frozen.ok) gaps.push(`原批准规则映射复核不了：${frozen.problem}；原候选不能继续沿用，先重新 check`)
  if (!current.ok) gaps.push(`当前规则配置在真实文件上核对不了：${current.problem}；原候选不能继续沿用，先重新 check`)

  const policyRules = Array.isArray(policy.requirements?.rules) ? policy.requirements.rules : []
  for (const rule of policyRules) {
    const id = typeof rule?.id === 'string' ? rule.id.trim() : ''
    const version = typeof rule?.version === 'string' ? rule.version.trim() : ''
    if (id === '' || version === '') {
      gaps.push(`冻结政策里的规则记录不完整（${id === '' ? '空编号' : id}）；原候选不能继续沿用，先重新 check`)
      continue
    }
    const currentVersion = await currentRuleVersionOf(id, { pluginRoot })
    if (!currentVersion.known) {
      gaps.push(`冻结政策要求规则「${id}」，但这一版不能核对它的标准版本；原候选不能继续沿用，先重新 check`)
      continue
    }
    if (!currentVersion.readable) {
      gaps.push(`冻结政策要求规则「${id}」的标准文件现在读不到或缺失；原候选不能继续沿用，先重新 check`)
      continue
    }
    if (currentVersion.version !== version) {
      gaps.push(`冻结政策要求规则「${id}」的标准内容变了（冻结 ${version.slice(0, 12)}…，`
        + `现在 ${currentVersion.version.slice(0, 12)}…）；原候选不能继续沿用，先重新 check`)
    }
  }

  if (frozen.ok && current.ok) {
    const frozenMap = ruleMapOf(frozen.rules)
    const currentMap = ruleMapOf(current.rules)
    const policyMap = ruleMapOf(policyRules)
    const fileDiffs = policyRuleFileDiffsOf({
      approved: frozen.profileResult, current: current.profileResult
    })
    if (fileDiffs === null) {
      gaps.push('原批准规则映射的逐文件命中核对不了：读不出真实文件的命中结果；原候选不能继续沿用，先重新 check')
    } else {
      for (const diff of fileDiffs.slice(0, 5)) {
        gaps.push(`真实文件命中的规则和原批准映射不一致（${policyRuleFileDiffTextOf(diff)}）；原候选不能继续沿用，先重新 check`)
      }
      if (fileDiffs.length > 5) gaps.push(`另有 ${fileDiffs.length - 5} 个文件的命中不一致；原候选不能继续沿用，先重新 check`)
    }
    const ids = [...new Set([...frozenMap.keys(), ...currentMap.keys()])].sort()
    for (const id of ids) {
      const approved = frozenMap.get(id)
      const live = currentMap.get(id)
      if (approved !== live) {
        gaps.push(`真实文件命中的规则和原批准映射不一致（${id}：原批准 ${approved === undefined ? '未命中' : approved.slice(0, 12)}，`
          + `当前 ${live === undefined ? '未命中' : live.slice(0, 12)}）；原候选不能继续沿用，先重新 check`)
        continue
      }
      if (policyMap.get(id) !== approved) {
        gaps.push(`冻结政策没有绑定原批准命中的规则「${id}」或版本不一致；原候选不能继续沿用，先重新 check`)
      }
    }
  }
  return {
    ok: gaps.length === 0,
    legacy: false,
    gaps,
    frozenRules: frozen.ok ? frozen.rules : [],
    currentRules: current.ok ? current.rules : []
  }
}
