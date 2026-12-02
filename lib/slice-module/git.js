/**
 * Git process layer: every git call in the slice module goes through this file, so the child
 * environment and the reporting of failed commands stay in one place.
 */

import { execFile } from 'node:child_process'

/** Large enough for `diff` output of a whole repository, small enough to notice a runaway child. */
const MAX_BUFFER = 256 * 1024 * 1024

/**
 * Environment variables that redirect git to another repository or index. They are removed rather
 * than merely overridden: a caller reading this module inside a hook should never see the hook's
 * repository leak into a snapshot command.
 */
const REDIRECT_ENV_KEYS = [
  'GIT_DIR',
  'GIT_WORK_TREE',
  'GIT_INDEX_FILE',
  'GIT_OBJECT_DIRECTORY',
  'GIT_ALTERNATE_OBJECT_DIRECTORIES',
  'GIT_COMMON_DIR',
  'GIT_NAMESPACE',
  'GIT_PREFIX'
]

/**
 * Build the environment for a git child process: a copy of `process.env` with every redirection
 * variable removed, deterministic author identity, and the two switches that keep git from
 * caching anything (`GIT_OPTIONAL_LOCKS`) or globbing pathspecs (`GIT_LITERAL_PATHSPECS`).
 * @param extra - values merged last, so a caller can add `GIT_INDEX_FILE` for one command
 * @returns a fresh environment object
 */
export function gitEnv(extra = {}) {
  const env = { ...process.env }
  // Windows treats environment names case-insensitively, so every spelling has to go.
  const blocked = new Set(REDIRECT_ENV_KEYS)
  Object.keys(env).forEach((key) => {
    if (blocked.has(key.toUpperCase())) delete env[key]
  })
  env.GIT_LITERAL_PATHSPECS = '1'
  env.GIT_OPTIONAL_LOCKS = '0'
  env.GIT_AUTHOR_NAME = 'slice-module'
  env.GIT_AUTHOR_EMAIL = 'slice-module@localhost'
  env.GIT_COMMITTER_NAME = 'slice-module'
  env.GIT_COMMITTER_EMAIL = 'slice-module@localhost'
  return { ...env, ...extra }
}

/**
 * Run an executable and always resolve with its outcome. Rejects only when the executable itself
 * could not be started.
 * @param file - executable name or path
 * @param args - argument list, never passed through a shell
 * @param options - `execFile` options
 * @returns {Promise<{ code: number | null, stdout: string | Buffer, stderr: string | Buffer }>}
 */
function execFileAsync(file, args, options) {
  return new Promise((resolve, reject) => {
    execFile(file, args, options, (error, stdout, stderr) => {
      if (error && !Number.isInteger(error.code)) {
        // Spawn failure (ENOENT/EACCES) or a signal: no exit code to report.
        reject(error)
        return
      }
      resolve({ code: error ? error.code : 0, stdout, stderr })
    })
  })
}

/**
 * Run one git command.
 * @param args - git arguments, e.g. `['rev-parse', '--show-toplevel']`
 * @param options - `cwd`, extra `env`, output `encoding`, and the exit codes that count as success
 * @returns {Promise<{ code: number, stdout: string, stderr: string }>} the child outcome
 * @throws when git is missing, cannot start, or exits with a code outside `allowExitCodes`
 */
export async function runGit(args, { cwd, env = {}, encoding = 'utf8', allowExitCodes = [0] } = {}) {
  let outcome
  try {
    outcome = await execFileAsync('git', args, {
      cwd,
      env: gitEnv(env),
      encoding,
      maxBuffer: MAX_BUFFER,
      windowsHide: true
    })
  } catch (error) {
    if (error && (error.code === 'ENOENT' || error.code === 'EACCES')) {
      throw new Error('找不到 git 命令：请先安装 Git，并确认 git 在 PATH 里')
    }
    throw error
  }
  if (!allowExitCodes.includes(outcome.code)) {
    const detail = String(outcome.stderr ?? '').trim()
    throw new Error('git ' + args.join(' ') + ' 失败（退出码 ' + outcome.code + '）'
      + (detail === '' ? '' : '：' + detail))
  }
  return outcome
}
