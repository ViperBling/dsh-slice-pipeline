/**
 * Keep a project-local module directory out of its product repository by writing one ignore rule into
 * the exclude file of the repository itself.
 *
 * The rule deliberately does not go into `.gitignore`: that file belongs to the product, shows up in the
 * user's diff and is meant to be committed and shared, while "this folder is a slice module" is a local
 * arrangement of one clone. Where the exclude file is, is asked of git (`--git-common-dir`), so a linked
 * work tree writes the file git really reads for it instead of a copy below `.git/worktrees/<name>`, and
 * a repository whose git directory sits somewhere else works without a second rule.
 *
 * Nothing here is a guess: the directory is asked of git itself, an existing rule is recognised instead
 * of being written twice, and every failure comes back as one sentence a person can act on instead of an
 * exception halfway through a write.
 */

import { readFile } from 'node:fs/promises'
import { join, resolve } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { toSlash, writeTextAtomic } from './fs-utils.js'
import { runGit } from './git.js'
import { PRODUCT_ROOT_NAME } from './module-layout.js'
import { MODULE_NAME, WINDOWS_RESERVED_NAME } from './ids.js'

/** Where the exclude file of one repository lives, below its common git directory. */
const EXCLUDE_FILE = 'info/exclude'

/** The message of a failure that reached this module as an exception. */
function detailOf(error) {
  const text = String(error?.message ?? error ?? '').trim()
  return text === '' ? '没有给出原因' : text
}

/**
 * Ask git one read-only question and report a failure as a sentence instead of an exception.
 *
 * The answer of a git command is read the same way whether the runner threw or came back with a
 * non-zero exit code, because a caller-supplied runner may do either.
 * @param probe - the git runner (`runGit` and anything shaped like it)
 * @param args - git arguments
 * @param cwd - directory the question is asked in
 * @returns `{Promise<{ text: string, problem: string|null }>}`; on failure `text` is '' and `problem`
 *   says what went wrong
 */
async function ask(probe, args, cwd) {
  let outcome
  try {
    outcome = await probe(args, { cwd })
  } catch (error) {
    return { text: '', problem: detailOf(error) }
  }
  const code = Number.isInteger(outcome?.code) ? outcome.code : 0
  if (code !== 0) {
    const reported = String(outcome?.stderr ?? '').trim()
    return {
      text: '',
      problem: `git ${args.join(' ')} 失败（退出码 ${code}）${reported === '' ? '' : `：${reported}`}`
    }
  }
  return { text: toSlash(String(outcome?.stdout ?? '')).trim(), problem: null }
}

/**
 * Comparison key of one ignore line, or of the rule this module writes.
 *
 * Only the differences git itself ignores are removed, so a rule that only *looks* like the one this
 * module writes is not mistaken for it: the anchoring slash is dropped (a pattern with a separator in
 * the middle is rooted at the repository anyway) and the trailing slash is dropped (a directory pattern
 * matches the directory in either spelling), together with trailing blanks, which git ignores unless they
 * are quoted. A leading blank is kept, because git keeps it: the line would be a literal name and would
 * ignore nothing. Case is folded on Windows only, where one rule covers either spelling of a name.
 * @param line - one line of an ignore file, or the rule this module writes
 * @returns the comparison key
 */
function ruleKey(line) {
  const text = String(line ?? '').replace(/\s+$/, '').replace(/^\/+/, '').replace(/\/+$/, '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/**
 * Whether an exclude file already holds a rule that keeps the module directory out as a whole.
 * @param content - current content of the exclude file
 * @param target - the rule in its written form, `/<module folder>/<module name>/`
 * @returns true when an equivalent rule is already there
 */
function hasEquivalentRule(content, target) {
  const wanted = ruleKey(target)
  if (wanted === '') return false
  return String(content ?? '').split('\n').some((line) => ruleKey(line) === wanted)
}

/**
 * Make sure the product repository ignores one project-local module directory as a directory.
 *
 * The rule this writes is `/<module folder>/<module name>/`: anchored at the repository top level and
 * ending in a slash, so it covers the directory itself and everything below it, and so a rule for some
 * file inside the directory (or a rule for `*.log`) is not mistaken for it. An equivalent rule that is
 * already there is left alone, so calling this again is free and never rewrites the file. A missing
 * `info` directory or a missing exclude file is created; the repository's `.gitignore` is never touched.
 *
 * Every git question goes through `probe`, whose default `runGit` already builds the child environment
 * with `gitEnv()`, so a `GIT_DIR` exported by the caller's shell cannot redirect the answer.
 *
 * A failure never throws and never leaves a half-written file: the caller gets a Chinese sentence in
 * `problem` that says what to do next.
 * @param options - `{ workspaceRoot, moduleName, probe }`; `workspaceRoot` is any directory of the
 *   product repository, absolute, `moduleName` is the last segment of the module directory
 * @returns `{Promise<{ changed: boolean, path: string, problem: string|null }>}`; `changed` says whether
 *   this call added the rule, `path` is the exclude file ('' when it could not be located), and
 *   `problem` is null on success
 */
export async function ensureProjectModuleExcluded({ workspaceRoot, moduleName, probe = runGit } = {}) {
  // A refusal always has the same shape as a success, so a caller can print `problem` and stop without
  // wondering whether something was written: on a refusal nothing is written at all.
  const refuse = (problem, path = '') => ({ changed: false, path, problem })
  const root = toSlash(String(workspaceRoot ?? '')).trim()
  const name = String(moduleName ?? '').trim()
  if (root === '') {
    return refuse('没有给出模块所在的产品仓库目录，不知道该往哪个仓库写忽略规则；'
      + '请传 workspaceRoot（仓库里的任意一个目录）')
  }
  if (!isAbsolutePath(root)) {
    return refuse(`产品仓库目录要写成绝对路径：${root}`)
  }
  if (!MODULE_NAME.test(name)) {
    return refuse(`模块名「${name}」不能直接写进忽略规则：只要模块目录的最后一级名字，`
      + '以字母或数字开头和结尾，只含字母、数字、点、下划线和短横线')
  }
  if (WINDOWS_RESERVED_NAME.test(name)) {
    return refuse(`模块名「${name}」是 Windows 的保留设备名，这样的目录本身建不出来，也没有可写的忽略规则`)
  }
  if (typeof probe !== 'function') {
    return refuse('没有可用的 git 调用，读不出产品仓库的排除文件该放在哪里')
  }
  const top = await ask(probe, ['rev-parse', '--show-toplevel'], root)
  if (top.problem !== null) {
    return refuse(`${root} 不是一个可用的 git 工作区（${top.problem}）；`
      + '请先在这个目录里执行 git init，或者把模块的工作区根目录改成真正的仓库目录，再重新运行')
  }
  if (top.text === '') {
    return refuse(`${root} 不在任何 git 工作区里（git 没有给出仓库顶层目录）；`
      + '请先在这个目录里执行 git init，或者把模块的工作区根目录改成真正的仓库目录，再重新运行')
  }
  // Asked from the top level on purpose: git may answer with a path relative to the directory it runs
  // in, and the one place that answer can safely be resolved against is the top level it just named.
  const common = await ask(probe, ['rev-parse', '--git-common-dir'], top.text)
  if (common.problem !== null) {
    return refuse(`读不出 ${top.text} 的 git 公共目录（${common.problem}），`
      + '不知道排除文件该写到哪个位置；这次没有写任何东西')
  }
  if (common.text === '') {
    return refuse(`git 没有给出 ${top.text} 的公共目录，不知道排除文件该写到哪个位置；这次没有写任何东西`)
  }
  const excludePath = toSlash(join(
    isAbsolutePath(common.text) ? common.text : resolve(top.text, common.text), EXCLUDE_FILE
  ))
  let content = ''
  try {
    content = await readFile(excludePath, 'utf8')
  } catch (error) {
    if (error?.code !== 'ENOENT') {
      return refuse(`读不出 ${excludePath}（${detailOf(error)}）；为了不覆盖它，这次没有写，`
        + '请确认这个位置是可以写入的普通文件，再重新运行', excludePath)
    }
  }
  const rule = `/${PRODUCT_ROOT_NAME}/${name}/`
  if (hasEquivalentRule(content, rule)) {
    return { changed: false, path: excludePath, problem: null }
  }
  // A file that does not end in a newline would otherwise join its last line to the new rule.
  const head = content === '' || content.endsWith('\n') ? content : `${content}\n`
  try {
    await writeTextAtomic(excludePath, `${head}${rule}\n`)
  } catch (error) {
    return refuse(`写不进 ${excludePath}（${detailOf(error)}）；这次没有写，`
      + '请确认这个文件不是只读、它所在的目录可以写入，再重新运行', excludePath)
  }
  return { changed: true, path: excludePath, problem: null }
}
