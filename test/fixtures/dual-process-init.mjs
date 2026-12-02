/**
 * One `createModule` call in its own process, used by the cross-process tests. Two of these start on
 * the same empty directory at the same moment: the existence check and the first write have to be one
 * critical section, so only one of them can create the module.
 *
 * Usage: node dual-process-init.mjs <moduleDir> <label> <gateFile>
 * Prints one JSON line: `{ ok, revision, title }` or `{ ok: false, reason }`.
 */

import { access, writeFile } from 'node:fs/promises'
import { createModule } from '../../lib/slice-module/store.js'

const [moduleDir, label, gateFile] = process.argv.slice(2)

/** Announce this process next to the gate and wait for the parent to open it. */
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

await waitForGate()
try {
  const created = await createModule(moduleDir, {
    schemaVersion: 1,
    module: 'demo',
    title: `by-${label}`,
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    contract: { goal: '把流程做出来', nonGoals: [], acceptance: ['能跑通'], asOf: null, decisions: [] },
    workspaces: { main: { name: 'main', vcs: 'git', root: 'C:/repo', build: [], tests: [] } },
    outline: { status: 'none', approvedAt: null, approvalQuote: null },
    slices: [],
    backlog: []
  })
  process.stdout.write(`${JSON.stringify({
    ok: true, revision: created.module.revision, title: created.module.title
  })}\n`)
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, reason: String(error?.message ?? error) })}\n`)
}