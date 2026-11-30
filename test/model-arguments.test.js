import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { readConfig } from '../lib/config.js'
import { createExternalAgentTool } from '../lib/external-agent.js'
import { createPipelineTool } from '../lib/pipeline-tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'

// Regression: a registered tool must work with every model protocol. Models that decode each
// argument against its schema (Claude via Anthropic Messages) deliver `type: 'json'` arguments
// (impl / findings / preflight / schema ...) as strings; OpenAI-style models (DeepSeek, GPT)
// deliver objects. Both must be accepted.

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const sha12 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12)
const EXEC = { agent: { id: 'a1' }, signal: undefined }
const ECHO = 'C:/p/docs/review/standard'

const BRIEF = { sliceId: 'S1', architecture: 'arch', details: 'lib/x.js:42 加缓存；验证：exit 0', outOfScope: [] }
const PLAN = {
  summary: 's',
  interfaceContract: 'c',
  slices: [{
    id: 'S1',
    title: 'T1',
    scope: 'x',
    acceptance: 'a',
    brief: { ...BRIEF },
    discussion: {
      sliceId: 'S1',
      understanding: '本片只落地 S1 的接口增量与写入范围，不做跨片重构',
      decisions: [{ topic: '写入范围', decision: '只改 lib/x.js', reason: 'S1 边界内' }],
      rejected: [{ option: '顺手重构上游模块', reason: '超出本片范围' }],
      openQuestions: [],
      userConfirmed: true
    }
  }]
}

/** Engine double that really executes the workflow script and reports the agent count. */
function workflowEngine(responder) {
  const runs = []
  return {
    runs,
    start(request) {
      const calls = []
      const run = { id: `run-${runs.length + 1}`, calls, cancel() {}, dispose: async () => {} }
      runs.push(run)
      const agent = async (prompt, opts = {}) => {
        calls.push({ prompt, opts })
        return responder(prompt, opts, calls)
      }
      const fn = new AsyncFunction('args', 'agent', 'phase', 'log', 'pipeline', 'parallel', request.script)
      run.result = fn(request.args, agent, () => {}, () => {}, async () => {}, async () => {}).then(
        (value) => ({ stopReason: 'completed', agentsStarted: calls.length, value }),
        (error) => ({ stopReason: 'error', error: String(error?.message ?? error), agentsStarted: calls.length })
      )
      return run
    }
  }
}

const passingAgent = (prompt, opts) => {
  const label = String(opts.label || '')
  if (label.startsWith('code-review')) return { verdict: 'pass', findings: [], standardPath: ECHO }
  return null
}

/** The definition exactly as the host registry receives it. */
function registeredPipelineTool(engine) {
  const { definition } = createPipelineTool({
    pluginRoot: ROOT, getConfig: () => readConfig({ agentDispatchMode: 'workflow' }), engine, jobs: undefined
  })
  return toCanonicalDefinition(definition)
}

async function stageFixture() {
  const dir = await mkdtemp(join(tmpdir(), 'slice-model-args-'))
  const planFile = join(dir, 'plan.json')
  const briefFile = join(dir, 'brief.json')
  await writeFile(planFile, JSON.stringify(PLAN))
  await writeFile(briefFile, JSON.stringify(BRIEF))
  const impl = {
    sliceId: 'S1', patchPath: join(dir, 'S1.patch'), docPath: join(dir, 'S1-doc'), verifyResult: 'exit 0'
  }
  return { dir, planFile, briefFile, impl, context: { repoRoot: dir, outDir: dir, taskName: 't' } }
}

test('render-fix accepts JSON-string impl / findings and a string round (schema-decoding models)', async () => {
  const fixture = await stageFixture()
  try {
    const engine = workflowEngine(passingAgent)
    const tool = registeredPipelineTool(engine)
    const out = await tool.execute({
      mode: 'render-fix', planFile: fixture.planFile, briefFile: fixture.briefFile, sliceId: 'S1',
      impl: JSON.stringify(fixture.impl),
      findings: JSON.stringify({ verdict: 'revise', findings: [] }),
      round: '1', userFeedback: '用户意见正文', ...fixture.context
    }, EXEC)
    assert.equal(out.agentsStarted, 0)
    assert.ok(out.result.prompt.includes('用户意见正文'))
    assert.ok(out.result.prompt.includes('## 审查意见（findings 文件，逐条处理）'))
    assert.equal(out.result.sha12, sha12(out.result.prompt))
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('review accepts a JSON-string impl and a JSON-object preflight string', async () => {
  const fixture = await stageFixture()
  try {
    const engine = workflowEngine(passingAgent)
    const tool = registeredPipelineTool(engine)
    const out = await tool.execute({
      mode: 'review', planFile: fixture.planFile, briefFile: fixture.briefFile, sliceId: 'S1',
      impl: JSON.stringify(fixture.impl), patchPath: fixture.impl.patchPath, docPath: fixture.impl.docPath,
      round: '1', userFeedback: '', preflight: '{"applyCheck":0,"reverseCheck":0}', ...fixture.context
    }, EXEC)
    assert.equal(out.agentsStarted, 1)
    assert.equal(out.result.codeReviewVerdict, 'pass')
    assert.equal(out.result.nextAction, 'deliver')
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('object-form arguments (OpenAI-style models) keep working through the registered tool', async () => {
  const fixture = await stageFixture()
  try {
    const engine = workflowEngine(passingAgent)
    const tool = registeredPipelineTool(engine)
    const out = await tool.execute({
      mode: 'render-fix', planFile: fixture.planFile, briefFile: fixture.briefFile, sliceId: 'S1',
      impl: fixture.impl, findings: { verdict: 'revise', findings: [] },
      round: 1, userFeedback: '用户意见正文', ...fixture.context
    }, EXEC)
    assert.equal(out.agentsStarted, 0)
    assert.ok(out.result.prompt.includes('用户意见正文'))
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

test('undecodable impl text is still rejected with the original message', async () => {
  const fixture = await stageFixture()
  try {
    const tool = registeredPipelineTool(workflowEngine(passingAgent))
    await assert.rejects(
      () => tool.execute({
        mode: 'render-fix', planFile: fixture.planFile, sliceId: 'S1',
        impl: 'not json', findings: '[]', round: 1, userFeedback: 'x', ...fixture.context
      }, EXEC),
      /impl 必须是对象/
    )
  } finally {
    await rm(fixture.dir, { recursive: true, force: true })
  }
})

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
