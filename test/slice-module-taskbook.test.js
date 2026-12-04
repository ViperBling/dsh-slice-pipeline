import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  designerPrompt, dispatchHint, dispatchMessage, externalDesignerPrompt, externalReviewerPrompt, externalSchemaOf,
  fixPrompt, reviewerPrompt, sha12, taskerPrompt, writeTaskBook
} from '../lib/slice-module/taskbook.js'
import { compileAntiGravitySchema } from '../lib/antigravity-cli.js'
import { codeExtensionsOf } from '../lib/slice-module/p4-rules.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  fakeAgentTeams, fakeTools, initParams, initRepo, outlineSlices, tempDir, writeFileIn
} from './helpers/slice-module.js'

/** A module document shaped like the one the store keeps. */
function sampleModule() {
  return {
    schemaVersion: 1,
    revision: 4,
    module: 'demo',
    title: '演示模块',
    contract: {
      goal: '把流程做出来',
      nonGoals: ['不做 P4'],
      acceptance: ['能走完一个 Slice'],
      asOf: 'D02',
      decisions: [
        {
          id: 'D01', text: '只支持 Git', reason: 'P4 以后再说', userQuote: '是', at: '2026-01-01T00:00:00.000Z', affects: ['S01'], replaces: null
        },
        {
          id: 'D02', text: '用任务板', reason: '用户要看进度', userQuote: '是', at: '2026-01-01T00:01:00.000Z', affects: [], replaces: null
        }
      ]
    },
    workspaces: {
      main: {
        vcs: 'git',
        root: 'C:/work/repo',
        build: [{ name: 'build', command: 'npm run build', cwd: null, timeoutMinutes: 45 }],
        tests: [{ name: 'unit', command: 'npm test', cwd: null, timeoutMinutes: 30 }]
      }
    },
    outline: { status: 'approved', approvedAt: '2026-01-01T00:02:00.000Z', approvalQuote: '可以' },
    slices: [
      {
        id: 'S01',
        title: '状态文件',
        delivers: '状态的读写',
        acceptance: ['读写一致'],
        dependsOn: [],
        size: 'large',
        focus: 'plugin-dev',
        workspace: 'main',
        status: 'designed',
        scope: ['lib/', 'test/'],
        design: {
          focus: 'plugin-dev',
          focusReason: '只改插件自己',
          risk: 'medium',
          split: { needed: false, parts: [] },
          scope: ['lib/', 'test/'],
          risks: ['状态写坏怎么办？'],
          verification: { commands: ['npm test'], manual: ['看报告'] },
          questions: []
        }
      },
      {
        id: 'S02',
        title: '流程动作',
        delivers: '从设计到验收的动作',
        acceptance: ['能走完一个 Slice'],
        dependsOn: ['S01'],
        size: 'medium',
        focus: 'plugin-dev',
        workspace: 'main',
        status: 'planned',
        scope: [],
        design: null
      }
    ],
    backlog: []
  }
}

/** The sample module with one P4 workspace, which is where the extension rules apply. */
function p4Module() {
  const module = sampleModule()
  module.workspaces.main = {
    vcs: 'p4',
    root: 'C:/work/project',
    p4: { client: 'demo-client', clientRoot: 'C:/work', charset: 'utf8', port: null, user: null },
    build: [],
    tests: []
  }
  return module
}

/** The task book input of the first sample Slice, ready to be rendered in a P4 workspace. */
function taskerInput(module, codeExtensions) {
  return {
    module,
    slice: { ...module.slices[0], status: 'implementing', snapshots: { base: 'abc', baseStatus: [] } },
    moduleDir: 'C:/module',
    sliceDir: 'C:/module/S01',
    implTaskId: 'task-4',
    addedDecisions: [],
    userQuote: '按设计做',
    asOf: 'D02',
    resultPath: 'C:/module/S01/results/S01-impl.json',
    moduleCl: 20,
    codeExtensions
  }
}

const SAMPLE_CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } }
}

test('the fingerprint is the first twelve hex characters of the sha256', () => {
  const text = '任务书正文'
  const expected = createHash('sha256').update(text, 'utf8').digest('hex').slice(0, 12)
  assert.equal(sha12(text), expected)
  assert.equal(sha12(text).length, 12)
  assert.equal(sha12(undefined), createHash('sha256').update('', 'utf8').digest('hex').slice(0, 12))
})

test('a written task book ends with the fingerprint block', async (t) => {
  const root = await tempDir(t)
  const path = join(root, 'tasks', 'demo-design.md')
  const prompt = '# 任务书\n\n正文'
  const written = await writeTaskBook(path, prompt)

  const content = await readFile(path, 'utf8')
  assert.equal(written.path, path)
  assert.equal(written.sha12, sha12(prompt))
  assert.ok(content.startsWith(`${prompt}\n\n`))
  assert.ok(content.includes('## 任务书指纹（插件附加）'))
  assert.ok(content.trimEnd().endsWith(`sha12: ${written.sha12}`))
})

test('the dispatch message is exactly three lines pointing at the file', () => {
  const message = dispatchMessage('C:/m/task.md', 'abc123abc123')
  const lines = message.split('\n')
  assert.equal(lines.length, 3)
  assert.ok(lines[0].includes('C:/m/task.md'))
  assert.ok(lines[1].includes('abc123abc123'))
  assert.ok(lines[2].includes('不要凭它猜任务'))
  // The third line is where the child is told its answer has to be the receipt the plugin verifies.
  assert.ok(lines[2].includes('末尾 JSON 回执格式'))
})

test('the dispatch hint splits the model route and omits parameters that are not set', () => {
  const hint = dispatchHint({ config: SAMPLE_CONFIG, role: 'task', name: 'tasker-s01' })
  assert.equal(hint.name, 'tasker-s01')
  assert.equal(hint.provider, 'deepseek')
  assert.equal(hint.model, 'deepseek-v4.1')
  assert.equal(hint.reasoningEffort, 'high')
  assert.ok(hint.example.includes("name: 'tasker-s01'"))
  assert.ok(hint.example.includes("provider: 'deepseek'"))
  assert.ok(hint.example.includes("model: 'deepseek-v4.1'"))
  assert.ok(hint.example.includes("reasoning_effort: 'high'"))
  assert.ok(hint.example.startsWith('subagent({'))
  assert.ok(!hint.example.includes('null'))
  // The hint carries the receipt contract, so the Lead does not have to remember the field list.
  assert.equal(hint.receiptContract.role, 'tasker')
  assert.deepEqual(hint.receiptContract.required, ['status', 'role', 'artifactPath', 'artifactSha12', 'summary'])
  assert.ok(hint.example.includes('回执要求：子智能体最后只回复一个合法 JSON 对象'))
  assert.ok(hint.example.includes('artifactSha12'))

  // A route with a provider/model pair but no reasoning effort leaves that one key out.
  const noEffort = dispatchHint({
    config: { ...SAMPLE_CONFIG, reasoningEfforts: { ...SAMPLE_CONFIG.reasoningEfforts, task: '' } },
    role: 'task',
    name: 'tasker-s01'
  })
  assert.equal(noEffort.reasoningEffort, null)
  assert.ok(!noEffort.example.includes('reasoning_effort'))

  // A route without a slash means the profile default model, so all three parameters are omitted.
  const plain = dispatchHint({ config: SAMPLE_CONFIG, role: 'reviewer', name: 'reviewer-s01' })
  assert.equal(plain.provider, null)
  assert.equal(plain.model, null)
  assert.equal(plain.reasoningEffort, null)
  assert.equal(plain.name, 'reviewer-s01')
  assert.ok(!plain.example.includes('provider'))
  assert.ok(!plain.example.includes('model'))
  assert.ok(!plain.example.includes('reasoning_effort'))
  assert.ok(plain.example.includes('按 profile 默认模型跑，报告里写实际模型和档位'))
})

test('the tasker task book sends the delivery rules along with the work', () => {
  const module = sampleModule()
  const withRules = taskerPrompt({ ...taskerInput(module, undefined), pluginRoot: 'C:/plugin' })
  assert.ok(withRules.includes('C:/plugin/docs/patch-delivery/standard.md'))
  assert.ok(withRules.includes('违反了算必须修'))
  // A plugin directory nobody named is not printed as a path that cannot be opened.
  const withoutRoot = taskerPrompt(taskerInput(module, undefined))
  assert.equal(withoutRoot.includes('docs/patch-delivery/standard.md'), false)
})

test('the designer task book names the task, both output files and the rules', () => {
  const module = sampleModule()
  const slice = module.slices[0]
  const prompt = designerPrompt({
    module, slice, pluginRoot: 'C:/plugin', sliceDir: 'C:/module/S01', designTaskId: 'task-3'
  })

  assert.ok(prompt.includes('task-3'))
  assert.ok(prompt.includes('C:/module/S01/design.md'))
  assert.ok(prompt.includes('C:/module/S01/design.json'))
  assert.ok(prompt.includes('C:/plugin/docs/shared/plain-language.md'))
  assert.ok(prompt.includes('C:/plugin/docs/diagrams/standard.md'))
  // The designer guide is part of what the Designer has to read.
  assert.ok(prompt.includes('C:/plugin/docs/module/designer-guide.md'))
  assert.ok(prompt.includes('只支持 Git'))
  assert.ok(prompt.includes('把流程做出来'))
  assert.ok(prompt.includes('不要调用 slice_module'))
  assert.ok(prompt.includes('"designPath":"C:/module/S01/design.md"'))
  assert.ok(prompt.includes('S01'))
  assert.ok(prompt.includes('状态文件'))
  assert.ok(prompt.includes('design.json'))
  assert.ok(prompt.includes('split'))
  // The focus and review-grade keys come from the overall design, not invented names.
  assert.ok(prompt.includes('engine-runtime'))
  assert.ok(prompt.includes('editor-tool'))
  assert.ok(prompt.includes('verify-tool'))
  assert.ok(prompt.includes('shader'))
  assert.ok(prompt.includes('plugin-dev'))
  assert.ok(prompt.includes('`high`'))
  assert.ok(prompt.includes('`standard`'))
  assert.ok(prompt.includes('`light`'))
  assert.ok(!prompt.includes('standard 或 strict'))
  assert.ok(!prompt.includes('引擎开发、项目开发'))
  // The reply echoes the task book fingerprint instead of asking the Designer to hash a file.
  assert.ok(prompt.includes('本任务书末尾「任务书指纹」那一行的值'))
  assert.ok(!prompt.includes('把文件全文按 UTF-8 算 SHA-256'))
  // The closing section is the receipt the plugin verifies, and the design.md pair is part of it.
  assert.ok(prompt.includes('## 10. 最后只回复'))
  assert.ok(prompt.includes('"artifactPath":"C:/module/S01/design.json"'))
  assert.ok(prompt.includes('"designMdSha12"'))
  assert.ok(prompt.includes('散文只写在 summary 字段里'))
})

test('the tasker task book carries every confirmed decision, the quote and the delivery path', () => {
  const module = sampleModule()
  const slice = {
    ...module.slices[0],
    status: 'implementing',
    snapshots: { base: 'abc', baseStatus: [] }
  }
  const added = [{
    id: 'D03', text: '只读唯一标记-契约传递', reason: '用来确认任务书带了决定原文', userQuote: '可以', affects: ['S01'], replaces: null
  }]
  const moduleWithNew = {
    ...module,
    contract: { ...module.contract, decisions: [...module.contract.decisions, added[0]], asOf: 'D03' }
  }
  const prompt = taskerPrompt({
    module: moduleWithNew,
    slice,
    moduleDir: 'C:/module',
    sliceDir: 'C:/module/S01',
    implTaskId: 'task-4',
    addedDecisions: added,
    userQuote: '就按这个设计做',
    asOf: 'D03',
    resultPath: 'C:/module/S01/results/results.json'
  })

  assert.ok(prompt.includes('task-4'))
  assert.ok(prompt.includes('D01：只支持 Git（理由：P4 以后再说）'))
  assert.ok(prompt.includes('D03：只读唯一标记-契约传递（理由：用来确认任务书带了决定原文）'))
  assert.ok(prompt.includes('就按这个设计做'))
  assert.ok(prompt.includes('截至 D03'))
  assert.ok(prompt.includes('C:/module/S01/design.md'))
  assert.ok(prompt.includes('C:/module/S01/results/results.json'))
  assert.ok(prompt.includes('C:/module/.snapshots'))
  assert.ok(prompt.includes('npm run build'))
  assert.ok(prompt.includes('npm test'))
  assert.ok(prompt.includes('scopeRequests'))
  assert.ok(prompt.includes('contractQuestions'))
  assert.ok(prompt.includes('S01'))
  assert.ok(prompt.includes('状态文件'))
  // The reply is the receipt: the artifact path plus its own fingerprint, not the old `resultPath` echo.
  assert.ok(prompt.includes('"artifactPath":"C:/module/S01/results/results.json"'))
  assert.ok(prompt.includes('"role":"tasker"'))
  assert.ok(prompt.includes('"taskBookSha12"'))
  assert.equal(prompt.includes('"resultPath"'), false)
  assert.ok(prompt.includes('## 11. 最后只回复'))
  assert.ok(!prompt.includes('D02：用任务板'))
  // The number recorded at this confirmation is also in the forbidden list of section 8.
  const forbiddenLine = prompt.split('\n').find((line) => line.startsWith('- 编号：'))
  assert.ok(forbiddenLine !== undefined)
  assert.ok(forbiddenLine.includes('D03'))
  assert.ok(forbiddenLine.includes('S01'))
  assert.ok(prompt.includes('本任务书末尾「任务书指纹」那一行的值'))
  assert.ok(!prompt.includes('把文件全文按 UTF-8 算 SHA-256'))
})

test('a replaced decision is marked in both directions', () => {
  const module = sampleModule()
  module.contract.decisions.push({
    id: 'D04', text: '改用新方案', reason: '旧方案有问题', userQuote: '好', at: '2026-01-01T00:03:00.000Z', affects: ['S01'], replaces: 'D01'
  })
  module.contract.asOf = 'D04'
  const slice = { ...module.slices[0] }
  const designer = designerPrompt({
    module, slice, pluginRoot: '/p', sliceDir: '/m/S01', designTaskId: 'task-1'
  })
  assert.ok(designer.includes('D01：只支持 Git（已被 D04 替换）'))
  assert.ok(designer.includes('D04：改用新方案（替换 D01）'))

  const tasker = taskerPrompt({ module, slice, moduleDir: '/m', sliceDir: '/m/S01', implTaskId: 'task-2', asOf: 'D04' })
  assert.ok(tasker.includes('D01：只支持 Git（已被 D04 替换）（理由：P4 以后再说）'))
  assert.ok(tasker.includes('D04：改用新方案（替换 D01）（理由：旧方案有问题）'))
})

test('a replacing decision without affects still marks the old one', () => {
  const module = sampleModule()
  module.contract.decisions.push({
    id: 'D05', text: '整模块换做法', reason: '统一处理', userQuote: '好', at: '2026-01-01T00:04:00.000Z', affects: [], replaces: 'D01'
  })
  module.contract.asOf = 'D05'
  const slice = { ...module.slices[0] }
  const tasker = taskerPrompt({ module, slice, moduleDir: '/m', sliceDir: '/m/S01', implTaskId: 'task-2', asOf: 'D05' })
  assert.ok(tasker.includes('D01：只支持 Git（已被 D05 替换）'))
  assert.ok(!tasker.includes('D05：整模块换做法'))
})

test('a slice without its own decisions still gets a usable task book', () => {
  const module = sampleModule()
  const slice = { ...module.slices[1], design: { ...module.slices[0].design } }
  const prompt = taskerPrompt({
    module, slice, moduleDir: 'C:/module', sliceDir: 'C:/module/S02', implTaskId: null
  })
  assert.ok(prompt.includes('这个 Slice 没有单独的决定'))
  assert.ok(prompt.includes('（任务板暂时没有给出）'))
  assert.ok(!prompt.includes('D02：用任务板'))
  assert.ok(prompt.includes('测试「unit」'))
})

test('an explicit route and effort replace the role configuration', () => {
  const hint = dispatchHint({
    config: SAMPLE_CONFIG,
    role: 'reviewer',
    name: 'reviewer-s01-r1',
    route: 'other/model-x',
    effort: 'max'
  })
  assert.equal(hint.provider, 'other')
  assert.equal(hint.model, 'model-x')
  assert.equal(hint.reasoningEffort, 'max')
  assert.ok(hint.example.includes("provider: 'other'"))
  assert.ok(hint.example.includes("reasoning_effort: 'max'"))

  // An explicit empty effort means "do not pass one", even if the role config has one.
  const noEffort = dispatchHint({
    config: SAMPLE_CONFIG, role: 'task', name: 'tasker-s01', route: '', effort: ''
  })
  assert.equal(noEffort.reasoningEffort, null)
  assert.ok(noEffort.example.includes("provider: 'deepseek'"))
})

test('confirmed exceptions show up in the forbidden-number section', () => {
  const module = sampleModule()
  module.contract.decisions[0].leakExceptions = ['D24_UNORM']
  const prompt = taskerPrompt({
    module,
    slice: { ...module.slices[0], status: 'implementing', snapshots: { base: 'abc', baseStatus: [] } },
    moduleDir: 'C:/module',
    sliceDir: 'C:/module/S01',
    implTaskId: 'task-4',
    addedDecisions: [],
    userQuote: '按设计做',
    asOf: 'D02',
    resultPath: 'C:/module/S01/results/S01-impl.json'
  })
  assert.ok(prompt.includes('- 例外（可以出现）：D24_UNORM'))
  // A replaced decision no longer contributes its exceptions.
  module.contract.decisions.push({
    id: 'D03', text: '换掉旧例外', reason: '不需要了', userQuote: '是', at: '2026-01-01T00:03:00.000Z',
    affects: [], replaces: 'D01', leakExceptions: []
  })
  const afterReplace = taskerPrompt({
    module,
    slice: { ...module.slices[0], status: 'implementing', snapshots: { base: 'abc', baseStatus: [] } },
    moduleDir: 'C:/module',
    sliceDir: 'C:/module/S01',
    implTaskId: 'task-4',
    addedDecisions: [],
    userQuote: '按设计做',
    asOf: 'D03',
    resultPath: 'C:/module/S01/results/S01-impl.json'
  })
  assert.ok(!afterReplace.includes('例外（可以出现）'))
})

test('the reviewer task book names the three files, the rules and the result shape', () => {
  const module = sampleModule()
  const prompt = reviewerPrompt({
    module,
    slice: module.slices[0],
    partId: 'S01',
    round: 2,
    reviewTaskId: 'task-9',
    commonPath: 'C:/plugin/lib/slice-module/focus/common.md',
    focusPath: 'C:/plugin/lib/slice-module/focus/plugin-dev.md',
    packagePath: 'C:/module/S01/S01-R2-package.md',
    resultPath: 'C:/module/S01/results/S01-R2-review.json',
    scope: ['lib/', 'test/'],
    reason: '这一段的首轮'
  })
  assert.ok(prompt.includes('第 2 轮审查'))
  assert.ok(prompt.includes('task-9'))
  assert.ok(prompt.includes('C:/plugin/lib/slice-module/focus/common.md'))
  assert.ok(prompt.includes('C:/plugin/lib/slice-module/focus/plugin-dev.md'))
  assert.ok(prompt.includes('C:/module/S01/S01-R2-package.md'))
  assert.ok(prompt.includes('C:/module/S01/results/S01-R2-review.json'))
  assert.ok(prompt.includes('lib/、test/'))
  assert.ok(prompt.includes('这一段的首轮'))
  assert.ok(prompt.includes('只读'))
  assert.ok(prompt.includes('触发路径'))
  assert.ok(prompt.includes('checklist'))
  assert.ok(prompt.includes('只要某条 checklist 答了 issue'))
  assert.ok(prompt.includes('checkItem'))
  assert.ok(prompt.includes('id-leak'))
  assert.ok(prompt.includes('"artifactPath":"C:/module/S01/results/S01-R2-review.json"'))
  assert.ok(prompt.includes('"role":"reviewer"'))
  assert.ok(prompt.includes('"findings":[{"severity":"red"'))
  assert.ok(prompt.includes('各级数量必须与结果文件的 findings 完全一致'))
  assert.ok(prompt.includes('## 7. 最后只回复'))
  assert.ok(prompt.includes('本任务书末尾「任务书指纹」那一行的值'))
})

test('the fix task book points at the issue list and asks for one reply per issue', () => {
  const module = sampleModule()
  const prompt = fixPrompt({
    module,
    slice: module.slices[0],
    moduleDir: 'C:/module',
    sliceDir: 'C:/module/S01',
    fixTaskId: 'task-10',
    round: 1,
    issuesPath: 'C:/module/S01/S01-R1-issues.json',
    implTaskBookPath: 'C:/module/S01/tasks/S01-impl.md',
    resultPath: 'C:/module/S01/results/S01-fix-R1.json',
    scope: ['lib/', 'test/']
  })
  assert.ok(prompt.includes('第 1 轮修复'))
  assert.ok(prompt.includes('task-10'))
  assert.ok(prompt.includes('C:/module/S01/tasks/S01-impl.md'))
  assert.ok(prompt.includes('C:/module/S01/S01-R1-issues.json'))
  assert.ok(prompt.includes('C:/module/S01/results/S01-fix-R1.json'))
  assert.ok(prompt.includes('"replies"'))
  assert.ok(prompt.includes('最小修复'))
  assert.ok(prompt.includes('D01：只支持 Git'))
  assert.ok(prompt.includes('不要碰 `C:/module/.snapshots`'))
  // Only the designed scope may change during a fix round.
  assert.ok(prompt.includes('## 4. 这次只能改这些路径'))
  assert.ok(prompt.includes('- `lib/`'))
  assert.ok(prompt.includes('## 5. 代码里禁止出现的编号'))
  assert.ok(prompt.includes('问题编号（段编号加 R、轮次和序号）同样不能写进代码'))
  assert.ok(prompt.includes('replies` 要覆盖清单里的每个编号'))
  // A fix round answers with the same receipt shape as an implementation round.
  assert.ok(prompt.includes('"artifactPath":"C:/module/S01/results/S01-fix-R1.json"'))
  assert.ok(prompt.includes('"role":"tasker"'))
  assert.ok(prompt.includes('## 9. 最后只回复'))
  // The declared exceptions and asset requests are whole-Slice lists, like filesTouched.
  assert.ok(prompt.includes('本 Slice 到目前为止改过的全部文件'))
  assert.ok(prompt.includes('`includeExceptions` 和 `assetRequests` 也一样'))
})

test('every built-in task book ends with a receipt the plugin can parse and verify', () => {
  const module = sampleModule()
  const slice = module.slices[0]
  const designer = designerPrompt({
    module, slice, pluginRoot: 'C:/plugin', sliceDir: 'C:/module/S01', designTaskId: 'task-3'
  })
  const tasker = taskerPrompt({
    module,
    slice: { ...slice, status: 'implementing', snapshots: { base: 'abc', baseStatus: [] } },
    moduleDir: 'C:/module',
    sliceDir: 'C:/module/S01',
    implTaskId: 'task-4',
    userQuote: '按设计做',
    resultPath: 'C:/module/S01/results/S01-impl.json'
  })
  const reviewer = reviewerPrompt({
    module,
    slice,
    partId: 'S01',
    round: 1,
    reviewTaskId: 'task-9',
    commonPath: 'C:/plugin/docs/shared/review.md',
    focusPath: 'C:/plugin/docs/focus/plugin-dev.md',
    packagePath: 'C:/module/S01/S01-R1-package.md',
    resultPath: 'C:/module/S01/results/S01-R1-review.json',
    scope: ['lib/'],
    reason: '第一轮'
  })
  const fix = fixPrompt({
    module,
    slice,
    moduleDir: 'C:/module',
    sliceDir: 'C:/module/S01',
    fixTaskId: 'task-10',
    round: 1,
    issuesPath: 'C:/module/S01/S01-R1-issues.json',
    implTaskBookPath: 'C:/module/S01/tasks/S01-impl.md',
    resultPath: 'C:/module/S01/results/S01-fix-R1.json',
    scope: ['lib/']
  })
  // The one JSON line of a task book is a template the child copies: it has to parse as it stands.
  const receiptOf = (prompt) => {
    const line = prompt.match(/^\{"status":"ok".*$/m)
    assert.ok(line !== null, '任务书末尾没有回执模板')
    return JSON.parse(line[0])
  }
  const receipts = { designer: receiptOf(designer), tasker: receiptOf(tasker), reviewer: receiptOf(reviewer), fix: receiptOf(fix) }
  assert.equal(receipts.designer.role, 'designer')
  assert.equal(receipts.tasker.role, 'tasker')
  assert.equal(receipts.reviewer.role, 'reviewer')
  // A fix round is the same role as an implementation round, so the same verifier accepts it.
  assert.equal(receipts.fix.role, 'tasker')
  assert.equal(receipts.tasker.artifactPath, 'C:/module/S01/results/S01-impl.json')
  assert.equal(receipts.reviewer.artifactPath, 'C:/module/S01/results/S01-R1-review.json')
  assert.equal(receipts.fix.artifactPath, 'C:/module/S01/results/S01-fix-R1.json')
  assert.equal(receipts.designer.artifactPath, 'C:/module/S01/design.json')
  assert.equal(receipts.designer.designPath, 'C:/module/S01/design.md')
  for (const receipt of Object.values(receipts)) {
    // The five required fields are there, and so is the task book fingerprint the child echoes back.
    for (const field of ['status', 'role', 'artifactPath', 'artifactSha12', 'summary']) {
      assert.ok(field in receipt, `回执模板缺 ${field}`)
    }
    assert.ok(typeof receipt.taskBookSha12 === 'string' && receipt.taskBookSha12.includes('任务书指纹'))
    // Explanation belongs in `summary`; the reply itself stays one bare object.
    assert.ok(!receipt.summary.startsWith('好了'))
  }
  // Only the Designer hands over a second file, and only the Reviewer indexes findings.
  assert.ok(receipts.designer.designMdSha12 !== undefined)
  assert.equal(receipts.tasker.designMdSha12, undefined)
  assert.ok(Array.isArray(receipts.reviewer.findings))
  assert.equal(receipts.tasker.findings, undefined)
})

test('the external task books say the host writes the result and skip the built-in receipt', () => {
  const module = sampleModule()
  const designer = externalDesignerPrompt({
    module, slice: module.slices[0], pluginRoot: 'C:/plugin', sliceDir: 'C:/module/S01'
  })
  const reviewer = externalReviewerPrompt({
    module,
    slice: module.slices[0],
    partId: 'S01',
    round: 1,
    commonPath: 'C:/plugin/docs/shared/review.md',
    focusPath: 'C:/plugin/docs/focus/plugin-dev.md',
    packagePath: 'C:/module/S01/S01-R1-package.md',
    scope: ['lib/'],
    reason: '第一轮'
  })
  for (const prompt of [designer, reviewer]) {
    // The host publishes the file and the receipt, so an external answer never names a path receipt.
    assert.ok(prompt.includes('外部只读通道'))
    assert.ok(prompt.includes('不走内置角色的路径回执'))
    assert.equal(prompt.includes('artifactSha12'), false)
    assert.equal(prompt.includes('taskBookSha12'), false)
  }
})

test('an empty code extension list keeps the P4 task books from naming default extensions', () => {
  const module = p4Module()
  const designer = designerPrompt({
    module,
    slice: module.slices[0],
    pluginRoot: 'C:/plugin',
    sliceDir: 'C:/module/S01',
    designTaskId: 'task-3',
    codeExtensions: []
  })
  assert.ok(designer.includes('没有允许修改的代码扩展名'))
  assert.ok(designer.includes('停下'))
  assert.equal(designer.includes('.cs'), false)
  assert.equal(designer.includes('.shader'), false)

  // The stop contract has to be the same in both halves of the same task book: the empty branch says
  // to leave `scope` empty, so the generic rule may not demand a non-empty scope at the same time.
  assert.ok(designer.includes('`slice-start`'))
  assert.ok(designer.includes('`scope` 留空数组'))
  assert.equal(designer.includes('`scope` 不能为空'), false)

  // Nothing may change, so the Tasker task book hands out no p4 command at all.
  const tasker = taskerPrompt(taskerInput(module, []))
  assert.ok(tasker.includes('没有允许修改的代码扩展名'))
  assert.ok(tasker.includes('contractQuestions'))
  assert.equal(tasker.includes('p4 edit'), false)
  assert.equal(tasker.includes('p4 add'), false)
  assert.equal(tasker.includes('.cs'), false)
  assert.equal(tasker.includes('.shader'), false)

  // The check that judges the P4 files reads the same empty list, so the two sides agree.
  assert.deepEqual(codeExtensionsOf({ p4CodeExtensions: [] }), [])

  // A missing list still means the default extensions, and a configured list is shown as it is.
  const missing = taskerPrompt(taskerInput(module, undefined))
  assert.ok(missing.includes('p4 edit -c 20'))
  assert.ok(missing.includes('.cs'))
  const configured = taskerPrompt(taskerInput(module, ['.cs']))
  assert.ok(configured.includes('：.cs。'))
  assert.equal(configured.includes('.shader'), false)
})

test('a Git Slice keeps the non-empty scope rule when the code extension list is empty', () => {
  const module = sampleModule()
  const designer = designerPrompt({
    module,
    slice: module.slices[0],
    pluginRoot: 'C:/plugin',
    sliceDir: 'C:/module/S01',
    designTaskId: 'task-3',
    codeExtensions: []
  })
  // The empty list is a P4 setting: a Git workspace is not limited by it, so the Designer must be
  // asked for a real scope instead of being told to leave it empty.
  assert.ok(designer.includes('`scope` 不能为空'))
  assert.equal(designer.includes('`scope` 留空数组'), false)
  assert.equal(designer.includes('没有允许修改的代码扩展名'), false)
})

test('a Git workspace with an empty code extension list still gets a real scope from start to ingest', async (t) => {
  const root = await tempDir(t, 'taskbook-git-')
  const repo = join(root, 'repo')
  const moduleDir = join(root, 'module')
  await initRepo(repo)
  await writeFileIn(repo, 'src/logic.cpp', 'int Compute() { return 1; }\n')
  const config = {
    roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
    reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
    externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
    budget: { fixRounds: 2, dispatches: 10 },
    p4CodeExtensions: []
  }
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: fileURLToPath(new URL('..', import.meta.url)),
    getConfig: () => config,
    getTeams: () => fakeAgentTeams().teams,
    getTools: () => fakeTools(),
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  const exec = { agent: { id: 'lead-1' } }
  await tool.execute(initParams(moduleDir, repo), exec)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, exec)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, exec)
  const started = await tool.execute({ action: 'slice-start', moduleDir, sliceId: 'S01' }, exec)
  // This is a Git workspace, so the empty P4 list is not a stop: the design is asked for as usual.
  assert.equal(started.ok, true, started.text ?? started.reason)
  const prompt = await readFile(started.taskBookPath, 'utf8')
  assert.ok(prompt.includes('`scope` 不能为空'), prompt)
  assert.equal(prompt.includes('`scope` 留空数组'), false)

  const designPath = join(moduleDir, 'S01', 'design.json')
  const design = {
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: [],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: [], manual: [] },
    questions: []
  }
  await writeFile(join(moduleDir, 'S01', 'design.md'), '# 设计稿\n', 'utf8')
  await writeFile(designPath, `${JSON.stringify(design, null, 2)}\n`, 'utf8')
  // A design that followed the empty-scope instruction would be refused here, which is why the Git
  // task book may not contain that instruction at all.
  await assert.rejects(
    () => tool.execute({ action: 'design-ingest', moduleDir, sliceId: 'S01' }, exec),
    /scope 不能为空/
  )
  await writeFile(designPath, `${JSON.stringify({ ...design, scope: ['src/'] }, null, 2)}\n`, 'utf8')
  const ingested = await tool.execute({ action: 'design-ingest', moduleDir, sliceId: 'S01' }, exec)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
})

test('the implementation task book reads the design that was really accepted', () => {
  const module = sampleModule()
  const accepted = 'C:/work/module/S01/external-dispatch/dsp-1/design-dsp-1/design.md'
  const prompt = taskerPrompt({
    module,
    slice: { ...module.slices[0], status: 'implementing', design: { ...module.slices[0].design, md: accepted } },
    moduleDir: 'C:/work/module',
    sliceDir: 'C:/work/module/S01',
    implTaskId: 'task-1',
    userQuote: '按设计做',
    resultPath: 'C:/work/module/S01/results/S01-impl.json'
  })
  assert.ok(prompt.includes('`' + accepted + '`'), prompt)
  assert.equal(prompt.includes('`C:/work/module/S01/design.md`'), false)
  // A record from before the design path was kept still falls back to the fixed file.
  const legacy = taskerPrompt({
    module,
    slice: { ...module.slices[0], status: 'implementing' },
    moduleDir: 'C:/work/module',
    sliceDir: 'C:/work/module/S01',
    implTaskId: 'task-1',
    userQuote: '按设计做',
    resultPath: 'C:/work/module/S01/results/S01-impl.json'
  })
  assert.ok(legacy.includes('`C:/work/module/S01/design.md`'), legacy)
})

test('the reviewer output schema accepts every checkItem the business rules allow', async () => {
  const validate = await compileAntiGravitySchema(externalSchemaOf('reviewer'))
  const finding = (checkItem) => ({
    severity: 'red',
    category: 'bug',
    file: 'lib/x.js',
    line: 42,
    issue: '现象',
    impact: '影响',
    fix: '建议',
    evidence: '命令输出',
    triggerPath: '传空值就崩',
    checkItem
  })
  const example = {
    checklist: [{ item: '第 1 个问题', answer: 'safe', note: '' }],
    previous: [{ id: 'S01-R1-1', status: 'resolved', evidence: '改好了' }],
    findings: [finding(null), finding(3), finding('第 1 个问题')],
    unverifiable: []
  }
  assert.equal(validate(example), true, JSON.stringify(validate.errors))
  // The task book shows exactly this shape, so the example cannot be stricter than the real check.
  const prompt = externalReviewerPrompt({
    module: sampleModule(),
    slice: sampleModule().slices[0],
    partId: 'S01',
    round: 1,
    commonPath: 'C:/plugin/docs/shared/review.md',
    focusPath: 'C:/plugin/docs/focus/plugin-dev.md',
    packagePath: 'C:/work/module/S01/reviews/S01-R1.md',
    scope: ['lib/'],
    reason: '只审这一轮新改的内容',
    incremental: false
  })
  assert.ok(prompt.includes('"checkItem": null'), prompt)
  assert.ok(prompt.includes('只要某条 checklist 答了 issue'), prompt)
  assert.ok(prompt.includes('不能空结果结束'), prompt)
  // A finding that names no checklist entry at all is still a legal answer.
  assert.equal(validate({ ...example, findings: [{ ...finding(null), checkItem: undefined }] }), true)
})
