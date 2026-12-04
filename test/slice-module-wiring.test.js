/**
 * Wiring of the plugin settings into the actions: the module may be named instead of addressed, and
 * every setting is read from the config at call time, with the shipped default when it is missing.
 * The assertions are made on the answers a Lead reads, not on the library function that computed them.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, readFile, stat, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BUDGET, DEFAULT_FOCUS_RULES, DEFAULT_P4_CODE_EXTENSIONS, DEFAULT_PLAIN_WORDS,
  DEFAULT_REVIEW_TIERS, DEFAULT_SNAPSHOT_WARN_MB
} from '../lib/config.js'
import { readModule } from '../lib/slice-module/store.js'
import { findPlainWordHits } from '../lib/slice-module/report.js'
import { DEFAULT_FOCUS_RULES as FOCUS_RULES, focusForPath, parseFocusRule } from '../lib/slice-module/focus.js'
import { classifyFile, codeExtensionsOf } from '../lib/slice-module/p4-rules.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, gitOutput, initParams, initRepo, outlineSlices, reviewResult,
  tempDir, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

/** A config with every setting the actions read, so one field can be replaced per test. */
const FULL_CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: 'low' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  aiOutRoot: '',
  budget: { ...DEFAULT_BUDGET },
  reviewTiers: { ...DEFAULT_REVIEW_TIERS },
  snapshotWarnMB: DEFAULT_SNAPSHOT_WARN_MB,
  convergenceReminderMinutes: 40,
  focusDir: '',
  focusRules: [...DEFAULT_FOCUS_RULES],
  p4CodeExtensions: [...DEFAULT_P4_CODE_EXTENSIONS],
  plainWords: [...DEFAULT_PLAIN_WORDS]
}

function makeTool({ teams, tools, config = FULL_CONFIG } = {}) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => teams,
    getTools: () => tools,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
}

function slash(value) {
  return String(value).replaceAll('\\', '/')
}

/** Whether a path exists at all. */
async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

function resultPathOf(moduleDir) {
  return join(moduleDir, 'S01', 'results', 'S01-impl.json')
}

/** A patch whose file headers name the given paths. */
function patchText(files) {
  return files.map((file) => [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1 +1 @@',
    '-old line',
    '+new line'
  ].join('\n')).join('\n') + '\n'
}

/**
 * A neighbouring module in the same work tree, with one live Slice whose published check points at
 * a patch changing the given files.
 */
async function writeNeighbourModule(dir, { workspaceRoot, sliceId = 'S03', status = 'delivered', files = [] }) {
  const at = '2026-01-01T00:00:00.000Z'
  const runId = 'neighbour'
  const live = [...files]
  const patchBody = patchText(live)
  await mkdir(join(dir, sliceId), { recursive: true })
  const patchPath = join(dir, sliceId, `patch-1.${runId}.patch`)
  await writeFile(patchPath, patchBody, 'utf8')
  const patchSha256 = createHash('sha256').update(Buffer.from(patchBody, 'utf8')).digest('hex')
  const commit = 'd'.repeat(40)
  const checkFile = join(dir, sliceId, `check-1.${runId}.json`)
  await writeFile(checkFile, JSON.stringify({
    n: 1, runId, at, snapshot: commit, patchPath, patchSha256, passed: true
  }), 'utf8')
  const doc = {
    schemaVersion: 1,
    module: 'alpha',
    title: '甲模块',
    revision: 1,
    createdAt: at,
    updatedAt: at,
    contract: { goal: '跑通', nonGoals: [], acceptance: [], asOf: null, decisions: [] },
    workspaces: { main: { name: 'main', vcs: 'git', root: workspaceRoot, build: [], tests: [] } },
    outline: { status: 'approved', approvedAt: at, approvalQuote: '可以' },
    slices: [{
      id: sliceId,
      title: '甲的功能',
      delivers: '把甲做出来',
      status,
      dependsOn: [],
      scope: ['src/'],
      checks: [{ n: 1, runId, at, commit, filesTouched: live, passed: true, patchSha256, checkFile }]
    }],
    backlog: []
  }
  await writeFile(join(dir, 'module.json'), JSON.stringify(doc), 'utf8')
}

/** A repository with one source file, plus an initialised module and an approved two-slice outline. */
async function setupModule(t, { config = FULL_CONFIG, teams = null, tools = null, neighbour = null } = {}) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', 'int Compute(int value) { return value + 1; }\n')
  await commitAll(repo, '初始提交')
  const moduleDir = join(root, 'module')
  const board = fakeAgentTeams()
  // A neighbouring module only makes sense below one module root, so the setting names that root.
  const effective = neighbour === null ? config : { ...config, aiOutRoot: join(root, 'modules') }
  if (neighbour !== null) {
    await writeNeighbourModule(join(root, 'modules', 'alpha'), { workspaceRoot: repo, ...neighbour })
  }
  const tool = makeTool({
    teams: teams === null ? board.teams : teams,
    tools: tools === null ? fakeTools() : tools,
    config: effective
  })
  await tool.execute(initParams(moduleDir, repo, {
    workspaces: [{ name: 'main', vcs: 'git', root: repo, build: [], tests: [] }]
  }), EXEC)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  return { root, repo, moduleDir, tool, board }
}

/** Claim the newest task of the board whose subject contains the given word. */
async function claimNewest(board, word) {
  const taskId = board.teams.listTasks().filter((task) => task.subject.includes(word)).pop().id
  const task = board.teams.getTask(EXEC.agent, taskId)
  if (task.status === 'pending') {
    await board.teams.updateTask(EXEC.agent, { taskId, expectedRevision: task.revision, action: 'claim' })
  }
  return taskId
}

/** Take the Slice to `implementing` with a changed file and a delivered result file. */
async function designAndImplement(world, { design = {}, delivery = {}, designMd = '# 设计稿\n' } = {}) {
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimNewest(world.board, '设计')
  await writeFileIn(world.moduleDir, 'S01/design.md', designMd)
  await writeFile(join(world.moduleDir, 'S01', 'design.json'), `${JSON.stringify({
    focus: 'plugin-dev',
    focusReason: '只改插件自己',
    risk: 'medium',
    split: { needed: false, parts: [] },
    scope: ['src/'],
    risks: ['检查之后工作区又变了怎么办？'],
    verification: { commands: [], manual: [] },
    questions: [],
    ...design
  }, null, 2)}\n`, 'utf8')
  const ingested = await world.tool.execute({ action: 'design-ingest', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  const confirmed = await world.tool.execute({
    action: 'design-confirm', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  await claimNewest(world.board, '实现')
  await writeFileIn(world.repo, 'src/logic.cpp', 'int Compute(int value) { return value + 2; }\n')
  await writeDelivery(resultPathOf(world.moduleDir), { filesTouched: ['src/logic.cpp'], ...delivery })
  return { started, ingested, confirmed }
}

test('a module name reaches the same directory an explicit moduleDir does', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const modulesRoot = join(root, 'modules')
  const moduleDir = join(modulesRoot, 'demo')
  const config = { ...FULL_CONFIG, aiOutRoot: modulesRoot }
  const tool = makeTool({ config })

  await tool.execute(initParams(moduleDir, repo), EXEC)
  const byDir = await tool.execute({ action: 'status', moduleDir }, EXEC)
  const byName = await tool.execute({ action: 'status', module: 'demo' }, EXEC)
  assert.equal(byName.ok, true, byName.text ?? byName.reason)
  assert.equal(byName.revision, byDir.revision)
  assert.equal(byName.text, byDir.text)

  // Both given, but they do not name the same module.
  await assert.rejects(
    () => tool.execute({ action: 'status', moduleDir, module: 'other' }, EXEC),
    /moduleDir 和 module 指的不是同一个模块/
  )
  // Neither given: the answer says which parameter is missing instead of guessing a directory.
  await assert.rejects(() => tool.execute({ action: 'status' }, EXEC), /需要 module（模块名）或 moduleDir/)
})

test('an old module outside its project still works by name through the fallback root', async (t) => {
  // The shape before project-local modules: the module lives in a folder of its own and the setting
  // names the root it lives in. Nothing of this may change.
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/logic.cpp', 'int Compute(int value) { return value + 1; }\n')
  await commitAll(repo, '初始提交')
  const modulesRoot = join(root, 'modules')
  const moduleDir = join(modulesRoot, 'demo')
  const board = fakeAgentTeams()
  const tool = makeTool({
    teams: board.teams, tools: fakeTools(), config: { ...FULL_CONFIG, aiOutRoot: modulesRoot }
  })
  const created = await tool.execute(initParams(moduleDir, repo), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  // A module outside the repository needs no rule in the repository and gets no such answer.
  assert.equal(created.exclude, null, JSON.stringify(created.exclude))
  assert.equal(await exists(join(repo, 'AIOut')), false, '仓库外的模块不该在仓库里建出 AIOut 目录')

  // The whole flow keeps working when only the name is given: the setting still reaches the module.
  const world = { root, repo, moduleDir, tool, board }
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  await designAndImplement(world)
  const checked = await tool.execute({
    action: 'check', module: 'demo', sliceId: 'S01', resultPath: resultPathOf(moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal(checked.passed, true, JSON.stringify(checked.failures ?? checked.text))
  // The user's repository only holds the product change of the Slice: no ignore rule, no AIOut folder.
  assert.equal((await gitOutput(repo, ['status', '--porcelain'])).trim(), 'M src/logic.cpp')
  assert.equal((await readFile(join(repo, '.git', 'info', 'exclude'), 'utf8')).includes('/AIOut/'), false)
})

test('an old module with no fallback root keeps working by its explicit directory', async (t) => {
  // The shipped setting has no fallback root, so an old module is addressed by its directory and must
  // behave exactly as before: same state, same status, same check.
  const world = await setupModule(t, { config: { ...FULL_CONFIG, aiOutRoot: '' } })
  assert.equal(slash(world.moduleDir).startsWith(`${slash(world.repo)}/`), false, '这个模块应当在仓库外面')
  const stored = await readModule(world.moduleDir)
  assert.deepEqual(stored.workspaces.main, {
    name: 'main', vcs: 'git', root: slash(world.repo), build: [], tests: []
  })
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.ok, true, status.text ?? status.reason)
  assert.equal(status.revision, stored.revision)

  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal(checked.passed, true, JSON.stringify(checked.failures ?? checked.text))
  // Nothing of the repository was rearranged for a module that does not live in it.
  assert.equal(await exists(join(world.repo, 'AIOut')), false)
  assert.equal((await readFile(join(world.repo, '.git', 'info', 'exclude'), 'utf8')).includes('/AIOut/'), false)
  assert.equal((await gitOutput(world.repo, ['status', '--porcelain'])).trim(), 'M src/logic.cpp')
})

test('the budget of the settings shows up in the slice status line', async (t) => {
  const budget = { fixRounds: 1, dispatches: 3 }
  const world = await setupModule(t, { config: { ...FULL_CONFIG, budget } })
  await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.ok(status.text.includes('已派发 1/3 次、已修 0/1 轮'), status.text)

  // Without the setting the shipped budget is shown, not a number invented by the action.
  const plain = await setupModule(t, { config: { ...FULL_CONFIG, budget: undefined } })
  await plain.tool.execute({ action: 'slice-start', moduleDir: plain.moduleDir, sliceId: 'S01' }, EXEC)
  const plainStatus = await plain.tool.execute({ action: 'status', moduleDir: plain.moduleDir }, EXEC)
  assert.ok(plainStatus.text.includes(`已派发 1/${DEFAULT_BUDGET.dispatches} 次、已修 0/${DEFAULT_BUDGET.fixRounds} 轮`), plainStatus.text)
})

test('the snapshot size warning follows the setting and is off at zero', async (t) => {
  const world = await setupModule(t, { config: { ...FULL_CONFIG, snapshotWarnMB: 1 } })
  // A snapshot store bigger than the threshold; the content does not matter, only the size.
  await mkdir(join(world.moduleDir, '.snapshots', 'main'), { recursive: true })
  await writeFile(join(world.moduleDir, '.snapshots', 'main', 'blob'), Buffer.alloc(1024 * 1024 + 512))

  const warned = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.match(warned.text, /快照目录已经有 .* MB，超过提醒值 1 MB/)

  const off = await setupModule(t, { config: { ...FULL_CONFIG, snapshotWarnMB: 0 } })
  await mkdir(join(off.moduleDir, '.snapshots', 'main'), { recursive: true })
  await writeFile(join(off.moduleDir, '.snapshots', 'main', 'blob'), Buffer.alloc(1024 * 1024 + 512))
  const silent = await off.tool.execute({ action: 'status', moduleDir: off.moduleDir }, EXEC)
  assert.equal(/快照目录已经有/.test(silent.text), false, silent.text)
})

test('the convergence reminder is part of the dispatch answer', async (t) => {
  const world = await setupModule(t, { config: { ...FULL_CONFIG, convergenceReminderMinutes: 40 } })
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.convergenceReminderMinutes, 40)
  assert.match(started.text, /派出后 40 分钟还没交回，就用 send_message 问一下进展/)

  // Zero is a real setting that turns the reminder off; it must not fall back to the default.
  const off = await setupModule(t, { config: { ...FULL_CONFIG, convergenceReminderMinutes: 0 } })
  const quiet = await off.tool.execute({ action: 'slice-start', moduleDir: off.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(quiet.convergenceReminderMinutes, 0)
  assert.equal(/还没交回/.test(quiet.text), false, quiet.text)
})

test('the review tier decides the route and the reasoning effort of the reviewer', async (t) => {
  const reviewTiers = {
    ...DEFAULT_REVIEW_TIERS,
    high: { route: 'custom/tier-model', effort: 'xhigh' }
  }
  const world = await setupModule(t, { config: { ...FULL_CONFIG, reviewTiers } })
  await designAndImplement(world, { design: { reviewTier: 'high' } })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.equal(rendered.tier, 'high')
  assert.equal(rendered.dispatchHint.provider, 'custom')
  assert.equal(rendered.dispatchHint.model, 'tier-model')
  assert.equal(rendered.dispatchHint.reasoningEffort, 'xhigh')
})

test('the jargon list of the settings is the one the report is scanned with', async (t) => {
  const world = await setupModule(t, { config: { ...FULL_CONFIG, plainWords: ['样板'] } })
  await designAndImplement(world, { delivery: { report: { done: '样板流程跑通了，门禁也没问题', issues: '没有', next: '没有' } } })
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await world.tool.execute({ action: 'review-render', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await world.tool.execute({ action: 'report', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  // The configured word is reported; a word only the shipped list knows is not, so the list really
  // came from the setting instead of being merged with the default.
  assert.deepEqual([...new Set(reported.warnings.map((hit) => hit.word))], ['样板'])
  assert.match(reported.text, /用词不够日常/)
})

test('a configured path rule decides the focus of a file', () => {
  const configured = ['src/** => shader', ...DEFAULT_FOCUS_RULES]
  const rules = configured.map(parseFocusRule).filter((rule) => rule !== null)
  assert.equal(focusForPath('src/logic.cpp', rules, 'plugin-dev'), 'shader')
  // The shipped list alone sends the same file to the fallback, so the rule really came from config.
  assert.equal(focusForPath('src/logic.cpp', FOCUS_RULES.map(parseFocusRule), 'plugin-dev'), 'plugin-dev')
})

test('the configured code extensions decide which P4 files may change', async () => {
  const configured = codeExtensionsOf({ p4CodeExtensions: ['.CPP'] })
  assert.deepEqual(configured, ['.cpp'])
  assert.equal(await classifyFile('src/Logic.CPP', { codeExtensions: configured }), 'code')
  assert.equal(await classifyFile('src/Logic.CPP', { codeExtensions: codeExtensionsOf({}) }), 'other')
  assert.deepEqual(codeExtensionsOf({}), DEFAULT_P4_CODE_EXTENSIONS)
})

test('the jargon scan skips inline code and fenced code blocks', () => {
  const text = [
    '这里写了门禁两个字',
    '动作名 `review-render` 不算黑话',
    '```',
    '门禁 出现在代码块里',
    '```',
    'payload 又出现了'
  ].join('\n')
  const hits = findPlainWordHits(text, ['门禁', 'payload', 'review-render'])
  assert.deepEqual(hits, [
    { line: 1, word: '门禁' },
    { line: 6, word: 'payload' }
  ])
})

test('design-confirm warns about another module working in the same files', async (t) => {
  const world = await setupModule(t, { neighbour: { files: ['src/logic.cpp'] } })
  const { confirmed } = await designAndImplement(world)
  // The design scope covers the file the neighbouring module already changed: one warning line, and
  // the raw overlaps so the Lead can say exactly which module and Slice.
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.ok(confirmed.text.includes('提醒：alpha 的 S03（已交报告）也改过 src/logic.cpp，还没提交'), confirmed.text)
  assert.match(confirmed.text, /要不要继续由用户决定/)
  assert.deepEqual(confirmed.otherModules, [
    { path: 'src/logic.cpp', module: 'alpha', sliceId: 'S03', status: 'delivered' }
  ])
})

test('check warns about the same files without changing its verdict', async (t) => {
  const world = await setupModule(t, { neighbour: { files: ['src/logic.cpp', 'src/other.cpp'] } })
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.ok(checked.text.includes('提醒：alpha 的 S03'), checked.text)
  assert.deepEqual(checked.otherModules.map((item) => item.path), ['src/logic.cpp'])
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'checked')
  assert.equal(stored.slices[0].checks[0].passed, true)
})

test('a neighbour that cannot be read is listed as skipped, not as a failure', async (t) => {
  const world = await setupModule(t, { neighbour: { files: [] } })
  const modulesRoot = join(world.root, 'modules')
  await mkdir(join(modulesRoot, 'torn'), { recursive: true })
  await writeFile(join(modulesRoot, 'torn', 'module.json'), '{ 这不是 JSON\n', 'utf8')
  const { confirmed } = await designAndImplement(world)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.equal(confirmed.otherModules.length, 0)
  assert.deepEqual(confirmed.otherModulesSkipped.map((item) => item.dir), [`${slash(modulesRoot)}/torn`])
})

test('revert is registered and puts the checked change back', async (t) => {
  const world = await setupModule(t)
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal((await readFile(join(world.repo, 'src/logic.cpp'), 'utf8')).includes('value + 2'), true)

  // A downstream Slice that already started waits for the user once the Slice it built on is gone.
  const doc = JSON.parse(await readFile(join(world.moduleDir, 'module.json'), 'utf8'))
  doc.slices.find((slice) => slice.id === 'S02').status = 'implementing'
  await writeFile(join(world.moduleDir, 'module.json'), `${JSON.stringify(doc, null, 2)}\n`, 'utf8')

  const reverted = await world.tool.execute({
    action: 'revert', moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '这个做错了，退回'
  }, EXEC)
  assert.equal(reverted.ok, true, reverted.text ?? reverted.reason)
  assert.deepEqual(reverted.files, ['src/logic.cpp'])
  // The user's own file is back to what it was before the Slice changed it.
  assert.equal(await readFile(join(world.repo, 'src/logic.cpp'), 'utf8'), 'int Compute(int value) { return value + 1; }\n')
  const after = await readModule(world.moduleDir)
  const upstream = after.slices.find((slice) => slice.id === 'S01')
  const downstream = after.slices.find((slice) => slice.id === 'S02')
  assert.equal(upstream.status, 'reverted')
  assert.equal(upstream.revertQuote, '这个做错了，退回')
  assert.equal(upstream.revert.fromCheck, 1)
  assert.equal(downstream.status, 'blocked')
  assert.equal(downstream.blockedReason.kind, 'dependency-reverted')

  // The status summary says the same thing in words: one Slice is gone, the other waits for the user.
  const status = await world.tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.ok(status.text.includes('S01 状态文件：已退回'), status.text)
  assert.ok(status.text.includes('原因：依赖的 Slice 已退回：S01 已退回'), status.text)
  assert.ok(status.text.includes('S01（已退回）'), status.text)

  // The dependency-reverted stop is one `resolve` can lift, and it goes back where it stopped.
  const resolved = await world.tool.execute({
    action: 'resolve', moduleDir: world.moduleDir, sliceId: 'S02', userQuote: '这段照旧做完'
  }, EXEC)
  assert.equal(resolved.ok, true, resolved.text ?? resolved.reason)
  assert.equal(resolved.status, 'implementing')
  const lifted = await readModule(world.moduleDir)
  assert.equal(lifted.slices.find((slice) => slice.id === 'S02').status, 'implementing')
  assert.equal(lifted.slices.find((slice) => slice.id === 'S02').blockedReason, null)
  assert.equal(lifted.stops.some((stop) => stop.sliceId === 'S02' && stop.resolvedAt !== null), true)
})

test('the jargon list of the settings is the one the design text is scanned with', async (t) => {
  const world = await setupModule(t, { config: { ...FULL_CONFIG, plainWords: ['样板'] } })
  const designMd = [
    '# 设计稿',
    '',
    '正文里写了样板两个字。',
    '行内代码 `样板` 不算正文。',
    '```',
    '围栏里的样板也不算。',
    '```',
    '门禁 是默认词表里的词，这一版不该被报。',
    ''
  ].join('\n')
  const { ingested } = await designAndImplement(world, { designMd })
  // A warning with line numbers, never a refusal: the step itself still succeeds.
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.deepEqual(ingested.warnings, [{ line: 3, word: '样板' }])
  assert.ok(ingested.text.includes('第 3 行'), ingested.text)
  assert.ok(ingested.text.includes('用词不够日常'), ingested.text)
  // The stored design is untouched by the warning: it still went on to the implementation step.
  const stored = await readModule(world.moduleDir)
  assert.equal(stored.slices[0].status, 'implementing')
  assert.equal(stored.slices[0].design.focus, 'plugin-dev')
})

test('the design text is scanned with the shipped word list when the setting is missing', async (t) => {
  const world = await setupModule(t, { config: { ...FULL_CONFIG, plainWords: undefined } })
  const designMd = ['# 设计稿', '', '这段写了门禁。', '', '动作名 `review-render` 不算。', ''].join('\n')
  const { ingested } = await designAndImplement(world, { designMd })
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.deepEqual(ingested.warnings, [{ line: 3, word: '门禁' }])
})

test('a check reports unreadable neighbour directories even when nothing overlaps', async (t) => {
  // An empty neighbour module only exists to make the module root a real setting.
  const world = await setupModule(t, { neighbour: { files: [] } })
  const modulesRoot = join(world.root, 'modules')
  await mkdir(join(modulesRoot, 'torn'), { recursive: true })
  await writeFile(join(modulesRoot, 'torn', 'module.json'), '{ 这不是 JSON\n', 'utf8')
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  // Nothing overlaps, but the answer still says the scan was blind in one place.
  assert.equal(Object.hasOwn(checked, 'otherModules'), false)
  assert.deepEqual(checked.otherModulesSkipped.map((item) => item.dir), [`${slash(modulesRoot)}/torn`])
  assert.ok(checked.text.includes('1 个模块目录没查成'), checked.text)
  assert.ok(checked.text.includes('不影响这次动作'), checked.text)
})

test('a check that read every neighbour keeps the old answer shape', async (t) => {
  // The neighbour changed a file the Slice does not touch, so the scan is complete and finds nothing.
  const world = await setupModule(t, { neighbour: { files: ['src/elsewhere.cpp'] } })
  await designAndImplement(world)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal(Object.hasOwn(checked, 'otherModules'), false)
  assert.equal(Object.hasOwn(checked, 'otherModulesSkipped'), false)
  assert.equal(/没查成/.test(checked.text), false, checked.text)
})
