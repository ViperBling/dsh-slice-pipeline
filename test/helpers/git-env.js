/**
 * Clean git environment for tests.
 *
 * The tests below this directory run real git commands. If the shell that started the test run has a
 * git redirection variable exported (`GIT_DIR`, `GIT_INDEX_FILE`, `GIT_WORK_TREE`, ...), a test command
 * is sent to the user's own repository or index instead of the temporary repository the test just made.
 * The production layer already knows which variables those are, so this helper reuses that list rather
 * than keeping a second copy that could drift away from it.
 */

import { gitEnv } from '../../lib/slice-module/git.js'

export { gitEnv }

/**
 * The variable names `gitEnv` strips, spelled the way the shell exported them. A name can reach this
 * list in more than one spelling because Windows ignores case in environment names.
 * @returns the names that must never reach a git child process
 */
function redirectKeys() {
  const clean = gitEnv()
  return Object.keys(process.env).filter((key) => !(key in clean))
}

/**
 * Run `fn` with every git redirection variable removed from `process.env`, and put the environment
 * back exactly as it was afterwards. Use this for a call that inherits `process.env` and cannot take
 * an environment of its own, such as a build or test command the module runs for evidence: the command
 * layer passes `process.env` on purpose, so this is the only place the outer shell's repository can be
 * kept out of a child process.
 * @param fn - function to run while the environment is clean
 * @returns whatever `fn` resolves to
 */
export async function withCleanGitEnv(fn) {
  const saved = redirectKeys().map((key) => [key, process.env[key]])
  for (const [key] of saved) delete process.env[key]
  try {
    return await fn()
  } finally {
    for (const [key, value] of saved) {
      if (value === undefined) delete process.env[key]
      else process.env[key] = value
    }
  }
}
