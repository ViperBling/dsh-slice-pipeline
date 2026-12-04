/**
 * Handing a result back from an external run: the receipt and the dispatch folder, a delivery from
 * another session, and what a refused delivery leaves behind. Dispatching and the design side stay
 * in slice-module-external-flow.test.js.
 */

import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { copyFile, mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { basename, join } from 'node:path'
import test from 'node:test'
import { fileURLToPath } from 'node:url'
import { createExternalAgentTool } from '../lib/external-agent.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { readModule } from '../lib/slice-module/store.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll,
  fakeAgentTeams,
  initParams,
  initRepo,
  outlineSlices,
  reviewFinding,
  reviewResult,
  tempDir,
  writeDelivery,
  writeFileIn
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const NOW = '2026-02-03T04:05:06.000Z'

/** Config with both external roles switched on, which the individual tests override. */
function configWith({ designer, reviewer } = {}) {
  return {
    roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
    reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
    externalAgents: {
      autoOpen: true,
      showThinking: true,
      sdkVersion: '0.3.287',
      maxTurns: 120,
      timeoutMinutes: 30,
      firstResponseTimeoutMinutes: 10,
      effortLevel: '',
      showThinkingSummaries: true,
      designer: { enabled: true, cli: 'claude', model: '', ...designer },
      reviewer: { enabled: true, cli: 'claude', model: '', ...reviewer }
    }
  }
}

/** A host tool table with the two built-in tools and `external_agent_run`. */
function toolTable({ external = true } = {}) {
  const definitions = new Map()
  definitions.set('subagent', {
    parameters: {
      type: 'object',
      properties: {
        prompt: { type: 'string' },
        name: { type: 'string' },
        description: { type: 'string' },
        cwd: { type: 'string' },
        provider: { type: 'string' },
        model: { type: 'string' },
        reasoning_effort: { type: 'string' }
      }
    }
  })
  definitions.set('send_message', {
    parameters: { type: 'object', properties: { agent: { type: 'string' }, message: { type: 'string' } } }
  })
  if (external) definitions.set('external_agent_run', { parameters: { type: 'object', properties: { role: { type: 'string' } } } })
  return { get: (name) => definitions.get(name) }
}

/** A jobs service with the shape `external_agent_run` uses. */
function fakeJobs() {
  const jobs = []
  let next = 1
  return {
    jobs,
    start(spec) {
      const id = 'job-' + next++
      const chunks = []
      let progress = ''
      const handle = {
        id,
        append(text, options) { chunks.push({ text, channel: options?.channel }) },
        updateProgress(line) { progress = line }
      }
      const run = spec.run(handle)
      jobs.push({ id, spec, chunks, progress: () => progress, run })
      return id
    },
    async wait(id) {
      const record = jobs.find((item) => item.id === id)
      const outcome = await record.run.done
      return { ...outcome, id }
    },
    kill() {}
  }
}

/** What a runner answers: a design when the schema asks for one, else the queued review. */
function answerOf(world, schema) {
  const required = Array.isArray(schema?.required) ? schema.required : []
  if (required.includes('designMd')) {
    if (world.design === null) throw new Error('这个测试没有排队设计结果')
    return world.design
  }
  if (world.review === null) throw new Error('这个测试没有排队审查结果')
  return world.review
}

/**
 * A whole world: a product repository, an approved two-slice outline, the Slice tool, the external
 * tool and a job service, wired the way the host wires them.
 */
async function setupWorld(t, options = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.js', 'export function compute(value) {\n  return value + 1\n}\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  const config = configWith(options)
  const tools = toolTable({ external: options.externalToolHidden !== true })
  const jobs = fakeJobs()
  const world = {
    root,
    repo,
    moduleDir,
    board,
    teams: board.teams,
    tools,
    jobs,
    config,
    design: null,
    review: null,
    calls: []
  }
  const runner = async (request) => {
    world.calls.push({ model: request.model, schema: request.schema, cwd: request.cwd })
    return {
      structuredOutput: answerOf(world, request.schema),
      usage: { inputTokens: 5, outputTokens: 5 },
      costUsd: 0.01,
      model: request.model || '默认模型',
      durationMs: 7
    }
  }
  const external = createExternalAgentTool({
    getConfig: () => world.config,
    jobs,
    dshHome: join(root, 'dsh'),
    runnerFactory: runner,
    runnerFactories: { antigravity: () => runner }
  })
  world.external = external
  world.runExternal = (args) => external.definition.execute(args, EXEC)
  world.tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => world.config,
    getTeams: () => world.teams,
    getTools: () => world.tools,
    now: () => NOW
  }).definition)
  world.slice = (params) => world.tool.execute(params, EXEC)
  const init = initParams(moduleDir, repo, {
    workspaces: [{
      name: 'main',
      vcs: 'git',
      root: repo,
      build: [],
      tests: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
    }]
  })
  await world.slice(init)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await world.slice({ action: 'outline-ingest', moduleDir, outlinePath })
  await world.slice({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' })
  return world
}

/** Queue the design the external Designer is about to answer with. */
function queueDesign(world, overrides = {}) {
  world.design = {
    designMd: `# 设计稿\n\n## 1. 要不要拆\n\n不拆。\n`,
    design: {
      focus: 'plugin-dev',
      focusReason: '只改插件自己',
      risk: 'medium',
      split: { needed: false, parts: [] },
      scope: ['src/'],
      risks: ['检查之后工作区又变了怎么办？'],
      verification: { commands: ['node -e "process.exit(0)"'], manual: ['看一遍报告'] },
      questions: [],
      ...overrides
    }
  }
  return world.design
}

/** Claim a task the way a child agent does. */
async function claimTask(teams, taskId) {
  const task = teams.getTask(EXEC.agent, taskId)
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
}

/** Complete a task the way a child agent does. */
async function completeTask(teams, taskId) {
  const task = teams.getTask(EXEC.agent, taskId)
  await teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'complete' })
}

/** Run the external design step and take the answer back. */
async function externalDesign(world, sliceId, overrides = {}) {
  queueDesign(world, overrides)
  const started = await world.slice({ action: 'slice-start', moduleDir: world.moduleDir, sliceId })
  assert.equal(started.ok, true, started.text ?? started.reason)
  assert.equal(started.externalDispatch.cli, world.config.externalAgents.designer.cli)
  const run = await world.runExternal(started.externalDispatch.args)
  assert.equal(run.ok, true, run.reason ?? run.text)
  const ingested = await world.slice({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId, resultPath: run.resultPath
  })
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  return { started, run, ingested }
}

/** Bring a Slice from an external design to `checked`. */
async function upToChecked(world, sliceId) {
  const designed = await externalDesign(world, sliceId)
  const confirmed = await world.slice({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId, userQuote: '按设计做'
  })
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  await claimTask(world.teams, confirmed.implTaskId)
  await writeFileIn(world.repo, 'src/logic.js', 'export function compute(value) {\n  return value + 2\n}\n')
  await writeDelivery(join(world.moduleDir, sliceId, 'results', `${sliceId}-impl.json`), {
    filesTouched: ['src/logic.js']
  })
  await completeTask(world.teams, confirmed.implTaskId)
  const checked = await world.slice({
    action: 'check',
    moduleDir: world.moduleDir,
    sliceId,
    resultPath: join(world.moduleDir, sliceId, 'results', `${sliceId}-impl.json`)
  })
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  return designed
}

test('a review result outside the dispatch folder or without a receipt is refused', async (t) => {
  const world = await setupWorld(t, { reviewer: { cli: 'claude' } })
  await upToChecked(world, 'S01')
  const rendered = await world.slice({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' })
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  world.review = reviewResult({ checklistSize: rendered.checklistSize, findings: [] })
  const oldStyle = join(world.moduleDir, 'S01', 'results', 'S01-R1.json')
  await mkdir(join(world.moduleDir, 'S01', 'results'), { recursive: true })
  await writeFile(oldStyle, JSON.stringify(world.review), 'utf8')
  await assert.rejects(
    () => world.slice({ action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: oldStyle }),
    /外部结果/
  )
  assert.equal((await readModule(world.moduleDir)).slices[0].reviews.at(-1).ingestedAt, null)
})

test('a review finding still opens a fix round that goes to the same built-in Tasker', async (t) => {
  const world = await setupWorld(t, { reviewer: { cli: 'antigravity' } })
  await upToChecked(world, 'S01')
  const rendered = await world.slice({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' })
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  world.review = reviewResult({
    checklistSize: rendered.checklistSize,
    findings: [reviewFinding({ severity: 'red', issue: '这里应该先判断空值', triggerPath: '传空值就崩' })]
  })
  const run = await world.runExternal(rendered.externalDispatch.args)
  const ingested = await world.slice({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: run.resultPath
  })
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.passed, false)
  assert.equal(ingested.counts.red, 1)
  assert.equal(ingested.dispatchHint.role, 'task')
  assert.match(ingested.dispatchMessage, /任务书在文件/)
  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'fixing')
})

test('the visible text carries the identical external arguments', async (t) => {
  const world = await setupWorld(t)
  queueDesign(world)
  const params = { action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }
  const result = await world.slice(params)
  const parts = world.tool.output.render(params, result)
  const text = parts.map((part) => part.text).join('\n')
  const line = text.split('\n').find((item) => item.startsWith('派发参数（原样传给 external_agent_run）：'))
  assert.ok(line !== undefined, text)
  assert.deepEqual(JSON.parse(line.slice(line.indexOf('：') + 1)), result.externalDispatch.args)
})

test('a result copied out of the dispatch folder is not this dispatch\'s delivery', async (t) => {
  const world = await setupWorld(t)
  queueDesign(world)
  const started = await world.slice({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' })
  const args = started.externalDispatch.args
  const run = await world.runExternal(args)
  assert.equal(run.ok, true, run.reason ?? run.text)
  // The same bytes under a subfolder of the dispatch's own external folder still keep the file name the
  // receipt names, but not its place.
  const nested = join(args.outDir, 'external', 'nested')
  await mkdir(nested, { recursive: true })
  const copy = join(nested, basename(run.resultPath))
  await copyFile(run.resultPath, copy)
  await assert.rejects(
    () => world.slice({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: copy }),
    /必须就是这次派发目录下宿主写的那一个文件/
  )
  // Once the real file is gone there is nothing left to accept, not even through the recorded path.
  await rm(run.resultPath)
  await assert.rejects(
    () => world.slice({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: run.resultPath }),
    /不是宿主写下的普通文件|读不到/
  )
  assert.equal((await readModule(world.moduleDir)).slices[0].designDispatch.ingestedAt, null)
})

test('another session cannot hand in a result of a dispatch it did not start', async (t) => {
  const world = await setupWorld(t)
  queueDesign(world)
  const started = await world.slice({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' })
  const run = await world.runExternal(started.externalDispatch.args)
  assert.equal(run.ok, true, run.reason ?? run.text)
  const other = { agent: { id: 'lead-2' } }
  await assert.rejects(
    () => world.tool.execute({
      action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: run.resultPath
    }, other),
    /另一个会话发起的/
  )
  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].designDispatch.ingestedAt, null)
  assert.equal(module.slices[0].status, 'designing')
  // The session that started the dispatch can still take it back.
  const ingested = await world.slice({
    action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: run.resultPath
  })
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
})

test('an external review waits for nothing: a changed work tree is refused before anything moves', async (t) => {
  const world = await setupWorld(t, { reviewer: { cli: 'claude' } })
  await upToChecked(world, 'S01')
  const rendered = await world.slice({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' })
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  world.review = reviewResult({ checklistSize: rendered.checklistSize, findings: [] })
  const run = await world.runExternal(rendered.externalDispatch.args)
  assert.equal(run.ok, true, run.reason ?? run.text)
  // The user saved another version of the Slice file and did not check it again.
  await writeFileIn(world.repo, 'src/logic.js', 'export function compute(value) {\n  return value + 9\n}\n')
  await assert.rejects(
    () => world.slice({
      action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: run.resultPath
    }),
    /工作区又变了/
  )
  const module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'reviewing')
  assert.equal(module.slices[0].reviews.at(-1).ingestedAt, null)
})

test('the implementation task book points at the design that was accepted', async (t) => {
  const world = await setupWorld(t)
  const designed = await externalDesign(world, 'S01')
  const confirmed = await world.slice({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  })
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  const accepted = (await readModule(world.moduleDir)).slices[0].design.md
  assert.ok(accepted.startsWith(join(world.moduleDir, 'S01', 'external-dispatch')), accepted)
  assert.equal(existsSync(accepted), true)
  assert.equal(await readFile(accepted, 'utf8'), designed.ingested ? world.design.designMd : '')
  const book = await readFile(confirmed.taskBookPath, 'utf8')
  assert.ok(book.includes(accepted), book)
  assert.equal(book.includes(join(world.moduleDir, 'S01', 'design.md')), false)
})

test('a board that refuses the completion keeps only the task, not the result, for a retry', async (t) => {
  const world = await setupWorld(t)
  const original = world.teams.updateTask.bind(world.teams)
  let refused = false
  world.teams.updateTask = async (caller, request) => {
    if (request?.action === 'complete' && refused === false) {
      refused = true
      throw new Error('任务板暂时不可用')
    }
    return original(caller, request)
  }
  const { ingested } = await externalDesign(world, 'S01')
  assert.match(ingested.text, /任务板暂时不可用/)
  let module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].status, 'designed')
  const pending = module.slices[0].pendingBoardTask
  assert.equal(typeof pending?.taskId, 'string', JSON.stringify(module.slices[0].pendingBoardTask))
  const designTask = world.teams.listTasks().find((task) => task.subject.includes('设计稿'))
  assert.notEqual(designTask.status, 'completed')
  // The retry finishes that one task and does not take the design back a second time.
  const retried = await world.slice({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' })
  assert.equal(retried.ok, true, retried.text ?? retried.reason)
  assert.equal(retried.retriedBoardTask, true)
  module = await readModule(world.moduleDir)
  assert.equal(module.slices[0].pendingBoardTask, undefined)
  assert.equal(world.teams.getTask(EXEC.agent, pending.taskId).status, 'completed')
})

test('a losing review ingest leaves no second fix task and no overwritten task book', async (t) => {
  const world = await setupWorld(t, { reviewer: { cli: 'claude' } })
  await upToChecked(world, 'S01')
  const rendered = await world.slice({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' })
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  world.review = reviewResult({
    checklistSize: rendered.checklistSize,
    findings: [reviewFinding({ severity: 'red', issue: '要修的问题', triggerPath: '传空值就崩' })]
  })
  const run = await world.runExternal(rendered.externalDispatch.args)
  assert.equal(run.ok, true, run.reason ?? run.text)
  const params = { action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: run.resultPath }
  const settled = await Promise.allSettled([world.slice(params), world.slice(params)])
  const accepted = settled.filter((item) => item.status === 'fulfilled').map((item) => item.value)
  assert.equal(accepted.length, 1, settled.map((item) => item.status).join('、'))
  const winner = accepted[0]
  const fixTasks = world.teams.listTasks().filter((task) => task.subject.includes('修复'))
  assert.equal(fixTasks.length, 1, fixTasks.map((task) => task.subject).join('、'))
  const book = await readFile(winner.taskBookPath, 'utf8')
  assert.ok(book.includes(winner.sha12), '任务书被落败的那次收件覆盖了')
  assert.ok(book.includes(String(winner.fixTaskId)), '任务书里的任务编号和任务板对不上')
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'fixing')
})
