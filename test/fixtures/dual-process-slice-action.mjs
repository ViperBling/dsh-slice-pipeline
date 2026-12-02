/**
 * One `slice_module` action in its own process, used by the cross-process tests. The parent prepares
 * the module and the work tree, then runs two of these at the same time; whatever the two processes
 * write back has to be decided by the store lock and not by one process's in-memory queue.
 *
 * Usage: node dual-process-slice-action.mjs <mode> <moduleDir> <sliceId> [resultPath] [p4StatePath] [gateFile]
 * `mode` is `check` or `design-confirm`. When `gateFile` is given the process loads everything first,
 * announces itself next to the gate and only then runs the action, so two processes enter the action
 * at the same moment without anything holding a lock for them. Prints one JSON line with the outcome.
 */

import { access, writeFile } from 'node:fs/promises'
import { fileURLToPath } from 'node:url'
import { createSliceModuleTool } from '../../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../../lib/tool-schema.js'
import { FAKE_P4_SCRIPT, fakeAgentTeams, fakeTools, fileAgentTeams } from '../helpers/slice-module.js'

const [mode, moduleDir, sliceId, resultPath, p4StatePath, gateFile] = process.argv.slice(2)
const PLUGIN_ROOT = fileURLToPath(new URL('../..', import.meta.url))
const EXEC = { agent: { id: 'lead-1' } }

/** The plugin configuration both processes read; no command runs, so a check is written back as is. */
const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  budget: { fixRounds: 2, dispatches: 10 },
  reviewTiers: { high: { route: '', effort: 'max' }, standard: { route: '', effort: '' }, light: { route: '', effort: 'medium' } }
}

const p4 = p4StatePath === undefined || p4StatePath === ''
  ? undefined
  : { bin: process.execPath, prefixArgs: [FAKE_P4_SCRIPT], env: { FAKE_P4_STATE: p4StatePath } }
// A shared state file makes the task board observable across processes: an in-memory board of one
// child cannot show whether the task another session created was ever completed. Without it the board
// stays in memory, which is what the plain single-process helpers use.
const sharedBoard = process.env.BOARD_STATE === undefined || process.env.BOARD_STATE === ''
  ? null
  : fileAgentTeams(process.env.BOARD_STATE)
const board = sharedBoard === null ? fakeAgentTeams() : sharedBoard
const tool = toCanonicalDefinition(createSliceModuleTool({
  pluginRoot: PLUGIN_ROOT,
  getConfig: () => CONFIG,
  getTeams: () => board.teams,
  getTools: () => fakeTools(),
  p4,
  now: () => new Date().toISOString()
}).definition)

/**
 * Announce this process next to the gate and wait for the parent to open it. This only lines the two
 * processes up; nothing else is held while they wait.
 */
async function waitForGate() {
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

await waitForGate()

const params = mode === 'check'
  ? { action: 'check', moduleDir, sliceId, resultPath }
  : { action: 'design-confirm', moduleDir, sliceId, userQuote: '按设计做' }

try {
  const result = await tool.execute(params, EXEC)
  process.stdout.write(`${JSON.stringify({
    ok: result?.ok === true,
    needsUser: result?.needsUser === true,
    cancelled: result?.cancelled === true,
    reason: typeof result?.reason === 'string' ? result.reason : null,
    checkFile: typeof result?.checkFile === 'string' ? result.checkFile : null,
    moduleCl: Number.isInteger(result?.moduleCl) ? result.moduleCl : null,
    // The text carries the board warnings the action produced; a test has to see them, otherwise a
    // task that was never found looks exactly like a task that was completed.
    text: typeof result?.text === 'string' ? result.text : null
  })}\n`)
} catch (error) {
  process.stdout.write(`${JSON.stringify({ ok: false, error: String(error?.message ?? error) })}\n`)
}