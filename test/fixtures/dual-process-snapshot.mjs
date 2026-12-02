/**
 * One process of the cross-process tests for the shared directory lock and the private snapshot
 * store. The parent arranges the directories and runs two of these at the same time.
 *
 * Usage:
 *   node dual-process-snapshot.mjs ensure  <gitDir> [gateFile]
 *   node dual-process-snapshot.mjs commit  <gitDir> <workTree> <sliceId> <pathsJson> [gateFile]
 *   node dual-process-snapshot.mjs current <gitDir> <workTree> <sliceId> <pathsJson> <baseCommit> [gateFile]
 *   node dual-process-snapshot.mjs hold    <directory> <milliseconds> <heldFile> [gateFile]
 *   node dual-process-snapshot.mjs paused  <directory> <milliseconds> <heldFile> [gateFile]
 *
 * `hold` takes the shared directory lock, touches `heldFile` and keeps the lock for the given time
 * while its event loop stays free, so the lease keeps being renewed. `paused` holds the lock and then
 * blocks its own event loop for the given time: the process is alive the whole time but cannot renew
 * anything, which is the case a waiter must never mistake for a crashed holder. Prints one JSON line.
 */

import { access, writeFile } from 'node:fs/promises'
import { ensureSnapshotRepo, currentTree, snapshotCommit } from '../../lib/slice-module/snapshot-git.js'
import { withDirectoryLock } from '../../lib/slice-module/store.js'

const [mode, ...rest] = process.argv.slice(2)

/** Announce this process and wait for the parent to open the gate. */
async function waitForGate(gateFile) {
  if (gateFile === undefined || gateFile === '') return
  await writeFile(`${gateFile}.ready-${process.pid}`, 'ready\n', 'utf8')
  const deadline = Date.now() + 60_000
  for (;;) {
    try {
      await access(gateFile)
      return
    } catch {
      if (Date.now() > deadline) throw new Error('没有等到起跑信号')
      await new Promise((resolve) => { setTimeout(resolve, 5) })
    }
  }
}

/** Parse the path list handed in on the command line. */
function pathsOf(text) {
  const value = JSON.parse(text === undefined ? '[]' : text)
  if (!Array.isArray(value)) throw new Error('pathsJson 必须是数组')
  return value.map((item) => String(item))
}

try {
  let value
  if (mode === 'ensure') {
    const [gitDir, gateFile] = rest
    await waitForGate(gateFile)
    value = { ok: true, dir: await ensureSnapshotRepo(gitDir) }
  } else if (mode === 'commit') {
    const [gitDir, workTree, sliceId, pathsJson, gateFile] = rest
    await waitForGate(gateFile)
    const snapshot = await snapshotCommit({
      gitDir, workTree, sliceId, paths: pathsOf(pathsJson), message: 'probe'
    })
    value = { ok: true, ...snapshot }
  } else if (mode === 'current') {
    const [gitDir, workTree, sliceId, pathsJson, base, gateFile] = rest
    await waitForGate(gateFile)
    const tree = await currentTree({ gitDir, workTree, sliceId, paths: pathsOf(pathsJson), base })
    value = { ok: true, tree }
  } else if (mode === 'hold' || mode === 'paused') {
    const [directory, milliseconds, heldFile, gateFile] = rest
    await waitForGate(gateFile)
    value = await withDirectoryLock(directory, async () => {
      await writeFile(heldFile, `${process.pid}\n`, 'utf8')
      if (mode === 'paused') {
        // A busy wait blocks the event loop, so the heartbeat cannot renew the lease at all.
        Atomics.wait(new Int32Array(new SharedArrayBuffer(4)), 0, 0, Number(milliseconds))
      } else {
        await new Promise((resolve) => { setTimeout(resolve, Number(milliseconds)) })
      }
      return { ok: true, pid: process.pid }
    })
  } else {
    throw new Error(`未知模式 ${String(mode)}`)
  }
  process.stdout.write(`${JSON.stringify(value)}\n`)
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: String(error?.message ?? error) })}\n`)
}