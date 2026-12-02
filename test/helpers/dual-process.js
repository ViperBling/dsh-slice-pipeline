/**
 * Helpers for the tests that run two real Node processes against one module directory. The fixtures
 * live in `test/fixtures/`; everything here works on plain files, so a test only has to arrange the
 * module and then start the processes.
 */

import { execFile } from 'node:child_process'
import { readdir, rm, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'

/** Writer fixture of the store test: one `updateModule` call. */
export const UPDATE_FIXTURE = fileURLToPath(new URL('../fixtures/dual-process-update.mjs', import.meta.url))
/** Action fixture: one `slice_module` action in its own process. */
export const ACTION_FIXTURE = fileURLToPath(new URL('../fixtures/dual-process-slice-action.mjs', import.meta.url))
/** First-write fixture: one `createModule` call in its own process. */
export const INIT_FIXTURE = fileURLToPath(new URL('../fixtures/dual-process-init.mjs', import.meta.url))
/** Snapshot fixture: one snapshot store write or one directory lock in its own process. */
export const SNAPSHOT_FIXTURE = fileURLToPath(new URL('../fixtures/dual-process-snapshot.mjs', import.meta.url))

/**
 * Run one fixture in a child process and parse the JSON line it prints.
 * @param fixture - absolute path of the fixture script
 * @param args - arguments handed to the script
 * @param options - `{ env, timeoutMs }`
 * @returns `{ value, stdout, stderr }`; `value` is the parsed JSON line or null
 */
export function runFixture(fixture, args, { env = {}, timeoutMs = 120_000 } = {}) {
  return new Promise((resolve) => {
    execFile(process.execPath, [fixture, ...args], {
      env: { ...process.env, ...env },
      timeout: timeoutMs,
      windowsHide: true,
      maxBuffer: 8 * 1024 * 1024
    }, (error, stdout, stderr) => {
      const text = String(stdout ?? '')
      const line = text.split('\n').map((item) => item.trim()).filter((item) => item !== '').pop()
      let value = null
      try {
        value = line === undefined ? null : JSON.parse(line)
      } catch {
        value = null
      }
      resolve({ value, stdout: text, stderr: String(stderr ?? ''), failed: error !== null })
    })
  })
}

/**
 * Take the module write lock the way another session would: a lock directory with a live owner on
 * this machine, so the writers of the fixture wait for it instead of taking it over.
 * @param moduleDir - absolute module directory
 * @param options - `{ token }`
 * @returns `{ lockPath, release }`; `release` removes the lock again
 */
export async function holdModuleLock(moduleDir, { token = 'parent-session', pid = process.pid } = {}) {
  const lockPath = join(moduleDir, '.module.lock')
  await writeFile(lockPath, `${JSON.stringify({
    token, pid, host: hostname(), time: new Date().toISOString()
  }, null, 2)}\n`, 'utf8')
  return {
    lockPath,
    release: async () => { await rm(lockPath, { recursive: true, force: true }) }
  }
}

/**
 * Line two processes up so they enter an action at the same moment without anything holding a lock
 * for them: each one announces itself next to a gate file, and the gate opens once both are ready.
 * @param dir - directory that holds the gate file
 * @param count - how many processes have to be ready (default 2)
 * @param options - `{ timeoutMs }`
 * @returns `{ gateFile, open }`; call `open` to let the processes start
 */
export async function twoProcessGate(dir, count = 2, { timeoutMs = 60_000 } = {}) {
  const gateFile = join(dir, `gate-${process.pid}-${Date.now()}.txt`)
  return {
    gateFile,
    open: async () => { await waitForFiles(dir, /^gate-.+\.ready-\d+$/, count, { timeoutMs }); await writeFile(gateFile, 'go\n', 'utf8') }
  }
}

/**
 * Wait until a directory holds at least `count` files whose name matches a pattern.
 * @param dir - directory to watch
 * @param pattern - regular expression for the file names
 * @param count - how many matches are needed
 * @param options - `{ timeoutMs }`
 * @returns the matching names
 */
export async function waitForFiles(dir, pattern, count = 1, { timeoutMs = 60_000 } = {}) {
  const deadline = Date.now() + timeoutMs
  for (;;) {
    let names = []
    try {
      names = (await readdir(dir)).filter((name) => pattern.test(name))
    } catch {
      names = []
    }
    if (names.length >= count) return names
    if (Date.now() > deadline) {
      throw new Error(`等了 ${timeoutMs} 毫秒，${dir} 里还是只有 ${names.length} 个匹配的文件：${names.join('、')}`)
    }
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
}