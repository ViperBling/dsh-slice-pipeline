/**
 * Planning and running of the configured build and test commands.
 *
 * The caller (the `check` action) asks this module two separate questions and keeps the answers apart:
 * which commands this change actually asks for (`selectWorkspace`, including the stages the user skipped),
 * and how the selected commands run (`runVerifications`, including evidence that may be reused and commands
 * the user marked independent). Only commands the user configured in the workspace ever run; a command a
 * Designer wrote into a design is never executed from here.
 *
 * The evidence records keep the shape the module, the report and the review already read. A few facts are
 * added on top of the old shape and every reader decides by them instead of guessing:
 * - `skipped: true` (with `passed: null`): the command was not run. `skipSource` says why - `'stage'` (the
 *   user skipped the whole build/test stage), `'paths'` (the change did not touch the command's `paths`) or
 *   `'build-failed'` (the build did not pass, so the tests were not started).
 * - `reused: true` with `reusedFrom`: a passing record of an earlier check proves the same inputs, so the
 *   command was not run again; the command, exit code and log are the earlier real run's.
 * - `reuseKey`: the digest that makes a later reuse possible. It is only written for commands that asked
 *   for reuse and only matches when the command, its environment, its extra inputs and the checked snapshot
 *   are all provably the same.
 * - `observations` (only a test command configured with `observations: true`): the bounded structured
 *   values the command really printed, with the plugin-bound command identity and settings. It is the
 *   only evidence a low-risk fix may later be closed on; a build command or an external item cannot ask
 *   for it, and `observations.js` decides what those lines may prove.
 */

import { createHash } from 'node:crypto'
import { readFile, stat } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { resolveAbsolute } from './fs-utils.js'
import { runCommand } from './run-command.js'
// The workflow module is part of this code base, not an optional add-on: the skip record it owns is the
// only thing that says whether the user skipped the build / test stages. It is imported once, here, so a
// missing or broken module stops the check instead of quietly running the commands the user skipped.
import { skips as workflowSkips } from './workflow.js'

const PREFIX = 'slice_module：'
/** The two stages the plugin runs commands for. A stage is skipped by the user as a whole. */
const STAGE_NAMES = ['build', 'test']
/** Same default the old runner used for a command that names no timeout. */
const DEFAULT_TIMEOUT_MINUTES = 30
/** Why a command has no result. */
const SKIP_SOURCES = ['stage', 'paths', 'build-failed']
/** The prefix git writes in front of the two paths of one changed file. */
const DIFF_PREFIX = 'diff --git '
/** The separator git writes between the old and the new path of a `diff --git` header. */
const DIFF_SEPARATOR = ' b/'
/** The old side of a rename: the `diff --git` header already carries both sides, this is a safety net. */
const RENAME_FROM = /^rename from (.+)$/
const RENAME_TO = /^rename to (.+)$/
/** A line that starts like a file header but is not one: the patch cannot be read reliably as a change. */
const DIFF_LINE = /^diff /
/** One entry of an array option names a workspace-relative path or a file; nothing may be silently empty. */
const TRAVERSAL = /(^|\/)\.\.(\/|$)/

/** Throw a user-facing error; every message starts with the tool name. */
function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function toSlash(value) {
  return String(value ?? '').replace(/\\/g, '/')
}

/**
 * Cut one trailing carriage return: patches may be written with CRLF.
 * @param line - one raw patch line
 * @returns the line without its trailing carriage return
 */
function stripCr(line) {
  return line.endsWith('\r') ? line.slice(0, -1) : line
}

/** How git C-quotes a special character inside a quoted path. */
const GIT_ESCAPE_BYTES = {
  a: 7, b: 8, t: 9, n: 10, v: 11, f: 12, r: 13, '"': 34, '\\': 92
}

/**
 * Decode the inside of a git-quoted path (`core.quotePath`, the default for non-ASCII names).
 *
 * Git writes every byte outside printable ASCII as an octal escape, so a UTF-8 Chinese name arrives as
 * `\346\226\207...`. Decoding those escapes back to bytes and then UTF-8 is what lets a configured
 * `paths: ['文件.txt']` match the change at all; leaving the escapes in place made the filter miss a
 * real change and silently skip its command.
 * @param text - the captured path text, without the surrounding double quotes
 * @returns the decoded path
 */
function decodeGitQuotedPath(text) {
  const value = String(text ?? '')
  const bytes = []
  for (let index = 0; index < value.length; index += 1) {
    const char = value[index]
    if (char !== '\\') {
      bytes.push(...Buffer.from(char, 'utf8'))
      continue
    }
    const next = value[index + 1]
    if (next === undefined) {
      bytes.push(92)
      continue
    }
    if (next >= '0' && next <= '7') {
      let octal = ''
      let cursor = index + 1
      while (cursor < value.length && octal.length < 3 && value[cursor] >= '0' && value[cursor] <= '7') {
        octal += value[cursor]
        cursor += 1
      }
      bytes.push(parseInt(octal, 8) & 0xff)
      index = cursor - 1
      continue
    }
    bytes.push(GIT_ESCAPE_BYTES[next] ?? Buffer.from(next, 'utf8')[0])
    index += 1
  }
  return Buffer.from(bytes).toString('utf8')
}

/**
 * Read one quoted path starting at the opening double quote. The content is returned with git's escapes
 * still in it (the caller decodes it), and `next` is the index just after the closing quote.
 * @param text - the text that starts with the opening quote
 * @returns `{ content, next }`, or null when the quote is not closed
 */
function readQuotedPath(text) {
  if (!text.startsWith('"')) return null
  let content = ''
  for (let index = 1; index < text.length; index += 1) {
    const char = text[index]
    if (char === '\\') {
      const next = text[index + 1]
      if (next === undefined) return null
      content += char + next
      index += 1
      continue
    }
    if (char === '"') return { content, next: index + 1 }
    content += char
  }
  return null
}

/**
 * The two paths of one `diff --git` header.
 *
 * The quoted form is unambiguous: the quotes say where each path ends, and the escapes inside are decoded.
 * The unquoted form is not: git only quotes paths that need it, so spaces stay unquoted and a real file
 * name may itself contain ` b/`, the same text that separates the two paths. Such a header is only used
 * when exactly one separator occurs; a second one makes the split a guess, and a guessed file list may not
 * skip a path-filtered command. The caller treats null as "this patch is unknown - run everything".
 * @param line - one patch line
 * @returns `{ old, new }` with decoded workspace-relative paths, or null when the header cannot be read
 */
function parseDiffHeaderPaths(line) {
  if (!line.startsWith(DIFF_PREFIX)) return null
  const rest = line.slice(DIFF_PREFIX.length)
  if (rest.startsWith('"a/')) {
    const quotedOld = readQuotedPath(rest)
    if (quotedOld === null || quotedOld.content.slice(0, 2) !== 'a/') return null
    if (rest[quotedOld.next] !== ' ') return null
    const tail = rest.slice(quotedOld.next + 1)
    if (tail.startsWith('"b/')) {
      const quotedNew = readQuotedPath(tail)
      if (quotedNew === null || quotedNew.content.slice(0, 2) !== 'b/') return null
      if (quotedNew.next !== tail.length) return null
      return {
        old: decodeGitQuotedPath(quotedOld.content.slice(2)),
        new: decodeGitQuotedPath(quotedNew.content.slice(2))
      }
    }
    if (!tail.startsWith('b/')) return null
    return { old: decodeGitQuotedPath(quotedOld.content.slice(2)), new: tail.slice(2) }
  }
  if (!rest.startsWith('a/')) return null
  const body = rest.slice(2)
  const first = body.indexOf(DIFF_SEPARATOR)
  if (first < 0) return null
  if (body.indexOf(DIFF_SEPARATOR, first + DIFF_SEPARATOR.length) !== -1) return null
  const oldSide = body.slice(0, first)
  const newSide = body.slice(first + DIFF_SEPARATOR.length)
  if (oldSide === '' || newSide === '') return null
  return { old: oldSide, new: newSide }
}

/** The Chinese word for a stage in user-facing text. */
function stageLabel(stage) {
  return stage === 'build' ? '编译' : '测试'
}

function sha256(value) {
  return createHash('sha256').update(value).digest('hex')
}

/**
 * The directory a configured command runs in. A missing `cwd` means the workspace root.
 * @param root - absolute workspace root
 * @param cwd - the entry's `cwd`, relative to the root or absolute
 * @returns the absolute directory
 */
export function commandCwd(root, cwd) {
  if (typeof cwd !== 'string' || cwd.trim() === '') return root
  return isAbsolutePath(cwd) ? resolveAbsolute(cwd) : resolve(root, cwd)
}

/**
 * A log file name safe on every platform: letters, digits, dash and underscore only.
 * @param name - the command name
 * @param index - position in the run, used when the name leaves nothing usable
 * @returns a file name without any path separator
 */
export function safeLogName(name, index) {
  const cleaned = String(name ?? '').replace(/[^A-Za-z0-9_-]/g, '-').replace(/^-+|-+$/g, '')
  return cleaned === '' ? `command-${index + 1}` : cleaned
}

/** A `paths` entry must be a workspace-relative path that can match the changed files. */
function normalizeFilterPath(value, at) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${at} 里每一项都必须是非空字符串`)
  let path = toSlash(value.trim())
  while (path.startsWith('./')) path = path.slice(2)
  if (path === '' || path === '.') fail(`${at} 里的路径不能是空的或「.」`)
  if (path.startsWith('~')) {
    fail(`${at} 只接受工作区里的相对路径，不能写 ~ 开头的路径：${String(value).trim()}`)
  }
  if (isAbsolutePath(path)) {
    fail(`${at} 只接受工作区里的相对路径，不能写绝对路径：${String(value).trim()}。`
      + '带绝对路径的过滤永远匹配不到任何改动，会变成一条悄悄不跑的命令')
  }
  if (TRAVERSAL.test(path)) fail(`${at} 里的路径不能跳出工作区（不能带 ..）：${String(value).trim()}`)
  return path.replace(/\/{2,}/g, '/').replace(/\/$/, '')
}

/** An `inputs` entry names a real file: absolute or relative to the command's own directory. */
function normalizeInputPath(value, at) {
  if (typeof value !== 'string' || value.trim() === '') fail(`${at} 里每一项都必须是非空字符串`)
  return toSlash(value.trim())
}

function normalizePathList(value, at, { kind }) {
  if (value === undefined || value === null) return null
  if (!Array.isArray(value)) fail(`${at} 必须是字符串数组`)
  if (value.length === 0) {
    if (kind === 'paths') {
      fail(`${at} 不能是空数组：空数组会变成「任何改动都不匹配」，这条命令永远不会跑；不想过滤就不要写这个字段`)
    }
    return null
  }
  const list = []
  for (const item of value) {
    const path = kind === 'paths' ? normalizeFilterPath(item, at) : normalizeInputPath(item, at)
    if (!list.includes(path)) list.push(path)
  }
  return list
}

function booleanOption(value, at, fallback) {
  if (value === undefined || value === null) return fallback
  if (typeof value !== 'boolean') fail(`${at} 必须是布尔值`)
  return value
}

/**
 * Validate and expand the extra options of one build / test command entry.
 *
 * The fields are independent and each has one job:
 * - `paths`: run this command only when the change touches one of these workspace-relative paths (a
 *   directory prefix counts). A rename matches through either side. When the change cannot be read, the
 *   command is run - never silently skipped.
 * - `parallel`: this command is independent of the other commands of the same stage, so it may run side by
 *   side with them. A command without it is always run alone, before/after its stage.
 * - `reuse`: a passing result of an earlier check may be used again, but only when the command, the
 *   environment, its extra inputs and the checked snapshot are all provably the same.
 * - `inputs`: extra deterministic file inputs the command reads. They are part of the reuse proof and are
 *   not executed or written.
 * - `observations`: this test command prints structured acceptance observations (`SLICE_OBSERVATION`
 *   lines). Only the plugin-run evidence of such a command may later close a low-risk fix without a
 *   reviewer. A build command or an external item cannot ask for it: only a test the plugin really runs
 *   can produce this evidence.
 * @param entry - one command entry of a workspace
 * @param where - position in the parameters, for error messages
 * @returns `{ paths, parallel, reuse, inputs, observations }`; `paths` / `inputs` are null when the
 *   entry names none
 * @throws when one of the fields has a shape that could make the run silently wrong
 */
export function commandOptions(entry, where = 'workspace') {
  if (!isPlainObject(entry)) fail(`${where} 必须是对象`)
  const paths = normalizePathList(entry.paths, `${where}.paths`, { kind: 'paths' })
  const inputs = normalizePathList(entry.inputs, `${where}.inputs`, { kind: 'inputs' })
  const parallel = booleanOption(entry.parallel, `${where}.parallel`, false)
  const reuse = booleanOption(entry.reuse, `${where}.reuse`, false)
  const observations = booleanOption(entry.observations, `${where}.observations`, false)
  if (observations && entry.external === true) {
    fail(`${where} 标了 external: true，外部条目不运行命令，不能配置 observations；`
      + '机器验收只接受插件真正执行的测试命令')
  }
  return { paths, parallel, reuse, inputs, observations }
}

/** Unquote a rename line's path: git quotes it like a header path when it has special characters. */
function decodeRenamePath(value) {
  const text = String(value ?? '').trim()
  if (text.length >= 2 && text.startsWith('"') && text.endsWith('"')) {
    return decodeGitQuotedPath(text.slice(1, -1))
  }
  return text
}

/**
 * Workspace-relative paths a decoded patch changes, renames contributing both ends.
 * @param text - the decoded patch
 * @returns the paths, or null when a line that starts like a file header is not a readable header - a
 *   patch that cannot be parsed reliably may not answer "does this change touch that path"
 */
function pathsOfPatchText(text) {
  const found = []
  const add = (value) => {
    const path = toSlash(value)
    if (path !== '' && !found.includes(path)) found.push(path)
  }
  for (const rawLine of String(text ?? '').split('\n')) {
    const line = stripCr(rawLine)
    const header = parseDiffHeaderPaths(line)
    if (header !== null) {
      add(header.old)
      add(header.new)
      continue
    }
    // Anything that starts like a file header but does not parse is not "some other line": the file
    // list of this patch is incomplete, so no command may be skipped on it.
    if (DIFF_LINE.test(line)) return null
    const renameFrom = RENAME_FROM.exec(line)
    if (renameFrom !== null) {
      add(decodeRenamePath(renameFrom[1]))
      continue
    }
    const renameTo = RENAME_TO.exec(line)
    if (renameTo !== null) add(decodeRenamePath(renameTo[1]))
  }
  return found
}

/** Normalize a list of already-known changed paths; unknown entries are dropped, not guessed. */
function normalizeChangedPaths(list) {
  const out = []
  for (const item of Array.isArray(list) ? list : []) {
    if (typeof item === 'string') {
      const path = toSlash(item.trim())
      if (path !== '' && !out.includes(path)) out.push(path)
      continue
    }
    if (!isPlainObject(item)) continue
    for (const key of ['path', 'oldPath', 'from', 'renameFrom', 'renameTo']) {
      const value = item[key]
      if (typeof value === 'string' && value.trim() !== '') {
        const path = toSlash(value.trim())
        if (!out.includes(path)) out.push(path)
      }
    }
  }
  return out
}

/**
 * The changed paths of this check, with both ends of every rename. Passing `patchText` is the exact way:
 * its `diff --git` headers and rename lines carry both sides. `patchStats` (and an explicit `changedPaths`)
 * are accepted so a caller that already parsed the patch needs no second copy of it.
 * @param options - `{ patchStats, patchText, changedPaths }`
 * @returns the workspace-relative changed paths, or null when the change could not be read (run everything)
 */
export function changedPathsOf({ patchStats = null, patchText = null, changedPaths = null } = {}) {
  if (Array.isArray(changedPaths)) {
    const list = normalizeChangedPaths(changedPaths)
    // An empty answer is not proof that nothing changed: run the path-filtered commands instead.
    return list.length === 0 ? null : list
  }
  if (typeof patchText === 'string') {
    const text = patchText.trim()
    if (text === '') return null
    const paths = pathsOfPatchText(text)
    // An unreadable header is unknown, not "nothing matches": run the path-filtered commands instead of
    // skipping them on evidence nobody could parse.
    return paths === null || paths.length === 0 ? null : paths
  }
  if (isPlainObject(patchStats)) {
    const files = Array.isArray(patchStats.files) ? patchStats.files : null
    if (files === null) return null
    const list = normalizeChangedPaths(files)
    return list.length === 0 ? null : list
  }
  return null
}

/** Whether one changed path falls under one configured path filter (an exact path or a directory). */
function pathMatches(changed, filter) {
  const path = toSlash(changed).replace(/\/{2,}/g, '/')
  const target = toSlash(filter).replace(/\/{2,}/g, '/').replace(/\/$/, '')
  if (path === target) return true
  return path.startsWith(`${target}/`)
}

/**
 * The stage skipper of this check: the user's skip record for the build / test stage. The record lives in
 * the workflow module, which is imported once at the top of this file: it is part of the current code base,
 * not an optional add-on. An old module document is not the same thing as a missing module - `skips` itself
 * answers false for a document written before workflows existed - so a missing or broken module stops the
 * check instead of quietly running the commands the user skipped. A caller that already knows the answer
 * may pass `stageSkipped` instead.
 * @param options - `{ module, slice, stageSkipped }`
 * @returns a synchronous function `(stage) => boolean`
 * @throws when the skip record cannot be read; running the skipped commands is not an option
 */
function stageSkipperOf({ module, slice, stageSkipped }) {
  if (typeof stageSkipped === 'function') {
    return (stage) => {
      try {
        return stageSkipped(stage) === true
      } catch (error) {
        fail(`读不到用户跳过的阶段（stageSkipped 调用失败：${String(error?.message ?? error)}）；`
          + '不能因为读不到就把可能被跳过的命令照跑，先修好再 check')
      }
    }
  }
  if (module === null && slice === null) return () => false
  return (stage) => {
    try {
      return workflowSkips(module, slice, stage) === true
    } catch (error) {
      fail(`读不到用户是否跳过了${stageLabel(stage)}阶段（workflow.skips 调用失败：`
        + `${String(error?.message ?? error)}）；不能因为读不到就把命令照跑，先修好再 check`)
    }
  }
}

/**
 * Decide which configured commands this check runs.
 *
 * Two things can leave a command out: the user skipped its whole stage, or the change does not touch its
 * `paths`. Both are recorded, never silent: `skippedStages` names the stages the user skipped and `skipped`
 * lists the commands that were left out and why. External commands are included in the `paths` filtering,
 * so their evidence is not demanded for a change they do not watch.
 * @param workspace - the workspace record of the module
 * @param options - `{ module, slice, patchStats, patchText, stageSkipped, changedPaths, full }`; `full`
 *   overrides the `paths` filtering (the final acceptance check must see every command), while a stage the
 *   user skipped stays skipped
 * @returns `{ workspace, skippedStages, skipped, changedPaths, notes }`; `workspace` is a shallow copy
 *   whose `build` / `tests` hold only the commands that really run
 */
export async function selectWorkspace(workspace, options = {}) {
  if (!isPlainObject(workspace)) fail('工作区记录不是对象，没法选择这次要跑的命令')
  const {
    module = null, slice = null, patchStats = null, patchText = null, stageSkipped = null, changedPaths = null,
    full = false
  } = isPlainObject(options) ? options : {}
  const skipper = stageSkipperOf({ module, slice, stageSkipped })
  const changes = changedPathsOf({ patchStats, patchText, changedPaths })
  const skipped = []
  const skippedStages = []
  const notes = []
  let unreadableChanges = false
  let pathFiltersIgnored = false

  const selectKind = (kind, value) => {
    const entries = Array.isArray(value) ? value : []
    // The skipper throws when the skip record cannot be read; that must stop the check, never run the
    // commands the user may have skipped.
    const stageIsSkipped = skipper(kind) === true
    if (stageIsSkipped) {
      skippedStages.push(kind)
      const runnable = entries.filter((entry) => isPlainObject(entry) && entry.external !== true)
      for (const entry of runnable) {
        skipped.push({
          kind,
          name: String(entry.name ?? ''),
          source: 'stage',
          reason: `用户跳过了${stageLabel(kind)}阶段，这条${stageLabel(kind)}没有跑`
        })
      }
      const count = runnable.length
      notes.push(count === 0
        ? `用户跳过了${stageLabel(kind)}阶段。`
        : `用户跳过了${stageLabel(kind)}阶段，这次不跑${count}条${stageLabel(kind)}命令。`)
      return []
    }
    const kept = []
    for (let index = 0; index < entries.length; index += 1) {
      const entry = entries[index]
      if (!isPlainObject(entry)) {
        // The workspace normalizer refuses a non-object entry; keep it so that message is the one shown.
        kept.push(entry)
        continue
      }
      const options = commandOptions(entry, `workspaces[${kind}][${index}]`)
      // Only a configured test may produce structured acceptance observations. Refusing a build here is
      // better than silently collecting lines nobody would ever assess.
      if (kind === 'build' && options.observations) {
        fail(`workspaces.build[${index}].observations 只能写在 tests 命令上：`
          + '机器验收只接受插件真正执行的测试命令，build 命令不采集观察值')
      }
      if (options.paths === null) {
        kept.push(entry)
        continue
      }
      if (full === true) {
        pathFiltersIgnored = true
        kept.push(entry)
        continue
      }
      if (changes === null) {
        unreadableChanges = true
        kept.push(entry)
        continue
      }
      if (!changes.some((path) => options.paths.some((filter) => pathMatches(path, filter)))) {
        skipped.push({
          kind,
          name: String(entry.name ?? ''),
          source: 'paths',
          paths: options.paths,
          reason: `改动没有落在 ${options.paths.join('、')}，这条${stageLabel(kind)}没有跑`
        })
        continue
      }
      kept.push(entry)
    }
    return kept
  }

  const build = selectKind('build', workspace.build)
  const tests = selectKind('test', workspace.tests)
  if (pathFiltersIgnored) {
    notes.push('这次按全量验收，带 paths 的命令也照跑。')
  }
  if (unreadableChanges) {
    notes.push('这次读不到改动范围，带 paths 的命令按保守做法照跑。')
  }
  const byPaths = skipped.filter((item) => item.source === 'paths')
  if (byPaths.length > 0) {
    const names = byPaths.map((item) => item.name === '' ? stageLabel(item.kind) : `「${item.name}」`)
    notes.push(`这次不跑 ${byPaths.length} 条命令：改动不在它们的 paths 里（${names.join('、')}）。`)
  }
  return {
    workspace: { ...workspace, build, tests },
    skippedStages,
    skipped,
    changedPaths: changes,
    notes
  }
}

/** The digest of the environment a command inherits. Equal digests are what makes a reuse provable. */
function environmentDigest(env) {
  const lines = Object.keys(env ?? {}).sort().map((key) => `${key}=${String(env[key] ?? '')}`)
  return sha256(lines.join('\n'))
}

/**
 * The digest of one command's `inputs`: the named files' real paths and bytes.
 *
 * A missing file is part of the digest, so it can never equal a digest where the file existed. Anything
 * else that keeps the bytes from being read - a permission error, a directory, a broken link - is *not*
 * a missing file: it says the inputs cannot be compared, and a result may then not be reused. The caller
 * runs the command instead of trusting a proof it cannot build.
 * @param entry - the command entry
 * @param cwd - the absolute directory the command runs in
 * @returns `{ digest, reliable }`; `reliable:false` means the inputs could not be compared
 */
async function inputsDigestOf(entry, cwd) {
  const options = commandOptions(entry, 'workspace')
  if (options.inputs === null) return { digest: '', reliable: true }
  const parts = []
  for (const input of options.inputs) {
    const full = resolve(cwd, input)
    let info = null
    try {
      info = await stat(full)
    } catch (error) {
      // Only a file that really is not there may be folded into the digest; every other stat error means
      // the file may exist but cannot be judged, and equal "cannot judge" is not a proof of equal inputs.
      if (error?.code !== 'ENOENT') return { digest: '', reliable: false }
      info = null
    }
    if (info === null) {
      parts.push(`${toSlash(full)}\u0000missing`)
      continue
    }
    if (!info.isFile()) return { digest: '', reliable: false }
    let bytes
    try {
      bytes = await readFile(full)
    } catch {
      return { digest: '', reliable: false }
    }
    parts.push(`${toSlash(full)}\u0000${sha256(bytes)}`)
  }
  return { digest: sha256(parts.join('\n')), reliable: true }
}

/**
 * The proof a reused result has to carry: the same command, environment, extra inputs and the same checked
 * snapshot. The snapshot is proven by the baseline plus the patch digest: with the baseline fixed, the patch
 * is the only thing a check may change, so equal patch bytes mean an equal tree. The commit hash cannot serve
 * here - it carries the check number and the parent, so it changes on every check even when nothing changed.
 * @param options - `{ kind, entry, workspace, slice, patchSha256, env }`
 * @returns the reuse key, or null when the proof cannot be built (then the command is run)
 */
async function reuseKeyOf({ kind, entry, workspace, slice, patchSha256, env }) {
  const base = slice?.snapshots?.base
  if (typeof base !== 'string' || base === '') return null
  if (typeof patchSha256 !== 'string' || patchSha256 === '') return null
  const cwd = commandCwd(workspace.root, entry?.cwd)
  const inputs = await inputsDigestOf(entry, cwd)
  // The inputs cannot be compared: there is no proof the old result belongs to these bytes, so nothing is
  // reused and the command runs for real.
  if (inputs.reliable !== true) return null
  return sha256(JSON.stringify({
    v: 1,
    kind,
    name: String(entry?.name ?? ''),
    command: String(entry?.command ?? ''),
    cwd: toSlash(resolve(cwd)),
    timeoutMinutes: Number.isInteger(entry?.timeoutMinutes) ? entry.timeoutMinutes : DEFAULT_TIMEOUT_MINUTES,
    environment: environmentDigest(env),
    inputs: inputs.digest,
    base,
    patchSha256
  }))
}

/** One record for a command the planner already left out, in the same shape every evidence reader knows. */
function skipRecordOf({ kind, name, source, reason, n, snapshot, patchSha256, at }) {
  const label = source === 'build-failed'
    ? `编译没有通过，「${name}」这条${stageLabel(kind)}没有跑`
    : reason
  return {
    kind,
    name: String(name ?? ''),
    by: 'plugin',
    skipped: true,
    passed: null,
    skipSource: source,
    skipReason: label,
    command: null,
    cwd: null,
    exitCode: null,
    timedOut: false,
    cancelled: false,
    startedAt: at,
    durationMs: null,
    logPath: null,
    summary: label,
    files: [],
    caption: null,
    userQuote: null,
    check: n,
    snapshot,
    patchSha256,
    stale: false
  }
}

/**
 * One record for a command the planner already left out, in the same shape every evidence reader knows.
 * @param item - one entry of `selectWorkspace`'s `skipped` list
 * @param options - `{ n, snapshot, patchSha256, at }` of the current check
 * @returns the verification record, or null when the item does not name a build / test command
 */
function skipRecordFromItem(item, { n, snapshot, patchSha256, at }) {
  if (!isPlainObject(item)) return null
  const kind = STAGE_NAMES.includes(item.kind) ? item.kind : null
  if (kind === null) return null
  const source = SKIP_SOURCES.includes(item.source) ? item.source : 'stage'
  const reason = typeof item.reason === 'string' && item.reason.trim() !== ''
    ? item.reason.trim()
    : `这条${stageLabel(kind)}没有跑`
  return skipRecordOf({ kind, name: item.name, source, reason, n, snapshot, patchSha256, at })
}

/**
 * The evidence records of the commands the planner left out, for a check that runs no command at all.
 *
 * A check whose every command is skipped by a stage decision or by its `paths` never reaches the runner;
 * without these records the skip would be invisible to the report, to the evidence rules and to the next
 * reader. The caller passes them to `finishCheck` as `verifications`, so the module and the check record
 * carry the same "not run" evidence a runner-backed check carries.
 * @param options - `{ skipped, n, snapshot, patchSha256, at }`
 * @returns the `skipped` verification records, in the order of the planner's list
 */
export function skipRecordsOf({ skipped = [], n, snapshot, patchSha256, at = new Date().toISOString() } = {}) {
  const records = []
  for (const item of Array.isArray(skipped) ? skipped : []) {
    const record = skipRecordFromItem(item, { n, snapshot, patchSha256, at })
    if (record !== null) records.push(record)
  }
  return records
}

/**
 * The observation plan of one selected command, or null when it asks for none.
 *
 * The flag is read from the configured entry, which `commandOptions` already validated. The settings are
 * frozen into the evidence record so a later check can prove that neither the command nor the extra
 * deterministic inputs it depends on changed between the fix and its acceptance. Nothing here runs or
 * interprets observed data.
 * @param entry - one configured command entry
 * @param kind - `'build'` or `'test'`
 * @returns `{ timeoutMinutes, inputs }` or null
 * @throws when the flag is not a boolean, or a command of another stage asks for observations
 */
function observationPlanOf(entry, kind) {
  const value = entry?.observations
  if (value === undefined || value === null || value === false) return null
  if (typeof value !== 'boolean') {
    fail('workspaces 里有一条命令的 observations 不是布尔值；先把它改成 true 或删掉这个字段')
  }
  if (kind !== 'test') {
    fail('build 命令不能配置 observations：机器验收只接受插件真正执行的测试命令，build 命令不采集观察值')
  }
  return {
    timeoutMinutes: Number.isInteger(entry?.timeoutMinutes) ? entry.timeoutMinutes : DEFAULT_TIMEOUT_MINUTES,
    inputs: Array.isArray(entry?.inputs) ? entry.inputs.map((item) => String(item)) : null
  }
}

/**
 * Run the selected build commands, then the tests when every build passed, keeping one evidence record per
 * command. This replaces the old runner without changing its promises: a manual stop still ends the run as
 * `cancelled` (even when it arrives before the first command or after the last one), a build failure still
 * stops the tests from starting, and a record may only claim a pass the caller did not cancel.
 *
 * Three cost controls are applied here, all of them conservative:
 * - a command that asks for reuse is served from an earlier passing record only when its reuse key matches
 *   exactly (command, environment, inputs, baseline and patch digest);
 * - commands the planner left out are written as `skipped` records instead of disappearing;
 * - only consecutive commands of the same stage that all asked for `parallel` run side by side. A build and a
 *   test are never started together, and a command without `parallel` is always alone.
 * @param options - `{ workspace, sliceDir, n, runId, snapshot, patchSha256, signal, progress, slice, skipped,
 *   recordCommandInputs, aroundCommand }`; `recordCommandInputs` also writes the digest of each command's
 *   declared inputs at the moment that command ran, so a caller can prove which bytes the result was
 *   produced on; `aroundCommand` is awaited right before and right after every command that is really
 *   started, as `{ phase: 'before' | 'after', kind, entry, index }`, and may throw to stop the run before
 *   the next command starts. A command that is not started (a stop that already arrived) is never asked
 *   about, and neither is a reused or skipped record: those keep the semantics they had.
 * @returns `{ verifications, failures, cancelled, skippedStages }`
 */
export async function runVerifications({
  workspace, sliceDir, n, runId, snapshot, patchSha256, signal, progress, slice = null, skipped = [], clock = null,
  recordCommandInputs = false, aroundCommand = null
} = {}) {
  const verifications = []
  const failures = []
  const skippedStages = []
  const metricsExecutions = []
  const logArtifacts = []
  const at = typeof clock?.nowMs === 'function'
    ? new Date(clock.nowMs()).toISOString()
    : new Date().toISOString()
  let cancelled = false
  let env = null
  const environmentNow = () => {
    if (env === null) env = { ...process.env }
    return env
  }

  for (const item of Array.isArray(skipped) ? skipped : []) {
    const record = skipRecordFromItem(item, { n, snapshot, patchSha256, at })
    if (record === null) continue
    if (record.skipSource === 'stage' && !skippedStages.includes(record.kind)) skippedStages.push(record.kind)
    verifications.push(record)
  }

  const entries = []
  for (const kind of STAGE_NAMES) {
    const list = kind === 'build' ? workspace?.build : workspace?.tests
    for (const entry of Array.isArray(list) ? list : []) {
      if (entry?.external === true) continue
      entries.push({ kind, entry })
    }
  }
  const earlier = Array.isArray(slice?.verifications) ? slice.verifications : []
  let buildFailed = false

  /**
   * The log path of one command. The position is always part of the name: sanitizing turns spaces, slashes
   * and colons into the same dash, and a case-insensitive file system folds case, so two commands like
   * `node / test` and `node : test` (or `Node` and `node`) would otherwise write one shared log and each
   * record would point at the other's output.
   * @param entry - the command entry
   * @param index - position in the run
   * @returns the log path of that command for this run
   */
  const logPathOf = (entry, index) => join(
    sliceDir, 'verify', `${safeLogName(entry?.name, index)}-i${index + 1}-c${n}-${runId}.log`
  )

  const recordFor = async ({ kind, entry, index, reuseKey, controller }) => {
    const logPath = logPathOf(entry, index)
    // Asking for observations also decides that the command is really run with the bounded collector;
    // the captured lines are wrapped into the evidence record below and never interpreted here.
    const observation = observationPlanOf(entry, kind)
    const cwd = commandCwd(workspace.root, entry?.cwd)
    // The declared inputs are read right before the command starts: a passing result only proves the bytes
    // this very command was run against, which comparing the two edges of the whole run cannot show.
    const inputsAtStart = recordCommandInputs === true ? await inputsDigestOf(entry, cwd) : null
    const timeoutMinutes = observation === null
      ? (Number.isInteger(entry?.timeoutMinutes) ? entry.timeoutMinutes : DEFAULT_TIMEOUT_MINUTES)
      : observation.timeoutMinutes
    // The caller's own proof is taken on both sides of the command that really runs, so a fact that
    // moved while a command was running can never be restored by a later command and compared equal at
    // the end of the run. A run that was already stopped does not ask: no process is started for it.
    if (typeof aroundCommand === 'function' && controller.signal.aborted !== true) {
      await aroundCommand({ phase: 'before', kind, entry, index })
    }
    const record = await runCommand({
      name: String(entry?.name ?? `command-${index + 1}`),
      command: String(entry?.command ?? ''),
      cwd,
      timeoutMinutes,
      logPath,
      signal: controller.signal,
      clock,
      collectObservations: observation !== null
    })
    if (typeof aroundCommand === 'function' && record.processSpawned === true) {
      await aroundCommand({ phase: 'after', kind, entry, index })
    }
    // A stop that landed while this command was finishing still stops the whole run; the command record
    // is not allowed to keep claiming a pass that the caller cancelled.
    if (record.cancelled !== true && controller.signal.aborted === true) {
      record.cancelled = true
      record.passed = false
    }
    const passed = record.cancelled !== true && record.timedOut !== true && record.exitCode === 0
    const {
      processSpawned,
      processStartedAt,
      processEndedAt,
      processDurationMs,
      logBytes,
      observations: collectedObservations,
      ...wireRecord
    } = record
    const verified = {
      ...wireRecord, kind, by: 'plugin', check: n, snapshot, patchSha256, stale: false, passed,
      ...(reuseKey === null || reuseKey === undefined ? {} : { reuseKey }),
      ...(inputsAtStart === null ? {} : {
        inputDigest: inputsAtStart.digest, inputDigestReliable: inputsAtStart.reliable === true
      })
    }
    if (observation !== null) {
      // The extra validation inputs are part of the evidence: their bytes are digested at the end of the
      // real run, so a later check can prove they did not change. A digest that cannot be built (a
      // directory, an unreadable file) is a problem, not an empty digest - the case can then only go to
      // a targeted review. The inherited environment is bound the same way, because the same command can
      // print different values under a different environment; only the digest is stored, never the text.
      const inputs = await inputsDigestOf(entry, cwd)
      const problems = Array.isArray(collectedObservations?.problems) ? [...collectedObservations.problems] : ['not-collected']
      if (inputs.reliable !== true) problems.push('inputs-unverified')
      verified.observations = {
        provider: 'test',
        lines: Array.isArray(collectedObservations?.lines) ? collectedObservations.lines : [],
        problems,
        settings: {
          timeoutMinutes,
          inputs: observation.inputs === null ? null : [...observation.inputs],
          inputsDigest: inputs.digest,
          // The real run environment can change what the same command prints. It is bound by the same
          // digest the reuse proof uses, so a later check can compare it without storing any env text.
          environmentDigest: environmentDigest(environmentNow())
        }
      }
    }
    return {
      verified,
      execution: processSpawned === true && processStartedAt !== null && processEndedAt !== null
        ? {
          spawned: true,
          stage: 'check',
          role: 'lead',
          source: 'command',
          verifKind: kind,
          cmdIndex: index,
          check: n,
          attemptKey: String(runId ?? 'fg'),
          startedAt: processStartedAt,
          endedAt: processEndedAt,
          durationMs: processDurationMs,
          passed,
          timedOut: record.timedOut === true,
          cancelled: record.cancelled === true
        }
        : null,
      logArtifact: processSpawned === true && Number.isSafeInteger(logBytes)
        ? {
          category: 'checks',
          relPath: `verify/${safeLogName(entry?.name, index)}-i${index + 1}-c${n}-${runId}.log`,
          bytes: logBytes
        }
        : null
    }
  }

  const reusable = async ({ kind, entry }) => {
    if (entry?.reuse !== true) return null
    const reuseKey = await reuseKeyOf({
      kind, entry, workspace, slice, patchSha256, env: environmentNow()
    })
    if (reuseKey === null) return null
    // A reused result is evidence for the bytes it was produced on, exactly like a fresh one: the digest is
    // taken again here, at the moment the old record is taken over.
    const inputsAtReuse = recordCommandInputs === true
      ? await inputsDigestOf(entry, commandCwd(workspace.root, entry?.cwd))
      : null
    const source = earlier.find((record) => (
      isPlainObject(record)
      && record.reuseKey === reuseKey
      && record.passed === true
      && record.stale !== true
      && record.skipped !== true
      && record.by === 'plugin'
    ))
    return { reuseKey, source: source ?? null, inputs: inputsAtReuse }
  }

  const finishRun = (verified) => {
    verifications.push(verified)
    if (verified.cancelled === true) {
      cancelled = true
      failures.push(`检查被手动停止：${verified.name}`)
      return
    }
    if (verified.passed === true) return
    if (verified.kind === 'build') buildFailed = true
    const why = verified.timedOut === true ? '超时' : `退出码 ${String(verified.exitCode)}`
    failures.push(`${verified.kind === 'build' ? '编译' : '测试'}「${verified.name}」没通过（${why}），日志：${verified.logPath}`)
  }

  let index = 0
  while (index < entries.length) {
    if (signal?.aborted === true) {
      cancelled = true
      failures.push('检查被手动停止')
      break
    }
    const first = entries[index]
    if (first.kind === 'test' && buildFailed) {
      verifications.push(skipRecordOf({
        kind: 'test',
        name: first.entry?.name,
        source: 'build-failed',
        reason: '',
        n,
        snapshot,
        patchSha256,
        at
      }))
      index += 1
      continue
    }
    // A batch only grows while the commands are of the same stage and each of them said it is independent.
    const batch = [first]
    if (first.entry?.parallel === true) {
      while (index + batch.length < entries.length) {
        const next = entries[index + batch.length]
        if (next.kind !== first.kind || next.entry?.parallel !== true) break
        batch.push(next)
      }
    }
    // The batch shares one controller: an outer stop reaches every command, and one command failing
    // stops its siblings instead of leaving their processes behind a rejected check.
    const controller = new AbortController()
    const forwardAbort = () => controller.abort()
    if (signal?.aborted === true) controller.abort()
    else signal?.addEventListener?.('abort', forwardAbort, { once: true })
    let firstError = null
    const tasks = batch.map(async ({ kind, entry }, offset) => {
      const position = index + offset
      try {
        if (typeof progress === 'function') {
          progress(`第 ${position + 1}/${entries.length} 条：${String(entry?.name ?? '')}`)
        }
        const reuse = await reusable({ kind, entry })
        if (reuse !== null && reuse.source !== null) {
          return {
            reused: {
              ...reuse.source,
              kind,
              check: n,
              snapshot,
              patchSha256,
              stale: false,
              cancelled: false,
              reused: true,
              reusedFrom: {
                check: reuse.source.check,
                startedAt: reuse.source.startedAt,
                logPath: reuse.source.logPath
              },
              reuseKey: reuse.reuseKey,
              ...(reuse.inputs === null ? {} : {
                inputDigest: reuse.inputs.digest, inputDigestReliable: reuse.inputs.reliable === true
              })
            }
          }
        }
        const runOut = await recordFor({
          kind, entry, index: position, reuseKey: reuse === null ? null : reuse.reuseKey, controller
        })
        return { record: runOut.verified, execution: runOut.execution, logArtifact: runOut.logArtifact }
      } catch (error) {
        firstError = firstError ?? error
        controller.abort()
        throw error
      }
    })
    // Wait for every sibling before leaving: an aborted command still has to kill its process tree and
    // close its log, and returning early would let that work outlive this call.
    const settled = await Promise.allSettled(tasks)
    signal?.removeEventListener?.('abort', forwardAbort)
    if (firstError !== null) throw firstError
    const started = settled.map((item) => item.value)
    for (const item of started) {
      if (item.reused !== undefined) {
        verifications.push(item.reused)
        continue
      }
      if (item.execution !== null && item.execution !== undefined) metricsExecutions.push(item.execution)
      if (item.logArtifact !== null && item.logArtifact !== undefined) logArtifacts.push(item.logArtifact)
      finishRun(item.record)
    }
    if (cancelled) break
    index += batch.length
  }
  // The stop may arrive after the last command: without this the run would be written back as a pass.
  if (cancelled !== true && signal?.aborted === true) {
    cancelled = true
    failures.push('检查被手动停止')
  }
  return { verifications, failures, cancelled, skippedStages, metricsExecutions, logArtifacts }
}

/**
 * Whether an external command still needs its evidence registered for the latest check.
 *
 * A skipped check, a check without a baseline, a skipped stage and a command the change never touched are
 * all decisions the user already made; demanding evidence for them would turn that decision into a block.
 * A skipped or unbased check is a material-only check: the review and the report say in words that it has no
 * verdict (review-actions reads the same markers and skips the evidence demand for these two shapes), and no
 * record of it may ever read as "passed". Everything else keeps the old rule: an external item needs a
 * passing evidence record of the latest check, and a skipped record never counts as one.
 * @param check - the latest `slice.checks` entry
 * @param verifications - the Slice's verification records
 * @param kind - `'build'` or `'test'`
 * @param name - the external item's name
 * @returns true when the evidence is still required
 */
export function externalEvidenceRequired(check, verifications, kind, name) {
  // Without a usable latest check there is nothing a marker could be attached to: keep the old rule.
  if (!isPlainObject(check)) return true
  // A skipped or baseline-free check ran no command and produced real material only: there is no verdict
  // for external evidence to complete, and none may be manufactured from its absence.
  if (check.skipped === true || check.unbased === true) return false
  const stages = Array.isArray(check.skippedStages) ? check.skippedStages : []
  if (stages.includes(kind)) return false
  const n = Number.isInteger(check.n) ? check.n : null
  if (n === null) return true
  for (const record of Array.isArray(verifications) ? verifications : []) {
    if (!isPlainObject(record) || record.skipped !== true) continue
    if (record.kind !== kind) continue
    if (record.check !== n) continue
    const recordName = String(record.name ?? '')
    if (recordName === '' || recordName === String(name ?? '')) return false
  }
  return true
}

/**
 * The digest of one configured command's declared inputs, as the bytes stand now.
 *
 * A recorded result has to be compared with the input that command would read for the candidate on the
 * table; comparing the two edges of the whole run only proves the run started and ended on the same bytes,
 * not that the command which produced the evidence read them. A command the workspace no longer configures
 * under that stage and name gets null: there is nothing to compare it with.
 * @param workspace - workspace record of the module (`build` and `tests` are the commands)
 * @param options - `{ kind, name }` of the configured command
 * @returns {Promise<{ digest: string, reliable: boolean } | null>}
 */
export async function commandInputDigestOf(workspace, { kind, name } = {}) {
  const list = kind === 'build' ? workspace?.build : workspace?.tests
  const wanted = String(name ?? '')
  const entry = (Array.isArray(list) ? list : []).find((item) => String(item?.name ?? '') === wanted)
  if (entry === undefined) return null
  return inputsDigestOf(entry, commandCwd(workspace?.root, entry?.cwd))
}

/**
 * Digest of the verification inputs of one workspace: the configured commands and the bytes of the files
 * they declare as inputs.
 *
 * This is the same proof a reused result carries (see `reuseKeyOf`), only without the patch: a candidate
 * is frozen with this digest next to its snapshot, so a later gate can tell whether the commands or their
 * inputs changed after the check. A command whose inputs cannot be read makes the digest unreliable, and
 * the caller must then treat the candidate as stale instead of comparing two answers it cannot trust.
 * @param workspace - workspace record of the module (`build` and `tests` are the commands)
 * @returns {Promise<{ digest: string, reliable: boolean }>}
 */
export async function verificationInputDigestOf(workspace) {
  const parts = []
  let reliable = true
  for (const kind of ['build', 'test']) {
    const entries = Array.isArray(workspace?.[kind === 'build' ? 'build' : 'tests'])
      ? workspace[kind === 'build' ? 'build' : 'tests']
      : []
    for (const entry of entries) {
      const options = commandOptions(entry, 'workspace')
      const cwd = commandCwd(workspace?.root, entry?.cwd)
      const inputs = await inputsDigestOf(entry, cwd)
      if (inputs.reliable !== true) reliable = false
      parts.push({
        kind,
        name: String(entry?.name ?? ''),
        command: String(entry?.command ?? ''),
        cwd: toSlash(resolve(cwd)),
        timeoutMinutes: Number.isInteger(entry?.timeoutMinutes) ? entry.timeoutMinutes : null,
        external: entry?.external === true,
        paths: Array.isArray(options.paths) ? [...options.paths] : null,
        inputs: inputs.digest
      })
    }
  }
  parts.sort((left, right) => (`${left.kind}\u0000${left.name}`).localeCompare(`${right.kind}\u0000${right.name}`))
  return { digest: sha256(JSON.stringify(parts)), reliable }
}

/**
 * Digest of the environment description a candidate was frozen in. The caller passes named facts (platform,
 * runtime version, workspace root) and never the raw environment, so the digest can be compared without
 * storing anything that belongs to the machine.
 * @param fields - plain object of named environment facts
 * @returns the digest
 */
export function environmentDigestOf(fields) {
  return environmentDigest(fields)
}
