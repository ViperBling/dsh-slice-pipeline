import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { REVIEW_TIER_KEYS, WORKFLOW_MODES } from '../lib/config.js'
import { renderModuleDoc } from '../lib/slice-module/module-doc.js'
import { childNameOf, designerPrompt } from '../lib/slice-module/taskbook.js'
import { readModule } from '../lib/slice-module/store.js'
import {
  ACTION_NAMES, SLICE_MODULE_TOOL, createSliceModuleTool, registerSliceModuleTool, sliceModuleToolStatus
} from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import { initParams, initRepo, outlineSlices, tempDir, writeFileIn, writeJson } from './helpers/slice-module.js'

/**
 * Canonical tool used by the behaviour tests; this also exercises argument coercion.
 * The default config is the projection a host older than the workflow setting had: it carries no
 * `defaultWorkflow` key, so a module created through it keeps the full flow.
 * @param config - plugin config projection to read instead
 */
function makeTool(config = {}) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: '/p',
    getConfig: () => config,
    getTeams: () => undefined,
    getTools: () => undefined
  }).definition)
}

/** The line of a status summary that describes one slice. */
function sliceLine(text, id) {
  return text.split('\n').find((line) => line.startsWith(`- ${id}`))
}

test('the canonical definition keeps the fixed parameter table', () => {
  const canonical = makeTool()

  assert.equal(canonical.name, SLICE_MODULE_TOOL)
  assert.equal(canonical.parameters.type, 'object')
  assert.equal(canonical.parameters.additionalProperties, false)
  assert.ok(canonical.parameters.required.includes('action'))
  // The module may be named instead of addressed: `moduleDir` stays usable but is no longer required.
  assert.equal(canonical.parameters.required.includes('moduleDir'), false)
  assert.equal(canonical.parameters.properties.moduleDir.type, 'string')
  assert.equal(canonical.parameters.properties.module.type, 'string')
  // The two parameters that decide where a module lives are named, not addressed: both are plain
  // strings, and only `primaryWorkspace` says that it belongs to one action.
  assert.equal(canonical.parameters.properties.projectRoot.type, 'string')
  assert.equal(canonical.parameters.properties.primaryWorkspace.type, 'string')
  assert.match(canonical.parameters.properties.projectRoot.description, /绝对路径/)
  assert.match(canonical.parameters.properties.primaryWorkspace.description, /仅 init/)
  assert.deepEqual(canonical.parameters.properties.action.enum, ACTION_NAMES)
  assert.ok(canonical.parameters.properties.action.enum.includes('revert'))
  assert.ok(canonical.parameters.properties.action.enum.includes('evidence-add'))
  assert.equal(canonical.parameters.properties.workspaces.type, 'array')
  assert.equal(canonical.parameters.properties.workspaces.items.type, 'object')
  assert.equal(canonical.parameters.properties.workspaces.items.additionalProperties, true)
  assert.equal(canonical.parameters.properties.workspaces.items.properties.root.type, 'string')
  assert.equal(canonical.parameters.properties.workspaces.items.properties.tests.items.properties.timeoutMinutes.type, 'integer')
  assert.equal(canonical.parameters.properties.nonGoals.items.type, 'string')
  assert.equal(canonical.parameters.properties.userOwned.type, 'array')
  assert.equal(canonical.parameters.properties.userOwned.items.type, 'string')
  assert.equal(canonical.parameters.properties.highRiskConfirmed.type, 'boolean')
  assert.ok(canonical.parameters.properties.action.enum.includes('review-render'))
  assert.ok(canonical.parameters.properties.action.enum.includes('review-ingest'))
  assert.equal(canonical.parameters.properties.full.type, 'boolean')
  assert.equal(canonical.parameters.properties.leakExceptions.type, 'array')
  assert.equal(canonical.parameters.properties.leakExceptions.items.type, 'string')
  // `receipt` is written in the author dialect as `type: 'json'`, which canonicalizes to a parameter
  // without a declared type: any JSON is accepted. Only the description carries the field contract.
  assert.equal(canonical.parameters.properties.receipt.type, undefined)
  assert.match(canonical.parameters.properties.receipt.description, /status/)
  assert.match(canonical.parameters.properties.receipt.description, /artifactSha12/)
  assert.match(canonical.parameters.properties.receipt.description, /summary/)
  // The optional half is named too, so a model is not told to drop fields the verifier accepts.
  for (const optional of ['findings', 'questions', 'taskBookSha12', 'designPath', 'designMdSha12']) {
    assert.ok(canonical.parameters.properties.receipt.description.includes(optional), optional)
  }
  // The adaptive workflow enters through the same fixed table: three actions and the parameters they
  // read, so a model can see every stage name it may skip and every mode it may start or upgrade to.
  for (const action of ['skip', 'unskip', 'upgrade']) {
    assert.ok(canonical.parameters.properties.action.enum.includes(action), action)
  }
  assert.deepEqual(canonical.parameters.properties.workflow.enum, WORKFLOW_MODES)
  assert.equal(canonical.parameters.properties.stages.type, 'array')
  assert.equal(canonical.parameters.properties.stages.items.type, 'string')
  assert.match(canonical.parameters.properties.stages.description, /design-confirm/)
  assert.match(canonical.parameters.properties.stages.description, /recheck/)
  assert.deepEqual(canonical.parameters.properties.skipScope.enum, ['once', 'slice', 'module'])
  assert.equal(canonical.parameters.properties.skipId.type, 'string')
  assert.equal(canonical.parameters.properties.focus.type, 'string')
  assert.deepEqual(canonical.parameters.properties.reviewTier.enum, REVIEW_TIER_KEYS)
  assert.deepEqual(canonical.parameters.properties.style.enum, ['brief', 'full'])
  // `full` has two jobs now: a full review round, and a final acceptance check that ignores the path
  // filter but still honours the stages the user skipped.
  assert.match(canonical.parameters.properties.full.description, /全量验收/)
  assert.match(canonical.parameters.properties.full.description, /不覆盖/)
  for (const option of ['paths', 'parallel', 'reuse', 'inputs']) {
    assert.ok(
      canonical.parameters.properties.workspaces.items.properties.tests.items.properties[option] !== undefined,
      option
    )
  }
  assert.equal(canonical.parameters.properties.workspaces.items.properties.tests.items.properties.parallel.type, 'boolean')
  assert.equal(typeof canonical.execute, 'function')
  assert.equal(typeof canonical.output.render, 'function')
})

test('a module goes from init to an approved outline', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()

  const created = await tool.execute(initParams(moduleDir, repo))
  assert.equal(created.ok, true)
  assert.equal(created.revision, 1)

  const initial = await tool.execute({ action: 'status', moduleDir })
  assert.ok(initial.text.includes('还没有决定'))
  assert.ok(initial.text.includes('未导入'))
  assert.ok(initial.text.includes('outline-ingest'))

  const first = await tool.execute({
    action: 'decide', moduleDir, text: '先做状态文件', reason: '状态坏了后面全乱', userQuote: '1. 是'
  })
  const second = await tool.execute({
    action: 'decide', moduleDir, text: '只支持 Git', reason: 'P4 以后再说', userQuote: '2. 是'
  })
  assert.equal(first.id, 'D01')
  assert.equal(second.id, 'D02')

  const withDecisions = await readModule(moduleDir)
  assert.equal(withDecisions.contract.asOf, 'D02')
  assert.equal(withDecisions.contract.decisions.length, 2)
  assert.equal(withDecisions.contract.decisions[1].text, '只支持 Git')
  assert.deepEqual(withDecisions.contract.decisions[0].affects, [])

  const outlinePath = join(moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  const imported = await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath })
  assert.equal(imported.ok, true)
  assert.deepEqual(imported.ids, ['S01', 'S02'])

  const draftStatus = await tool.execute({ action: 'status', moduleDir })
  assert.ok(draftStatus.text.includes('草稿'))

  const stored = await readModule(moduleDir)
  assert.equal(stored.outline.status, 'draft')
  assert.equal(stored.slices[0].status, 'planned')
  assert.equal(stored.slices[0].designStale, false)
  assert.deepEqual(stored.slices[0].checks, [])
  assert.equal(stored.slices[0].dispatches, 0)
  assert.deepEqual(stored.slices[1].dependsOn, ['S01'])
  assert.equal(stored.slices[1].workspace, 'main')

  const approved = await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' })
  assert.equal(approved.ok, true)
  const approvedModule = await readModule(moduleDir)
  assert.equal(approvedModule.outline.status, 'approved')
  assert.equal(approvedModule.outline.approvalQuote, '大纲可以')
  assert.equal(typeof approvedModule.outline.approvedAt, 'string')

  const after = await tool.execute({ action: 'status', moduleDir })
  assert.ok(after.text.includes('已批准'))
  assert.ok(after.text.includes('截至 D02'))
  const firstLine = sliceLine(after.text, 'S01')
  const secondLine = sliceLine(after.text, 'S02')
  assert.ok(firstLine !== undefined)
  assert.ok(firstLine.includes('可以开工'))
  assert.ok(secondLine !== undefined)
  assert.ok(secondLine.includes('等 S01 交付'))

  const doc = await readFile(join(moduleDir, 'module.md'), 'utf8')
  assert.ok(doc.startsWith('# 演示模块'))
  assert.ok(doc.includes('已批准'))
  assert.ok(doc.includes('S01'))
  assert.ok(doc.includes('只支持 Git'))
})

test('a slice marked as done outside starts accepted and unblocks its dependents', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  await tool.execute(initParams(moduleDir, repo))

  const slices = outlineSlices()
  slices[0].doneOutside = '已经在插件之外做完，报告在 docs/outside.md'
  const outlinePath = join(moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices })
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath })

  const stored = await readModule(moduleDir)
  assert.equal(stored.slices[0].status, 'accepted')
  assert.equal(stored.slices[0].acceptQuote, '已经在插件之外做完，报告在 docs/outside.md')
  assert.equal(typeof stored.slices[0].acceptedAt, 'string')
  assert.equal(stored.slices[1].status, 'planned')

  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '可以' })
  const after = await tool.execute({ action: 'status', moduleDir })
  const secondLine = sliceLine(after.text, 'S02')
  assert.ok(after.text.includes('S01（已交付）'))
  assert.ok(secondLine !== undefined)
  assert.ok(secondLine.includes('可以开工'))
})

test('decide marks affected designs stale and lifts a contract block', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  await tool.execute(initParams(moduleDir, repo))
  const outlinePath = join(moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath })

  const module = await readModule(moduleDir)
  module.slices[0].status = 'designed'
  module.slices[1].status = 'blocked'
  module.slices[1].blockedReason = { kind: 'contract', detail: '契约没写清' }
  await writeJson(join(moduleDir, 'module.json'), module)

  const decided = await tool.execute({
    action: 'decide', moduleDir, text: '补一条契约', reason: '原来看不清', userQuote: '好',
    affects: ['S01', 'S02']
  })
  assert.equal(decided.ok, true)

  const updated = await readModule(moduleDir)
  assert.equal(updated.slices[0].designStale, true)
  assert.equal(updated.slices[1].status, 'implementing')
  assert.equal(updated.slices[1].blockedReason, null)
  assert.deepEqual(updated.contract.decisions[0].affects, ['S01', 'S02'])

  await assert.rejects(
    () => tool.execute({ action: 'decide', moduleDir, text: 'x', reason: 'y', userQuote: 'z', affects: ['S09'] }),
    (error) => String(error.message).includes('affects 里的 S09 不在大纲里')
  )
  await assert.rejects(
    () => tool.execute({ action: 'decide', moduleDir, text: 'x', reason: 'y', userQuote: 'z', replaces: 'D09' }),
    (error) => String(error.message).includes('replaces 里的 D09 不存在')
  )
})

test('a decision without affects stales every design, a named one only its own Slices', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  await tool.execute(initParams(moduleDir, repo))
  const outlinePath = join(moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath })
  const loaded = await readModule(moduleDir)
  for (const slice of loaded.slices) slice.status = 'designed'
  await writeJson(join(moduleDir, 'module.json'), loaded)

  // No `affects` means every Slice: a design ingested against the old contract is stale on all of them,
  // and the ones nobody confirmed yet must not be confirmable on top of the new decision.
  await tool.execute({ action: 'decide', moduleDir, text: '接口要保留', reason: '兼容旧调用', userQuote: '对' })
  let updated = await readModule(moduleDir)
  assert.deepEqual(updated.contract.decisions[0].affects, [])
  assert.equal(updated.slices[0].designStale, true)
  assert.equal(updated.slices[1].designStale, true)

  // A contract stop is released only when the decision names the Slice: the module-wide path stays out,
  // because resuming every stopped Slice on one decision is the risk this asymmetry buys safety from.
  updated.slices[0].designStale = false
  updated.slices[1].designStale = false
  updated.slices[1].status = 'blocked'
  updated.slices[1].blockedReason = { kind: 'contract', detail: '契约没写清' }
  await writeJson(join(moduleDir, 'module.json'), updated)
  await tool.execute({ action: 'decide', moduleDir, text: '只改第一片', reason: '第二片不受影响', userQuote: '对', affects: ['S01'] })
  updated = await readModule(moduleDir)
  assert.equal(updated.slices[0].designStale, true)
  assert.equal(updated.slices[1].designStale, false)
  assert.equal(updated.slices[1].status, 'blocked')
  await tool.execute({ action: 'decide', moduleDir, text: '全模块再加一条', reason: '两片都要遵守', userQuote: '对' })
  updated = await readModule(moduleDir)
  assert.equal(updated.slices[1].status, 'blocked')
  assert.deepEqual(updated.slices[1].blockedReason, { kind: 'contract', detail: '契约没写清' })
})

test('init rejects bad input with a precise reason', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const plain = join(root, 'plain')
  await mkdir(plain, { recursive: true })
  const tool = makeTool()
  const good = initParams(join(root, 'module'), repo)

  await assert.rejects(
    () => tool.execute({ ...good, moduleDir: 'relative/module' }),
    /moduleDir 必须是绝对路径/
  )
  await assert.rejects(
    () => tool.execute({ ...good, moduleDir: join(root, 'm-empty'), workspaces: [] }),
    /workspaces 必须是 1 到 4 个/
  )
  await assert.rejects(
    () => tool.execute({
      ...good, moduleDir: join(root, 'm-p4'), workspaces: [{ name: 'main', vcs: 'p4', root: repo }]
    }),
    /P4 工作区不能放在 git 仓库里/
  )
  await assert.rejects(
    () => tool.execute({
      ...good, moduleDir: join(root, 'm-nonrepo'), workspaces: [{ name: 'main', vcs: 'git', root: plain }]
    }),
    /不是 git 仓库的顶层目录/
  )
  await assert.rejects(
    () => tool.execute({ ...good, moduleDir: join(repo, 'inner') }),
    /不能和工作区放在一起/
  )
  await assert.rejects(
    () => tool.execute({ ...good, moduleDir: root }),
    /不能和工作区放在一起/
  )
  await assert.rejects(
    () => tool.execute({
      ...good, moduleDir: join(root, 'm-rel'), workspaces: [{ name: 'main', vcs: 'git', root: 'repo' }]
    }),
    /root 必须是绝对路径/
  )
  const nested = join(repo, 'sub')
  await mkdir(nested, { recursive: true })
  await assert.rejects(
    () => tool.execute({
      ...good, moduleDir: join(root, 'm-nested'), workspaces: [{ name: 'main', vcs: 'git', root: nested }]
    }),
    /不是 git 仓库的顶层目录/
  )
  await assert.rejects(
    () => tool.execute({
      ...good, moduleDir: join(root, 'm-missing'), workspaces: [{ name: 'main', vcs: 'git', root: join(root, 'nope') }]
    }),
    /不存在或不是目录/
  )
  await assert.rejects(
    () => tool.execute({
      ...good, moduleDir: join(root, 'm-name'), workspaces: [{ name: 'Main', vcs: 'git', root: repo }]
    }),
    /name 必须是小写字母开头/
  )
  await assert.rejects(
    () => tool.execute({
      ...good,
      moduleDir: join(root, 'm-build'),
      workspaces: [{ name: 'main', vcs: 'git', root: repo, build: [{ name: 'build' }] }]
    }),
    /缺少 command/
  )
  await assert.rejects(
    () => tool.execute({
      ...good,
      moduleDir: join(root, 'm-timeout'),
      workspaces: [{ name: 'main', vcs: 'git', root: repo, tests: [{ name: 'unit', command: 'npm test', timeoutMinutes: 0 }] }]
    }),
    /timeoutMinutes 必须是 1 到 1440 的整数/
  )

  const created = await tool.execute(good)
  assert.equal(created.ok, true)
  await assert.rejects(() => tool.execute(good), /已经有 module\.json/)
})

test('a failing module.md write is only a warning in the action summary', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  await tool.execute(initParams(moduleDir, repo))

  await rm(join(moduleDir, 'module.md'), { force: true })
  await mkdir(join(moduleDir, 'module.md'))
  const decided = await tool.execute({
    action: 'decide', moduleDir, text: '先做状态文件', reason: '状态坏了后面全乱', userQuote: '1. 是'
  })

  assert.equal(decided.ok, true)
  assert.match(decided.text, /状态已经保存/)
  assert.match(decided.text, /module\.md 没更新/)
  const module = await readModule(moduleDir)
  assert.equal(module.contract.decisions.length, 1)
  assert.equal(module.revision, 2)
})

test('init accepts a numeric timeout sent as text', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()

  await tool.execute({
    ...initParams(moduleDir, repo),
    workspaces: [{
      name: 'main',
      vcs: 'git',
      root: repo,
      build: [],
      tests: [{ name: 'unit', command: 'npm test', timeoutMinutes: '30' }]
    }]
  })

  const module = await readModule(moduleDir)
  assert.equal(module.workspaces.main.tests[0].timeoutMinutes, 30)
})

test('outline-ingest rejects a malformed outline with a precise reason', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  await tool.execute(initParams(moduleDir, repo))
  const outlinePath = join(moduleDir, 'outline.json')
  const ingest = () => tool.execute({ action: 'outline-ingest', moduleDir, outlinePath })
  const [first, second] = outlineSlices()

  await writeJson(outlinePath, { slices: [] })
  await assert.rejects(ingest, /slices 不能为空/)

  await writeJson(outlinePath, { slices: [{ ...first, id: 'S03' }] })
  await assert.rejects(ingest, /必须从 S 加两位数字开始/)

  await writeJson(outlinePath, { slices: [{ ...first, dependsOn: ['S02'] }, second] })
  await assert.rejects(ingest, /只能依赖前面的 Slice/)

  await writeJson(outlinePath, { slices: [{ ...first, dependsOn: ['S01'] }] })
  await assert.rejects(ingest, /不能依赖自己/)

  await writeJson(outlinePath, { slices: [{ ...first, acceptance: [] }] })
  await assert.rejects(ingest, /acceptance 必须是非空字符串数组/)

  await writeJson(outlinePath, { slices: [{ ...first, size: 'huge' }] })
  await assert.rejects(ingest, /size 必须是 small、medium 或 large/)

  await writeJson(outlinePath, { slices: [{ ...first, doneOutside: 42 }] })
  await assert.rejects(ingest, /doneOutside 必须是一句非空的说明/)

  const outsidePath = join(root, 'outside.json')
  await writeJson(outsidePath, { slices: outlineSlices() })
  await assert.rejects(
    () => tool.execute({ action: 'outline-ingest', moduleDir, outlinePath: outsidePath }),
    /必须放在模块目录里面/
  )

  await assert.rejects(
    () => tool.execute({ action: 'outline-ingest', moduleDir, outlinePath: join(moduleDir, 'nope.json') }),
    /读不到大纲文件/
  )

  await writeJson(outlinePath, { slices: outlineSlices() })
  await assert.rejects(
    () => tool.execute({ action: 'outline-approve', moduleDir, userQuote: '可以' }),
    /大纲现在还不能批准/
  )
  await ingest()
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '可以' })
  await assert.rejects(ingest, /大纲已经批准/)
})

test('arrays sent as JSON text are restored before validation', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  const params = initParams(moduleDir, repo, { nonGoals: undefined })
  await tool.execute({
    ...params,
    nonGoals: JSON.stringify(['不做 P4']),
    workspaces: JSON.stringify(params.workspaces)
  })

  const created = await readModule(moduleDir)
  assert.deepEqual(created.contract.nonGoals, ['不做 P4'])
  assert.equal(created.workspaces.main.root.includes('\\'), false)

  const outlinePath = join(moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath })
  await tool.execute({
    action: 'decide', moduleDir, text: '范围加一个', reason: '漏了', userQuote: '好',
    affects: JSON.stringify(['S01'])
  })
  const updated = await readModule(moduleDir)
  assert.deepEqual(updated.contract.decisions[0].affects, ['S01'])
})

test('an unknown action name is rejected', async () => {
  const tool = makeTool()
  await assert.rejects(
    () => tool.execute({ action: 'nope', moduleDir: 'C:/m' }),
    /action 必须是/
  )
})

test('custom handlers receive the assembled context and render prints only text', async () => {
  const seen = []
  const { definition } = createSliceModuleTool({
    pluginRoot: '/p',
    getConfig: () => ({ roles: { task: 'p/m' } }),
    getTeams: () => 'teams',
    getTools: () => 'tools',
    getJobs: () => 'jobs',
    getSchedule: () => 'schedule',
    now: () => '2026-05-06T07:08:09.000Z',
    handlers: {
      status: async (params, context) => {
        seen.push({ params, context })
        return { ok: true, action: 'status', text: '自定义摘要' }
      }
    }
  })

  const value = await definition.execute({ action: 'status', moduleDir: 'C:/m' }, { agent: { id: 'lead-1' } })
  assert.equal(value.text, '自定义摘要')
  assert.equal(seen.length, 1)
  assert.equal(seen[0].context.pluginRoot, '/p')
  assert.equal(seen[0].context.now(), '2026-05-06T07:08:09.000Z')
  assert.equal(seen[0].context.teams, 'teams')
  assert.equal(seen[0].context.tools, 'tools')
  assert.equal(seen[0].context.jobs, 'jobs')
  // The host scheduler is optional, so it reaches the action as data instead of being required to exist.
  assert.equal(seen[0].context.schedule, 'schedule')
  assert.deepEqual(seen[0].context.exec, { agent: { id: 'lead-1' } })
  assert.deepEqual(seen[0].context.config, { roles: { task: 'p/m' } })
  assert.deepEqual(definition.output.render({}, value), [{ type: 'text', text: '自定义摘要' }])
  assert.deepEqual(definition.output.render({}, undefined), [{ type: 'text', text: '' }])
})

test('registerSliceModuleTool registers the tool and records the status', () => {
  const registered = []
  const ctx = {
    get() { return undefined },
    tools: {
      register(definition) {
        registered.push(definition)
        return () => {}
      }
    }
  }

  const dispose = registerSliceModuleTool(ctx, { pluginRoot: '/p', getConfig: () => ({}) })
  assert.equal(registered.length, 1)
  assert.equal(registered[0].name, SLICE_MODULE_TOOL)
  assert.equal(registered[0].parameters.additionalProperties, false)
  assert.equal(typeof dispose, 'function')
  assert.equal(sliceModuleToolStatus().ok, true)
})

test('registerSliceModuleTool hands the optional host scheduler to the actions', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const requested = []
  const schedule = { async create() { return { id: 'schedule-1' } }, async edit() { return { deleted: true } } }
  let registered = null
  const ctx = {
    get(name) {
      requested.push(name)
      return name === 'schedule' ? schedule : undefined
    },
    tools: {
      register(definition) {
        registered = definition
        return () => {}
      }
    }
  }
  registerSliceModuleTool(ctx, { pluginRoot: '/p', getConfig: () => ({}) })
  assert.ok(registered !== null)
  const tool = toCanonicalDefinition(registered)
  await tool.execute(initParams(moduleDir, repo))
  const status = await tool.execute({ action: 'status', moduleDir })
  assert.equal(status.ok, true, status.text)
  // The scheduler is read lazily, per call, and not folded into the registration requirements.
  assert.ok(requested.includes('schedule'))
})

test('a throwing tool registry yields a no-op disposer and records the reason', () => {
  const ctx = {
    get() { return undefined },
    tools: {
      register() { throw new Error('registry boom') }
    }
  }

  const dispose = registerSliceModuleTool(ctx, { pluginRoot: '/p', getConfig: () => ({}) })
  assert.equal(typeof dispose, 'function')
  assert.doesNotThrow(() => dispose())
  assert.equal(sliceModuleToolStatus().ok, false)
  assert.match(sliceModuleToolStatus().reason, /registry boom/)
})
test('an action without a handler says it is not implemented yet', async () => {
  const { definition } = createSliceModuleTool({
    pluginRoot: '/p',
    getConfig: () => ({}),
    handlers: { status: undefined }
  })
  await assert.rejects(
    () => definition.execute({ action: 'status', moduleDir: 'C:/m' }),
    /动作 status 这个动作还没有实现/
  )
})

test('decide refuses a number-leak exception that is a number itself', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  await tool.execute(initParams(moduleDir, repo))

  for (const bad of ['D02', 'S01', 'S01-a']) {
    await assert.rejects(
      () => tool.execute({ action: 'decide', moduleDir, text: '原因', reason: '理由', userQuote: '好', leakExceptions: [bad] }),
      /例外不能是编号本身/
    )
  }
  await assert.rejects(
    () => tool.execute({ action: 'decide', moduleDir, text: '原因', reason: '理由', userQuote: '好', leakExceptions: ['有 空格'] }),
    /例外不能包含空白/
  )
  await assert.rejects(
    () => tool.execute({ action: 'decide', moduleDir, text: '原因', reason: '理由', userQuote: '好', leakExceptions: ['x'.repeat(65)] }),
    /不能超过 64 个字符/
  )

  const decided = await tool.execute({
    action: 'decide', moduleDir, text: '格式名不是编号', reason: '正常代码', userQuote: '对', leakExceptions: ['D24_UNORM']
  })
  assert.equal(decided.ok, true)
  const stored = await readModule(moduleDir)
  assert.deepEqual(stored.contract.decisions[0].leakExceptions, ['D24_UNORM'])
})
test('only init may name a primary workspace', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  await tool.execute(initParams(moduleDir, repo))

  // Every other action works on the module it was given, so a main workspace there would silently
  // mean nothing; it is refused with the one action that does read it.
  for (const action of ['status', 'outline-ingest', 'check', 'report']) {
    await assert.rejects(
      () => tool.execute({ action, moduleDir, primaryWorkspace: 'main' }),
      /参数 primaryWorkspace 只用于 init/,
      `非 init 动作应当拒绝 primaryWorkspace：${action}`
    )
  }
  // An empty value is not a name, so the same action goes through.
  const status = await tool.execute({ action: 'status', moduleDir, primaryWorkspace: '   ' })
  assert.equal(status.ok, true, status.text ?? status.reason)
})

test('a single git workspace keeps the old top-level error text and the old check order', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const plain = join(root, 'plain')
  await mkdir(plain, { recursive: true })
  const tool = makeTool()
  const slash = (value) => value.split(sep).join('/')
  const refuse = (params) => tool.execute(params).then(() => null, (error) => error)

  // The full sentence the single-workspace version used, word for word.
  const exact = await refuse({
    action: 'init', moduleDir: join(root, 'm-top'), title: 't', goal: 'g',
    workspaces: [{ name: 'main', vcs: 'git', root: plain, build: [], tests: [] }]
  })
  assert.equal(
    exact.message,
    `slice_module：workspaces[0].root 不是 git 仓库的顶层目录：${slash(plain)}；这一版要求工作区根目录就是仓库顶层`
  )

  // The git top-level check comes before the module-directory containment check.
  const containment = await refuse({
    action: 'init', moduleDir: join(plain, 'module'), title: 't', goal: 'g',
    workspaces: [{ name: 'main', vcs: 'git', root: plain, build: [], tests: [] }]
  })
  assert.match(containment.message, /不是 git 仓库的顶层目录/)
  assert.equal(containment.message.includes('模块目录不能和工作区放在一起'), false)

  // It also comes before the build and test command checks.
  const brokenBuild = await refuse({
    action: 'init', moduleDir: join(root, 'm-build-order'), title: 't', goal: 'g',
    workspaces: [{ name: 'main', vcs: 'git', root: plain, build: [{ name: 'build' }] }]
  })
  assert.match(brokenBuild.message, /不是 git 仓库的顶层目录/)
  assert.equal(brokenBuild.message.includes('缺少 command'), false)

  // The version check comes before the name check, as it always did for one workspace.
  const versionFirst = await refuse({
    action: 'init', moduleDir: join(root, 'm-vcs'), title: 't', goal: 'g',
    workspaces: [{ name: 'Main', vcs: 'bzr', root: repo }]
  })
  assert.match(versionFirst.message, /workspaces\[0\]\.vcs 只支持 git 或 p4/)

  // Several workspaces keep their own position in the message, because that position is new.
  const many = await refuse({
    action: 'init', moduleDir: join(root, 'm-many'), title: 't', goal: 'g',
    workspaces: [
      { name: 'engine', vcs: 'git', root: repo, build: [], tests: [] },
      { name: 'other', vcs: 'git', root: plain, build: [], tests: [] }
    ]
  })
  assert.match(many.message, /workspaces\[1\]\.root 不是 git 仓库的顶层目录/)
  assert.ok(many.message.includes('这个工作区的根目录必须就是仓库顶层'))
})

test('init accepts a repository top level reached through a linked parent directory', async (t) => {
  const root = await tempDir(t)
  const real = join(root, 'real')
  await mkdir(real, { recursive: true })
  await initRepo(join(real, 'repo'))
  const link = join(root, 'linked')
  try {
    await symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error?.code)) {
      t.skip(`这个环境不允许创建目录链接（${error.code}），无法验证链接父目录下的仓库顶层`)
      return
    }
    throw error
  }
  const tool = makeTool()
  const created = await tool.execute(initParams(join(root, 'module'), join(link, 'repo')))
  assert.equal(created.ok, true, created.text ?? created.reason)

  // The same repository reached one level down is a subdirectory, not a top level.
  await mkdir(join(real, 'repo', 'sub'), { recursive: true })
  await assert.rejects(
    () => tool.execute(initParams(join(root, 'module-sub'), join(link, 'repo', 'sub'))),
    /不是 git 仓库的顶层目录/
  )
})

test('a decision kind is stored and shows up in the status summary and module.md', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  await tool.execute(initParams(moduleDir, repo))

  const kinded = await tool.execute({
    action: 'decide', moduleDir, kind: 'non-goal', text: '不做 P4 支持', reason: '这一轮只做 Git', userQuote: '只做 Git'
  })
  assert.equal(kinded.ok, true, kinded.text ?? kinded.reason)
  // A caller that names no kind keeps working: the field is stored as an empty string.
  const plain = await tool.execute({
    action: 'decide', moduleDir, text: '验收看读写一致', reason: '用户这么说的', userQuote: '对'
  })
  assert.equal(plain.ok, true, plain.text ?? plain.reason)

  const stored = await readModule(moduleDir)
  assert.equal(stored.schemaVersion, 1)
  assert.deepEqual(stored.contract.decisions.map((decision) => decision.kind), ['non-goal', ''])
  // The answer names the number with the Chinese label; the numbers come from the module, so this
  // file never spells one out.
  const [kindedId, plainId] = stored.contract.decisions.map((decision) => decision.id)
  assert.ok(kinded.text.includes(`${kindedId}（非目标）`), kinded.text)

  const status = await tool.execute({ action: 'status', moduleDir })
  assert.ok(status.text.includes('决定：D01（非目标）、D02'), status.text)

  const doc = await readFile(join(moduleDir, 'module.md'), 'utf8')
  assert.ok(doc.includes('| D01（非目标） | 不做 P4 支持 |'), doc)
  // A decision with no kind prints the bare id, which is exactly how an older module renders.
  assert.ok(doc.includes('| D02 | 验收看读写一致 |'), doc)

  // A module written before kinds existed has no `kind` key at all; it still renders, without a label.
  const oldModule = {
    ...stored,
    contract: {
      ...stored.contract,
      decisions: stored.contract.decisions.map(({ kind, ...rest }) => rest)
    }
  }
  const oldDoc = renderModuleDoc(oldModule)
  assert.ok(oldDoc.includes('| D01 | 不做 P4 支持 |'), oldDoc)
  assert.equal(oldDoc.includes('D01（'), false, oldDoc)

  // An unknown kind is refused instead of being stored as a label nobody can read.
  await assert.rejects(
    () => tool.execute({ action: 'decide', moduleDir, kind: 'nice-to-have', text: 'x', reason: 'y', userQuote: 'z' }),
    /参数 kind 只能是/
  )
})

/** A module at an approved outline, ready for the tests that stop or restart work. */
async function approvedModule(t) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeTool()
  await tool.execute(initParams(moduleDir, repo))
  const outlinePath = join(moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath })
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' })
  return { root, repo, moduleDir, tool }
}

/** Put the Slice statuses a test needs into module.json, the way a half-done module looks. */
async function setSliceStatuses(moduleDir, statuses) {
  const stored = await readModule(moduleDir)
  for (const [sliceId, status] of Object.entries(statuses)) {
    const target = stored.slices.find((slice) => slice.id === sliceId)
    assert.ok(target !== undefined, `missing ${sliceId}`)
    target.status = status
  }
  await writeJson(join(moduleDir, 'module.json'), stored)
}

test('abandon stops a slice where it is, leaves the work tree and gives the downstream a way out', async (t) => {
  const { repo, moduleDir, tool } = await approvedModule(t)
  await setSliceStatuses(moduleDir, { 'S01': 'implementing', 'S02': 'implementing' })
  await writeFileIn(repo, 'src/a.js', 'const a = 1\n')
  await mkdir(join(moduleDir, 'S01'), { recursive: true })
  await writeFile(join(moduleDir, 'S01', 'check-1.json'), '{}\n')

  const result = await tool.execute({ action: 'abandon', moduleDir, sliceId: 'S01', userQuote: '这一片不要了' })
  assert.equal(result.ok, true)
  assert.ok(result.text.includes('没有动你的工作区'))
  const after = await readModule(moduleDir)
  assert.equal(after.slices[0].status, 'abandoned')
  assert.equal(after.slices[0].abandonFromStatus, 'implementing')
  assert.equal(after.slices[0].abandonQuote, '这一片不要了')
  // The work tree and the check evidence stay exactly where they were.
  assert.equal(await readFile(join(repo, 'src/a.js'), 'utf8'), 'const a = 1\n')
  assert.equal(await readFile(join(moduleDir, 'S01', 'check-1.json'), 'utf8'), '{}\n')
  // A downstream Slice that had already started waits for the user, instead of silently running on.
  assert.equal(after.slices[1].status, 'blocked')
  assert.equal(after.slices[1].blockedReason.kind, 'dependency-abandoned')
  // The stop has a way out: resolve puts the Slice back where it stopped.
  const resolved = await tool.execute(
    { action: 'resolve', moduleDir, sliceId: 'S02', userQuote: 'S02 继续做' },
    { agent: { id: 'lead-1' } }
  )
  assert.equal(resolved.ok, true)
  assert.equal((await readModule(moduleDir)).slices[1].status, 'implementing')
  // A Slice that is already over cannot be abandoned again.
  await assert.rejects(
    tool.execute({ action: 'abandon', moduleDir, sliceId: 'S01', userQuote: '再停一次' }),
    /终态/
  )
})

test('replan archives the old module and opens a clean one in the same directory', async (t) => {
  const { repo, moduleDir, tool } = await approvedModule(t)
  await mkdir(join(moduleDir, 'S01'), { recursive: true })
  await writeFile(join(moduleDir, 'S01', 'patch.txt'), 'old evidence\n')
  await mkdir(join(moduleDir, '.snapshots'), { recursive: true })
  await writeFile(join(moduleDir, '.snapshots', 'ref'), 'snap\n')
  await writeFileIn(repo, 'src/b.js', 'const b = 2\n')
  const before = await readModule(moduleDir)

  const result = await tool.execute({ action: 'replan', moduleDir, userQuote: '方向变了，重新安排' })
  assert.equal(result.ok, true)
  const after = await readModule(moduleDir)
  // The revision continues across the restart, so a stale writer of the old plan cannot publish into the new one.
  assert.equal(after.revision, before.revision + 1)
  assert.deepEqual(after.slices, [])
  assert.equal(after.outline.status, 'none')
  assert.equal(after.title, before.title)
  // Everything the old plan left behind moved into the archive; the new module starts empty.
  const archived = join(moduleDir, after.replannedFrom.archiveDir)
  const archivedModule = JSON.parse(await readFile(join(archived, 'module.json'), 'utf8'))
  assert.equal(archivedModule.slices.length, 2)
  assert.equal(await readFile(join(archived, 'S01', 'patch.txt'), 'utf8'), 'old evidence\n')
  assert.equal(await readFile(join(archived, '.snapshots', 'ref'), 'utf8'), 'snap\n')
  // The user's work tree is never touched.
  assert.equal(await readFile(join(repo, 'src/b.js'), 'utf8'), 'const b = 2\n')
  const status = await tool.execute({ action: 'status', moduleDir })
  assert.ok(status.text.includes('未导入'))
  assert.ok(status.text.includes('重新规划'))
})

test('close finishes on the user word, keeps the snapshots of unfinished work and needs no commit', async (t) => {
  const { moduleDir, tool } = await approvedModule(t)
  const stored = await readModule(moduleDir)
  stored.slices[0].status = 'accepted'
  stored.slices[0].acceptedAt = '2026-02-01T00:00:00.000Z'
  stored.slices[0].acceptQuote = 'S01 可以'
  stored.slices[1].status = 'implementing'
  await writeJson(join(moduleDir, 'module.json'), stored)
  await mkdir(join(moduleDir, '.snapshots'), { recursive: true })
  await writeFile(join(moduleDir, '.snapshots', 'ref'), 'snap\n')

  // Without the user's explicit "finish anyway", the plugin stops and offers the way out instead of hanging.
  await assert.rejects(tool.execute({ action: 'close', moduleDir, userQuote: '结束吧' }), /force/)
  const forced = await tool.execute({ action: 'close', moduleDir, userQuote: '结束吧', force: true })
  assert.equal(forced.ok, true)
  const after = await readModule(moduleDir)
  assert.equal(typeof after.closedAt, 'string')
  assert.equal(after.closedWith.force, true)
  // Acceptance alone is completion: nothing here was submitted, and the first Slice is still accepted.
  assert.equal(after.slices[0].status, 'accepted')
  assert.equal(after.slices[1].status, 'abandoned')
  assert.equal(after.slices[1].abandonReason, 'close-force')
  // The evidence of the abandoned work survives a forced close.
  assert.equal(await readFile(join(moduleDir, '.snapshots', 'ref'), 'utf8'), 'snap\n')
  const status = await tool.execute({ action: 'status', moduleDir })
  assert.ok(status.text.includes('已结束'))
  // A finished module does not keep being developed; only reading, closing, restarting and commit
  // bookkeeping stay available (the internal number is deliberately not written here).
  await assert.rejects(
    tool.execute({ action: 'decide', moduleDir, text: '继续做', reason: '用户还想改', userQuote: '继续' }),
    /已经结束/
  )
  // Only an explicit purge removes the snapshots, and only after the module has ended.
  await assert.rejects(tool.execute({ action: 'close', moduleDir, userQuote: '再来一次' }), /purgeSnapshots|已经结束/)
  const purged = await tool.execute({ action: 'close', moduleDir, userQuote: '快照不要了', purgeSnapshots: true })
  assert.equal(purged.ok, true)
  await assert.rejects(readFile(join(moduleDir, '.snapshots', 'ref')), /ENOENT/)
})

test('submitted records the commit as optional bookkeeping and keeps the Slice accepted', async (t) => {
  const { moduleDir, tool } = await approvedModule(t)
  const stored = await readModule(moduleDir)
  stored.slices[0].status = 'accepted'
  stored.slices[0].acceptedAt = '2026-02-01T00:00:00.000Z'
  stored.slices[0].acceptQuote = 'S01 可以'
  await writeJson(join(moduleDir, 'module.json'), stored)

  const result = await tool.execute({ action: 'submitted', moduleDir, sliceId: 'S01', userQuote: '已经提交了' })
  assert.equal(result.ok, true)
  const after = await readModule(moduleDir)
  // The commit is recorded, but it is not a state: acceptance already finished this Slice.
  assert.equal(after.slices[0].status, 'accepted')
  assert.equal(after.slices[0].commit.quote, '已经提交了')
  assert.equal(typeof after.slices[0].commit.at, 'string')
  // Recording it twice is refused, and a recorded commit blocks `revert`.
  await assert.rejects(
    tool.execute({ action: 'submitted', moduleDir, sliceId: 'S01', userQuote: '再登记一次' }),
    /已经登记过提交/
  )
  await assert.rejects(
    tool.execute({ action: 'revert', moduleDir, sliceId: 'S01', userQuote: '撤回改动' }),
    /记过提交/
  )
  // A batch takes only the Slices that still need the record; an already registered one is skipped.
  const batch = await readModule(moduleDir)
  batch.slices[1].status = 'accepted'
  batch.slices[1].acceptedAt = '2026-02-01T00:00:00.000Z'
  batch.slices[1].acceptQuote = '第二片也可以'
  await writeJson(join(moduleDir, 'module.json'), batch)
  const all = await tool.execute({ action: 'submitted', moduleDir, userQuote: '都提交了', all: true })
  assert.equal(all.ok, true)
  const afterBatch = await readModule(moduleDir)
  assert.equal(typeof afterBatch.slices[1].commit.at, 'string')
  assert.equal(afterBatch.slices[0].commit.quote, '已经提交了')
})

test('a restarted module gets its own child names, a safe archive and a way back from an interrupted replan', async (t) => {
  const { moduleDir, tool } = await approvedModule(t)
  // Names are session-scoped in the host: a restarted plan must not ask for the name the old plan used.
  assert.equal(childNameOf({ role: 'designer', id: 's01', slice: { generation: 1 } }), 'designer-s01')
  assert.equal(childNameOf({ role: 'designer', id: 's01', slice: { generation: 2 } }), 'designer-s01-g2')
  assert.equal(
    childNameOf({ role: 'reviewer', id: 's01-a', slice: { generation: 2 }, detail: '-r1' }),
    'reviewer-s01-a-r1-g2'
  )
  // The generation is part of the task-book bytes, so the fingerprint of an old plan cannot match.
  assert.equal(designerPrompt({ module: { planGeneration: 1 }, slice: { id: 's01' } }).includes('计划代号'), false)
  assert.equal(designerPrompt({ module: { planGeneration: 2 }, slice: { id: 's01' } }).includes('计划代号'), true)

  // An `.archive` that is a link to somewhere else would move the module out from under its ignore rule.
  const outside = join(moduleDir, '..', 'elsewhere')
  await mkdir(outside, { recursive: true })
  await symlink(outside, join(moduleDir, '.archive'))
  await assert.rejects(
    tool.execute({ action: 'replan', moduleDir, userQuote: '方向变了' }),
    /不是模块目录里的普通目录/
  )
  assert.equal((await readModule(moduleDir)).revision >= 1, true)
  await rm(join(moduleDir, '.archive'))

  // A replan killed between archiving and publishing the new module is recovered instead of ending in init.
  await mkdir(join(moduleDir, '.archive', '2026-01-01T00-00-00-000Z'), { recursive: true })
  const stored = await readModule(moduleDir)
  await writeFile(join(moduleDir, '.archive', '2026-01-01T00-00-00-000Z', 'module.json'), `${JSON.stringify(stored)}\n`)
  await rm(join(moduleDir, 'module.json'))
  const replanned = await tool.execute({ action: 'replan', moduleDir, userQuote: '重新安排' })
  assert.equal(replanned.ok, true)
  const after = await readModule(moduleDir)
  assert.equal(after.planGeneration, 2)
  assert.deepEqual(after.slices, [])
})

test('a Slice of the old submitted state still satisfies its dependents', async (t) => {
  const { moduleDir, tool } = await approvedModule(t)
  const stored = await readModule(moduleDir)
  // A module written by the previous action: the upstream was recorded as submitted, which is a granted
  // acceptance recorded by the old version and has to keep counting as delivered.
  stored.slices[0].status = 'submitted'
  stored.slices[1].status = 'planned'
  await writeJson(join(moduleDir, 'module.json'), stored)
  const status = await tool.execute({ action: 'status', moduleDir })
  const line = status.text.split('\n').find((item) => item.startsWith('- S02'))
  assert.ok(line !== undefined)
  assert.ok(line.includes('可以开工'), line)
})

test('a Slice that left its stop can still record the user agreeing to go without an ended dependency', async (t) => {
  const { moduleDir, tool } = await approvedModule(t)
  // The upstream ended without delivering; the downstream is not stopped at the moment (it left a stop for
  // another reason), so the shared dependency gate refuses to advance it until the user's answer is recorded.
  const upstream = 'S01'
  await setSliceStatuses(moduleDir, { 'S01': 'abandoned', 'S02': 'planned' })
  const exec = { agent: { id: 'lead-1' } }
  await assert.rejects(
    tool.execute({ action: 'design-ingest', moduleDir, sliceId: 'S02', receipt: {} }, exec),
    new RegExp(`依赖的 ${upstream}`)
  )
  const resolved = await tool.execute(
    { action: 'resolve', moduleDir, sliceId: 'S02', userQuote: 'S02 不用等上游' },
    exec
  )
  assert.equal(resolved.ok, true)
  assert.deepEqual(resolved.waived, [upstream])
  const stored = await readModule(moduleDir)
  assert.equal(typeof stored.slices[1].dependencyWaivers[upstream].at, 'string')
  const status = await tool.execute({ action: 'status', moduleDir })
  const line = status.text.split('\n').find((item) => item.startsWith('- S02'))
  assert.ok(line.includes('可以开工'), line)
})

test('a once skip waits for its stage and never becomes a pass or an acceptance', async (t) => {
  const { moduleDir, tool } = await approvedModule(t)
  await setSliceStatuses(moduleDir, { 'S01': 'implementing' })
  // Registered before the stage is due: nothing jumps ahead of the work that is still running, and the
  // record is not spent yet.
  const registered = await tool.execute({
    action: 'skip', moduleDir, sliceId: 'S01', stages: ['report'], userQuote: '不用写报告'
  })
  assert.equal(registered.ok, true, registered.text)
  assert.equal(registered.changed, false)
  const before = await readModule(moduleDir)
  assert.equal(before.slices[0].status, 'implementing')
  assert.equal(before.slices[0].skippedStages?.length ?? 0, 0)
  assert.equal(before.skipRules.find((rule) => rule.stage === 'report').consumedAt, null)

  // The stage really arrives: the supervisor applies the stored decision once and moves the Slice on,
  // without writing a report, a pass or an acceptance.
  await setSliceStatuses(moduleDir, { 'S01': 'reviewed' })
  const status = await tool.execute({ action: 'status', moduleDir })
  const afterReview = (await readModule(moduleDir)).slices[0]
  assert.equal(afterReview.status, 'accept-ready')
  assert.equal(afterReview.skippedStages.find((entry) => entry.stage === 'report').ruleId, 'K01')
  assert.equal(afterReview.report, null, 'skipping the report never writes one')
  assert.ok(status.text.includes('可验收'), status.text)

  // A spent once rule never authorizes the same stage again, and skipping the acceptance ends the Slice
  // without writing an acceptance.
  const finished = await tool.execute({
    action: 'skip', moduleDir, sliceId: 'S01', stages: ['accept'], userQuote: '不用验收'
  })
  assert.equal(finished.ok, true, finished.text)
  const after = (await readModule(moduleDir)).slices[0]
  assert.equal(after.status, 'finished')
  assert.equal(after.acceptedAt, null, 'skipping acceptance must never write an acceptance')
  assert.equal(after.acceptQuote, null)
})
