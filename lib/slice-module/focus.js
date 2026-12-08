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

/** The five level-two headings a focus file has to carry. */
const SECTION_TITLES = ['最看重', '明确不追求', '分级示例', '需要的证据', '检查项']

const TIERS = ['high', 'standard', 'light']

const PREFIX = 'slice_module：'

function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

/** Escape one literal character for use inside a regular expression. */
function escapeRegExp(value) {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&')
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
 * Refuse a check section that quietly drops an entry: a bullet without a glob would otherwise be
 * skipped, and the user who wrote it would believe the Reviewer is being asked that question.
 * @param section - the lines below `## 检查项`, in file order
 * @param firstLineNumber - 1-based file line number of the first entry in `section`
 * @param filePath - path used in error messages
 */
function validateCheckLines(section, firstLineNumber, filePath) {
  section.forEach((line, index) => {
    if (!line.trim().startsWith('-')) return
    if (CHECK_LINE.test(line)) return
    fail(`侧重文件 ${filePath} 第 ${firstLineNumber + index} 行的检查项格式不对：要写成「- [glob] 问题」，例如「- [*] 这个改动有没有测试？」，现在写的是 ${line.trim()}`)
  })
}

/**
 * Split a focus file into its header fields and the bodies of the required sections.
 * @param text - file content
 * @param filePath - path used in error messages
 * @param expectedKey - focus key the file is loaded for; its `key` line has to say the same
 * @returns `{ title, key, tier, sections }`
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
  return { title, key, tier, sections }
}

/**
 * Load one focus file. The module directory wins over the configured directory, which wins over the
 * copy shipped with the plugin.
 * @param key - focus key, e.g. `plugin-dev`
 * @param options - `{ pluginRoot, moduleDir, config }`
 * @returns `{ key, title, tier, checks, path }`; `checks` is a list of `{ glob, question }`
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
