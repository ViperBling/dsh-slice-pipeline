import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, relative } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  MAX_RESULT_CHARS, createPipelineTool, jobOutcome, probeSubagentOverrides, validateRunParams
} from '../lib/pipeline-tool.js'
import { createExternalAgentTool } from '../lib/external-agent.js'
import { readConfig } from '../lib/config.js'
import { ROLES, fakeModules } from './helpers/fixtures.js'

const ROOT = fileURLToPath(new URL('../', import.meta.url))
const SCRIPT_PATH = join(ROOT, 'skills', 'slice-pipeline', 'slice-pipeline.js')
const AsyncFunction = Object.getPrototypeOf(async function () {}).constructor
const sha12 = (text) => createHash('sha256').update(text).digest('hex').slice(0, 12)

const BASE = {
  roles: ROLES,
  modules: fakeModules(),
  reviewStandardPath: 'C:/p/docs/review/standard'
}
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

// 每片讨论记录（plan.json → slices[i].discussion）：brief / slice 阶段的门禁输入。
const DISCUSSION = {
  sliceId: 'S1',
  understanding: '本片只落地 S1 的接口增量与写入范围，不做跨片重构',
  decisions: [{ topic: '写入范围', decision: '只改 lib/x.js', reason: 'S1 边界内' }],
  rejected: [{ option: '顺手重构上游模块', reason: '超出本片范围' }],
  openQuestions: [],
  userConfirmed: true
}
const withDiscussion = (plan, discussion) => ({
  ...plan,
  slices: plan.slices.map((slice) => ({ ...slice, discussion }))
})
const PLAN_D = withDiscussion(PLAN, DISCUSSION)
const IMPL = {
  sliceId: 'S1',
  patchPath: 'C:/w/AIOut/t/S1.patch',
  docPath: 'C:/w/AIOut/t/S1-doc',
  verifyResult: 'exit 0'
}
const CONTEXT = { repoRoot: 'C:/w', outDir: 'C:/w/AIOut/t', taskName: 't' }
const SLICE_ARGS = { plan: PLAN, sliceId: 'S1', ...CONTEXT }

/** 0.9.0：为宿主 render-implement 的 design 溯源校验准备 design.json + designRef。 */
async function seedDesign(outDir, plan) {
  const details = plan.slices[0] && plan.slices[0].brief ? plan.slices[0].brief.details : ''
  const symbols = [...new Set(details.match(/[A-Za-z0-9_./-]+\.[A-Za-z0-9]+:\d+/g) || [])]
  const files = [...new Set(symbols.map((item) => item.replace(/:\d+$/, '')))]
  const designPlan = {
    ...plan,
    slices: plan.slices.map((slice) => ({
      ...slice,
      research: { symbols, files, forbidden: [], verify: ['exit 0'] }
    }))
  }
  const designRef = createHash('sha256').update(JSON.stringify(designPlan)).digest('hex')
  await mkdir(outDir, { recursive: true })
  await writeFile(join(outDir, 'design.json'), JSON.stringify({
    designRef, plan: designPlan, decisions: [], openQuestions: [], createdAt: 'test'
  }))
  return { ...plan, designRef }
}

/** Run the bundled workflow script with a scripted agent() double. */
async function runScript(args, responder) {
  const source = await readFile(SCRIPT_PATH, 'utf8')
  const calls = []
  const agent = async (prompt, opts = {}) => {
    calls.push({ prompt, opts })
    return responder(prompt, opts, calls)
  }
  const fn = new AsyncFunction('args', 'agent', 'phase', 'log', 'pipeline', 'parallel', source)
  try {
    const result = await fn(args, agent, () => {}, () => {}, async () => {}, async () => {})
    return { result, calls, error: null }
  } catch (error) {
    return { result: null, calls, error }
  }
}

/** Batch agent double used for the pre-S1 snapshot baseline. */
const passingAgent = (prompt, opts) => {
  const label = String(opts.label || '')
  if (label.startsWith('plan-review')) return { verdict: 'pass', findings: [], standardPath: ECHO }
  if (label.startsWith('design')) return PLAN
  if (label.startsWith('brief')) return BRIEF
  if (label.startsWith('impl')) return IMPL
  if (label.startsWith('code-review')) return { verdict: 'pass', findings: [], standardPath: ECHO }
  if (label.startsWith('fix')) return IMPL
  return null
}

/** Batch snapshot: labels / routes / schemas / prompts / result, hashed. */
function batchSnapshot(run) {
  const record = {
    calls: run.calls.map((call) => ({
      label: call.opts.label,
      provider: call.opts.provider,
      model: call.opts.model,
      schema: call.opts.schema ?? null,
      prompt: call.prompt
    })),
    result: run.result
  }
  return sha12(JSON.stringify(record))
}

/** Engine double that really executes the workflow script and reports the agent count. */
function workflowEngine(responder) {
  const runs = []
  return {
    runs,
    start(request) {
      const calls = []
      const run = {
        id: `run-${runs.length + 1}`,
        calls,
        disposed: 0,
        cancel() {},
        dispose: async () => { run.disposed += 1 }
      }
      runs.push(run)
      const agent = async (prompt, opts = {}) => {
        calls.push({ prompt, opts })
        return responder(prompt, opts, calls)
      }
      const fn = new AsyncFunction('args', 'agent', 'phase', 'log', 'pipeline', 'parallel', request.script)
      run.result = fn(request.args, agent, () => {}, () => {}, async () => {}, async () => {}).then(
        (value) => ({ stopReason: 'completed', agentsStarted: calls.length, value }),
        (error) => ({
          stopReason: 'error',
          error: String(error?.message ?? error),
          agentsStarted: calls.length
        })
      )
      return run
    }
  }
}

function realTool(engine, overrides = {}) {
  return createPipelineTool({
    pluginRoot: ROOT,
    getConfig: () => readConfig({}),
    engine,
    jobs: undefined,
    ...overrides
  })
}

const exec = (id) => ({ agent: { id }, signal: undefined })
const CONTEXT_PARAMS = { repoRoot: 'C:/w', outDir: 'C:/w/AIOut/t', taskName: 't' }
const PLAN_FILE = 'C:/w/AIOut/t/plan.json'
const BRIEF_FILE = 'C:/w/AIOut/t/brief.json'
const PATCH = 'C:/w/AIOut/t/S1.patch'
const DOC = 'C:/w/AIOut/t/S1-doc'

const VALID = {
  design: { mode: 'design', requirement: 'r', discussionDigest: 'd', ...CONTEXT_PARAMS },
  review: {
    mode: 'review', planFile: PLAN_FILE, sliceId: 'S1', briefFile: BRIEF_FILE,
    impl: { patchPath: PATCH, docPath: DOC, verifyResult: 'exit 0' },
    patchPath: PATCH, docPath: DOC, round: 1, userFeedback: '', preflight: 'git apply --check: exit 0',
    ...CONTEXT_PARAMS
  },
  'render-implement': {
    mode: 'render-implement', planFile: PLAN_FILE, sliceId: 'S1', briefFile: BRIEF_FILE,
    ...CONTEXT_PARAMS
  },
  'render-fix': {
    mode: 'render-fix', planFile: PLAN_FILE, sliceId: 'S1', briefFile: BRIEF_FILE,
    impl: { patchPath: PATCH, docPath: DOC, verifyResult: 'exit 0' },
    findings: { verdict: 'revise', findings: [] }, round: 1, userFeedback: '请改名',
    ...CONTEXT_PARAMS
  }
}

// ---------------------------------------------------------------------------
// Batch regression: prompts and returns must stay byte-identical to the pre-S1
// baseline (hashes recorded from the script before the stage modes were added).
// ---------------------------------------------------------------------------
test('batch plan-only prompts/result match the pre-S1 baseline', async () => {
  const run = await runScript(
    { ...BASE, mode: 'plan-only', requirement: 'r', stages: { plan: ['design', 'planReview'] } },
    passingAgent
  )
  assert.equal(run.error, null)
  assert.deepEqual(run.calls.map((call) => call.opts.label), ['design-plan'])
  // 基线已更新：design prompt 现在要求 designer 同轮产出每片 brief（不再由 Lead 代写）。
  assert.equal(batchSnapshot(run), 'de6e910fe5ab')
})

test('batch slice prompts/result match the pre-S1 baseline', async () => {
  const run = await runScript(
    {
      ...BASE, mode: 'slice', sliceId: 'S1', plan: PLAN_D,
      repoRoot: 'C:/w', workspace: 'C:/w-copy', outDir: 'C:/w/AIOut/t', taskName: 't'
    },
    passingAgent
  )
  assert.equal(run.error, null)
  assert.deepEqual(run.calls.map((call) => call.opts.label), ['impl:S1', 'code-review:S1'])
  // 基线已更新：IMPL_SCHEMA 明确修复轮 filesChanged / changedSymbols 只描述本轮 delta。
  assert.equal(batchSnapshot(run), '4e0a621a312f')
})

test('batch slice fix loop prompts/result match the pre-S1 baseline', async () => {
  let codeReviews = 0
  const responder = (prompt, opts) => {
    const label = String(opts.label || '')
    if (label.startsWith('code-review')) {
      codeReviews += 1
      return codeReviews === 1
        ? {
            verdict: 'revise',
            findings: [{ severity: 'red', file: 'lib/x.js', line: '1', issue: 'i', fix: 'f', evidence: 'e' }],
            standardPath: ECHO
          }
        : { verdict: 'pass', findings: [], standardPath: ECHO }
    }
    return passingAgent(prompt, opts)
  }
  const run = await runScript(
    { ...BASE, mode: 'slice', sliceId: 'S1', plan: PLAN_D, repoRoot: 'C:/w', outDir: 'C:/w/AIOut/t', taskName: 't' },
    responder
  )
  assert.equal(run.error, null)
  assert.deepEqual(run.calls.map((call) => call.opts.label),
    ['impl:S1', 'code-review:S1', 'fix-1:S1', 'code-review-fix-1:S1'])
  // 基线已更新：修复任务书要求按本轮 delta 填写文件与符号，不复制整片清单。
  assert.equal(batchSnapshot(run), 'e074f563e0d6')
})

// ---------------------------------------------------------------------------
// design mode: plan only, design-only schema variant, nextAction=ask-user.
// ---------------------------------------------------------------------------
test('design mode dispatches one planning agent and returns plan + decisions/openQuestions', async () => {
  const run = await runScript(
    { ...BASE, mode: 'design', requirement: 'r', discussionDigest: '已确认：直接实现 S1', ...CONTEXT },
    passingAgent
  )
  assert.equal(run.error, null)
  assert.equal(run.calls.length, 1)
  const [call] = run.calls
  assert.equal(call.opts.label, 'design-plan')
  assert.equal(call.opts.schema.required.includes('decisions'), true)
  assert.ok((call.opts.schema.properties.decisions.items.required).includes('topic'))
  assert.ok(call.prompt.includes('已确认：直接实现 S1'))
  assert.equal(call.prompt.includes('diagrams/standard.md'), false)
  assert.ok(call.prompt.includes('plan.summary ≤800 字'))
  const { result } = run
  assert.equal(result.ok, true)
  assert.equal(result.mode, 'design')
  assert.equal(result.nextAction, 'ask-user')
  assert.deepEqual(result.decisions, [])
  assert.deepEqual(result.openQuestions, [])
  assert.deepEqual(result.runContext, { repoRoot: 'C:/w', workspace: null, outDir: 'C:/w/AIOut/t', taskName: 't' })
  assert.equal(result.plan.summary, 's')
})

test('design schema variant is not baked into the batch PLAN_SCHEMA', async () => {
  const design = await runScript(
    { ...BASE, mode: 'design', requirement: 'r', discussionDigest: 'd', ...CONTEXT },
    passingAgent
  )
  assert.equal(design.calls[0].opts.schema.required.includes('decisions'), true)
  const batch = await runScript(
    { ...BASE, mode: 'plan-only', requirement: 'r', stages: { plan: ['design'] } },
    passingAgent
  )
  const batchSchema = batch.calls[0].opts.schema
  // 迷雾/出界是两种路径共用的必填产物；decisions/openQuestions 仍只属于 design 变体。
  assert.deepEqual(batchSchema.required, ['summary', 'interfaceContract', 'slices', 'notYetSpecified', 'outOfScope'])
  assert.ok(batchSchema.properties.notYetSpecified)
  assert.ok(batchSchema.properties.outOfScope)
  assert.equal(batchSchema.properties.decisions, undefined)
  assert.equal(batchSchema.properties.openQuestions, undefined)
})

test('design mode refuses to run without a discussion digest', async () => {
  const run = await runScript({ ...BASE, mode: 'design', requirement: 'r', ...CONTEXT }, passingAgent)
  assert.ok(run.error, 'expected a hard failure')
  assert.match(run.error.message, /design/)
  assert.match(run.error.message, /discussionDigest/)
  assert.equal(run.calls.length, 0)
})

// ---------------------------------------------------------------------------
// brief mode: brief only, briefReview skipped, nextAction=spawn-implementer.
// ---------------------------------------------------------------------------
test('brief mode returns the brief and records the skipped briefReview', async () => {
  const run = await runScript(
    { ...BASE, mode: 'brief', plan: PLAN_D, sliceId: 'S1', ...CONTEXT },
    passingAgent
  )
  assert.equal(run.error, null)
  assert.equal(run.calls.length, 1)
  assert.equal(run.calls[0].opts.label, 'brief:S1')
  assert.ok(run.calls[0].prompt.includes('## 本片讨论结论'), 'brief 必须带上本片讨论结论')
  assert.ok(run.calls[0].prompt.includes('只改 lib/x.js'))
  assert.ok(run.calls[0].prompt.includes('已否决的方案'))
  const { result } = run
  assert.equal(result.mode, 'brief')
  assert.deepEqual(result.brief, BRIEF)
  assert.deepEqual(result.sliceDiscussion, DISCUSSION)
  assert.deepEqual(result.openQuestions, [])
  assert.equal(result.briefReview, null)
  assert.equal(result.briefReviewSkipped, true)
  assert.equal(result.nextAction, 'spawn-implementer')
  assert.deepEqual(result.runContext, { repoRoot: 'C:/w', workspace: null, outDir: 'C:/w/AIOut/t', taskName: 't' })
})

test('unknown sliceId fails fast instead of rendering a placeholder brief', async () => {
  const run = await runScript(
    { ...BASE, mode: 'brief', plan: PLAN, sliceId: 'S9', ...CONTEXT },
    passingAgent
  )
  assert.ok(run.error)
  assert.match(run.error.message, /S9/)
  assert.equal(run.calls.length, 0)
})

// ---------------------------------------------------------------------------
// review mode: full code review with round / user feedback / preflight.
// ---------------------------------------------------------------------------
const reviewArgs = (extra = {}) => ({
  ...BASE, mode: 'review', plan: PLAN, sliceId: 'S1', brief: BRIEF, briefFile: BRIEF_FILE, impl: IMPL,
  patchPath: IMPL.patchPath, docPath: IMPL.docPath, round: 1, userFeedback: '', preflight: 'exit 0',
  ...CONTEXT, ...extra
})

test('review mode maps a clean review to deliver and carries the legacy field names', async () => {
  const run = await runScript(reviewArgs(), passingAgent)
  assert.equal(run.error, null)
  assert.equal(run.calls.length, 1)
  assert.equal(run.calls[0].opts.label, 'code-review:S1')
  assert.ok(run.calls[0].prompt.includes('round=1'))
  assert.ok(run.calls[0].prompt.includes('exit 0'))
  const { result } = run
  assert.equal(result.mode, 'review')
  assert.equal(result.codeReviewVerdict, 'pass')
  assert.equal(result.redCount, 0)
  assert.equal(result.fixExhausted, false)
  assert.equal(result.verifyResult, 'exit 0')
  assert.equal(result.nextAction, 'deliver')
  assert.equal(result.reviewAlignment.applied, true)
  assert.equal(result.reviewAlignment.briefPath, BRIEF_FILE)
})

test('review mode maps remaining red findings to send-fix', async () => {
  const red = () => ({
    verdict: 'revise',
    findings: [{ severity: 'red', file: 'lib/x.js', line: '1', issue: 'i', fix: 'f', evidence: 'e' }],
    standardPath: ECHO
  })
  const run = await runScript(reviewArgs(), red)
  assert.equal(run.error, null)
  assert.equal(run.result.redCount, 1)
  assert.equal(run.result.fixExhausted, false)
  assert.equal(run.result.nextAction, 'send-fix')
})

test('review mode normalizes external severity vocabularies', async () => {
  const reviewWith = (severity) => ({
    verdict: 'revise',
    findings: [{ severity, file: 'lib/x.js', line: '1', issue: 'i', fix: 'f', evidence: 'e' }],
    standardPath: ECHO
  })
  for (const severity of ['red', 'blocker', 'CRITICAL', 'major', 'P0', '严重', 'high-priority', 'must-fix', '🔴']) {
    const run = await runScript(reviewArgs(), () => reviewWith(severity))
    assert.equal(run.result.redCount, 1, severity)
  }
  for (const severity of ['yellow', 'minor', 'MINOR', 'nit', 'low', '提示', 'medium-priority', 'should-fix', '🟡', '🟢', 'unknown-ish']) {
    const run = await runScript(reviewArgs(), () => reviewWith(severity))
    assert.equal(run.result.redCount, 0, severity)
  }
})

test('review mode reports fixExhausted once the fix rounds are used up', async () => {
  const red = () => ({
    verdict: 'revise',
    findings: [{ severity: 'red', file: 'lib/x.js', line: '1', issue: 'i', fix: 'f', evidence: 'e' }],
    standardPath: ECHO
  })
  for (const [round, exhausted] of [[1, false], [3, false], [4, true]]) {
    const run = await runScript(reviewArgs({ round, userFeedback: 'u' }), red)
    assert.equal(run.result.round, round)
    assert.equal(run.result.fixRounds, round - 1)
    assert.equal(run.result.fixExhausted, exhausted, `round=${round}`)
  }
})

test('review mode asks for another review when the review agent fails', async () => {
  const run = await runScript(reviewArgs(), () => null)
  assert.equal(run.error, null)
  assert.equal(run.result.redCount, null)
  assert.equal(run.result.codeReviewVerdict, null)
  assert.equal(run.result.nextAction, 'review-again')
})

test('review mode passes user feedback and refuses an empty feedback on later rounds', async () => {
  const run = await runScript(reviewArgs({ round: 2, userFeedback: '把 X 改成 Y' }), passingAgent)
  assert.equal(run.error, null)
  assert.ok(run.calls[0].prompt.includes('把 X 改成 Y'))
  const empty = await runScript(reviewArgs({ round: 2, userFeedback: '' }), passingAgent)
  assert.ok(empty.error)
  assert.match(empty.error.message, /userFeedback/)
  assert.equal(empty.calls.length, 0)
})

// ---------------------------------------------------------------------------
// render-implement / render-fix: no dispatch, task book is the shared builder's output.
// ---------------------------------------------------------------------------
test('render-implement dispatches nothing and equals implementPrompt(fixture)', async () => {
  const rendered = await runScript(
    { ...BASE, mode: 'render-implement', plan: PLAN, sliceId: 'S1', brief: BRIEF, ...CONTEXT },
    passingAgent
  )
  assert.equal(rendered.error, null)
  assert.equal(rendered.calls.length, 0)
  assert.deepEqual(rendered.calls, [])

  const batch = await runScript(
    { ...BASE, mode: 'slice', plan: PLAN_D, sliceId: 'S1', stages: { slice: ['brief', 'implement'] }, ...CONTEXT },
    passingAgent
  )
  const implementPrompt = batch.calls.find((call) => call.opts.label === 'impl:S1').prompt
  assert.equal(rendered.result.prompt, implementPrompt)
  assert.equal(rendered.result.mode, 'render-implement')
  assert.deepEqual(rendered.result.runContext,
    { repoRoot: 'C:/w', workspace: null, outDir: 'C:/w/AIOut/t', taskName: 't' })
})

test('render-implement refuses to render placeholder text for an incomplete brief', async () => {
  const run = await runScript(
    { ...BASE, mode: 'render-implement', plan: PLAN, sliceId: 'S1', brief: { sliceId: 'S1', architecture: 'a' }, ...CONTEXT },
    passingAgent
  )
  assert.ok(run.error)
  assert.match(run.error.message, /details/)
  assert.equal(run.calls.length, 0)
})

test('render-fix renders the user feedback section ahead of the review findings', async () => {
  const findings = {
    verdict: 'revise',
    findings: [{ severity: 'red', file: 'lib/x.js', line: '1', issue: 'i', fix: 'f', evidence: 'e' }],
    standardPath: ECHO
  }
  const run = await runScript(
    {
      ...BASE, mode: 'render-fix', plan: PLAN, sliceId: 'S1', brief: BRIEF, impl: IMPL,
      findings, round: 1, userFeedback: '用户要求改名', ...CONTEXT
    },
    passingAgent
  )
  assert.equal(run.error, null)
  assert.equal(run.calls.length, 0)
  const { prompt } = run.result
  assert.ok(prompt.includes('## 用户意见（优先，最高优先级）'))
  assert.ok(prompt.includes('## 审查意见（findings，JSON，逐条处理）'))
  assert.ok(prompt.indexOf('用户要求改名') < prompt.indexOf('## 审查意见（findings，JSON，逐条处理）'))
  assert.ok(prompt.includes('以用户意见为准'))
  assert.ok(prompt.includes('第 1 轮修订'))
})

test('validateRunParams rejects an impl without the reviewable deliverables', () => {
  for (const mode of ['review', 'render-fix']) {
    const checked = validateRunParams({ ...VALID[mode], impl: {} })
    assert.equal(checked.ok, false, mode)
    assert.ok(checked.error.includes(mode), checked.error)
    assert.ok(checked.error.includes('patchPath'), checked.error)
    assert.ok(checked.error.includes('docPath'), checked.error)
  }
})

test('render-fix refuses to render placeholder paths for an incomplete impl', async () => {
  const run = await runScript(
    {
      ...BASE, mode: 'render-fix', plan: PLAN, sliceId: 'S1', brief: BRIEF,
      impl: { sliceId: 'S1', verifyResult: 'exit 0' },
      findings: { verdict: 'pass', findings: [] }, round: 1, userFeedback: 'u', ...CONTEXT
    },
    passingAgent
  )
  assert.ok(run.error)
  assert.match(run.error.message, /patchPath/)
  assert.equal(run.calls.length, 0)
})

// ---------------------------------------------------------------------------
// Host-side validation: required / forbidden params per mode.
// ---------------------------------------------------------------------------
test('validateRunParams accepts every stage mode with its required fields', () => {
  for (const [mode, params] of Object.entries(VALID)) {
    const checked = validateRunParams(params)
    assert.equal(checked.ok, true, `${mode}: ${checked.error}`)
    assert.deepEqual(checked.context.outDir, 'C:/w/AIOut/t')
  }
})

test('validateRunParams names the mode and every missing required field', () => {
  // planFile 可省略（宿主回落 <outDir>/plan.json）；impl / findings 可由 implPath / findingsPath 替代，
  // 因此它们不在必填清单里，改由下面的专门用例覆盖。
  const required = {
    design: ['requirement', 'discussionDigest'],
    review: ['sliceId', 'patchPath', 'docPath', 'round', 'userFeedback', 'preflight'],
    'render-implement': ['sliceId'],
    'render-fix': ['sliceId', 'round', 'userFeedback']
  }
  for (const [mode, fields] of Object.entries(required)) {
    for (const field of fields) {
      const params = { ...VALID[mode] }
      delete params[field]
      const checked = validateRunParams(params)
      assert.equal(checked.ok, false, `${mode} without ${field} must fail`)
      assert.ok(checked.error.includes(mode), `${mode}/${field}: ${checked.error}`)
      assert.ok(checked.error.includes(field), `${mode}/${field}: ${checked.error}`)
    }
  }
})

test('validateRunParams accepts implPath / findingsPath in place of impl / findings', () => {
  const review = { ...VALID.review }
  delete review.impl
  assert.equal(validateRunParams({ ...review, implPath: 'C:/w/AIOut/t/impl/S1-r1.json' }).ok, true)
  const fix = { ...VALID['render-fix'] }
  delete fix.impl
  delete fix.findings
  const checked = validateRunParams({
    ...fix,
    implPath: 'C:/w/AIOut/t/impl/S1-r1.json',
    findingsPath: 'C:/w/AIOut/t/reviews/S1-review-r1.json'
  })
  assert.equal(checked.ok, true, checked.error)
  // 对象与路径不能同时给，也不能两个都不给
  assert.match(String(validateRunParams({ ...VALID.review, implPath: 'x.json' }).error), /二选一/)
  const bare = { ...VALID['render-fix'] }
  delete bare.impl
  delete bare.findings
  assert.match(String(validateRunParams(bare).error), /impl 或 implPath/)
})

test('validateRunParams rejects forbidden params per mode', () => {
  const cases = [
    ['design', { sliceId: 'S1' }],
    ['design', { planFile: PLAN_FILE }],
    ['design', { impl: {} }],
    ['review', { requirement: 'r' }]
  ]
  for (const [mode, extra] of cases) {
    const checked = validateRunParams({ ...VALID[mode], ...extra })
    assert.equal(checked.ok, false, `${mode} + ${Object.keys(extra)}`)
    for (const key of Object.keys(extra)) {
      assert.ok(checked.error.includes(key), `${mode}/${key}: ${checked.error}`)
    }
  }
})

test('validateRunParams types the stage-only fields', () => {
  for (const bad of [
    { round: 0 },
    { round: 1.5 },
    { impl: 'json' },
    { findings: 5 },
    { runContext: 'ctx' },
    { preflight: 5 },
    { userFeedback: 5 }
  ]) {
    const checked = validateRunParams({ ...VALID.review, ...bad })
    assert.equal(checked.ok, false, JSON.stringify(bad))
    assert.ok(checked.error.includes(Object.keys(bad)[0]), checked.error)
  }
})

test('the removed brief agent mode is rejected by the tool entry', () => {
  const checked = validateRunParams({ mode: 'brief', planFile: PLAN_FILE, sliceId: 'S1' })
  assert.equal(checked.ok, false)
  assert.match(checked.error, /mode 必须是/)
})
test('validateRunParams rejects deliverable paths outside outDir', () => {
  const outside = validateRunParams({ ...VALID.review, patchPath: 'C:/elsewhere/S1.patch' })
  assert.equal(outside.ok, false)
  assert.match(outside.error, /patchPath/)
  assert.match(outside.error, /outDir/)
  const implOutside = validateRunParams({
    ...VALID.review, impl: { ...VALID.review.impl, patchPath: 'C:/elsewhere/S1.patch' }
  })
  assert.equal(implOutside.ok, false)
  assert.match(implOutside.error, /impl\.patchPath/)
  const traversal = validateRunParams({ ...VALID.review, docPath: 'C:/w/AIOut/t/../escape-doc' })
  assert.equal(traversal.ok, false)
})

test('validateRunParams compares the carried runContext field by field', () => {
  const carried = { repoRoot: 'C:/w', workspace: null, outDir: 'C:/w/AIOut/t', taskName: 't' }
  const inherited = validateRunParams({
    mode: 'review', planFile: PLAN_FILE, sliceId: 'S1', briefFile: BRIEF_FILE,
    impl: { patchPath: PATCH, docPath: DOC }, patchPath: PATCH, docPath: DOC,
    round: 1, userFeedback: '', preflight: 'ok', runContext: carried
  })
  assert.equal(inherited.ok, true, inherited.error)
  assert.deepEqual(inherited.context, carried)
  const conflict = validateRunParams({ ...VALID.review, outDir: 'C:/w/AIOut/other', runContext: carried })
  assert.equal(conflict.ok, false)
  assert.match(conflict.error, /runContext\.outDir/)
  const workspace = validateRunParams({
    ...VALID.design, runContext: { ...carried, workspace: 'C:/w-copy' }
  })
  assert.equal(workspace.ok, true, workspace.error)
  assert.equal(workspace.context.workspace, 'C:/w-copy')
})

test('validateRunParams keeps the batch modes exactly as before', () => {
  assert.deepEqual(validateRunParams({ mode: 'plan-only', requirement: 'r' }), { ok: true })
  assert.equal(validateRunParams({ mode: 'plan-only' }).ok, false)
  assert.equal(validateRunParams({ mode: 'slice', sliceId: 'S1', plan: { slices: [] } }).ok, true)
  assert.equal(validateRunParams({ mode: 'slice', sliceId: 'S1' }).ok, false)
  const badMode = validateRunParams({ mode: 'stage' })
  assert.equal(badMode.ok, false)
  for (const mode of ['plan-only', 'slice', 'design', 'review', 'render-implement', 'render-fix']) {
    assert.ok(badMode.error.includes(mode), mode)
  }
})

// ---------------------------------------------------------------------------
// Host-side execution: planFile/briefFile reads, agentsStarted, sha12, raw text.
// ---------------------------------------------------------------------------
test('render-implement host call reads the files, starts no agent and returns a raw prompt + sha12', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const planFile = join(dir, 'plan.json')
    const briefFile = join(dir, 'brief.json')
    await writeFile(planFile, JSON.stringify(await seedDesign(dir, PLAN)))
    await writeFile(briefFile, JSON.stringify(BRIEF))

    const engine = workflowEngine(passingAgent)
    const { definition } = realTool(engine)
    const out = await definition.execute({
      mode: 'render-implement', planFile, briefFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))

    assert.equal(out.kind, 'foreground')
    assert.equal(out.agentsStarted, 0)
    assert.equal(engine.runs[0].calls.length, 0)
    const result = out.result
    assert.equal(result.mode, 'render-implement')
    assert.equal(result.convergenceReminder, undefined, '提醒只给 Designer / Reviewer，不给 tasker')
    assert.equal(result.sha12, sha12(result.prompt))
    assert.deepEqual(result.runContext,
      { repoRoot: 'C:/w', workspace: null, outDir: dir, taskName: 't' })

    // Byte-identical to implementPrompt(fixture) from the batch slice path.
    const batchEngine = workflowEngine(passingAgent)
    await realTool(batchEngine, { getConfig: () => readConfig({ agentDispatchMode: 'workflow' }) }).definition.execute({
      mode: 'slice', plan: PLAN_D, sliceId: 'S1', stages: { slice: ['brief', 'implement'] }, ...CONTEXT_PARAMS, outDir: dir
    }, exec('a2'))
    const fixture = batchEngine.runs[0].calls.find((call) => call.opts.label === 'impl:S1').prompt
    assert.equal(result.prompt, fixture)

    // 回包不内联任务书全文：只给落盘路径、短派发消息、指纹与开头预览。
    const [block] = definition.output.render({}, out)
    assert.equal(block.text.includes(result.prompt), false, '任务书全文不得内联进回包')
    assert.ok(block.text.includes(result.taskBookPath))
    assert.ok(block.text.includes(result.dispatchMessage))
    assert.ok(block.text.includes(`sha12: ${result.sha12}`))
    assert.ok(block.text.includes(result.prompt.slice(0, 120)))
    // 全文只在文件里，且和 prompt 一致（前缀 + 指纹 + 契约）。
    assert.ok((await readFile(result.taskBookPath, 'utf8')).includes(result.prompt))
    const background = jobOutcome({ stopReason: 'completed', agentsStarted: 0, value: result })
    assert.equal(background.status, 'completed')
    assert.equal(background.result.includes(result.prompt), false)
    assert.ok(background.result.includes(result.taskBookPath))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('render-implement writes the task book to outDir/prompts and returns a short dispatch message', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-taskbook-'))
  try {
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(await seedDesign(dir, PLAN)))
    const engine = workflowEngine(passingAgent)
    const { definition } = realTool(engine)
    const out = await definition.execute({
      mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))

    const value = out.result
    const expected = join(dir, 'prompts', 'S1-implement.prompt.txt')
    assert.equal(value.taskBookPath, expected)
    const text = await readFile(value.taskBookPath, 'utf8')
    // 任务书文件自带全文 + 指纹 + 输出契约，子代理只 read 这一个文件就能开工。
    assert.ok(text.includes(value.prompt))
    assert.ok(text.includes(`sha12: ${value.sha12}`))
    // tasker 交付改成「写 payload 文件 + 只回路径」：上下文里不再出现整份 JSON。
    assert.ok(text.includes('交付时把结果写成 JSON 文件：' + value.implPayloadPath))
    assert.ok(text.includes('"implPath"'))
    // 派发消息只指路 + 指纹，不复述任务内容。
    assert.ok(value.dispatchMessage.includes(expected))
    assert.ok(value.dispatchMessage.includes(value.sha12))
    assert.equal(value.dispatchMessage.includes(value.prompt.slice(0, 80)), false)

    // 渲染文本只给「路径 + 短派发消息 + 预览」，不回内联全文。
    const [block] = definition.output.render({}, out)
    assert.ok(block.text.includes(value.dispatchMessage))
    assert.equal(block.text.includes(value.prompt), false, '任务书全文不得内联进回包')
    assert.ok(block.text.includes(value.promptPreview))
    assert.ok(block.text.indexOf(value.dispatchMessage) < block.text.indexOf(value.promptPreview))

    // 同一片同一轮重渲染落到同一路径，子代理读到的永远是最新版。
    const again = await definition.execute({
      mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a2'))
    assert.equal(again.result.taskBookPath, expected)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('render-fix task book lands at a round-scoped path so rounds never collide', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-taskbook-fix-'))
  try {
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(await seedDesign(dir, PLAN)))
    const { definition } = realTool(workflowEngine(passingAgent))
    const out = await definition.execute({
      mode: 'render-fix', planFile, sliceId: 'S1',
      impl: { ...IMPL, patchPath: join(dir, 'S1.patch'), docPath: join(dir, 'S1-doc') },
      findings: { verdict: 'revise', findings: [] },
      round: 2, userFeedback: '用户意见正文', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))
    assert.equal(out.result.taskBookPath, join(dir, 'prompts', 'S1-fix-r2.prompt.txt'))
    const text = await readFile(out.result.taskBookPath, 'utf8')
    assert.ok(text.includes('fixDeltaPath'))
    assert.ok(out.result.dispatchMessage.includes('S1-fix-r2.prompt.txt'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('render-fix host call renders both sections and starts no agent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const planFile = join(dir, 'plan.json')
    const briefFile = join(dir, 'brief.json')
    await writeFile(planFile, JSON.stringify(PLAN))
    await writeFile(briefFile, JSON.stringify(BRIEF))
    const engine = workflowEngine(passingAgent)
    const { definition } = realTool(engine)
    const out = await definition.execute({
      mode: 'render-fix', planFile, briefFile, sliceId: 'S1',
      impl: { ...IMPL, patchPath: join(dir, 'S1.patch'), docPath: join(dir, 'S1-doc') },
      findings: { verdict: 'revise', findings: [] },
      round: 1, userFeedback: '用户意见正文', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))
    assert.equal(out.agentsStarted, 0)
    assert.equal(engine.runs[0].calls.length, 0)
    assert.ok(out.result.prompt.includes('## 用户意见（优先，最高优先级）'))
    assert.ok(out.result.prompt.includes('用户意见正文'))
    // 宿主把 findings 落盘，任务书只给路径：整份 JSON 不进 prompt。
    const findingsPath = join(dir, 'reviews', 'S1-findings-r1.json')
    assert.ok(out.result.prompt.includes('## 审查意见（findings 文件，逐条处理）'))
    assert.ok(out.result.prompt.includes(findingsPath))
    assert.deepEqual(JSON.parse(await readFile(findingsPath, 'utf8')), { verdict: 'revise', findings: [] })
    assert.equal(out.result.sha12, sha12(out.result.prompt))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a long findings list lands on disk instead of blowing the task-book budget', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-fix-findings-'))
  try {
    const planFile = join(dir, 'plan.json')
    const briefFile = join(dir, 'brief.json')
    await writeFile(planFile, JSON.stringify(PLAN))
    await writeFile(briefFile, JSON.stringify(BRIEF))
    // 40 条带证据的 findings：内联就会把任务书顶过 MAX_RESULT_CHARS。
    const findings = {
      verdict: 'revise',
      standardPath: ECHO,
      findings: Array.from({ length: 40 }, (unused, index) => ({
        severity: 'yellow',
        category: 'defect',
        file: 'lib/x.js',
        line: String(index + 1),
        issue: 'i'.repeat(200),
        fix: 'f'.repeat(200),
        evidence: 'e'.repeat(200)
      }))
    }
    const inlineChars = JSON.stringify(findings, null, 2).length
    assert.ok(inlineChars > MAX_RESULT_CHARS, '用例前提：这份 findings 内联即超限（' + inlineChars + ' 字符）')
    const { definition } = realTool(workflowEngine(passingAgent))
    const out = await definition.execute({
      mode: 'render-fix', planFile, briefFile, sliceId: 'S1',
      impl: { ...IMPL, patchPath: join(dir, 'S1.patch'), docPath: join(dir, 'S1-doc') },
      findings, round: 1, userFeedback: '按意见收一遍', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))
    const prompt = out.result.prompt
    assert.ok(prompt.length < MAX_RESULT_CHARS, '任务书必须留在预算内：' + prompt.length)
    const findingsPath = join(dir, 'reviews', 'S1-findings-r1.json')
    assert.ok(prompt.includes(findingsPath), '任务书只给 findings 文件路径')
    assert.equal(prompt.includes('i'.repeat(200)), false, 'findings 正文不得内联进任务书')
    assert.deepEqual(JSON.parse(await readFile(findingsPath, 'utf8')), findings)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('implement and fix rounds never share one payload path', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-payload-path-'))
  try {
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(await seedDesign(dir, PLAN)))
    const { definition } = realTool(workflowEngine(passingAgent))
    const implement = await definition.execute({
      mode: 'render-implement', sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
    }, exec('lead'))
    // 修复轮同样从 round=1 起算：路径里必须有阶段名，否则会覆盖上面那个实现轮输入。
    const fix = await definition.execute({
      mode: 'render-fix', sliceId: 'S1', round: 1, userFeedback: '按意见改',
      impl: { ...IMPL, patchPath: join(dir, 'S1.patch'), docPath: join(dir, 'S1-doc') },
      findings: { verdict: 'revise', findings: [] },
      ...CONTEXT_PARAMS, outDir: dir
    }, exec('lead'))
    assert.equal(implement.result.implPayloadPath, join(dir, 'impl', 'S1-impl-r1.json'))
    assert.equal(fix.result.implPayloadPath, join(dir, 'impl', 'S1-fix-r1.json'))
    assert.notEqual(fix.result.implPayloadPath, implement.result.implPayloadPath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a missing required param fails before any engine start (no placeholder render)', async () => {
  const engine = workflowEngine(passingAgent)
  const { definition } = realTool(engine)
  await assert.rejects(
    () => definition.execute({ mode: 'render-implement', sliceId: 'S1', briefFile: BRIEF_FILE }, exec('a1')),
    (error) => {
      assert.match(error.message, /参数错误/)
      assert.match(error.message, /render-implement/)
      assert.match(error.message, /planFile/)
      return true
    }
  )
  assert.equal(engine.runs.length, 0)
})

test('an unreadable planFile fails before any engine start', async () => {
  const engine = workflowEngine(passingAgent)
  const { definition } = realTool(engine)
  await assert.rejects(
    () => definition.execute({
      mode: 'render-implement', planFile: join(tmpdir(), 'definitely-missing-plan.json'),
      sliceId: 'S1'
    }, exec('a1')),
    /planFile 读取失败/
  )
  assert.equal(engine.runs.length, 0)
})

test('a briefFile missing the architecture layer is rejected, not rendered as a placeholder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const planFile = join(dir, 'plan.json')
    const briefFile = join(dir, 'brief.json')
    await writeFile(planFile, JSON.stringify(PLAN))
    await writeFile(briefFile, JSON.stringify({ sliceId: 'S1', details: 'det' }))
    const engine = workflowEngine(passingAgent)
    const { definition } = realTool(engine)
    await assert.rejects(
      () => definition.execute({
        mode: 'render-implement', planFile, briefFile,
        sliceId: 'S1', ...CONTEXT_PARAMS
      }, exec('a1')),
      (error) => {
        assert.match(error.message, /architecture/)
        return true
      }
    )
    assert.equal(engine.runs.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('an oversized task book fails fast instead of being truncated', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const planFile = join(dir, 'plan.json')
    const hugePlan = {
      ...PLAN,
      slices: PLAN.slices.map((slice) => ({
        ...slice,
        brief: {
          sliceId: 'S1',
          architecture: 'arch',
          details: 'lib/x.js:1 加缓存；验证：exit 0；' + 'x'.repeat(MAX_RESULT_CHARS + 100),
          outOfScope: []
        }
      }))
    }
    await writeFile(planFile, JSON.stringify(await seedDesign(dir, hugePlan)))
    const engine = workflowEngine(passingAgent)
    const { definition, running } = realTool(engine)
    await assert.rejects(
      () => definition.execute({
        mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
      }, exec('a1')),
      (error) => {
        assert.match(error.message, /MAX_RESULT_CHARS/)
        assert.equal(/truncated/.test(error.message), false)
        return true
      }
    )
    assert.equal(engine.runs[0].disposed, 1)
    assert.equal(running.size, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('design and review host calls forward the stage params and return the documented fields', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const planFile = join(dir, 'plan.json')
    const briefPath = join(dir, 'brief.json')
    await writeFile(planFile, JSON.stringify(PLAN))
    await writeFile(briefPath, JSON.stringify(BRIEF))
    const engine = workflowEngine(passingAgent)
    const { definition } = realTool(engine, { getConfig: () => readConfig({ agentDispatchMode: 'workflow' }) })
    const design = await definition.execute({
      mode: 'design', requirement: 'r', discussionDigest: '已确认', ...CONTEXT_PARAMS
    }, exec('a1'))
    assert.equal(design.agentsStarted, 1)
    assert.equal(design.result.nextAction, 'ask-user')
    assert.deepEqual(design.result.openQuestions, [])
    assert.deepEqual(design.result.runContext,
      { repoRoot: 'C:/w', workspace: null, outDir: 'C:/w/AIOut/t', taskName: 't' })

    const review = await definition.execute({
      mode: 'review', planFile, briefFile: briefPath, sliceId: 'S1', impl: IMPL,
      patchPath: IMPL.patchPath, docPath: IMPL.docPath, round: 1, userFeedback: '',
      preflight: 'exit 0', ...CONTEXT_PARAMS
    }, exec('a2'))
    assert.equal(review.agentsStarted, 1)
    assert.equal(review.result.codeReviewVerdict, 'pass')
    assert.equal(review.result.redCount, 0)
    assert.equal(review.result.fixExhausted, false)
    assert.equal(review.result.nextAction, 'deliver')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 2026-11-03：brief 由主会话写入 plan.json；planReview/briefReview 归档
// ---------------------------------------------------------------------------
test('plan-only forwards discussionDigest to the design prompt', async () => {
  const run = await runScript(
    { ...BASE, mode: 'plan-only', requirement: 'r', discussionDigest: '已确认：只改 lib/x.js' },
    () => PLAN
  )
  assert.equal(run.error, null)
  assert.ok(run.calls[0].prompt.includes('已确认：只改 lib/x.js'))
})

test('batch slice fails fast when plan.json has no brief', async () => {
  const planNoBrief = {
    ...PLAN,
    slices: PLAN.slices.map((slice) => {
      const copy = { ...slice }
      delete copy.brief
      return copy
    })
  }
  const run = await runScript(
    { ...BASE, mode: 'slice', plan: planNoBrief, sliceId: 'S1', ...CONTEXT },
    passingAgent
  )
  assert.equal(run.error, null)
  assert.equal(run.result.ok, false)
  assert.equal(run.result.stage, 'brief')
  assert.match(run.result.reason, /plan\.json/)
  assert.equal(run.calls.length, 0)
})

test('render-implement renders from the brief embedded in plan.json (no briefFile)', async () => {
  const run = await runScript(
    { ...BASE, mode: 'render-implement', plan: PLAN, sliceId: 'S1', ...CONTEXT },
    passingAgent
  )
  assert.equal(run.error, null)
  assert.ok(run.result.prompt.includes(BRIEF.architecture))
  assert.equal(run.calls.length, 0)
})

test('render-implement rejects a brief that belongs to another slice', async () => {
  const run = await runScript(
    { ...BASE, mode: 'render-implement', plan: PLAN, sliceId: 'S1', brief: { ...BRIEF, sliceId: 'S2' }, ...CONTEXT },
    passingAgent
  )
  assert.ok(run.error)
  assert.match(run.error.message, /不一致/)
})

test('render-implement rejects a brief without file:line', async () => {
  const run = await runScript(
    { ...BASE, mode: 'render-implement', plan: PLAN, sliceId: 'S1', brief: { ...BRIEF, details: '改缓存；验证：exit 0' }, ...CONTEXT },
    passingAgent
  )
  assert.ok(run.error)
  assert.match(run.error.message, /file:line/)
})

test('render-implement rejects a brief without a verification command', async () => {
  const run = await runScript(
    { ...BASE, mode: 'render-implement', plan: PLAN, sliceId: 'S1', brief: { ...BRIEF, details: 'lib/x.js:42 加缓存' }, ...CONTEXT },
    passingAgent
  )
  assert.ok(run.error)
  assert.match(run.error.message, /验证命令/)
})

test('render-implement host call works without briefFile (brief from plan.json)', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(await seedDesign(dir, PLAN)))
    const engine = workflowEngine(passingAgent)
    const { definition } = realTool(engine)
    const out = await definition.execute({
      mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))
    assert.equal(out.agentsStarted, 0)
    assert.equal(engine.runs[0].calls.length, 0)
    assert.ok(out.result.prompt.includes(BRIEF.architecture))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('batch slice projects the plan brief even when the brief stage is trimmed', async () => {
  const run = await runScript(
    { ...BASE, mode: 'slice', plan: PLAN, sliceId: 'S1', stages: { slice: ['implement', 'codeReview'] }, ...CONTEXT },
    passingAgent
  )
  assert.equal(run.error, null)
  assert.deepEqual(run.calls.map((call) => call.opts.label), ['impl:S1', 'code-review:S1'])
  assert.ok(run.calls[0].prompt.includes(BRIEF.architecture))
})

test('batch slice refuses to implement without a plan brief even when the brief stage is trimmed', async () => {
  const planNoBrief = {
    ...PLAN,
    slices: PLAN.slices.map((slice) => {
      const copy = { ...slice }
      delete copy.brief
      return copy
    })
  }
  const run = await runScript(
    { ...BASE, mode: 'slice', plan: planNoBrief, sliceId: 'S1', stages: { slice: ['implement', 'codeReview'] }, ...CONTEXT },
    passingAgent
  )
  assert.equal(run.error, null)
  assert.equal(run.result.ok, false)
  assert.equal(run.result.stage, 'implement')
  assert.equal(run.calls.length, 0)
})

test('design schema requires a complete research block', async () => {
  const run = await runScript(
    { ...BASE, mode: 'design', requirement: 'r', discussionDigest: 'd' },
    () => ({ ...PLAN, decisions: [], openQuestions: [] })
  )
  const research = run.calls[0].opts.schema.properties.slices.items.properties.research
  assert.deepEqual(research.required, ['symbols', 'files', 'verify'])
  assert.ok(Array.isArray(research.properties.symbols.items.required))
})

test('batch slice rejects a plan brief that belongs to another slice', async () => {
  const planWrongBrief = {
    ...PLAN,
    slices: [{ ...PLAN.slices[0], brief: { ...BRIEF, sliceId: 'S2' } }]
  }
  const run = await runScript(
    { ...BASE, mode: 'slice', plan: planWrongBrief, sliceId: 'S1', ...CONTEXT },
    passingAgent
  )
  assert.ok(run.error)
  assert.match(run.error.message, /不一致/)
  assert.equal(run.calls.length, 0)
})

test('round-2 incremental review uses the focused prompt and schema', async () => {
  const previousReview = {
    round: 1,
    codeReview: {
      verdict: 'revise',
      findings: [{ severity: 'red', file: 'lib/x.js', line: '1', issue: '缓存未失效', fix: 'FIX_MARKER_SHOULD_NOT_APPEAR', evidence: 'EVIDENCE_MARKER_SHOULD_NOT_APPEAR' }]
    }
  }
  const run = await runScript({
    ...BASE, mode: 'review', plan: PLAN, sliceId: 'S1',
    impl: { ...IMPL, changedSymbols: ['cacheFn'] },
    patchPath: IMPL.patchPath, docPath: IMPL.docPath, round: 2, userFeedback: '修了缓存',
    preflight: 'exit 0', reviewScope: 'incremental', previousReview,
    deltaPath: 'C:/w/AIOut/t/S1-fix-r1.patch', ...CONTEXT
  }, () => ({
    verdict: 'pass',
    findings: [],
    standardPath: ECHO,
    previousFindings: [{ issue: '缓存未失效', file: 'lib/x.js', line: '1', status: 'resolved', evidence: 'lib/x.js:1' }]
  }))
  assert.equal(run.error, null)
  assert.equal(run.calls.length, 1)
  assert.ok(run.calls[0].prompt.includes('对账式复审'))
  assert.ok(run.calls[0].prompt.includes('缓存未失效'))
  assert.ok(run.calls[0].prompt.includes('S1-fix-r1.patch'))
  // 0.8.1：聚焦复审不喂上一轮模型输出原文（只给位置与问题）
  assert.equal(run.calls[0].prompt.includes('FIX_MARKER_SHOULD_NOT_APPEAR'), false)
  assert.equal(run.calls[0].prompt.includes('EVIDENCE_MARKER_SHOULD_NOT_APPEAR'), false)
  assert.ok(run.calls[0].prompt.includes('本次是代码质量与风险审查'))
  assert.ok(run.calls[0].prompt.includes('不要求复现'))
  assert.equal(run.calls[0].opts.schema.required.includes('previousFindings'), true)
  assert.equal(run.result.reviewScope, 'incremental')
  assert.equal(run.result.reviewAlignment, null)
  assert.equal(run.result.previousFindings[0].status, 'resolved')
})

test('incremental review rejects a previous review from the wrong round', async () => {
  const run = await runScript({
    ...BASE, mode: 'review', plan: PLAN, sliceId: 'S1', impl: IMPL,
    patchPath: IMPL.patchPath, docPath: IMPL.docPath, round: 2, userFeedback: '修了',
    preflight: 'exit 0', reviewScope: 'incremental',
    previousReview: { round: 0, codeReview: { verdict: 'pass', findings: [] } }, ...CONTEXT
  }, passingAgent)
  assert.ok(run.error)
  assert.match(run.error.message, /不一致/)
})

test('incremental review without previousReview fails fast', async () => {
  const run = await runScript({
    ...BASE, mode: 'review', plan: PLAN, sliceId: 'S1', impl: IMPL,
    patchPath: IMPL.patchPath, docPath: IMPL.docPath, round: 2, userFeedback: '修了',
    preflight: 'exit 0', reviewScope: 'incremental', ...CONTEXT
  }, passingAgent)
  assert.ok(run.error)
  assert.match(run.error.message, /previousReview/)
})

test('full review round 2 carries the upgrade reason', async () => {
  const run = await runScript({
    ...BASE, mode: 'review', plan: PLAN, sliceId: 'S1', impl: IMPL,
    patchPath: IMPL.patchPath, docPath: IMPL.docPath, round: 2, userFeedback: '修了',
    preflight: 'exit 0', reviewScope: 'full', upgradeReason: '变更符号 8 个（>6）', ...CONTEXT
  }, () => ({
    verdict: 'pass', findings: [], standardPath: ECHO, blindFindings: [], withdrawn: []
  }))
  assert.equal(run.error, null)
  assert.ok(run.calls[0].prompt.includes('本轮由增量复审升级为全量'))
  assert.ok(run.calls[0].prompt.includes('变更符号 8 个'))
  assert.ok(run.calls[0].prompt.includes('本轮必须重新执行完整十维审查'))
  assert.ok(run.calls[0].prompt.includes('不得把本轮缩成“只审这些条目”'))
  assert.equal(run.result.reviewScope, 'full')
  assert.equal(run.result.upgradeReason, '变更符号 8 个（>6）')
})

test('fix prompt asks for a delta patch and the new impl fields', async () => {
  let reviewCalls = 0
  const run = await runScript(
    { ...BASE, mode: 'slice', plan: PLAN_D, sliceId: 'S1', ...CONTEXT },
    (prompt, opts) => {
      const label = String(opts.label || '');
      if (label.startsWith('impl')) {
        return { sliceId: 'S1', patchPath: IMPL.patchPath, docPath: IMPL.docPath, verifyResult: 'exit 0' }
      }
      if (label.startsWith('code-review')) {
        reviewCalls += 1
        return reviewCalls === 1
          ? { verdict: 'revise', findings: [{ severity: 'red', file: 'lib/x.js', line: '1', issue: 'i', fix: 'f', evidence: 'e' }], standardPath: ECHO }
          : { verdict: 'pass', findings: [], standardPath: ECHO }
      }
      return { sliceId: 'S1', patchPath: IMPL.patchPath, docPath: IMPL.docPath, verifyResult: 'exit 0' }
    }
  )
  assert.equal(run.error, null)
  const fixCall = run.calls.find((call) => String(call.opts.label).startsWith('fix-1'))
  assert.ok(fixCall, 'fix stage must run')
  assert.ok(fixCall.prompt.includes('git stash create'))
  assert.ok(fixCall.prompt.includes('S1-fix-r1.patch'))
  assert.ok(fixCall.opts.schema.properties.changedSymbols)
  assert.ok(fixCall.opts.schema.properties.fixDeltaPath)
  // S2：最小修复约束与过度修复检查
  assert.ok(fixCall.prompt.includes('最小修复（硬约束）'))
  const implCall = run.calls.find((call) => String(call.opts.label).startsWith('impl'))
  assert.ok(implCall.prompt.includes('最小实现'))
  const reviewCall = run.calls.find((call) => String(call.opts.label).startsWith('code-review'))
  assert.ok(reviewCall.prompt.includes('over-fix'))
  const findingProps = reviewCall.opts.schema.properties.findings.items.properties
  assert.deepEqual(findingProps.category.enum, ['defect', 'over-fix', 'over-design', 'performance', 'slice-leak'])
  // 0.8.0：CPU/GPU 热路径清单移到运行时规范，prompt 只引用规范
  const runtime = await readFile(join(ROOT, 'docs', 'review', 'review-standard.md'), 'utf8')
  assert.ok(reviewCall.prompt.includes('十维清单'))
  assert.ok(runtime.includes('CPU 热路径'))
  assert.ok(runtime.includes('GPU 热路径'))
  assert.ok(runtime.includes('可能影响性能'))
  assert.ok(implCall.prompt.includes('最小防御'))
  assert.ok(fixCall.prompt.includes('最小防御'))
})

test('prompts cite the injected plain-language path (S3)', async () => {
  const plain = 'C:/p/docs/shared/plain-language.md'
  const run = await runScript({
    ...BASE, mode: 'design', requirement: 'r', discussionDigest: 'd', plainLanguagePath: plain,
    repoRoot: 'C:/w', outDir: 'C:/w/AIOut/t', taskName: 't'
  }, () => PLAN)
  assert.equal(run.error, null)
  assert.ok(run.calls[0].prompt.includes('产出语言规范'))
  assert.ok(run.calls[0].prompt.includes(plain))
})

// ---------------------------------------------------------------------------
// 0.9.0：design 溯源（designRef + design.json + brief research 引用）
// ---------------------------------------------------------------------------
test('design host call persists design.json and returns designRef', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const engine = workflowEngine(passingAgent)
    const { definition } = realTool(engine, { getConfig: () => readConfig({ agentDispatchMode: 'workflow' }) })
    const out = await definition.execute({
      mode: 'design', requirement: 'r', discussionDigest: '已确认', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))
    assert.match(out.result.designRef, /^[0-9a-f]{64}$/)
    assert.equal(out.result.designPath, join(dir, 'design.json'))
    const saved = JSON.parse(await readFile(join(dir, 'design.json'), 'utf8'))
    assert.equal(saved.designRef, out.result.designRef)
    assert.equal(saved.plan.slices[0].id, 'S1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('render-implement rejects a plan without designRef', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(PLAN))
    const { definition } = realTool(workflowEngine(passingAgent))
    await assert.rejects(
      () => definition.execute({
        mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
      }, exec('a1')),
      /designRef/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('render-implement rejects slices edited after design', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const planFile = join(dir, 'plan.json')
    const seeded = await seedDesign(dir, PLAN)
    const tampered = {
      ...seeded,
      slices: [{ ...seeded.slices[0], title: 'T2' }]
    }
    await writeFile(planFile, JSON.stringify(tampered))
    const { definition } = realTool(workflowEngine(passingAgent))
    await assert.rejects(
      () => definition.execute({
        mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
      }, exec('a1')),
      /不一致/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('render-implement rejects a brief that ignores design research', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const planFile = join(dir, 'plan.json')
    const seeded = await seedDesign(dir, PLAN)
    const plan = {
      ...seeded,
      slices: [{
        ...seeded.slices[0],
        brief: { ...BRIEF, details: 'lib/y.js:7 加缓存；验证：exit 0' }
      }]
    }
    await writeFile(planFile, JSON.stringify(plan))
    const { definition } = realTool(workflowEngine(passingAgent))
    await assert.rejects(
      () => definition.execute({
        mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
      }, exec('a1')),
      /research/
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('designProvenance=off keeps legacy plans renderable', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(PLAN))
    const definition = createPipelineTool({
      pluginRoot: ROOT,
      getConfig: () => readConfig({ designProvenance: 'off' }),
      engine: workflowEngine(passingAgent),
      jobs: undefined
    }).definition
    const out = await definition.execute({
      mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))
    assert.equal(out.result.mode, 'render-implement')
    assert.ok(out.result.prompt.includes(BRIEF.architecture))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

// ---------------------------------------------------------------------------
// 0.10.0：Lead 侧 subagent 复审（renderReview / codeReview）
// ---------------------------------------------------------------------------
test('renderReview returns the review task book without dispatching an agent', async () => {
  const run = await runScript({
    ...BASE, mode: 'review', plan: PLAN, sliceId: 'S1', impl: IMPL,
    patchPath: IMPL.patchPath, docPath: IMPL.docPath, round: 1, userFeedback: '',
    preflight: 'exit 0', renderReview: true, reviewPackage: { path: 'pkg.md', mode: 'full' }, ...CONTEXT
  }, passingAgent)
  assert.equal(run.error, null)
  assert.equal(run.calls.length, 0)
  assert.equal(run.result.mode, 'review-render')
  assert.equal(run.result.schemaName, 'ALIGNED_REVIEW_SCHEMA')
  assert.ok(run.result.prompt.includes('最终只输出一个 JSON'))
  assert.ok(run.result.prompt.includes('.payload.json'))
  assert.ok(run.result.prompt.includes('reviewPath'))
  assert.ok(run.result.prompt.includes('两段式审查'))
})

test('renderReview carries outputSchema and the external flag for the external reviewer', async () => {
  const run = await runScript({
    ...BASE, mode: 'review', plan: PLAN, sliceId: 'S1', impl: IMPL,
    patchPath: IMPL.patchPath, docPath: IMPL.docPath, round: 1, userFeedback: '',
    preflight: 'exit 0', renderReview: true, ...CONTEXT,
    externalAgents: { reviewer: { enabled: true } }
  }, passingAgent)
  assert.equal(run.error, null)
  assert.equal(run.result.external, true)
  assert.equal(run.result.schemaName, 'ALIGNED_REVIEW_SCHEMA')
  assert.equal(run.result.outputSchema.type, 'object')
  assert.ok(Array.isArray(run.result.outputSchema.required))
  assert.ok(run.result.prompt.includes('不写文件'), 'external task book must not ask for a payload file')
})

test('codeReview ingest computes redCount/nextAction without dispatching an agent', async () => {
  const run = await runScript({
    ...BASE, mode: 'review', plan: PLAN, sliceId: 'S1', impl: IMPL,
    patchPath: IMPL.patchPath, docPath: IMPL.docPath, round: 1, userFeedback: '',
    preflight: 'exit 0', ...CONTEXT,
    codeReview: {
      verdict: 'revise', standardPath: ECHO, blindFindings: [], withdrawn: [],
      findings: [{ severity: 'red', file: 'lib/x.js', line: '1', issue: 'i', fix: 'f', evidence: 'e', source: 'blind' }]
    }
  }, passingAgent)
  assert.equal(run.error, null)
  assert.equal(run.calls.length, 0)
  assert.equal(run.result.reviewScope, 'full')
  assert.equal(run.result.redCount, 1)
  assert.equal(run.result.nextAction, 'send-fix')
})

test('host renderReview returns prompt + sha12 + reviewer effort and starts no agent', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    await writeFile(patchPath, 'diff --git a/lib/x.js b/lib/x.js\n')
    await writeFile(docPath, '## 1. 目标与范围\n范围\n## 2. 接口与行为变更\n接口\n## 3. 关键设计说明\n设计\n## 4. 验证记录\n验证\n')
    await writeFile(planFile, JSON.stringify(PLAN))
    const engine = workflowEngine(passingAgent)
    const definition = createPipelineTool({
      pluginRoot: ROOT,
      getConfig: () => readConfig({ reasoningEfforts: { reviewer: 'max' } }),
      engine,
      jobs: undefined
    }).definition
    const out = await definition.execute({
      mode: 'review', renderReview: true, planFile, sliceId: 'S1', impl: { patchPath, docPath, verifyResult: 'exit 0' },
      patchPath, docPath, round: 1, userFeedback: '', preflight: 'exit 0',
      ...CONTEXT_PARAMS, outDir
    }, exec('a1'))
    assert.equal(out.agentsStarted, 0)
    assert.equal(engine.runs[0].calls.length, 0)
    assert.ok(out.result.prompt.includes('最终只输出一个 JSON'))
    assert.ok(out.result.reviewPackage, 'renderReview must build a review package')
    assert.equal(out.result.reviewPackage.docMode, 'trimmed')
    assert.ok(out.result.reviewPackage.path.startsWith(join(outDir, 'reviews')))
    assert.ok(out.result.prompt.includes(out.result.reviewPackage.path))
    assert.equal(out.result.sha12, sha12(out.result.prompt))
    assert.equal(out.result.reasoningEffort, 'max')
    assert.equal(out.result.convergenceReminder.intervalMinutes, 20)
    assert.equal(out.result.convergenceReminder.timer.args.command, 'Start-Sleep -Seconds 1200')
    // 派发参数必须成组给出：provider/model/effort 三者一起，或一个都不给。
    const hint = out.result.dispatchHint
    assert.equal(hint.role, 'reviewer')
    assert.equal(hint.reasoningEffort, 'max')
    assert.ok(hint.provider && hint.model, 'dispatchHint 要带上该角色的 provider/model')
    assert.match(hint.example, /provider: .+, model: .+, reasoning_effort: 'max'/)
    assert.match(hint.rule, /成组/)
    assert.equal(hint.modelSelectionExposed, null, '没有探测依赖时必须如实报「未探测到」')
    assert.equal(hint.guidance, 'try-pass-all')
    const [block] = definition.output.render({}, out)
    assert.ok(block.text.includes('派发结论：'), '模型可见文本要写明派发结论')
    assert.ok(block.text.includes('先试成组传'), '未探测到时要给「先试成组」的降级路径')
    assert.ok(block.text.includes(`reasoning_effort=${hint.reasoningEffort}`))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('external reviewer omits the Lead convergence reminder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-external-review-reminder-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    await writeFile(patchPath, 'diff --git a/lib/x.js b/lib/x.js\n')
    await writeFile(docPath, '# 薄文档')
    await writeFile(planFile, JSON.stringify(PLAN))
    const definition = createPipelineTool({
      pluginRoot: ROOT,
      getConfig: () => readConfig({
        convergenceReminderMinutes: 20,
        externalAgents: { reviewer: { enabled: true, cli: 'claude', model: '' } }
      }),
      engine: workflowEngine(passingAgent),
      jobs: undefined
    }).definition
    const out = await definition.execute({
      mode: 'review', renderReview: true, planFile, sliceId: 'S1',
      impl: { patchPath, docPath, verifyResult: 'exit 0' },
      patchPath, docPath, round: 1, userFeedback: '', preflight: 'exit 0',
      ...CONTEXT_PARAMS, outDir
    }, exec('external-review'))
    assert.equal(out.result.external, true)
    assert.equal(out.result.dispatchHint.channel, 'external_agent_run')
    assert.equal(out.result.convergenceReminder, undefined)
    const [block] = definition.output.render({}, out)
    assert.equal(block.text.includes('非 External 收敛提醒'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('every accepted parameter is declared in the model-facing parameters table', () => {
  const { definition } = realTool(workflowEngine(passingAgent))
  const declared = Object.keys(definition.parameters)
  for (const key of ['implPath', 'findingsPath', 'discussion', 'impl', 'findings', 'runContext', 'codeReview', 'codeDesign']) {
    assert.ok(declared.includes(key), `参数表缺少 ${key}：模型无从发现，coerceArguments 也不会归一它`)
  }
})

test('plan-only also receives the cross-task out-of-scope path', async () => {
  const { definition } = realTool(workflowEngine(passingAgent))
  const out = await definition.execute({
    mode: 'plan-only', requirement: '需求', repoRoot: 'C:/w', outDir: 'C:/w/AIOut/t', taskName: 't', dryRun: true
  }, exec('a1'))
  assert.equal(out.kind, 'dry-run')
  assert.equal(out.args.outOfScopePath, join('C:/w/AIOut', 'out-of-scope.md'))
})

test('implPath payload cannot smuggle deliverables outside outDir', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-implpath-out-'))
  try {
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(await seedDesign(dir, PLAN)))
    const implFile = join(dir, 'impl', 'S1-r1.json')
    await mkdir(join(dir, 'impl'), { recursive: true })
    await writeFile(implFile, JSON.stringify({
      sliceId: 'S1', patchPath: 'C:/Users/someone/evil.patch', docPath: join(dir, 'S1-doc.md'), verifyResult: 'exit 0'
    }))
    const engine = workflowEngine(passingAgent)
    const { definition } = realTool(engine)
    await assert.rejects(
      () => definition.execute({
        mode: 'review', planFile, sliceId: 'S1', implPath: implFile, renderReview: true,
        patchPath: join(dir, 'S1.patch'), docPath: join(dir, 'S1-doc.md'),
        round: 1, userFeedback: '', preflight: 'exit 0', ...CONTEXT_PARAMS, outDir: dir
      }, exec('a1')),
      (error) => {
        assert.match(String(error.message), /outDir/)
        return true
      }
    )
    assert.equal(engine.runs.length, 0, '越界的 payload 必须在起 workflow 之前被拒')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('discussion merge refuses to overwrite a plan outside outDir', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stage-disc-out-'))
  try {
    const outDir = join(root, 'task')
    await mkdir(outDir, { recursive: true })
    const outside = join(root, 'plan-outside.json')
    await writeFile(outside, JSON.stringify(await seedDesign(join(root, 'seed'), PLAN)))
    const before = await readFile(outside, 'utf8')
    const { definition } = realTool(workflowEngine(passingAgent))
    await assert.rejects(
      () => definition.execute({
        mode: 'render-implement', planFile: outside, sliceId: 'S1',
        discussion: DISCUSSION, ...CONTEXT_PARAMS, outDir
      }, exec('a1')),
      (error) => {
        assert.match(String(error.message), /outDir 内/)
        return true
      }
    )
    // 外部 plan 文件必须原样保留（逐字节）
    assert.equal(await readFile(outside, 'utf8'), before)
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a task book that cannot be written fails loudly instead of returning a useless result', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-book-fail-'))
  try {
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(await seedDesign(dir, PLAN)))
    // 用同名文件占住 prompts/，让 mkdir 失败
    await writeFile(join(dir, 'prompts'), 'not a directory')
    const engine = workflowEngine(passingAgent)
    const { definition } = realTool(engine)
    await assert.rejects(
      () => definition.execute({
        mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
      }, exec('a1')),
      (error) => {
        assert.match(String(error.message), /任务书落盘失败/)
        assert.match(String(error.message), /prompts/)
        return true
      }
    )
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('external designer gets an external_agent_run hint instead of subagent params', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-external-hint-'))
  try {
    const definition = createPipelineTool({
      pluginRoot: ROOT,
      getConfig: () => readConfig({ externalAgents: { designer: { enabled: true, cli: 'claude', model: '' } } }),
      engine: workflowEngine(passingAgent),
      jobs: undefined
    }).definition
    const out = await definition.execute({
      mode: 'design', requirement: '需求', discussionDigest: '已确认', renderDesign: true,
      ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))
    const hint = out.result.dispatchHint
    assert.equal(out.result.external, true)
    assert.equal(hint.channel, 'external_agent_run')
    assert.equal(hint.guidance, 'external')
    assert.equal(hint.provider, null, '外部通道不该给 subagent 的 provider')
    assert.match(hint.example, /external_agent_run/)
    assert.equal(out.result.convergenceReminder, undefined, 'External 不启用 Lead 收敛提醒')
    const [block] = definition.output.render({}, out)
    assert.equal(block.text.includes('subagent({'), false, '外部通道不得教模型用 subagent 派发')
    assert.equal(block.text.includes('非 External 收敛提醒'), false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('probeSubagentOverrides reads the scoped definition and never guesses', () => {
  const agent = { id: 'a1' }
  const withParams = (parameters) => ({ get: (name, scope) => (name === 'subagent' && scope === agent ? { parameters } : undefined) })
  // 原生工具：JSON Schema 的 properties
  assert.deepEqual(
    probeSubagentOverrides(withParams({ type: 'object', properties: { provider: {}, model: {}, reasoning_effort: {} } }), agent),
    { exposed: true }
  )
  // 只暴露部分参数 → 视为未暴露（成组缺失就整组不能传）
  assert.deepEqual(
    probeSubagentOverrides(withParams({ type: 'object', properties: { provider: {}, model: {} } }), agent),
    { exposed: false }
  )
  // 扁平作者方言写法也认
  assert.deepEqual(probeSubagentOverrides(withParams({ provider: {}, model: {}, reasoning_effort: {} }), agent), { exposed: true })
  // 探不到就 null，不猜
  assert.deepEqual(probeSubagentOverrides(withParams({ type: 'object', properties: { prompt: {} } }), agent), { exposed: false })
  // 认不出的形状（allOf 包裹 / 只有 additionalProperties）不下 exposed:false，回 null 走「先试成组」
  assert.equal(
    probeSubagentOverrides(withParams({ type: 'object', allOf: [{ properties: { provider: {}, model: {}, reasoning_effort: {} } }] }), agent),
    null
  )
  assert.equal(probeSubagentOverrides(withParams({ type: 'object', additionalProperties: true }), agent), null)
  assert.equal(probeSubagentOverrides({ get: () => undefined }, agent), null)
  assert.equal(probeSubagentOverrides(undefined, agent), null)
  assert.equal(probeSubagentOverrides({}, agent), null)
  // 作用域不匹配（agent 不同）也探不到
  assert.equal(probeSubagentOverrides(withParams({ type: 'object', properties: { provider: {} } }), { id: 'other' }), null)
  // 定义读取抛错时不冒泡
  assert.equal(probeSubagentOverrides({ get: () => { throw new Error('boom') } }, agent), null)
})

test('dispatchHint follows the host probe: omit-all when subagent hides the override params', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-hint-probe-'))
  try {
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(await seedDesign(dir, PLAN)))
    const build = (probeSubagent) => createPipelineTool({
      pluginRoot: ROOT,
      getConfig: () => readConfig({ reasoningEfforts: { task: 'max' } }),
      engine: workflowEngine(passingAgent),
      jobs: undefined,
      probeSubagent
    }).definition

    const hidden = await build(() => ({ exposed: false })).execute({
      mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))
    assert.equal(hidden.result.dispatchHint.modelSelectionExposed, false)
    assert.equal(hidden.result.dispatchHint.guidance, 'omit-all')
    assert.equal(hidden.result.dispatchHint.example.includes('provider:'), false, '没暴露就别拼进示例')
    assert.equal(hidden.result.dispatchHint.reasoningEffort, 'max', '档位仍然如实报出来')
    const [hiddenBlock] = build(() => ({ exposed: false })).output.render({}, hidden)
    assert.ok(hiddenBlock.text.includes('整组省略'))

    const shown = await build(() => ({ exposed: true })).execute({
      mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a2'))
    assert.equal(shown.result.dispatchHint.modelSelectionExposed, true)
    assert.equal(shown.result.dispatchHint.guidance, 'pass-all')
    assert.match(shown.result.dispatchHint.example, /provider: .+, model: .+, reasoning_effort: 'max'/)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('dispatchHint omits reasoning_effort when the role has no configured effort', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-hint-nofeffort-'))
  try {
    const planFile = join(dir, 'plan.json')
    await writeFile(planFile, JSON.stringify(await seedDesign(dir, PLAN)))
    const definition = createPipelineTool({
      pluginRoot: ROOT,
      getConfig: () => readConfig({}),
      engine: workflowEngine(passingAgent),
      jobs: undefined
    }).definition
    const out = await definition.execute({
      mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))
    const hint = out.result.dispatchHint
    assert.equal(hint.role, 'task')
    assert.equal(hint.reasoningEffort, null)
    assert.equal(hint.example.includes('reasoning_effort'), false)
    assert.ok(hint.example.includes('provider:'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('round-1 review prompt hides the plan brief and research from the blind pass', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    const plan = {
      ...PLAN,
      slices: [{
        ...PLAN.slices[0],
        research: { symbols: ['SECRET_SYMBOL_7a'], files: [], forbidden: [], verify: [] },
        brief: { ...BRIEF, architecture: 'SECRET_ARCH_9f' }
      }]
    }
    await writeFile(patchPath, 'diff --git a/lib/x.js b/lib/x.js\n')
    await writeFile(docPath, '# doc')
    await writeFile(planFile, JSON.stringify(plan))
    const definition = createPipelineTool({
      pluginRoot: ROOT, getConfig: () => readConfig({}), engine: workflowEngine(passingAgent), jobs: undefined
    }).definition
    const out = await definition.execute({
      mode: 'review', renderReview: true, planFile, sliceId: 'S1',
      impl: { patchPath, docPath, verifyResult: 'exit 0' },
      patchPath, docPath, round: 1, userFeedback: '', preflight: 'exit 0',
      ...CONTEXT_PARAMS, outDir
    }, exec('a1'))
    assert.equal(out.result.prompt.includes('SECRET_ARCH_9f'), false)
    assert.equal(out.result.prompt.includes('SECRET_SYMBOL_7a'), false)
    assert.ok(out.result.prompt.includes('-brief-arch-r1.md'))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host codeReview ingest persists the review and returns nextAction', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    await writeFile(patchPath, 'diff --git a/lib/x.js b/lib/x.js\n')
    await writeFile(docPath, '# doc')
    await writeFile(planFile, JSON.stringify(PLAN))
    const definition = realTool(workflowEngine(passingAgent)).definition
    const out = await definition.execute({
      mode: 'review', planFile, sliceId: 'S1', impl: { patchPath, docPath, verifyResult: 'exit 0' }, patchPath, docPath,
      round: 1, userFeedback: '', preflight: 'exit 0', ...CONTEXT_PARAMS, outDir,
      codeReview: { verdict: 'pass', standardPath: ECHO, blindFindings: [], withdrawn: [], findings: [] }
    }, exec('a1'))
    assert.equal(out.agentsStarted, 0)
    assert.equal(out.result.redCount, 0)
    assert.equal(out.result.nextAction, 'deliver')
    const saved = JSON.parse(await readFile(join(outDir, 'reviews', 'S1-review-r1.json'), 'utf8'))
    assert.equal(saved.round, 1)
    assert.equal(saved.verdict, 'pass')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a persisted review hands its two-phase record to the next round', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-review-alignment-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    await writeFile(patchPath, 'diff --git a/lib/x.js b/lib/x.js\n')
    await writeFile(docPath, '# doc')
    await writeFile(planFile, JSON.stringify(PLAN))
    const seen = []
    const base = workflowEngine(passingAgent)
    const engine = { runs: base.runs, start(request) { seen.push(request.args); return base.start(request) } }
    const definition = realTool(engine).definition
    const reviewArgs = (extra) => ({
      mode: 'review', planFile, sliceId: 'S1', patchPath, docPath,
      round: 1, userFeedback: '', preflight: 'git apply --check: exit 0',
      impl: {
        sliceId: 'S1', patchPath, docPath, verifyResult: 'exit 0',
        filesChanged: 'lib/x.js', changedSymbols: [], contractChanged: false, scopeNote: '只按上一轮意见收敛'
      },
      codeReview: {
        verdict: 'revise', standardPath: ECHO, withdrawn: [],
        blindFindings: [{ severity: 'red', file: 'lib/x.js', line: '1', issue: 'i', fix: 'f', evidence: 'e', source: 'blind' }],
        findings: [{ severity: 'red', file: 'lib/x.js', line: '1', issue: 'i', fix: 'f', evidence: 'e', source: 'blind' }]
      },
      ...CONTEXT_PARAMS, outDir, ...extra
    })
    await definition.execute(reviewArgs(), exec('a1'))
    const saved = JSON.parse(await readFile(join(outDir, 'reviews', 'S1-review-r1.json'), 'utf8'))
    assert.equal(saved.round, 1)
    assert.equal(saved.reviewAlignment.applied, true, '落盘必须带两段式留痕')
    assert.equal(saved.reviewAlignment.blindFindingCount, 1)
    assert.equal(saved.reviewAlignment.withdrawnCount, 0)

    // 第二轮增量复审：宿主从同一份落盘结果读出上一轮的留痕再交给脚本。
    const deltaPath = join(outDir, 'S1-fix-r1.patch')
    await writeFile(deltaPath, [
      'diff --git a/lib/x.js b/lib/x.js',
      '--- a/lib/x.js',
      '+++ b/lib/x.js',
      '@@ -1 +1,2 @@',
      '+const value = 1'
    ].join('\n'))
    const second = await definition.execute(reviewArgs({
      round: 2, userFeedback: '再收一点',
      impl: {
        sliceId: 'S1', patchPath, docPath, verifyResult: 'exit 0', filesChanged: 'lib/x.js',
        changedSymbols: [], contractChanged: false, scopeNote: '只按上一轮意见收敛', fixDeltaPath: deltaPath
      },
      codeReview: { verdict: 'pass', standardPath: ECHO, findings: [], previousFindings: [] }
    }), exec('a2'))
    assert.equal(second.result.reviewScope, 'incremental')
    assert.equal(seen[1].previousReview.reviewAlignment.applied, true, '下一轮要能读到上一轮的两段式留痕')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host codeReview accepts {reviewPath} and writes the canonical envelope separately', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    const reviews = join(outDir, 'reviews')
    await mkdir(reviews, { recursive: true })
    await writeFile(patchPath, 'diff --git a/lib/x.js b/lib/x.js\n')
    await writeFile(docPath, '# doc')
    await writeFile(planFile, JSON.stringify(PLAN))
    const payload = join(reviews, 'S1-review-r1.payload.json')
    await writeFile(payload, JSON.stringify({
      verdict: 'revise', standardPath: ECHO, blindFindings: [], withdrawn: [],
      findings: [{ severity: 'red', file: 'lib/x.js', line: '1', issue: 'i', fix: 'f', evidence: 'e', source: 'blind' }]
    }))
    const definition = realTool(workflowEngine(passingAgent)).definition
    const out = await definition.execute({
      mode: 'review', planFile, sliceId: 'S1', impl: { patchPath, docPath, verifyResult: 'exit 0' }, patchPath, docPath,
      round: 1, userFeedback: '', preflight: 'exit 0', ...CONTEXT_PARAMS, outDir,
      codeReview: { reviewPath: payload }
    }, exec('a1'))
    assert.equal(out.result.redCount, 1)
    assert.equal(out.result.nextAction, 'send-fix')
    const canonical = JSON.parse(await readFile(join(reviews, 'S1-review-r1.json'), 'utf8'))
    assert.equal(canonical.round, 1)
    assert.equal(canonical.codeReview.verdict, 'revise')
    assert.equal(JSON.parse(await readFile(payload, 'utf8')).verdict, 'revise')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('reviewPath cannot be mixed with a full review payload', () => {
  const checked = validateRunParams({
    mode: 'review', planFile: 'C:/w/plan.json', sliceId: 'S1', impl: {}, patchPath: 'C:/w/S1.patch',
    docPath: 'C:/w/S1.md', round: 1, userFeedback: '', preflight: 'exit 0',
    codeReview: { reviewPath: 'C:/w/reviews/S1-review-r1.payload.json', verdict: 'pass' }
  })
  assert.equal(checked.ok, false)
  assert.match(checked.error, /不能与完整 review 字段混用/)
})

test('reviewPath outside outDir/reviews is rejected before the workflow starts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-modes-'))
  try {
    const outDir = dir
    const patchPath = join(dir, 'S1.patch')
    const docPath = join(dir, 'S1.md')
    const planFile = join(dir, 'plan.json')
    const outside = join(dir, 'outside.json')
    await writeFile(patchPath, 'diff --git a/lib/x.js b/lib/x.js\n')
    await writeFile(docPath, '# doc')
    await writeFile(planFile, JSON.stringify(PLAN))
    await writeFile(outside, JSON.stringify({ verdict: 'pass', standardPath: ECHO, findings: [] }))
    const definition = realTool(workflowEngine(passingAgent)).definition
    await assert.rejects(() => definition.execute({
      mode: 'review', planFile, sliceId: 'S1', impl: { patchPath, docPath, verifyResult: 'exit 0' }, patchPath, docPath,
      round: 1, userFeedback: '', preflight: 'exit 0', ...CONTEXT_PARAMS, outDir,
      codeReview: { reviewPath: outside }
    }, exec('a1')), /outDir\/reviews|必须位于/i)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('renderDesign returns an external task book without dispatching design agent', async () => {
  const run = await runScript({
    ...BASE, mode: 'design', requirement: '外部设计需求', discussionDigest: '已确认',
    renderDesign: true
  }, passingAgent)
  assert.equal(run.error, null)
  assert.equal(run.calls.length, 0)
  assert.equal(run.result.mode, 'design-render')
  assert.ok(run.result.prompt.includes('输出格式'))
  assert.ok(run.result.outputSchema)
  assert.equal(run.result.schemaName, 'DESIGN_PLAN_SCHEMA')
})

test('codeDesign ingests external plan JSON without dispatching design agent', async () => {
  const plan = {
    ...PLAN,
    slices: PLAN.slices.map((slice) => ({
      ...slice,
      research: { symbols: ['lib/x.js:42'], files: ['lib/x.js'], forbidden: [], verify: ['exit 0'] }
    }))
  }
  const run = await runScript({
    ...BASE, mode: 'design', requirement: '外部设计需求', discussionDigest: '已确认',
    codeDesign: plan
  }, passingAgent)
  assert.equal(run.error, null)
  assert.equal(run.calls.length, 0)
  assert.equal(run.result.mode, 'design')
  assert.equal(run.result.plan.slices[0].id, 'S1')
  assert.deepEqual(run.result.plan.slices[0].research.files, ['lib/x.js'])
})

test('codeDesign rejects malformed external output', async () => {
  const run = await runScript({
    ...BASE, mode: 'design', requirement: '外部设计需求', discussionDigest: '已确认',
    codeDesign: { summary: 's' }
  }, passingAgent)
  assert.ok(run.error)
  assert.match(String(run.error.message), /codeDesign/)
})

test('non-external renderDesign returns the designer task book for Lead dispatch', async () => {
  const run = await runScript({
    ...BASE, mode: 'design', requirement: '内部设计需求', discussionDigest: '已确认',
    renderDesign: true
  }, passingAgent)
  assert.equal(run.error, null)
  assert.equal(run.calls.length, 0)
  assert.equal(run.result.mode, 'design-render')
  assert.equal(run.result.external, false, '未启用外部 designer 时不得标记成外部任务书')
  assert.ok(run.result.prompt.includes('输出格式'))
  assert.ok(run.result.outputSchema.properties.slices.items.properties.brief, 'slices 里要有 brief')
  assert.equal(run.result.outputSchema.required.includes('notYetSpecified'), true)
  assert.equal(run.result.outputSchema.required.includes('outOfScope'), true)
})

test('host renderDesign returns effort, a stable task-book path and the configured reminder', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-design-effort-'))
  try {
    let convergenceReminderMinutes = 5
    const tool = createPipelineTool({
      pluginRoot: ROOT,
      getConfig: () => readConfig({ reasoningEfforts: { designer: 'max' }, convergenceReminderMinutes }),
      engine: workflowEngine(() => {
        throw new Error('renderDesign must not dispatch an agent')
      }),
      jobs: undefined
    })
    const out = await tool.definition.execute({
      mode: 'design', requirement: '内部设计需求', discussionDigest: '已确认',
      renderDesign: true, ...CONTEXT_PARAMS, outDir: dir
    }, exec('a-design'))
    const value = out.result
    assert.equal(value.reasoningEffort, 'max', 'designer 的 effort 要回传给 Lead')
    assert.equal(value.taskBookPath, join(dir, 'prompts', 'design.prompt.txt'))
    assert.ok(value.dispatchMessage.includes(value.sha12))
    assert.equal(value.convergenceReminder.intervalMinutes, 5)
    assert.equal(value.convergenceReminder.timer.args.command, 'Start-Sleep -Seconds 300')
    assert.equal(value.convergenceReminder.timer.args.run_in_background, true)
    assert.ok(value.convergenceReminder.messageTemplate.includes('【5 分钟收敛检查】'))
    const [block] = tool.definition.output.render({}, out)
    assert.ok(block.text.includes('非 External 收敛提醒（5 分钟）'))

    convergenceReminderMinutes = 0
    const disabled = await tool.definition.execute({
      mode: 'design', requirement: '内部设计需求', discussionDigest: '已确认',
      renderDesign: true, ...CONTEXT_PARAMS, outDir: dir
    }, exec('a-design-disabled'))
    assert.equal(disabled.result.convergenceReminder, undefined)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the whole stage path runs on host-written plan.json, discussion merge and payload paths', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-clean-lead-'))
  try {
    const { definition } = realTool(workflowEngine(() => {
      throw new Error('逐阶段渲染/回收不应派发 agent')
    }))
    const plan = {
      summary: 's',
      interfaceContract: 'c',
      slices: [{
        ...PLAN.slices[0],
        research: { symbols: ['lib/x.js:42', 'lib/y.js:7'], files: ['lib/x.js'], forbidden: [], verify: ['exit 0'] },
        brief: { sliceId: 'S1', architecture: 'arch', details: 'lib/x.js:42 加缓存；lib/y.js:7 读缓存；验证：exit 0', outOfScope: [] }
      }]
    }
    // ① design：Lead 只交 plan JSON，宿主落 design.json + plan.json，回包不含 plan
    const design = await definition.execute({
      mode: 'design', codeDesign: plan, ...CONTEXT_PARAMS, outDir: dir
    }, exec('lead'))
    assert.equal(design.result.plan, undefined)
    assert.equal(design.result.planOmitted, true)
    assert.ok(design.result.slices[0].hasBrief)

    // ② 本片讨论：Lead 只交讨论对象，宿主合进 plan.json 并回写
    const impl = await definition.execute({
      mode: 'render-implement', sliceId: 'S1', outDir: dir, repoRoot: 'C:/w', taskName: 't',
      discussion: DISCUSSION
    }, exec('lead'))
    assert.equal(impl.kind, 'foreground')
    const planDoc = JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8'))
    assert.equal(planDoc.slices[0].discussion.userConfirmed, true)
    assert.equal(impl.result.implPayloadPath, join(dir, 'impl', 'S1-impl-r1.json'))

    // ③ tasker 写 payload 文件，Lead 只拿路径回收
    const implPayload = {
      sliceId: 'S1',
      patchPath: join(dir, 'S1.patch'),
      patchLineCount: 12,
      docPath: join(dir, 'S1-doc.md'),
      filesChanged: ['lib/x.js'],
      verifyCommand: 'exit 0',
      verifyResult: 'exit 0',
      reverted: true,
      changedSymbols: ['cache'],
      contractChanged: false,
      scopeNote: '',
      fixDeltaPath: null
    }
    await mkdir(join(dir, 'impl'), { recursive: true })
    await writeFile(implPayload.patchPath, 'diff --git a/lib/x.js b/lib/x.js\n')
    await writeFile(implPayload.docPath, '# doc\n')
    await writeFile(impl.result.implPayloadPath, JSON.stringify(implPayload))

    const review = await definition.execute({
      mode: 'review', sliceId: 'S1', outDir: dir, repoRoot: 'C:/w', taskName: 't',
      implPath: impl.result.implPayloadPath,
      patchPath: implPayload.patchPath, docPath: implPayload.docPath,
      round: 1, userFeedback: '', preflight: 'git apply --check: exit 0',
      renderReview: true
    }, exec('lead'))
    assert.equal(review.result.mode, 'review-render')
    assert.ok(review.result.taskBookPath.endsWith(join('prompts', 'S1-review-r1.prompt.txt')))

    // ④ 复审：findings 走 review 落盘文件，Lead 只传路径
    await mkdir(join(dir, 'reviews'), { recursive: true })
    const reviewPath = join(dir, 'reviews', 'S1-review-r1.json')
    await writeFile(reviewPath, JSON.stringify({
      round: 1, sliceId: 'S1', verification: 'pipeline', codeReview: { verdict: 'revise', findings: [] }
    }))
    const fix = await definition.execute({
      mode: 'render-fix', sliceId: 'S1', outDir: dir, repoRoot: 'C:/w', taskName: 't',
      implPath: impl.result.implPayloadPath, findingsPath: reviewPath,
      round: 2, userFeedback: '再收一点'
    }, exec('lead'))
    assert.equal(fix.result.mode, 'render-fix')
    assert.ok(fix.result.prompt.includes('再收一点'))
    assert.equal(fix.result.implPayloadPath, join(dir, 'impl', 'S1-fix-r2.json'))
    // findings 走路径：宿主把拆完信封的正文另存一份，任务书只引这份文件，不复述 JSON 正文
    const findingsFile = join(dir, 'reviews', 'S1-findings-r2.json')
    assert.ok(fix.result.prompt.includes(findingsFile), '任务书必须引宿主写出的 findings 文件')
    assert.equal(fix.result.prompt.includes(reviewPath), false, '任务书不得引未拆信封的 review 文件')
    assert.deepEqual(JSON.parse(await readFile(findingsFile, 'utf8')), { verdict: 'revise', findings: [] })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('design render asks for fog/out-of-scope and points at the cross-task knowledge base', async () => {
  const run = await runScript({
    ...BASE, mode: 'design', requirement: '需求', discussionDigest: '已确认',
    renderDesign: true, outOfScopePath: 'C:/w/AIOut/out-of-scope.md'
  }, passingAgent)
  assert.equal(run.error, null)
  assert.equal(run.calls.length, 0)
  const prompt = run.result.prompt
  assert.ok(prompt.includes('notYetSpecified'))
  assert.ok(prompt.includes('outOfScope'))
  assert.ok(prompt.includes('C:/w/AIOut/out-of-scope.md'))
  assert.ok(prompt.includes('expand'), '宽改要按 expand–contract 三段切')
  assert.ok(prompt.includes('outOfScope'), 'brief 也要声明出界')
})

test('design ingest warns when the fog list is missing instead of passing silently', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-fog-missing-'))
  try {
    const plan = {
      summary: 's',
      interfaceContract: 'c',
      slices: [{
        ...PLAN.slices[0],
        research: { symbols: ['lib/x.js:42'], files: ['lib/x.js'], forbidden: [], verify: ['exit 0'] },
        brief: { ...BRIEF }
      }],
      outOfScope: []
    }
    const { definition } = realTool(workflowEngine(() => {
      throw new Error('codeDesign 不应派 agent')
    }))
    const out = await definition.execute({
      mode: 'design', codeDesign: plan, ...CONTEXT_PARAMS, outDir: dir, taskName: 't'
    }, exec('lead'))
    assert.equal(out.result.notYetSpecifiedCount, 0)
    assert.ok(out.result.warnings.some((line) => line.includes('notYetSpecified')),
      'designer 漏掉迷雾清单时必须给出告警：' + JSON.stringify(out.result.warnings))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('design ingest records fog/out-of-scope and maintains the cross-task knowledge base', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stage-oos-'))
  const dir = join(root, 'taskA')
  try {
    await mkdir(join(root, 'taskB'), { recursive: true })
    // 预置一份「被旧版本写坏」的知识库：文件头被当成段落重复了一次。
    await writeFile(join(root, 'out-of-scope.md'),
      '# 明确不做的需求（跨任务知识库）\n\n## # 明确不做的需求（跨任务知识库）\n\n## taskB\n\n- **旧主题**：早就拒了\n', 'utf8')
    const plan = {
      summary: 's',
      interfaceContract: 'c',
      slices: [{
        ...PLAN.slices[0],
        research: { symbols: ['lib/x.js:42'], files: ['lib/x.js'], forbidden: [], verify: ['exit 0'] },
        brief: { ...BRIEF }
      }],
      notYetSpecified: ['多语言提示要不要走 i18n 还没定'],
      outOfScope: [{ topic: '主题皮肤', reason: '不在本任务范围' }]
    }
    const { definition } = realTool(workflowEngine(() => {
      throw new Error('codeDesign 不应派 agent')
    }))
    const out = await definition.execute({
      mode: 'design', codeDesign: plan, ...CONTEXT_PARAMS, outDir: dir, taskName: 'taskA'
    }, exec('lead'))
    const value = out.result
    assert.equal(value.notYetSpecifiedCount, 1)
    assert.equal(value.outOfScopeCount, 1)
    assert.equal(value.outOfScopePath, join(root, 'out-of-scope.md'))
    const kb = await readFile(value.outOfScopePath, 'utf8')
    assert.ok(kb.includes('## taskA'))
    assert.ok(kb.includes('**主题皮肤**：不在本任务范围'))
    assert.ok(kb.includes('## taskB'), '其他任务段落必须保留')
    assert.ok(kb.includes('**旧主题**'))
    const renderOnce = kb
    // 幂等：重跑只替换本任务那段，不重复堆叠
    await definition.execute({
      mode: 'design',
      codeDesign: { ...plan, outOfScope: [{ topic: '主题皮肤', reason: '改过的理由' }] },
      ...CONTEXT_PARAMS, outDir: dir, taskName: 'taskA'
    }, exec('lead2'))
    const again = await readFile(value.outOfScopePath, 'utf8')
    assert.equal(again.split('## taskA').length - 1, 1, '本任务段落只能有一份')
    assert.ok(again.includes('改过的理由'))
    // 文件头不能被当成任务段落再写回（否则每跑一次多一段 `## # 明确不做的需求…`）。
    assert.equal(again.includes('## #'), false, '已写坏的伪段落在下次写入时自愈')
    assert.equal(kb.includes('## #'), false, '首次写入就要清掉历史损坏')
    assert.equal((again.match(/^## /gm) || []).length, 2, '只应有 taskA 与 taskB 两段')
    // 同一输入连跑三次，产物必须逐字节恒等。
    for (let round = 0; round < 3; round += 1) {
      await definition.execute({
        mode: 'design', codeDesign: plan, ...CONTEXT_PARAMS, outDir: dir, taskName: 'taskA'
      }, exec('lead-again-' + round))
    }
    assert.equal(await readFile(value.outOfScopePath, 'utf8'), renderOnce, '知识库写入必须幂等')
    assert.equal((again.match(/^# /gm) || []).length, 1, '固定头部只出现一次')
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('plan-only writes this task section into the cross-task knowledge base', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stage-plan-oos-'))
  const dir = join(root, 'taskA')
  try {
    const plan = {
      ...PLAN,
      notYetSpecified: ['多语言提示要不要走 i18n 还没定'],
      outOfScope: [{ topic: '主题皮肤', reason: '不在本任务范围' }]
    }
    const { definition } = realTool(workflowEngine((prompt, opts) => {
      if (String(opts.label || '').startsWith('design')) return plan
      throw new Error('plan-only 只应派发 design')
    }), { getConfig: () => readConfig({ agentDispatchMode: 'workflow' }) })
    const out = await definition.execute({
      mode: 'plan-only', requirement: '需求', ...CONTEXT_PARAMS, outDir: dir, taskName: 'taskA'
    }, exec('lead'))
    assert.equal(out.kind, 'foreground')
    assert.equal(out.result.outOfScopePath, join(root, 'out-of-scope.md'))
    assert.equal(out.result.outOfScopeCount, 1)
    const kb = await readFile(out.result.outOfScopePath, 'utf8')
    assert.ok(kb.includes('## taskA'))
    assert.ok(kb.includes('**主题皮肤**：不在本任务范围'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a background plan-only run also writes the knowledge base and reports its path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'stage-plan-oos-bg-'))
  const dir = join(root, 'taskA')
  try {
    const plan = {
      ...PLAN,
      notYetSpecified: [],
      outOfScope: [{ topic: '主题皮肤', reason: '不在本任务范围' }]
    }
    // 后台 job 只靠 done 回包说话：知识库路径必须出现在 job 结果文本里，Lead 才找得到。
    const started = []
    const jobs = {
      start(spec) {
        const handle = { id: 'job-1', append() {}, updateProgress() {} }
        started.push({ id: handle.id, run: spec.run(handle) })
        return handle.id
      },
      async wait(id) {
        const record = started.find((item) => item.id === id)
        return { ...(await record.run.done), id }
      },
      kill() {}
    }
    const { definition } = createPipelineTool({
      pluginRoot: ROOT,
      getConfig: () => readConfig({ agentDispatchMode: 'workflow' }),
      engine: workflowEngine((prompt, opts) => {
        if (String(opts.label || '').startsWith('design')) return plan
        throw new Error('plan-only 只应派发 design')
      }),
      jobs
    })
    const out = await definition.execute({
      mode: 'plan-only', requirement: '需求', run_in_background: true,
      ...CONTEXT_PARAMS, outDir: dir, taskName: 'taskA'
    }, exec('lead'))
    assert.equal(out.kind, 'background')
    const outcome = await jobs.wait(out.jobId)
    assert.equal(outcome.status, 'completed')
    const kbPath = join(root, 'out-of-scope.md')
    // 回包正文是 JSON，路径里的反斜杠被转义：按 JSON 转义后的形式比对。
    assert.ok(outcome.result.includes(JSON.stringify(kbPath).slice(1, -1)),
      '后台回包必须带知识库路径：' + outcome.result)
    const kb = await readFile(kbPath, 'utf8')
    assert.ok(kb.includes('## taskA'))
    assert.ok(kb.includes('**主题皮肤**：不在本任务范围'))
  } finally {
    await rm(root, { recursive: true, force: true })
  }
})

test('a brief without outOfScope is rejected instead of handing the implementer a blank cheque', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-brief-oos-'))
  try {
    const planFile = join(dir, 'plan.json')
    const withoutOos = {
      ...PLAN,
      slices: PLAN.slices.map((slice) => ({
        ...slice,
        brief: { sliceId: 'S1', architecture: 'arch', details: 'lib/x.js:42 加缓存；验证：exit 0' }
      }))
    }
    await writeFile(planFile, JSON.stringify(await seedDesign(dir, withoutOos)))
    const engine = workflowEngine(passingAgent)
    const { definition } = realTool(engine)
    await assert.rejects(
      () => definition.execute({
        mode: 'render-implement', planFile, sliceId: 'S1', ...CONTEXT_PARAMS, outDir: dir
      }, exec('a1')),
      (error) => {
        assert.match(String(error.message), /outOfScope/)
        return true
      }
    )
    assert.equal(engine.runs[0].calls.length, 0)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host codeDesign recovers the plan without requirement/discussionDigest and writes design.json', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-code-design-'))
  try {
    const plan = {
      summary: 's',
      interfaceContract: 'c',
      slices: [{
        ...PLAN.slices[0],
        research: { symbols: ['lib/x.js:42'], files: ['lib/x.js'], forbidden: [], verify: ['exit 0'] }
      }]
    }
    const engine = workflowEngine(() => {
      throw new Error('codeDesign must not dispatch an agent')
    })
    const { definition } = realTool(engine)
    const out = await definition.execute({
      mode: 'design', codeDesign: plan, ...CONTEXT_PARAMS, outDir: dir
    }, exec('a-design-ingest'))

    assert.equal(out.kind, 'foreground')
    assert.equal(engine.runs[0].calls.length, 0)
    const value = out.result
    assert.equal(value.mode, 'design')
    assert.equal(value.nextAction, 'ask-user')
    // 回包瘦身：不下发整份 plan，只给 designRef / 路径 / 切片清单。
    assert.equal(value.plan, undefined)
    assert.equal(value.planOmitted, true)
    assert.equal(value.slices[0].id, 'S1')
    // 宿主落盘 design.json + plan.json，render-implement 的溯源校验才通得过。
    const design = JSON.parse(await readFile(join(dir, 'design.json'), 'utf8'))
    assert.equal(design.designRef, value.designRef)
    assert.equal(design.plan.slices[0].id, 'S1')
    const planDoc = JSON.parse(await readFile(join(dir, 'plan.json'), 'utf8'))
    assert.equal(planDoc.designRef, value.designRef)
    assert.equal(planDoc.slices[0].id, 'S1')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('host renderDesign writes the task book to outDir/external and returns promptPath', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-design-render-'))
  try {
    const definition = realTool(workflowEngine(() => {
      throw new Error('renderDesign must not dispatch an agent')
    })).definition
    const params = {
      mode: 'design', requirement: '外部设计需求', discussionDigest: '已确认',
      renderDesign: true, repoRoot: dir, outDir: dir, taskName: 't'
    }
    const out = await definition.execute(params, exec('a-design'))
    const value = out.result
    assert.equal(value.mode, 'design-render')
    assert.ok(typeof value.promptPath === 'string' && value.promptPath.length > 0)
    const text = await readFile(value.promptPath, 'utf8')
    assert.equal(text, value.prompt)
    // 文件名与任务书同名、按阶段固定：重渲染覆盖同一个文件，不按时间戳堆积。
    assert.equal(value.promptPath, join(dir, 'external', 'design.prompt.txt'))
    const again = await definition.execute(params, exec('a-design-2'))
    assert.equal(again.result.promptPath, value.promptPath)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the external designer hint hands over a prompt file external_agent_run really accepts', async () => {
  const dir = await mkdtemp(join(tmpdir(), 'stage-external-path-'))
  try {
    const config = () => readConfig({
      externalAgents: { designer: { enabled: true, cli: 'claude', model: '' } }
    })
    const definition = createPipelineTool({
      pluginRoot: ROOT,
      getConfig: config,
      engine: workflowEngine(passingAgent),
      jobs: undefined
    }).definition
    const out = await definition.execute({
      mode: 'design', requirement: '需求', discussionDigest: '已确认', renderDesign: true,
      ...CONTEXT_PARAMS, outDir: dir
    }, exec('a1'))
    const value = out.result
    const hint = value.dispatchHint
    // 提示里给的路径与指纹就是外部通道要交的那份文件，不是任务书文件。
    assert.equal(hint.promptPath, value.promptPath)
    assert.equal(hint.promptSha12, value.sha12)
    assert.notEqual(hint.promptPath, value.taskBookPath)
    const externalDir = join(dir, 'external')
    assert.equal(relative(externalDir, hint.promptPath).startsWith('..'), false, 'promptPath 必须位于 outDir/external 下')
    // 指纹口径：文件全文的 sha12 必须等于提示里给的 sha12（任务书文件带指纹行，必然对不上，所以不能给它）。
    assert.equal(sha12(await readFile(hint.promptPath, 'utf8')), value.sha12)
    assert.notEqual(sha12(await readFile(value.taskBookPath, 'utf8')), value.sha12)
    // 拿提示里的参数真跑一遍 external_agent_run 的入参校验：路径归属与 promptSha12 比对都要过。
    const registries = []
    const external = createExternalAgentTool({
      getConfig: config,
      jobs: {
        start(spec) {
          const id = 'job-' + (registries.length + 1)
          const run = spec.run({ id, append() {}, updateProgress() {}, startedAt: Date.now() })
          registries.push(run)
          return id
        },
        async wait(id) {
          const outcome = await registries[Number(id.split('-')[1]) - 1].done
          return { ...outcome, id }
        },
        kill() {}
      },
      dshHome: dir,
      runnerFactory: async ({ prompt }) => {
        assert.equal(prompt, value.prompt, '外部通道读到的正文必须就是被指纹的 prompt')
        return { structuredOutput: { ok: true }, usage: null, costUsd: null, model: null, durationMs: 1 }
      }
    })
    const accepted = await external.execute({
      role: 'designer', promptPath: hint.promptPath, promptSha12: hint.promptSha12,
      schema: { type: 'object' }, cwd: dir, outDir: dir
    }, { agent: { id: 'a1' } })
    assert.equal(accepted.ok, true)
    // 模型可见文本只指外部通道那份文件，不再给会被误用的 subagent 派发消息。
    const [block] = definition.output.render({}, out)
    assert.ok(block.text.includes(value.promptPath))
    assert.equal(block.text.includes('subagent.prompt'), false)
    assert.equal(value.dispatchMessage, undefined, '外部通道不给 subagent 派发消息')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})
