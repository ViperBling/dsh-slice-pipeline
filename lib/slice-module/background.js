/**
 * In-process registry for background checks plus the thin adapter around the DSH jobs service.
 *
 * The registry only lives in this process, so after a DSH restart it is empty while a Slice may
 * still be marked `checking` in `module.json`; that mismatch is how the flow detects a check that
 * never finished. The jobs service itself is injected by the caller.
 */

import { pathKey } from './fs-utils.js'

const RUNNING = new Map()

/**
 * Registry key of one Slice's check.
 * @param moduleDir - absolute module directory
 * @param sliceId - slice id
 * @returns the key
 */
export function runKey(moduleDir, sliceId) {
  return `${pathKey(moduleDir)}\n${String(sliceId ?? '')}`
}

/**
 * Register a running check.
 * @param key - value from `runKey`
 * @throws when the same Slice already has a check registered
 */
export function claimRun(key) {
  if (RUNNING.has(key)) throw new Error('这个 Slice 的检查已经在跑')
  RUNNING.set(key, true)
}

/**
 * Drop a registered check.
 * @param key - value from `runKey`
 */
export function releaseRun(key) {
  RUNNING.delete(key)
}

/**
 * Whether a check is registered as running.
 * @param key - value from `runKey`
 * @returns true when registered
 */
export function isRunning(key) {
  return RUNNING.has(key)
}

/**
 * Start one background check job.
 * @param options - `jobs` (DSH jobs service), `owner` (calling agent id), `label`, `work`
 *   (async function receiving `{ signal, progress }` and returning the job outcome)
 * @returns the job id reported by the jobs service
 */
export function startCheckJob({ jobs, owner, label, work }) {
  const controller = new AbortController()
  return jobs.start({
    kind: 'slice-check',
    label,
    owner,
    run: (handle) => ({
      cancel: (reason) => controller.abort(reason ?? '手动停止'),
      done: work({
        signal: controller.signal,
        progress: (line) => handle.updateProgress(line)
      }).catch((error) => ({
        status: 'failed',
        // The classification is the error's own; a lock that could not be cleaned up is appended so the
        // person reading the job sees it too, instead of only the reason the work failed.
        detail: String(error?.message ?? error)
          + (typeof error?.lockWarning === 'string' && error.lockWarning !== '' ? `；另外，${error.lockWarning}` : '')
      }))
    })
  })
}
