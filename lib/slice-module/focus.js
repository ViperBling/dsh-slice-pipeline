/**
 * Focus files: one short document per kind of work saying what that kind cares about, what it
 * deliberately does not care about, how severe a problem is there, which evidence is expected and
 * which concrete checks apply. The Designer picks one, the Reviewer reads it, and the review
 * package lists the checks that touch the changed files.
 */

import { readFile } from 'node:fs/promises'
import { homedir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_FOCUS_RULES, FOCUS_RULE_PATTERN, isAbsolutePath, parseFocusRule } from '../config.js'
import { toSlash } from './fs-utils.js'

export { DEFAULT_FOCUS_RULES, FOCUS_RULE_PATTERN, parseFocusRule }

/** Every focus the plugin ships with. */
export const FOCUS_KEYS = ['engine-runtime', 'editor-tool', 'verify-tool', 'shader', 'plugin-dev']

/** The three domains a focus file can belong to. */
export const DOMAIN_KEYS = ['runtime', 'editor', 'general']

/** The domain of every focus the plugin ships with; a file without a `领域:` line falls back here. */
export const FOCUS_DOMAINS = Object.freeze({
  'engine-runtime': 'runtime',
  shader: 'runtime',
  'editor-tool': 'editor',
  'verify-tool': 'general',
  'plugin-dev': 'general'
})

/** The three review tiers from the smallest to the largest, so one step up or down is one array move. */
export const TIER_ORDER = ['light', 'standard', 'high']

/** The same tiers in the order the shipped focus files write their default: high first, light last. */
const TIERS = [...TIER_ORDER].reverse()

/** How the external full text rule reads in each tier. */
const EXTERNAL_FULL_TEXT = Object.freeze({
  none: '不打开外部文档：规则已经全部内联，材料包里没有的按本档不用再补读。',
  section: '只在内联规则答不了某个具体问题时，打开对应文档的那一节。',
  all: '可以按需打开命中侧重和语言标准的全文。'
})

/**
 * The one table that decides what each review tier supplies and how deep it may look: how many focus
 * points are inlined per section, how many caller layers a Reviewer may walk out, how many directed
 * lookups it may run, and whether a document whose rules were inlined may still be opened. The review
 * package and both Reviewer task books generate their tier paragraph from this table, so the three
 * places cannot say different things.
 *
 * Language hard rules, the shared review rules and the thin general core are never trimmed by any
 * tier: they are the "must fix" body, and cutting them would silently lose a judgement.
 */
export const REVIEW_TIER_PLAN = Object.freeze({
  light: Object.freeze({
    maxItemsPerSection: 3,
    callerDepth: 1,
    lookups: 10,
    externalFullText: 'none',
    supply: '共用审查规则、通用核心规则和命中语言的核心规则全量；侧重要点每节最多 3 条，参考关注要点只列问题。'
  }),
  standard: Object.freeze({
    maxItemsPerSection: 0,
    callerDepth: 2,
    lookups: 25,
    externalFullText: 'section',
    supply: '共用审查规则、通用核心规则和命中语言的核心规则全量；侧重要点全量，附参考关注要点。'
  }),
  high: Object.freeze({
    maxItemsPerSection: 0,
    callerDepth: 3,
    lookups: 50,
    externalFullText: 'all',
    supply: '同 standard：共用审查规则、通用核心规则和命中语言的核心规则全量，侧重要点全量，附参考关注要点。'
  })
})

/** The plan of one tier; an unknown tier reads as `standard`. */
function tierPlanOf(tier) {
  return REVIEW_TIER_PLAN[TIERS.includes(tier) ? tier : 'standard']
}

/**
 * The effective tier of one review round. The order of the rules is the order they are applied:
 * 1. a patch that really touches a public interface, a header or a shared layout goes one tier up and is
 *    not lowered again this round (`high` is the cap);
 * 2. from the second round on, an increment-only round goes one tier down (`light` is the floor), one
 *    step only;
 * 3. every other round keeps the base tier.
 * @param options - `{ baseTier, round, scope, interfaceChanged }`; `scope` is `'full'` or `'increment'`,
 *   `interfaceChanged` is the `changed` flag of the resolved interface result
 * @returns `{ tier, baseTier, reason }`, with a reason a Lead can read
 */
export function effectiveTierOf({ baseTier, round = 1, scope = 'full', interfaceChanged = false } = {}) {
  const base = TIERS.includes(baseTier) ? baseTier : 'standard'
  const at = TIER_ORDER.indexOf(base)
  if (interfaceChanged === true) {
    const tier = TIER_ORDER[Math.min(at + 1, TIER_ORDER.length - 1)]
    const step = tier === base ? '已经是最高档，不再上调' : '本轮不再下调'
    return {
      tier,
      baseTier: base,
      reason: `实测补丁触及公开接口、头文件或共享布局，在基准档位 ${base} 上升一档（${step}）`
    }
  }
  const roundNumber = Number.isInteger(round) && round > 0 ? round : 1
  if (roundNumber >= 2 && scope === 'increment') {
    const tier = TIER_ORDER[Math.max(at - 1, 0)]
    const step = tier === base ? '已经是最低档，不再下调' : '本轮只降这一档'
    return {
      tier,
      baseTier: base,
      reason: `第 ${roundNumber} 轮只审增量且没有触及接口，在基准档位 ${base} 上降一档（${step}）`
    }
  }
  return {
    tier: base,
    baseTier: base,
    reason: `第 ${roundNumber} 轮是${scope === 'increment' ? '增量' : '全量'}审查且没有触及接口，保持基准档位 ${base}`
  }
}

/**
 * The tier paragraph both Reviewer task books and the review package show. The lines are generated from
 * `REVIEW_TIER_PLAN`, so the built-in and the external channel are handed exactly the same text.
 * @param options - `{ tier, baseTier, reason }` from `effectiveTierOf`, or the stored value of a round
 * @returns Markdown lines (no heading: each caller adds its own)
 */
export function reviewTierLines({ tier, baseTier, reason } = {}) {
  const at = TIERS.includes(tier) ? tier : 'standard'
  const base = TIERS.includes(baseTier) ? baseTier : at
  const plan = tierPlanOf(at)
  return [
    `- 生效档位：${at}（基准档位：${base}；定档理由：${String(reason ?? '')}）`,
    `- 规则供给：${plan.supply}`,
    `- 探索上限：调用方最多往外查 ${plan.callerDepth} 层；材料包以外的定向检索（codegraph、grep、读文件）`
      + `合计不超过 ${plan.lookups} 次。`,
    `- 外部全文：${EXTERNAL_FULL_TEXT[plan.externalFullText]}`,
    '- 项目自定义语言标准是共同例外：插件只能内联它的一句摘要，它的正文必须读，不受本档外部全文口径限制。',
    '- 查不清时的合法交卷：超出本档探索上限，或者凭材料包和上限内的调用层数证实不了某件事时，对应清单项回答 '
      + '`unknown`，并把「查了什么、还缺什么」写进 `unverifiable`；回执照常 `status: ok`，不要为了证明「安全」'
      + '继续全库漫游，也不把证不实的猜测报成 🔴。`blocked` 只留给材料包或任务书本身读不到、无法开始审查的情况。'
  ]
}

/** The rule-supply limit of one tier, for the caller that builds the inline rule set. */
export function focusPointLimitOf(tier) {
  return tierPlanOf(tier).maxItemsPerSection
}

/** The check globs that mean "every file of this focus" rather than one concrete path. */
const WILDCARD_CHECK_GLOBS = new Set(['*', '**', '**/*'])

/** The five level-two headings a focus file has to carry. */
const SECTION_TITLES = ['最看重', '明确不追求', '分级示例', '需要的证据', '检查项']

const PREFIX = 'slice_module：'

function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

/** Escape one literal character for use inside a regular expression. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
}

/**
 * The domain of one focus, so a caller can keep runtime and editor rules apart. A loaded focus may
 * carry its own `domain`; every other shape falls back to the key, and an unknown key is `general`.
 * @param focusOrKey - a loaded focus, `{ key }`, a focus key, or anything else
 * @returns `'runtime'`, `'editor'` or `'general'`
 */
export function domainOfFocus(focusOrKey) {
  if (focusOrKey !== null && typeof focusOrKey === 'object') {
    if (DOMAIN_KEYS.includes(focusOrKey.domain)) return focusOrKey.domain
    return domainOfFocus(focusOrKey.key)
  }
  const key = String(focusOrKey ?? '').trim()
  return FOCUS_DOMAINS[key] ?? 'general'
}

/**
 * Turn a focus rule glob into a regular expression. `**` matches any number of path segments
 * (including none), `*` matches inside one segment, and everything else is literal.
 * @param glob - the glob part of a rule, e.g. `**\/*.shader`
 * @returns a regular expression anchored at both ends
 */
export function globToRegExp(glob) {
  const text = toSlash(String(glob ?? '')).replace(/^\.\//, '')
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
    pattern += escapeRegExp(char)
  }
  return new RegExp(`^${pattern}$`)
}

/** Expand the configured focus directory, or return an empty string when it is not configured. */
function focusDirOf(config) {
  const raw = typeof config?.focusDir === 'string' ? config.focusDir.trim() : ''
  if (raw === '') return ''
  const text = toSlash(raw)
  if (text.startsWith('~/')) return toSlash(join(homedir(), text.slice(2)))
  if (!isAbsolutePath(text)) fail(`配置里的 focusDir 必须是绝对路径或以 ~/ 开头：${raw}`)
  return text
}

/** The paths to try, in order, when looking for one focus file. */
function candidatePaths(key, { pluginRoot, moduleDir, config } = {}) {
  const candidates = []
  if (typeof moduleDir === 'string' && moduleDir !== '') {
    candidates.push(join(moduleDir, 'focus', `${key}.md`))
  }
  const focusDir = focusDirOf(config)
  if (focusDir !== '') candidates.push(join(focusDir, `${key}.md`))
  if (typeof pluginRoot === 'string' && pluginRoot !== '') {
    candidates.push(join(pluginRoot, 'lib', 'slice-module', 'focus', `${key}.md`))
  }
  return candidates
}

/** Read one file, or null when it does not exist. */
async function readIfExists(filePath) {
  try {
    return await readFile(filePath, 'utf8')
  } catch (error) {
    if (error?.code === 'ENOENT') return null
    throw error
  }
}

/** One check line: a bullet, a bracketed glob and the question. */
const CHECK_LINE = /^\s*-\s*\[([^\]]+)\]\s*(.+?)\s*$/

/** Parse the `- [glob] question` lines below the check section. */
function parseChecks(lines) {
  const checks = []
  for (const line of lines) {
    const match = CHECK_LINE.exec(line)
    if (match === null) continue
    checks.push({ glob: match[1].trim(), question: match[2] })
  }
  return checks
}

/**
 * Refuse a check section that quietly drops an entry: a bullet without a glob, an empty `[ ]`, or a
 * bullet with no question would otherwise be skipped, and the user who wrote it would believe the
 * Reviewer is being asked that question.
 * @param section - the lines below `## 检查项`, in file order
 * @param firstLineNumber - 1-based file line number of the first entry in `section`
 * @param filePath - path used in error messages
 */
function validateCheckLines(section, firstLineNumber, filePath) {
  section.forEach((line, index) => {
    if (!line.trim().startsWith('-')) return
    const match = CHECK_LINE.exec(line)
    // Both halves have to carry something: a whitespace-only glob or question passes the shape check
    // and then matches no changed file, so the entry would silently never reach a Reviewer.
    if (match !== null && match[1].trim() !== '' && match[2].trim() !== '') return
    fail(`侧重文件 ${filePath} 第 ${firstLineNumber + index} 行的检查项格式不对：要写成「- [glob] 问题」，方括号里的路径和后面的问题都不能为空，例如「- [*] 这个改动有没有测试？」，现在写的是 ${line.trim()}`)
  })
}

/**
 * Split a focus file into its header fields and the bodies of the required sections.
 * @param text - file content
 * @param filePath - path used in error messages
 * @param expectedKey - focus key the file is loaded for; its `key` line has to say the same
 * @returns `{ title, key, tier, domain, sections }`
 */
function parseFocusFile(text, filePath, expectedKey) {
  const lines = String(text ?? '').split('\n')
  const titleLine = lines.find((line) => line.startsWith('# '))
  const title = titleLine === undefined ? '' : titleLine.slice(2).trim()
  if (title === '') fail(`侧重文件 ${filePath} 缺少一级标题（# 侧重名字）`)
  const keyLine = lines.find((line) => /^key\s*:/.test(line))
  if (keyLine === undefined) fail(`侧重文件 ${filePath} 缺少 key 行`)
  const key = keyLine.replace(/^key\s*:/, '').trim()
  if (key === '') fail(`侧重文件 ${filePath} 的 key 是空的`)
  if (typeof expectedKey === 'string' && expectedKey !== '' && key !== expectedKey) {
    fail(`侧重文件 ${filePath} 的 key 是 ${key}，和文件名对不上（这里要的是 ${expectedKey}）`)
  }
  const tierLine = lines.find((line) => /^默认档位\s*:/.test(line))
  if (tierLine === undefined) fail(`侧重文件 ${filePath} 缺少「默认档位」行`)
  const tier = tierLine.replace(/^默认档位\s*:/, '').trim()
  if (!TIERS.includes(tier)) fail(`侧重文件 ${filePath} 的默认档位必须是 high、standard 或 light，现在是 ${tier}`)
  // `领域` is optional so a focus file the user wrote before this field existed keeps loading.
  let domain = FOCUS_DOMAINS[key] ?? 'general'
  const domainLine = lines.find((line) => /^领域\s*:/.test(line))
  if (domainLine !== undefined) {
    const value = domainLine.replace(/^领域\s*:/, '').trim()
    if (!DOMAIN_KEYS.includes(value)) {
      fail(`侧重文件 ${filePath} 的领域必须是 ${DOMAIN_KEYS.join('、')} 之一，现在是 ${value}`)
    }
    domain = value
  }
  const sections = {}
  const sectionStarts = {}
  let current = null
  for (let index = 0; index < lines.length; index += 1) {
    const line = lines[index]
    if (line.startsWith('## ')) {
      current = line.slice(3).trim()
      sections[current] = []
      sectionStarts[current] = index + 1
      continue
    }
    if (current !== null) sections[current].push(line)
  }
  for (const section of SECTION_TITLES) {
    if (!Array.isArray(sections[section])) fail(`侧重文件 ${filePath} 缺少二级标题「## ${section}」`)
  }
  validateCheckLines(sections['检查项'], (sectionStarts['检查项'] ?? 0) + 1, filePath)
  return { title, key, tier, domain, sections }
}

/**
 * Load one focus file. The module directory wins over the configured directory, which wins over the
 * copy shipped with the plugin.
 * @param key - focus key, e.g. `plugin-dev`
 * @param options - `{ pluginRoot, moduleDir, config }`
 * @returns `{ key, title, tier, domain, checks, path }`; `checks` is a list of `{ glob, question }`
 * @throws when no file exists or the file does not follow the format
 */
export async function loadFocus(key, { pluginRoot, moduleDir, config } = {}) {
  const candidates = candidatePaths(key, { pluginRoot, moduleDir, config })
  for (const filePath of candidates) {
    const raw = await readIfExists(filePath)
    if (raw === null) continue
    // An editor may save the file with a byte order mark; without stripping it the title check
    // reports a missing heading, which does not tell the user what actually happened.
    const parsed = parseFocusFile(raw.startsWith('\uFEFF') ? raw.slice(1) : raw, filePath, key)
    return { ...parsed, checks: parseChecks(parsed.sections['检查项'] ?? []), path: filePath, sections: parsed.sections }
  }
  fail(`找不到侧重文件 ${key}，查过这些路径：${candidates.join('、')}`)
}

/** The shared review-rule sections a review package inlines, in the order it shows them. */
export const COMMON_RULE_SECTIONS = ['角色和边界', '结论分级', '必须修', '不报什么', '输出']

/**
 * `## 3. 结论分级` and `## 结论分级` name the same section: the shipped file numbers its headings, a
 * user-edited copy may not.
 * @param heading - the text after the `## ` marker
 * @returns the section name without its number
 */
function commonSectionName(heading) {
  return String(heading ?? '').replace(/^\s*\d+(?:\.\d+)*\s*[.、]?\s*/, '').trim()
}

/**
 * Split the shared review rules (`lib/slice-module/focus/common.md`) into the sections a review package
 * inlines. The code-search convention is deliberately not part of the split: it is long and a Reviewer
 * needs it only when a concrete question requires a lookup, so the package hands over its path instead.
 *
 * The five sections are what the Reviewer judges by, so a file that lost one of them is refused with its
 * path and the missing names instead of inlining a package that silently lost the evidence scale.
 * @param text - the file content
 * @param filePath - the path used in error messages
 * @returns `{ path, sections }`, `sections` holding the body lines of every required section
 * @throws when a required section is missing or empty
 */
export function parseCommonRules(text, filePath = '') {
  const lines = String(text ?? '').split(/\r?\n/)
  const sections = {}
  let current = null
  for (const line of lines) {
    if (line.startsWith('## ')) {
      current = commonSectionName(line.slice(3))
      sections[current] = []
      continue
    }
    if (current !== null) sections[current].push(line)
  }
  const path = String(filePath ?? '')
  const where = path === '' ? '共用审查规则' : `共用审查规则文件 ${path}`
  const missing = COMMON_RULE_SECTIONS.filter((title) => !Array.isArray(sections[title]))
  if (missing.length > 0) {
    fail(`${where} 缺少这些小节的标题：${missing.map((title) => `「## ${title}」`).join('、')}。`
      + '材料包要把这几节原文内联给 Reviewer，缺了就先补回来再出审查。')
  }
  for (const title of COMMON_RULE_SECTIONS) {
    if (!sections[title].some((line) => line.trim() !== '')) fail(`${where} 的小节「${title}」是空的，请补上内容再出审查。`)
  }
  const picked = {}
  for (const title of COMMON_RULE_SECTIONS) picked[title] = sections[title]
  return { path, sections: picked }
}

/**
 * Pick the focus of one file path. The first matching rule wins.
 * @param relPath - workspace-relative path
 * @param rules - parsed rules from `parseFocusRule`
 * @param fallback - focus used when no rule matches
 * @returns the focus key
 */
export function focusForPath(relPath, rules, fallback) {
  const target = toSlash(String(relPath ?? '')).replace(/^\.\//, '')
  for (const rule of Array.isArray(rules) ? rules : []) {
    if (rule === null || typeof rule !== 'object') continue
    if (globToRegExp(rule.glob).test(target)) return rule.focus
  }
  return fallback
}

/**
 * The focus checks that touch at least one changed file, in file order.
 * @param focus - a value returned by `loadFocus`
 * @param files - changed workspace-relative paths
 * @returns `Array<{ glob, question }>` with duplicates removed
 */
export function checksForFiles(focus, files) {
  const list = Array.isArray(files) ? files.map((file) => toSlash(String(file ?? ''))) : []
  const seen = new Set()
  const checks = []
  for (const check of Array.isArray(focus?.checks) ? focus.checks : []) {
    const glob = String(check?.glob ?? '')
    const question = String(check?.question ?? '')
    if (question === '' || seen.has(question)) continue
    const hit = glob === '*' || glob === '**' || list.some((file) => globToRegExp(glob).test(file))
    if (!hit) continue
    seen.add(question)
    checks.push({ glob, question })
  }
  return checks
}

/**
 * Whether a check glob covers every file of its focus instead of naming a concrete path.
 * @param glob - the glob part of one check line
 * @returns true for `*`, `**` and `**\/*`
 */
export function isWildcardCheckGlob(glob) {
  const text = toSlash(String(glob ?? '').trim()).replace(/^\.\//, '')
  return WILDCARD_CHECK_GLOBS.has(text)
}

/** Normalize changed paths: forward slashes, no leading `./`, no empties, no repeats. */
function normalizeCheckFiles(files) {
  const list = Array.isArray(files) ? files : []
  return [...new Set(list
    .map((file) => toSlash(String(file ?? '')).replace(/^\.\//, ''))
    .filter((file) => file !== ''))]
}

/**
 * Split the checks of one focus into the ones that question a concrete changed path and the ones
 * that question every file of that focus. The wildcard group is filled even when no path matched it,
 * because it is the inline reading a review package shows without touching the files.
 * @param focus - a value returned by `loadFocus`
 * @param files - changed workspace-relative paths
 * @returns `{ specific, advisory, all }`, each an `Array<{ glob, question }>`
 */
export function partitionChecksForFiles(focus, files) {
  const list = normalizeCheckFiles(files)
  const checks = Array.isArray(focus?.checks) ? focus.checks : []
  const specific = []
  const specificQuestions = new Set()
  for (const check of checks) {
    const glob = String(check?.glob ?? '')
    const question = String(check?.question ?? '')
    if (question === '' || isWildcardCheckGlob(glob) || specificQuestions.has(question)) continue
    if (!list.some((file) => globToRegExp(glob).test(file))) continue
    specificQuestions.add(question)
    specific.push({ glob, question })
  }
  const advisory = []
  const advisoryQuestions = new Set()
  for (const check of checks) {
    const glob = String(check?.glob ?? '')
    const question = String(check?.question ?? '')
    if (question === '' || !isWildcardCheckGlob(glob)) continue
    if (specificQuestions.has(question) || advisoryQuestions.has(question)) continue
    advisoryQuestions.add(question)
    advisory.push({ glob, question })
  }
  // `all` keeps the file order of the focus, so a caller that only wants the hit list still gets it.
  const all = []
  const allQuestions = new Set()
  for (const check of checks) {
    const glob = String(check?.glob ?? '')
    const question = String(check?.question ?? '')
    if (question === '' || allQuestions.has(question)) continue
    if (!isWildcardCheckGlob(glob) && !specificQuestions.has(question)) continue
    allQuestions.add(question)
    all.push({ glob, question })
  }
  return { specific, advisory, all }
}

/**
 * The bullet items of one section, in file order.
 * @param lines - the section body lines
 * @param maxItems - when positive, keep at most that many items
 * @returns the item texts
 */
function sectionItems(lines, maxItems) {
  const items = []
  for (const line of Array.isArray(lines) ? lines : []) {
    const match = /^\s*-\s+(.+?)\s*$/.exec(line)
    if (match === null) continue
    items.push(match[1])
    if (maxItems > 0 && items.length >= maxItems) break
  }
  return items
}

/**
 * The core rules a review package can inline for one focus without reading the whole file. The
 * checks are split by path so the package keeps the precise ones in the required list and shows the
 * wildcard ones as inline reading.
 * @param focus - a value returned by `loadFocus`
 * @param options - `{ files = [], maxItemsPerSection = 0 }`
 * @returns the overview fields plus `specificChecks` and `advisoryChecks`
 */
export function extractFocusCoreRules(focus, { files = [], maxItemsPerSection = 0 } = {}) {
  const sections = focus?.sections ?? {}
  const limit = Number.isInteger(maxItemsPerSection) && maxItemsPerSection > 0 ? maxItemsPerSection : 0
  const { specific, advisory } = partitionChecksForFiles(focus, files)
  return {
    key: String(focus?.key ?? ''),
    title: String(focus?.title ?? ''),
    domain: domainOfFocus(focus),
    tier: String(focus?.tier ?? ''),
    path: String(focus?.path ?? ''),
    priorities: sectionItems(sections['最看重'], limit),
    nonGoals: sectionItems(sections['明确不追求'], limit),
    severityExamples: sectionItems(sections['分级示例'], limit),
    evidence: sectionItems(sections['需要的证据'], limit),
    specificChecks: specific,
    advisoryChecks: advisory
  }
}
