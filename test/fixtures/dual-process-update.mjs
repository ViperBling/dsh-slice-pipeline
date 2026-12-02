/**
 * One writer of the cross-process store test. Two of these run at the same time against the same
 * module directory with the same expected revision: the update queue of one process cannot see the
 * other, so only a real lock can keep the two writes apart.
 *
 * Usage: node dual-process-update.mjs <moduleDir> <expectedRevision> <label> <gateFile>
 * Prints one JSON line: `{ ok, revision }` or `{ ok: false, reason }`.
 */

import { access, writeFile } from 'node:fs/promises'
import { updateModule } from '../../lib/slice-module/store.js'

const [moduleDir, expectedText, label, gateFile] = process.argv.slice(2)
const expectedRevision = Number(expectedText)

/**
 * Announce this process next to the gate and wait for the parent to open it. The announcement is the
 * barrier: the parent only opens the gate once every writer has loaded everything, so the two run
 * their critical sections at the same moment without anything holding a lock for them.
 */
async function waitForGate() {
  await writeFile(`${gateFile}.ready-${process.pid}`, 'ready', 'utf8')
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

/** Keep the read-check-write window open long enough for the other process to enter it too. */
function holdWindow() {
  const end = Date.now() + 60
  while (Date.now() < end) { /* busy wait: the mutator is synchronous by contract */ }
}

await waitForGate()
try {
  const updated = await updateModule(moduleDir, expectedRevision, (draft) => {
    holdWindow()
    draft.title = `by-${label}`
    draft.writers = [...(Array.isArray(draft.writers) ? draft.writers : []), label]
    return null
  })
  process.stdout.write(`${JSON.stringify({ ok: true, revision: updated.module.revision })}\n`)
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, reason: String(error?.message ?? error) })}\n`)
}