import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, readdir, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import { createExternalAgentTool } from '../lib/external-agent.js'

function externalConfig(overrides = {}) {
  return {
    externalAgents: {
      autoOpen: true,
      showThinking: true,
      sdkVersion: '0.3.287',
      designer: { enabled: true, cli: 'claude', model: '' },
      reviewer: { enabled: true, cli: 'claude', model: '' },
      ...overrides
    }
  }
}

function fakeJobs() {
  const jobs = []
  let next = 1
  return {
    jobs,
    start(spec) {
      const id = 'claude-' + next++
      const chunks = []
      let progress = ''
      const handle = {
        id,
        append(text, options) { chunks.push({ text, channel: options?.channel }) },
        updateProgress(line) { progress = line }
      }
      const run = spec.run(handle)
      const record = { id, spec, chunks, progress: () => progress, run }
      jobs.push(record)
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

async function tempOut() {
  const root = await mkdtemp(join(tmpdir(), 'slice-external-'))
  const outDir = join(root, 'out')
  await mkdir(outDir, { recursive: true })
  return { root, outDir }
}

test('external_agent_run starts a job, emits NDJSON log events and writes the result file', async () => {
  const { root, outDir } = await tempOut()
  try {
    const jobs = fakeJobs()
    const tool = createExternalAgentTool({
      getConfig: () => externalConfig(),
      jobs,
      dshHome: root,
      runnerFactory: async ({ onEvent }) => {
        onEvent({ t: 'phase', phase: 'starting', label: '启动', model: 'sonnet' })
        onEvent({ t: 'tool', id: 't1', name: 'Read', target: 'a.md', status: 'start' })
        onEvent({ t: 'thinking', text: '先看调用链' })
        onEvent({ t: 'tool', id: 't1', status: 'end', ok: true })
        onEvent({ t: 'usage', turns: 2, inputTokens: 10, outputTokens: 5, costUsd: 0.01 })
        onEvent({ t: 'done', status: 'completed', detail: 'ok' })
        return {
          structuredOutput: { verdict: 'pass', findings: [] },
          usage: { inputTokens: 10 }, costUsd: 0.01, model: 'sonnet', durationMs: 12
        }
      }
    })
    const prompt = 'REVIEW THIS'
    const { createHash } = await import('node:crypto')
    const params = {
      role: 'reviewer', prompt,
      promptSha12: createHash('sha256').update(prompt).digest('hex').slice(0, 12),
      schema: { type: 'object' }, cwd: root, outDir, label: 'reviewer test'
    }
    const result = await tool.execute(params, { agent: { id: 'agent-1' } })
    assert.equal(typeof tool.definition.output.render, 'function')
    assert.equal(tool.definition.output.schema.type, 'object')
    assert.equal(result.ok, true)
    assert.equal(result.role, 'reviewer')
    assert.equal(result.model, 'sonnet')
    assert.equal(result.configuredModel, null)
    assert.equal(result.routeSource, 'claude-cli')
    assert.match(result.resultPath, /[\\/]out[\\/]external[\\/]reviewer-\d+-[0-9a-f-]{36}\.json$/)
    assert.deepEqual(JSON.parse(await readFile(result.resultPath, 'utf8')), { verdict: 'pass', findings: [] })
    assert.equal(jobs.jobs.length, 1)
    assert.equal(jobs.jobs[0].spec.kind, 'claude')
    assert.equal(jobs.jobs[0].spec.owner, 'agent-1')
    const log = jobs.jobs[0].chunks.filter((chunk) => chunk.channel === 'log').map((chunk) => chunk.text).join('')
    assert.match(log, /"t":"phase"/)
    assert.match(log, /"t":"tool"/)
    assert.match(log, /"t":"thinking"/)
    assert.match(log, /"t":"done"/)
    // The sidecar records the real settle status and finish time for history.
    const meta = JSON.parse(await readFile(join(root, 'slice-pipeline', 'claude-events', 'agent-1', result.jobId + '.json'), 'utf8'))
    assert.equal(meta.status, 'completed')
    assert.equal(typeof meta.finishedAt, 'number')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('external_agent_run rejects a changed prompt fingerprint', async () => {
  const { root, outDir } = await tempOut()
  try {
    const tool = createExternalAgentTool({ getConfig: () => externalConfig(), jobs: fakeJobs(), dshHome: root })
    await assert.rejects(
      () => tool.execute({
        role: 'designer', prompt: 'original', promptSha12: '000000000000',
        schema: { type: 'object' }, cwd: root, outDir
      }, { agent: { id: 'a' } }),
      /promptSha12/
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('external_agent_run refuses when the role is not enabled', async () => {
  const { root, outDir } = await tempOut()
  try {
    const tool = createExternalAgentTool({
      getConfig: () => externalConfig({ reviewer: { enabled: false, cli: 'claude', model: '' } }),
      jobs: fakeJobs(), dshHome: root
    })
    await assert.rejects(
      () => tool.execute({
        role: 'reviewer', prompt: 'p', promptSha12: '000000000000',
        schema: { type: 'object' }, cwd: root, outDir
      }, { agent: { id: 'a' } }),
      /未启用外部 agent/
    )
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})
test('external_agent_run accepts a promptPath written under outDir/external', async () => {
  const { root, outDir } = await tempOut()
  try {
    const externalDir = join(outDir, 'external')
    await mkdir(externalDir, { recursive: true })
    const promptPath = join(externalDir, 'designer-1.prompt.txt')
    await writeFile(promptPath, 'PROMPT FROM FILE')
    const { createHash } = await import('node:crypto')
    const tool = createExternalAgentTool({
      getConfig: () => externalConfig(),
      jobs: fakeJobs(),
      dshHome: root,
      runnerFactory: async ({ prompt }) => {
        assert.equal(prompt, 'PROMPT FROM FILE')
        return { structuredOutput: { ok: true }, usage: null, costUsd: null, model: null, durationMs: 1 }
      }
    })
    const result = await tool.execute({
      role: 'designer', promptPath,
      promptSha12: createHash('sha256').update('PROMPT FROM FILE').digest('hex').slice(0, 12),
      schema: { type: 'object' }, cwd: root, outDir
    }, { agent: { id: 'a1' } })
    assert.equal(result.ok, true)
    assert.match(result.resultPath, /external[\\/]designer-\d+-[0-9a-f-]{36}\.json$/)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('events live in the owning Session directory and stay invisible to other Sessions', async () => {
  const { root, outDir } = await tempOut()
  const sessionDir = join(root, 'sessions', 'proj', 's1')
  try {
    const { listExternalEventFiles, getExternalEventFile, deleteExternalEventFiles } = await import('../lib/external-agent.js')
    const tool = createExternalAgentTool({
      getConfig: () => externalConfig(),
      jobs: fakeJobs(),
      dshHome: root,
      sessionDirFor: async (sessionId) => (sessionId === 's1' ? sessionDir : undefined),
      runnerFactory: async ({ onEvent }) => {
        onEvent({ t: 'done', status: 'completed', detail: 'ok' })
        return { structuredOutput: { ok: true }, usage: null, costUsd: null, model: null, durationMs: 1 }
      }
    })
    const { createHash } = await import('node:crypto')
    const prompt = 'P'
    const result = await tool.execute({
      role: 'reviewer', prompt,
      promptSha12: createHash('sha256').update(prompt).digest('hex').slice(0, 12),
      schema: { type: 'object' }, cwd: root, outDir
    }, { agent: { id: 's1' } })
    assert.equal(result.ok, true)

    const listed = listExternalEventFiles({ home: root, sessionId: 's1', sessionDir })
    assert.equal(listed.length, 1)
    assert.equal(listed[0].jobId, result.jobId)

    const file = getExternalEventFile(result.jobId, { home: root, sessionId: 's1', sessionDir })
    assert.ok(file.startsWith(sessionDir), 'archive lives under the Session directory')
    assert.equal(getExternalEventFile(result.jobId, { home: root, sessionId: 's2' }), undefined)
    assert.deepEqual(listExternalEventFiles({ home: root, sessionId: 's2' }), [])
    assert.equal(deleteExternalEventFiles(result.jobId, { home: root, sessionId: 's2' }), 0)
    assert.equal(getExternalEventFile(result.jobId, { home: root, sessionId: 's1', sessionDir }), file)
    // ndjson + sidecar are both removed and counted.
    assert.equal(deleteExternalEventFiles(result.jobId, { home: root, sessionId: 's1', sessionDir }), 2)
    assert.equal(getExternalEventFile(result.jobId, { home: root, sessionId: 's1', sessionDir }), undefined)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('pre-isolation archives are adopted into the session whose log recorded the job id', async () => {
  const { root } = await tempOut()
  try {
    const legacy = join(root, 'slice-pipeline', 'claude-events')
    await mkdir(legacy, { recursive: true })
    for (const jobId of ['job-a', 'job-b']) {
      await writeFile(join(legacy, jobId + '.ndjson'), '{"v":1,"t":"done"}\n')
      await writeFile(join(legacy, jobId + '.json'), JSON.stringify({ jobId, label: jobId, startedAt: 1 }))
    }
    const sessionDir = join(root, 'sessions', 'p', 's1')
    const { adoptLegacyEvents, listExternalEventFiles } = await import('../lib/external-agent.js')
    const readSessionInfo = async () => ({ cwd: root, text: 'external_agent_run reviewer 完成；job=job-a' })
    assert.equal(await adoptLegacyEvents({ home: root, sessionId: 's1', sessionDir, readSessionInfo }), 1)
    assert.deepEqual(
      listExternalEventFiles({ home: root, sessionId: 's1', sessionDir }).map((job) => job.jobId),
      ['job-a']
    )
    // Adoption runs once per session per process.
    assert.equal(await adoptLegacyEvents({ home: root, sessionId: 's1', sessionDir, readSessionInfo }), 0)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('legacy adoption skips other workspaces and repairs earlier copies', async () => {
  const { root } = await tempOut()
  try {
    const jobId = 'job-other'
    const meta = {
      jobId, label: 'vultana', startedAt: 1,
      outDir: 'D:/SampleProjects/CG/Vultana/AIOut/Slice7'
    }
    const legacy = join(root, 'slice-pipeline', 'claude-events')
    await mkdir(legacy, { recursive: true })
    await writeFile(join(legacy, jobId + '.ndjson'), '{"v":1,"t":"done"}\n')
    await writeFile(join(legacy, jobId + '.json'), JSON.stringify(meta))
    const sessionDir = join(root, 'sessions', 'p', 's-other')
    const target = join(sessionDir, 'slice-pipeline', 'claude-events')
    await mkdir(target, { recursive: true })
    await writeFile(join(target, jobId + '.ndjson'), '{"v":1,"t":"done"}\n')
    await writeFile(join(target, jobId + '.json'), JSON.stringify({ ...meta, sessionId: 's-other' }))
    const { adoptLegacyEvents } = await import('../lib/external-agent.js')
    const adopted = await adoptLegacyEvents({
      home: root, sessionId: 's-other', sessionDir,
      readSessionInfo: async () => ({ cwd: 'D:/Projects/X3_Testbed_Dev', text: 'job=' + jobId })
    })
    assert.equal(adopted, 0)
    assert.equal(existsSync(join(target, jobId + '.ndjson')), false, 'copy from another workspace is removed')
    assert.equal(existsSync(join(target, jobId + '.json')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('external agent timeouts follow settings, and per-call params win', async () => {
  const { root, outDir } = await tempOut()
  try {
    let captured
    const config = externalConfig()
    config.externalAgents.timeoutMinutes = 5
    config.externalAgents.firstResponseTimeoutMinutes = 2
    const tool = createExternalAgentTool({
      getConfig: () => config,
      jobs: fakeJobs(),
      dshHome: root,
      runnerFactory: async (options) => {
        captured = options
        return { structuredOutput: {}, usage: null, costUsd: null, model: null, durationMs: 1 }
      }
    })
    const { createHash } = await import('node:crypto')
    const prompt = 'P'
    const base = {
      role: 'designer', prompt,
      promptSha12: createHash('sha256').update(prompt).digest('hex').slice(0, 12),
      schema: { type: 'object' }, cwd: root, outDir
    }
    await tool.execute(base, { agent: { id: 'a' } })
    assert.equal(captured.timeoutMs, 300_000)
    assert.equal(captured.firstResponseTimeoutMs, 120_000)
    await tool.execute({ ...base, timeoutMs: 60_000, firstResponseTimeoutMs: 5_000 }, { agent: { id: 'a' } })
    assert.equal(captured.timeoutMs, 60_000)
    assert.equal(captured.firstResponseTimeoutMs, 5_000)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('history lists newest first, reads the session log once, and deletes sidecar-only jobs', async () => {
  const { root } = await tempOut()
  try {
    const legacy = join(root, 'slice-pipeline', 'claude-events')
    await mkdir(legacy, { recursive: true })
    await writeFile(join(legacy, 'job-old.ndjson'), '{}\n')
    await writeFile(join(legacy, 'job-old.json'), JSON.stringify({ jobId: 'job-old', label: 'old', startedAt: 100 }))
    const sessionDir = join(root, 'sessions', 'p', 's-order')
    const target = join(sessionDir, 'slice-pipeline', 'claude-events')
    await mkdir(target, { recursive: true })
    for (const [jobId, startedAt] of [['job-a', 200], ['job-b', 300]]) {
      await writeFile(join(target, jobId + '.ndjson'), '{}\n')
      await writeFile(join(target, jobId + '.json'), JSON.stringify({ jobId, startedAt, sessionId: 's-order' }))
    }
    const { adoptLegacyEvents, listExternalEventFiles, deleteExternalEventFiles } = await import('../lib/external-agent.js')
    let reads = 0
    const readSessionInfo = async () => { reads += 1; return { cwd: root, text: '' } }
    assert.equal(await adoptLegacyEvents({ home: root, sessionId: 's-order', sessionDir, readSessionInfo }), 0)
    assert.equal(await adoptLegacyEvents({ home: root, sessionId: 's-order', sessionDir, readSessionInfo }), 0)
    assert.equal(reads, 1, 'an empty result is cached, not re-read by every poll')
    assert.deepEqual(
      listExternalEventFiles({ home: root, sessionId: 's-order', sessionDir }).map((job) => job.jobId),
      ['job-b', 'job-a']
    )
    await rm(join(target, 'job-a.ndjson'))
    assert.equal(deleteExternalEventFiles('job-a', { home: root, sessionId: 's-order', sessionDir }), 1)
    assert.equal(existsSync(join(target, 'job-a.json')), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a cancelled caller also kills the running external job', async () => {
  const { root, outDir } = await tempOut()
  try {
    const killed = []
    const jobs = {
      start(spec) {
        const handle = { id: 'claude-x', append() {}, updateProgress() {} }
        spec.run(handle)
        return 'claude-x'
      },
      async wait() { throw new Error('aborted') },
      kill(id, owner, reason) { killed.push({ id, owner, reason }) }
    }
    const tool = createExternalAgentTool({
      getConfig: () => externalConfig(),
      jobs, dshHome: root,
      runnerFactory: async () => {
        await new Promise(() => {})
      }
    })
    const { createHash } = await import('node:crypto')
    const prompt = 'P'
    await assert.rejects(
      () => tool.execute({
        role: 'reviewer', prompt,
        promptSha12: createHash('sha256').update(prompt).digest('hex').slice(0, 12),
        schema: { type: 'object' }, cwd: root, outDir
      }, { agent: { id: 's1' }, signal: new AbortController().signal }),
      /aborted/
    )
    assert.equal(killed.length, 1)
    assert.equal(killed[0].reason, 'caller cancelled')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('registration accepts the function-shaped dshHomePath service', async () => {
  const { registerExternalAgentTool } = await import('../lib/external-agent.js')
  let definition
  const ctx = {
    get(name) {
      if (name === 'dshHomePath') return () => 'C:/dsh-home'
      if (name === 'jobs') return {}
      return undefined
    },
    tools: { register(value) { definition = value; return () => {} } },
    logger: { info() {}, warn() {} }
  }
  const dispose = registerExternalAgentTool(ctx, { pluginRoot: 'C:/p', getConfig: () => ({ externalAgents: {} }) })
  assert.equal(definition.name, 'external_agent_run')
  assert.equal(typeof dispose, 'function')
})

// The saved `externalAgents.<role>.cli` decides the executor: all four
// role x CLI combinations must reach the matching runner, keep the task
// fingerprint, cwd, schema and model precedence, and record the real CLI.

function comboConfig(designerCli, reviewerCli) {
  return externalConfig({
    designer: { enabled: true, cli: designerCli, model: '' },
    reviewer: { enabled: true, cli: reviewerCli, model: '' }
  })
}

function recordingRunner(cli, calls) {
  return async (options) => {
    calls.push({ cli, options })
    return {
      structuredOutput: { verdict: 'pass', cli },
      usage: null,
      costUsd: null,
      model: options.model || null,
      configuredModel: options.model || null,
      durationMs: 5
    }
  }
}

test('both roles run with their own CLI, and each combination reaches only its own runner', async () => {
  const { root, outDir } = await tempOut()
  try {
    const { createHash } = await import('node:crypto')
    const prompt = 'REVIEW THIS'
    const sha12 = createHash('sha256').update(prompt).digest('hex').slice(0, 12)
    const cases = [
      { designer: 'claude', reviewer: 'antigravity' },
      { designer: 'antigravity', reviewer: 'claude' }
    ]
    for (const combination of cases) {
      const calls = []
      const tool = createExternalAgentTool({
        getConfig: () => comboConfig(combination.designer, combination.reviewer),
        jobs: fakeJobs(),
        dshHome: root,
        runnerFactory: recordingRunner('claude', calls),
        runnerFactories: { antigravity: () => recordingRunner('antigravity', calls) }
      })
      for (const role of ['designer', 'reviewer']) {
        const result = await tool.execute({
          role, prompt, promptSha12: sha12, schema: { type: 'object' },
          cwd: root, outDir, model: 'explicit-model'
        }, { agent: { id: 'agent-combo' } })
        const expected = combination[role]
        assert.equal(result.cli, expected, role + ' cli')
        assert.equal(result.routeSource, expected === 'claude' ? 'claude-cli' : 'antigravity-cli')
        assert.equal(result.model, 'explicit-model')
        assert.deepEqual(JSON.parse(await readFile(result.resultPath, 'utf8')), { verdict: 'pass', cli: expected })
        const call = calls.at(-1)
        assert.equal(call.cli, expected, 'only the saved CLI ran')
        assert.equal(call.options.prompt, prompt)
        assert.deepEqual(call.options.schema, { type: 'object' })
        assert.equal(call.options.cwd, root)
        assert.equal(call.options.model, 'explicit-model')
        const metaPath = join(root, 'slice-pipeline', 'claude-events', 'agent-combo', result.jobId + '.json')
        const meta = JSON.parse(await readFile(metaPath, 'utf8'))
        assert.equal(meta.cli, expected, 'the sidecar records the executed CLI')
        assert.equal(meta.status, 'completed')
      }
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a failing CLI only reports the failure: the other runner is never used', async () => {
  const { root, outDir } = await tempOut()
  try {
    const { createHash } = await import('node:crypto')
    const prompt = 'P'
    const sha12 = createHash('sha256').update(prompt).digest('hex').slice(0, 12)
    for (const [role, failing, other] of [['reviewer', 'antigravity', 'claude'], ['designer', 'claude', 'antigravity']]) {
      const calls = []
      const tool = createExternalAgentTool({
        getConfig: () => comboConfig(failing, failing),
        jobs: fakeJobs(),
        dshHome: root,
        runnerFactory: failing === 'claude'
          ? async () => { throw new Error('claude failed on purpose') }
          : recordingRunner('claude', calls),
        runnerFactories: failing === 'antigravity'
          ? { antigravity: () => async () => { throw new Error('anti-gravity failed on purpose') } }
          : { antigravity: () => recordingRunner('antigravity', calls) }
      })
      await assert.rejects(
        () => tool.execute({
          role, prompt, promptSha12: sha12, schema: { type: 'object' }, cwd: root, outDir
        }, { agent: { id: 'agent-fail' } }),
        /failed on purpose/
      )
      assert.deepEqual(calls, [], 'the other CLI is never used as a fallback')
      assert.deepEqual(await readdir(join(outDir, 'external')), [], 'a failed run writes no result file')
    }
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an unsupported saved CLI is refused before any runner or job starts', async () => {
  const { root, outDir } = await tempOut()
  try {
    const starts = []
    const jobs = {
      start(spec) { starts.push(spec); return 'job-x' },
      async wait() { return { status: 'completed' } },
      kill() {}
    }
    const tool = createExternalAgentTool({
      getConfig: () => externalConfig({ reviewer: { enabled: true, cli: 'gemini', model: '' } }),
      jobs,
      dshHome: root,
      runnerFactory: async () => { throw new Error('must not run') }
    })
    await assert.rejects(
      () => tool.execute({
        role: 'reviewer', prompt: 'P', promptSha12: '000000000000',
        schema: { type: 'object' }, cwd: root, outDir
      }, { agent: { id: 'a' } }),
      /cli 不支持该取值/
    )
    assert.deepEqual(starts, [])
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

/** Write one archived event stream plus its sidecar, for the history list. */
async function writeArchive({ root, sessionDir, jobId, sessionId, meta, events }) {
  const target = join(sessionDir, 'slice-pipeline', 'claude-events')
  await mkdir(target, { recursive: true })
  await writeFile(join(target, jobId + '.ndjson'), events.map((event) => JSON.stringify(event) + '\n').join(''))
  await writeFile(join(target, jobId + '.json'), JSON.stringify({ jobId, sessionId, startedAt: 1, ...meta }))
  return target
}

test('a history sidecar without a CLI is identified from its own event stream', async () => {
  const { root } = await tempOut()
  try {
    const sessionDir = join(root, 'sessions', 'p', 'legacy-cli')
    // Pre-upgrade Claude archives have no `cli` in the sidecar but do have the
    // Claude start event, so they keep reading as Claude.
    await writeArchive({
      root, sessionDir, jobId: 'job-legacy', sessionId: 'legacy-cli',
      meta: {},
      events: [
        { v: 1, t: 'phase', phase: 'starting', label: '启动 Claude', model: 'sonnet' },
        { v: 1, t: 'done', status: 'completed' }
      ]
    })
    // An archive that names AntiGravity can only be AntiGravity.
    await writeArchive({
      root, sessionDir, jobId: 'job-agy', sessionId: 'legacy-cli',
      meta: {},
      events: [{ v: 1, t: 'phase', phase: 'starting', label: '启动 AntiGravity', model: 'gemini-4-neon' }]
    })
    // An archive with no evidence at all keeps no `cli` instead of being
    // written off as Claude.
    await writeArchive({
      root, sessionDir, jobId: 'job-unknown', sessionId: 'legacy-cli',
      meta: {},
      events: [{ v: 1, t: 'text', text: 'no executor named here' }]
    })
    const { listExternalEventFiles } = await import('../lib/external-agent.js')
    const listed = listExternalEventFiles({ home: root, sessionId: 'legacy-cli', sessionDir })
    const byId = new Map(listed.map((entry) => [entry.jobId, entry]))
    assert.equal(byId.get('job-legacy').cli, 'claude')
    assert.equal(byId.get('job-agy').cli, 'antigravity')
    assert.equal('cli' in byId.get('job-unknown'), false)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the sidecar CLI wins over the event stream when both are present', async () => {
  const { root } = await tempOut()
  try {
    const sessionDir = join(root, 'sessions', 'p', 'mixed-cli')
    await writeArchive({
      root, sessionDir, jobId: 'job-mixed', sessionId: 'mixed-cli',
      meta: { cli: 'antigravity' },
      events: [{ v: 1, t: 'phase', phase: 'starting', label: '启动 Claude' }]
    })
    const { listExternalEventFiles } = await import('../lib/external-agent.js')
    const listed = listExternalEventFiles({ home: root, sessionId: 'mixed-cli', sessionDir })
    assert.equal(listed[0].cli, 'antigravity')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the effort setting reaches both CLIs and a per-call value wins over it', async () => {
  const { root, outDir } = await tempOut()
  try {
    const { createHash } = await import('node:crypto')
    const prompt = 'P'
    const sha12 = createHash('sha256').update(prompt).digest('hex').slice(0, 12)
    const seen = []
    const config = externalConfig()
    config.externalAgents.effortLevel = 'high'
    const resultOf = (cli) => ({
      structuredOutput: { cli },
      usage: null,
      costUsd: null,
      model: cli === 'antigravity' ? 'gemini-4-neon' : 'sonnet',
      durationMs: 1,
      ...(cli === 'antigravity' ? { thoughtLevel: 'high' } : {})
    })
    const tool = createExternalAgentTool({
      getConfig: () => ({
        ...config,
        externalAgents: {
          ...config.externalAgents,
          designer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon-high' },
          reviewer: { enabled: true, cli: 'claude', model: '' }
        }
      }),
      jobs: fakeJobs(),
      dshHome: root,
      runnerFactory: async (options) => {
        seen.push({ cli: 'claude', effort: options.effort })
        return resultOf('claude')
      },
      runnerFactories: {
        antigravity: () => async (options) => {
          seen.push({ cli: 'antigravity', effort: options.effort })
          return resultOf('antigravity')
        }
      }
    })
    const base = { prompt, promptSha12: sha12, schema: { type: 'object' }, cwd: root, outDir }
    // The global setting reaches both executors.
    await tool.execute({ ...base, role: 'designer' }, { agent: { id: 'a' } })
    assert.deepEqual(seen.at(-1), { cli: 'antigravity', effort: 'high' })
    await tool.execute({ ...base, role: 'reviewer' }, { agent: { id: 'a' } })
    assert.deepEqual(seen.at(-1), { cli: 'claude', effort: 'high' })
    // A per-call value wins over the global one, for both executors.
    await tool.execute({ ...base, role: 'designer', effortLevel: 'low' }, { agent: { id: 'a' } })
    assert.deepEqual(seen.at(-1), { cli: 'antigravity', effort: 'low' })
    await tool.execute({ ...base, role: 'reviewer', effortLevel: 'xhigh' }, { agent: { id: 'a' } })
    assert.deepEqual(seen.at(-1), { cli: 'claude', effort: 'xhigh' })
    // An empty setting travels as an empty string, never as a missing value.
    config.externalAgents.effortLevel = ''
    await tool.execute({ ...base, role: 'designer' }, { agent: { id: 'a' } })
    assert.deepEqual(seen.at(-1), { cli: 'antigravity', effort: '' })
    // The reported thought level travels with the tool result.
    const withThought = await tool.execute({ ...base, role: 'designer' }, { agent: { id: 'a' } })
    assert.equal(withThought.thoughtLevel, 'high')
    const claudeResult = await tool.execute({ ...base, role: 'reviewer' }, { agent: { id: 'a' } })
    assert.equal('thoughtLevel' in claudeResult, false, 'a Claude result keeps its old shape')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('an unsupported AntiGravity depth fails on its own and never falls back to Claude', async () => {
  const { root, outDir } = await tempOut()
  try {
    const { createHash } = await import('node:crypto')
    const { createAntiGravityRunner } = await import('../lib/antigravity-cli.js')
    const prompt = 'P'
    const sha12 = createHash('sha256').update(prompt).digest('hex').slice(0, 12)
    const calls = []
    let binaryResolved = 0
    const tool = createExternalAgentTool({
      getConfig: () => externalConfig({
        effortLevel: 'max',
        designer: { enabled: true, cli: 'antigravity', model: 'gemini-4-neon' }
      }),
      jobs: fakeJobs(),
      dshHome: root,
      runnerFactory: async () => {
        calls.push('claude')
        return { structuredOutput: {}, usage: null, costUsd: null, model: null, durationMs: 1 }
      },
      runnerFactories: {
        antigravity: () => createAntiGravityRunner({
          resolveBinary: () => { binaryResolved += 1; return null }
        })
      }
    })
    await assert.rejects(
      () => tool.execute({
        role: 'designer', prompt, promptSha12: sha12, schema: { type: 'object' }, cwd: root, outDir
      }, { agent: { id: 'agent-effort' } }),
      /不会自动降档/
    )
    assert.deepEqual(calls, [], 'the Claude runner is never used as a fallback')
    assert.equal(binaryResolved, 0, 'the CLI binary is never looked up for a refused setting')
    assert.deepEqual(await readdir(join(outDir, 'external')), [], 'a refused run writes no result file')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a cancel that lands after the turn publishes no result and settles one state', async () => {
  const { root, outDir } = await tempOut()
  try {
    const { createHash } = await import('node:crypto')
    let cancelRun = null
    let settledPromise = null
    const jobs = {
      start(spec) {
        const handle = {
          id: 'claude-1',
          append() {},
          updateProgress() {}
        }
        const run = spec.run(handle)
        cancelRun = run.cancel
        settledPromise = run.done
        return 'claude-1'
      },
      async wait() {
        const settled = await settledPromise
        return { ...settled, id: 'claude-1' }
      },
      kill() {}
    }
    const tool = createExternalAgentTool({
      getConfig: () => externalConfig(),
      jobs,
      dshHome: root,
      runnerFactory: async () => {
        // The turn succeeds, then the caller cancels before the result is out.
        await new Promise((resolveLater) => setTimeout(resolveLater, 20))
        cancelRun('caller cancelled')
        return { structuredOutput: { ok: true }, usage: null, costUsd: null, model: null, durationMs: 1 }
      }
    })
    const prompt = 'P'
    const sha12 = createHash('sha256').update(prompt).digest('hex').slice(0, 12)
    await assert.rejects(
      () => tool.execute({
        role: 'reviewer', prompt, promptSha12: sha12,
        schema: { type: 'object' }, cwd: root, outDir
      }, { agent: { id: 'agent-cancel' } }),
      /killed|cancelled/
    )
    assert.deepEqual(await readdir(join(outDir, 'external')), [], 'a cancelled run publishes no result')
    const archiveDir = join(root, 'slice-pipeline', 'claude-events', 'agent-cancel')
    const meta = JSON.parse(await readFile(join(archiveDir, 'claude-1.json'), 'utf8'))
    assert.equal(meta.status, 'killed', 'the sidecar records the same state as the job')
    const events = (await readFile(join(archiveDir, 'claude-1.ndjson'), 'utf8'))
      .split('\n').filter(Boolean).map((line) => JSON.parse(line))
    const terminal = events.filter((event) => event.t === 'done')
    assert.equal(terminal.length, 1, 'exactly one terminal event')
    assert.equal(terminal[0].status, 'killed')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('the result and the sidecar are published atomically, with no temp files left behind', async () => {
  const { root, outDir } = await tempOut()
  try {
    const { createHash } = await import('node:crypto')
    const tool = createExternalAgentTool({
      getConfig: () => externalConfig(),
      jobs: fakeJobs(),
      dshHome: root,
      runnerFactory: async () => ({ structuredOutput: { ok: true }, usage: null, costUsd: null, model: null, durationMs: 1 })
    })
    const prompt = 'P'
    const sha12 = createHash('sha256').update(prompt).digest('hex').slice(0, 12)
    const result = await tool.execute({
      role: 'designer', prompt, promptSha12: sha12,
      schema: { type: 'object' }, cwd: root, outDir
    }, { agent: { id: 'agent-atomic' } })
    const externalFiles = await readdir(join(outDir, 'external'))
    assert.deepEqual(externalFiles.filter((name) => name.includes('.tmp-')), [])
    assert.deepEqual(JSON.parse(await readFile(result.resultPath, 'utf8')), { ok: true })
    const archiveDir = join(root, 'slice-pipeline', 'claude-events', 'agent-atomic')
    const archiveFiles = await readdir(archiveDir)
    assert.deepEqual(archiveFiles.filter((name) => name.includes('.tmp-')), [])
    const meta = JSON.parse(await readFile(join(archiveDir, String(result.jobId) + '.json'), 'utf8'))
    assert.equal(meta.status, 'completed')
    assert.equal(meta.cli, 'claude')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a cancel that lands during the staging write leaves nothing published', async () => {
  const { root, outDir } = await tempOut()
  const fsPromises = (await import('node:fs/promises')).default
  const { syncBuiltinESMExports } = await import('node:module')
  const originalWriteFile = fsPromises.writeFile
  let cancelRun = null
  let settledPromise = null
  try {
    // The staging write is exactly the await window a cancel can land in.
    fsPromises.writeFile = async (path, data, options) => {
      if (String(path).includes('.tmp-')) cancelRun('caller cancelled')
      return originalWriteFile(path, data, options)
    }
    syncBuiltinESMExports()
    const jobs = {
      start(spec) {
        const handle = { id: 'claude-1', append() {}, updateProgress() {} }
        const run = spec.run(handle)
        cancelRun = run.cancel
        settledPromise = run.done
        return 'claude-1'
      },
      async wait() {
        const settled = await settledPromise
        return { ...settled, id: 'claude-1' }
      },
      kill() {}
    }
    const tool = createExternalAgentTool({
      getConfig: () => externalConfig(),
      jobs,
      dshHome: root,
      runnerFactory: async () => ({ structuredOutput: { ok: true }, usage: null, costUsd: null, model: null, durationMs: 1 })
    })
    const { createHash } = await import('node:crypto')
    const prompt = 'P'
    const sha12 = createHash('sha256').update(prompt).digest('hex').slice(0, 12)
    await assert.rejects(
      () => tool.execute({
        role: 'reviewer', prompt, promptSha12: sha12,
        schema: { type: 'object' }, cwd: root, outDir
      }, { agent: { id: 'agent-stage-cancel' } }),
      /killed|cancelled/
    )
    assert.deepEqual(await readdir(join(outDir, 'external')), [], 'no result and no staging file survive')
  } finally {
    fsPromises.writeFile = originalWriteFile
    syncBuiltinESMExports()
    await rm(root, { recursive: true, force: true })
  }
})

test('two runs of the same role in the same millisecond publish separate results', async () => {
  const { root, outDir } = await tempOut()
  const originalNow = Date.now
  try {
    Date.now = () => 1_700_000_000_000
    const { createHash } = await import('node:crypto')
    const tool = createExternalAgentTool({
      getConfig: () => externalConfig(),
      jobs: fakeJobs(),
      dshHome: root,
      runnerFactory: async ({ prompt }) => ({
        structuredOutput: { prompt }, usage: null, costUsd: null, model: null, durationMs: 1
      })
    })
    const run = (prompt) => {
      const sha12 = createHash('sha256').update(prompt).digest('hex').slice(0, 12)
      return tool.execute({
        role: 'reviewer', prompt, promptSha12: sha12,
        schema: { type: 'object' }, cwd: root, outDir
      }, { agent: { id: 'agent-concurrent' } })
    }
    const [first, second] = await Promise.all([run('turn-a'), run('turn-b')])
    assert.notEqual(first.resultPath, second.resultPath, 'each run owns its result path')
    assert.deepEqual(JSON.parse(await readFile(first.resultPath, 'utf8')), { prompt: 'turn-a' })
    assert.deepEqual(JSON.parse(await readFile(second.resultPath, 'utf8')), { prompt: 'turn-b' })
    const leftovers = (await readdir(join(outDir, 'external'))).filter((name) => name.includes('.tmp-'))
    assert.deepEqual(leftovers, [], 'no staging file is shared or left behind')
  } finally {
    Date.now = originalNow
    await rm(root, { recursive: true, force: true })
  }
})
