import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExternalAgentTool } from '../lib/external-agent.js'

// Regression: a registered tool must work with every model protocol. Models that decode each
// argument against its schema (Claude via Anthropic Messages) deliver `type: 'json'` arguments
// as strings; OpenAI-style models (DeepSeek, GPT) deliver objects. Both must be accepted.

const sha12 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12)

function fakeJobs() {
  const jobs = []
  let next = 1
  return {
    jobs,
    start(spec) {
      const id = 'claude-' + next++
      const handle = { id, append() {}, updateProgress() {} }
      const run = spec.run(handle)
      jobs.push({ id, spec, run })
      return id
    },
    async wait(id) {
      const record = jobs.find((job) => job.id === id)
      const outcome = await record.run.done
      return { ...outcome, id }
    },
    kill() {}
  }
}

test('external_agent_run accepts a JSON-string schema and string numbers from schema-decoding models', async () => {
  const root = await mkdtemp(join(tmpdir(), 'slice-model-args-'))
  const outDir = join(root, 'out')
  await mkdir(outDir, { recursive: true })
  try {
    const tool = createExternalAgentTool({
      getConfig: () => ({
        externalAgents: {
          autoOpen: true,
          designer: { enabled: true, cli: 'claude', model: '' },
          reviewer: { enabled: true, cli: 'claude', model: '' }
        }
      }),
      jobs: fakeJobs(),
      dshHome: root,
      runnerFactory: async ({ onEvent }) => {
        onEvent({ t: 'done', status: 'completed', detail: 'ok' })
        return { structuredOutput: { verdict: 'pass', findings: [] }, usage: {}, costUsd: 0, model: 'opus', durationMs: 1 }
      }
    })
    const prompt = 'REVIEW THIS'
    const result = await tool.definition.execute({
      role: 'reviewer', prompt, promptSha12: sha12(prompt),
      schema: '{"type":"object","properties":{"verdict":{"type":"string"}}}',
      timeoutMs: '600000', showThinking: 'false', cwd: root, outDir
    }, { agent: { id: 'agent-1' } })
    assert.equal(result.ok, true)
    assert.equal(result.role, 'reviewer')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
