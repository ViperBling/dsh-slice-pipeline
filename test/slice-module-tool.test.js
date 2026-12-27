import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join, sep } from 'node:path'
import { REVIEW_TIER_KEYS, WORKFLOW_MODES } from '../lib/config.js'
import { renderModuleDoc } from '../lib/slice-module/module-doc.js'
import { childNameOf, designerPrompt } from '../lib/slice-module/taskbook.js'
import { readModule } from '../lib/slice-module/store.js'
import { createDeliveryHostProvider, createDeliveryProductHost } from '../lib/slice-module/delivery-product-host.js'
import {
  createTrustedDeliveryComposition, hostSummaryFactsOf, moduleProgressSummaryOf
} from '../lib/slice-module/delivery-composition.js'
import {
  ACTION_NAMES, SLICE_MODULE_TOOL, createSliceModuleTool, registerSliceModuleTool, sliceModuleToolStatus
} from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, initParams, initRepo, outlineSlices, reviewResult, tempDir,
  writeDelivery, writeFileIn, writeJson, writeReview
} from './helpers/slice-module.js'
import { CONFIG, PLUGIN_ROOT, resultPathOf, writeDesign } from './helpers/flow-world.js'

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
  // The dynamic schedule and the pause / resume actions enter through the same fixed table.
  for (const action of ['schedule', 'suspend', 'resume']) {
    assert.ok(canonical.parameters.properties.action.enum.includes(action), action)
  }
  assert.equal(canonical.parameters.properties.changes.type, 'array')
  assert.equal(canonical.parameters.properties.previewId.type, 'string')
  assert.equal(canonical.parameters.properties.interruptId.type, 'string')
  // Authorization seams are never request parameters.
  for (const forbidden of ['scheduleApproval', 'deliverySuspension', 'deliveryIsolation']) {
    assert.equal(Object.hasOwn(canonical.parameters.properties, forbidden), false, forbidden)
  }
  // The dual-root relay surface is gone; the executor name is only published by a wired trusted host.
  assert.equal(Object.hasOwn(canonical.parameters.properties, 'rootRelay'), false)
  assert.equal(Object.hasOwn(canonical.parameters.properties, 'relaySources'), false)
  assert.equal(Object.hasOwn(canonical.parameters.properties, 'executorName'), false)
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
  await symlink(outside, join(moduleDir, '.archive'), process.platform === 'win32' ? 'junction' : 'dir')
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

  // The stage really arrives: `status` is a pure read now, so it applies nothing and writes nothing.
  await setSliceStatuses(moduleDir, { 'S01': 'reviewed' })
  const atReview = await readModule(moduleDir)
  const readOnlyStatus = await tool.execute({ action: 'status', moduleDir })
  assert.equal(readOnlyStatus.ok, true, readOnlyStatus.text)
  assert.equal(readOnlyStatus.readOnly, true)
  const afterStatus = await readModule(moduleDir)
  assert.equal(afterStatus.revision, atReview.revision)
  assert.equal(afterStatus.slices[0].status, 'reviewed')
  assert.equal(afterStatus.skipRules.find((entry) => entry.stage === 'report').consumedAt, null)

  // The next ordinary action runs the progress supervisor: it applies the stored decision once and
  // moves the Slice on, without writing a report, a pass or an acceptance.
  const decided = await tool.execute({
    action: 'decide', moduleDir, text: '记下这次到来', reason: '衔接跳过规则', userQuote: '好'
  })
  assert.equal(decided.ok, true, decided.text)
  const afterReview = (await readModule(moduleDir)).slices[0]
  assert.equal(afterReview.status, 'accept-ready')
  assert.equal(afterReview.skippedStages.find((entry) => entry.stage === 'report').ruleId, 'K01')
  assert.equal(afterReview.report, null, 'skipping the report never writes one')
  const status = await tool.execute({ action: 'status', moduleDir })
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

test('a wired delivery host gates the call, reads status only and reports its gaps', async (t) => {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const created = await makeTool().execute(initParams(moduleDir, repo))
  assert.equal(created.ok, true, created.text)
  const before = await readModule(moduleDir)

  const asked = []
  const host = {
    // No trusted port at all: this installation may neither ask a person nor open the protocol.
    toolOptions: {},
    async admit(call) {
      asked.push(call.action)
      if (call.action === 'decide') return { ok: false, problem: '宿主没有放行这次动作' }
      return { ok: true, protocol: 'team-v2', readOnly: call.action === 'status' }
    },
    async diagnose() {
      return {
        ok: true,
        readOnly: true,
        installation: { version: '0.0.0' },
        formalEntry: { connected: false, missing: ['person-verification'], unproven: [] },
        scope: null,
        facts: { durableRecordReadable: false },
        listeners: { mounted: false },
        heldOperations: [],
        consent: null,
        generations: null,
        workspaces: [],
        gaps: [],
        experimental: [],
        nextSteps: []
      }
    }
  }
  const wired = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: '/p',
    getConfig: () => ({}),
    getDeliveryHost: () => host
  }).definition)

  // A refusal stops the call before anything runs: no decision is recorded and the module is untouched.
  await assert.rejects(
    wired.execute({ action: 'decide', moduleDir, text: '记一条', reason: '因为', userQuote: '同意' }),
    /宿主没有放行这次动作/
  )
  assert.equal((await readModule(moduleDir)).revision, before.revision)

  // A read-only status renders the state, carries the host diagnostics and writes nothing.
  const answer = await wired.execute({ action: 'status', moduleDir })
  assert.equal(answer.readOnly, true)
  assert.equal((await readModule(moduleDir)).revision, before.revision)
  assert.ok(answer.text.includes('宿主交付能力（只读诊断）'), answer.text)
  assert.ok(answer.text.includes('person-verification'), answer.text)
  assert.deepEqual(asked, ['decide', 'status'])

  // Nothing this installation cannot serve is published.
  assert.equal(Object.hasOwn(wired.parameters.properties, 'leadOperation'), false)
  assert.equal(Object.hasOwn(wired.parameters.properties, 'deliveryMode'), false)
})

// --- V2.1 public wiring: schedule / suspend / resume and the trusted host ports -------------------

/** Tool built with extra trusted constructor seams (never request parameters). */
function makeSeamedTool(extra = {}) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: '/p',
    getConfig: () => ({}),
    getTeams: () => undefined,
    getTools: () => undefined,
    ...extra
  }).definition)
}

const SEAMED_EXEC = { agent: { id: 'lead-1' }, callId: 'call-1' }

test('entry admission contract: refusal stops host-operation; executor fields reach the action context', async () => {
  const calls = []
  let seen = null
  const toolFor = (admit, handlers) => toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: '/p',
    getConfig: () => ({}),
    getDeliveryHost: () => ({
      toolOptions: { deliveryRollbackAuthorization: async () => ({ ok: true }) },
      admit,
      async requestLeadOperation(request) {
        calls.push(request)
        return { ok: true, operation: { id: 'op-1', kind: request.kind } }
      }
    }),
    ...(handlers === undefined ? {} : { handlers })
  }).definition)
  const moduleDir = join('C:/tmp', 'admission-contract-module')
  const revoke = { action: 'host-operation', moduleDir, sliceId: 'S01', leadOperation: 'revoke' }
  // An explicit refusal or a throwing admission stops before requestLeadOperation is ever called.
  await assert.rejects(
    () => toolFor(async () => ({ ok: false, problem: '子智能体没有本人确认权' })).execute(revoke, SEAMED_EXEC),
    /子智能体没有本人确认权/
  )
  await assert.rejects(
    () => toolFor(async () => { throw new Error('台账读不出来') }).execute(revoke, SEAMED_EXEC),
    /台账读不出来/
  )
  assert.equal(calls.length, 0)
  // The bound admission fields reach the action context; an ordinary admission writes none of them.
  const capture = { status: async (call, context) => { seen = context; return { ok: true, action: 'status', text: 'stub' } } }
  const nativeAdmission = {
    ok: true, protocol: 'legacy', nativeExecutor: true, executorName: 'exec-1',
    operation: 'op-9', sliceId: 'S01', moduleDir, version: 3,
    recheckNativeExecutor: () => true
  }
  await toolFor(async () => nativeAdmission, capture).execute({ action: 'status', moduleDir }, { agent: { id: 'child-1' } })
  assert.equal(seen.nativeExecutor, true)
  assert.equal(seen.executorName, 'exec-1')
  assert.equal(seen.nativeSliceId, 'S01')
  assert.equal(seen.nativeModuleDir, moduleDir)
  assert.equal(seen.nativeOperation, 'op-9')
  assert.equal(seen.recheckNativeExecutor, nativeAdmission.recheckNativeExecutor)
  // A missing or non-callable recheck never becomes a fabricated yes for the designated child.
  const { recheckNativeExecutor: _omitRecheck, ...withoutRecheck } = nativeAdmission
  for (const bad of [withoutRecheck, { ...nativeAdmission, recheckNativeExecutor: true }]) {
    await assert.rejects(
      () => toolFor(async () => bad, capture).execute(
        { action: 'check', moduleDir, sliceId: 'S01' }, { agent: { id: 'child-1' } }
      ),
      /recheckNativeExecutor|同步复核/
    )
  }
  await toolFor(async () => ({ ok: true, protocol: 'legacy' }), capture).execute({ action: 'status', moduleDir }, { agent: { id: 'lead-1' } })
  for (const key of ['nativeExecutor', 'executorName', 'nativeSliceId', 'recheckNativeExecutor']) {
    assert.equal(Object.hasOwn(seen, key), false, key)
  }
})

test('replan carries a host-admission recheck closure; other actions and host-less instances do not', async () => {
  const moduleDir = 'C:/tmp/replan-recheck-module'
  const admitCalls = []
  let result = { ok: true, protocol: 'legacy' }
  let admitImpl = async (call) => { admitCalls.push(call); return result }
  let seen = null
  const exec = { agent: { id: 'lead-1' }, callId: 'replan-call' }
  const replanParams = { action: 'replan', moduleDir, userQuote: '重排', title: 'x', goal: 'y' }
  const replanTool = (hostAdmit) => toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: '/p',
    getConfig: () => ({}),
    getDeliveryHost: () => ({ toolOptions: {}, admit: hostAdmit }),
    handlers: { replan: async (call, context) => { seen = context; return { ok: true, action: 'replan', text: 'stub' } } }
  }).definition)
  await replanTool((call) => admitImpl(call)).execute(replanParams, exec)
  assert.equal(typeof seen.nativeRecheckReplan, 'function')
  assert.equal(admitCalls.length, 1)
  // The recovery recheck asks the host again with the same call identity, this module and no Slice.
  assert.deepEqual(await seen.nativeRecheckReplan(), { ok: true })
  assert.equal(admitCalls.length, 2)
  assert.deepEqual(
    { action: admitCalls[1].action, moduleDir: admitCalls[1].moduleDir, sliceId: admitCalls[1].sliceId, exec: admitCalls[1].exec, params: admitCalls[1].params },
    { action: 'replan', moduleDir, sliceId: '', exec, params: replanParams }
  )
  // Anything but a plain root admission stops the recovered replan: non-ok, an executor identity, a
  // read-only hint, or a throwing admission.
  for (const [bad, pattern] of [
    [{ ok: false, problem: '范围已撤销' }, /范围已撤销/],
    [{ ok: true, protocol: 'legacy', nativeExecutor: true }, /执行 Lead/],
    [{ ok: true, protocol: 'legacy', readOnly: true }, /只读/]
  ]) {
    result = bad
    await assert.rejects(() => seen.nativeRecheckReplan(), pattern, JSON.stringify(bad))
  }
  admitImpl = async () => { throw new Error('台账读不出来') }
  await assert.rejects(() => seen.nativeRecheckReplan(), /台账读不出来/)
  // Another action gets no replan closure; neither does replan on a host-less instance.
  let statusSeen = null
  await toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: '/p', getConfig: () => ({}),
    getDeliveryHost: () => ({ toolOptions: {}, admit: async () => ({ ok: true, protocol: 'legacy' }) }),
    handlers: { status: async (call, context) => { statusSeen = context; return { ok: true, action: 'status', text: 'stub' } } }
  }).definition).execute({ action: 'status', moduleDir }, exec)
  assert.equal(Object.hasOwn(statusSeen, 'nativeRecheckReplan'), false)
  let hostlessSeen = null
  await toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: '/p', getConfig: () => ({}),
    handlers: { replan: async (call, context) => { hostlessSeen = context; return { ok: true, action: 'replan', text: 'stub' } } }
  }).definition).execute(replanParams, exec)
  assert.equal(Object.hasOwn(hostlessSeen, 'nativeRecheckReplan'), false)
})

/** A module with an approved two-Slice outline; S01 planned and S02 planned depending on S01. */
async function approvedOutlineModule(t) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = makeSeamedTool()
  await tool.execute(initParams(moduleDir, repo))
  const outlinePath = join(moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath })
  await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' })
  return { root, repo, moduleDir, tool }
}

/** Put a suspended record on S01 and its matching interruption marker on S02. */
async function markModuleSuspended(moduleDir, root) {
  const doc = JSON.parse(await readFile(join(moduleDir, 'module.json'), 'utf8'))
  doc.slices[0].suspension = {
    status: 'suspended', id: 'SUS-S01-1', interruptId: 'S02',
    requestedAt: '2026-12-21T04:00:00.000Z', problem: ''
  }
  doc.slices[1].interruption = {
    suspensionId: 'SUS-S01-1', suspendedSliceId: 'S01', status: 'active',
    areaRoot: join(root, 'independent'), sharedWithMain: false,
    baseline: { id: 'b1', commit: 'abc', sha256: 'def' }, assignedAt: '2026-12-21T04:01:00.000Z'
  }
  await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
}

test('schedule previews read-only and an uncontrolled entry refuses confirmation', async (t) => {
  const { moduleDir, tool } = await approvedOutlineModule(t)
  const before = await readModule(moduleDir)
  const changes = [{ op: 'append', slice: { title: '补丁片', delivers: '补一点', acceptance: ['说得清'], size: 'small', focus: 'plugin-dev' } }]
  const preview = await tool.execute({ action: 'schedule', moduleDir, changes, preview: true }, SEAMED_EXEC)
  assert.equal(preview.ok, true, preview.text)
  assert.equal(preview.preview, true)
  assert.match(String(preview.previewId), /^pv_/)
  const afterPreview = await readModule(moduleDir)
  assert.equal(afterPreview.revision, before.revision)
  assert.deepEqual(afterPreview.slices.map((item) => item.id), ['S01', 'S02'])

  // No trusted approval seam: only the preview is available, and the confirmation writes nothing.
  await assert.rejects(
    () => tool.execute({ action: 'schedule', moduleDir, changes, previewId: preview.previewId }, SEAMED_EXEC),
    /没有接入受信宿主排期审批/
  )
  assert.equal((await readModule(moduleDir)).revision, before.revision)

  // The new parameters belong to their own actions; another action cannot smuggle them in.
  for (const bad of [{ changes: [] }, { previewId: 'pv_x' }, { interruptId: 'S02' }]) {
    await assert.rejects(() => tool.execute({ action: 'status', moduleDir, ...bad }, SEAMED_EXEC), /只用于/)
  }
})

test('schedule confirmation pins the call and lets the trusted synchronous final check refuse', async (t) => {
  const { moduleDir } = await approvedOutlineModule(t)
  const changes = [{ op: 'append', slice: { title: '补丁片', delivers: '补一点', acceptance: ['说得清'], size: 'small', focus: 'plugin-dev' } }]
  const asked = []
  let refuseFinal = false
  const wired = makeSeamedTool({
    scheduleApproval: {
      async ask(request) {
        asked.push(request)
        return { answers: [{ id: request.questions[0].id, selected: [request.questions[0].intent.approve] }] }
      },
      finalCheck() { return refuseFinal ? { ok: false, problem: '同步末核拒绝：授权已撤回' } : { ok: true } }
    }
  })
  const before = await readModule(moduleDir)
  const preview = await wired.execute({ action: 'schedule', moduleDir, changes, preview: true }, SEAMED_EXEC)
  assert.equal(preview.ok, true, preview.text)

  // The final check refuses inside the write tick: nothing is published and the preview is not spent.
  refuseFinal = true
  await assert.rejects(
    () => wired.execute({ action: 'schedule', moduleDir, changes, previewId: preview.previewId }, SEAMED_EXEC),
    /同步末核拒绝/
  )
  assert.equal((await readModule(moduleDir)).revision, before.revision)
  assert.equal(asked.length, 1)
  assert.equal(asked[0].agent, SEAMED_EXEC.agent)
  assert.equal(asked[0].callId, 'call-1')
  assert.equal(asked[0].questions.length, 1)
  assert.equal(asked[0].questions[0].id, 'call-1')
  assert.equal(asked[0].questions[0].intent.kind, 'approval')

  refuseFinal = false
  const confirmed = await wired.execute({ action: 'schedule', moduleDir, changes, previewId: preview.previewId }, SEAMED_EXEC)
  assert.equal(confirmed.ok, true, confirmed.text)
  assert.equal(confirmed.revision, before.revision + 1)
  const after = await readModule(moduleDir)
  assert.deepEqual(after.slices.map((item) => item.id), ['S01', 'S02', 'S03'])
  // The new actions never advance a stage, dispatch, add a reminder or prepend an overdue banner.
  assert.equal(confirmed.overdue, undefined)
  assert.equal(confirmed.progress, undefined)
  assert.equal(after.slices.some((item) => item.dispatchWatch !== undefined), false)
})

test('a suspended module makes status read-only and blocks schedule, module actions and harmless host operations', async (t) => {
  const { moduleDir, root, tool } = await approvedOutlineModule(t)
  await markModuleSuspended(moduleDir, root)
  const frozen = await readModule(moduleDir)

  const status = await tool.execute({ action: 'status', moduleDir }, SEAMED_EXEC)
  assert.equal(status.ok, true, status.text)
  assert.equal(status.readOnly, true)
  assert.equal((await readModule(moduleDir)).revision, frozen.revision)

  const changes = [{ op: 'append', slice: { title: '补丁片', delivers: '补一点', acceptance: ['说得清'], size: 'small', focus: 'plugin-dev' } }]
  await assert.rejects(() => tool.execute({ action: 'schedule', moduleDir, changes, preview: true }, SEAMED_EXEC), /挂起|停写/)
  // A module-level action cannot borrow an unrelated Slice id to slip past the pause.
  await assert.rejects(
    () => tool.execute({ action: 'skip', moduleDir, sliceId: 'S02', stages: ['test'], userQuote: '跳过' }, SEAMED_EXEC),
    /挂起|停写/
  )
  await assert.rejects(
    () => tool.execute({ action: 'decide', moduleDir, sliceId: 'S02', text: '记一条', reason: '因为', userQuote: '好' }, SEAMED_EXEC),
    /挂起|停写/
  )
  assert.equal((await readModule(moduleDir)).revision, frozen.revision)

  const calls = []
  const host = {
    toolOptions: {},
    async admit() { return { ok: true, protocol: 'legacy' } },
    async requestLeadOperation(request) { calls.push(request); return { ok: true, operation: { id: 'op-1', kind: request.kind } } },
    async diagnose() { return { ok: false } }
  }
  const wired = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: '/p', getConfig: () => ({}), getDeliveryHost: () => host
  }).definition)
  // Stop-loss revoke stays available while suspended.
  const revoked = await wired.execute({ action: 'host-operation', moduleDir, leadOperation: 'revoke' }, SEAMED_EXEC)
  assert.equal(revoked.ok, true, revoked.text)
  assert.equal(calls.length, 1)
  assert.equal(calls[0].kind, 'revoke')
  // The designated interrupt Slice may still obtain its own start confirmation while really suspended.
  const started = await wired.execute({
    action: 'host-operation', moduleDir, leadOperation: 'start-confirmation', sliceId: 'S02',
    executorName: 'exec-lead-1'
  }, SEAMED_EXEC)
  assert.equal(started.ok, true, started.text)
  assert.equal(calls.length, 2)
  assert.equal(calls[1].sliceId, 'S02')
  assert.equal(calls[1].executorName, 'exec-lead-1')
  // Another Slice and rollback are refused before the host is asked.
  for (const bad of [
    { leadOperation: 'start-confirmation', sliceId: 'S01', executorName: 'exec-lead-1' },
    { leadOperation: 'rollback' }
  ]) {
    const refused = await wired.execute({ action: 'host-operation', moduleDir, ...bad }, SEAMED_EXEC)
    assert.equal(refused.ok, false, JSON.stringify(bad))
    assert.equal(refused.changed, false)
  }
  // A start confirmation must name its executor and its Slice; the retired root-upgrade operation is gone.
  await assert.rejects(
    () => wired.execute({ action: 'host-operation', moduleDir, leadOperation: 'start-confirmation', sliceId: 'S02' }, SEAMED_EXEC),
    /executorName/
  )
  await assert.rejects(
    () => wired.execute({ action: 'host-operation', moduleDir, leadOperation: 'start-confirmation', executorName: 'exec-lead-1' }, SEAMED_EXEC),
    /sliceId/
  )
  await assert.rejects(
    () => wired.execute({ action: 'host-operation', moduleDir, leadOperation: 'upgrade' }, SEAMED_EXEC),
    /leadOperation 必须是/
  )
  assert.equal(calls.length, 2)
  assert.equal((await readModule(moduleDir)).revision, frozen.revision)
})

test('suspend and resume fail closed without the trusted suspension port', async (t) => {
  const { moduleDir, tool } = await approvedOutlineModule(t)
  await assert.rejects(
    () => tool.execute({ action: 'suspend', moduleDir, sliceId: 'S01', interruptId: 'S02' }, SEAMED_EXEC),
    /deliverySuspension|挂起/
  )
  await assert.rejects(
    () => tool.execute({ action: 'resume', moduleDir, sliceId: 'S01' }, SEAMED_EXEC),
    /deliverySuspension|挂起/
  )
})

test('the product host refuses a suspended module at admit; composition passes only its trusted optional ports', async (t) => {
  const { moduleDir, root } = await approvedOutlineModule(t)
  await markModuleSuspended(moduleDir, root)
  const ctx = { get: () => undefined }
  const plainHost = createDeliveryProductHost(ctx, { provider: null, inherit: false })
  const admitted = await plainHost.admit({ action: 'schedule', params: {}, moduleDir, sliceId: '' })
  assert.equal(admitted.ok, false)
  assert.match(String(admitted.problem), /挂起|停写/)
  const statusAdmit = await plainHost.admit({ action: 'status', params: {}, moduleDir, sliceId: '' })
  assert.equal(statusAdmit.ok, true)

  const suspensionPort = {
    approve() {}, seal() {}, quiesce() {}, proveInterruptArea() {}, verifyResume() {}, finalCheck() {}, release() {}
  }
  const holdPort = {
    async acquire() { return { ok: true, held: true } },
    async revoke() { return { ok: true } },
    async current() { return { ok: true, held: [] } },
    currentSync() { return { ok: true, held: [] } },
    async append() { return { ok: true } },
    async entries() { return { ok: true, entries: [] } }
  }
  const personVerifier = { async verify() { return { ok: true, verified: true } } }
  const evidenceSeam = async () => ({})
  const composition = createTrustedDeliveryComposition(ctx, {
    installation: { installId: 'install-001', hostId: 'host-00001' },
    holdAuthority: holdPort,
    personVerifier,
    deliveryStrongReview: evidenceSeam,
    deliveryOriginalEvidence: evidenceSeam,
    submissionIdentity: () => null,
    deliverySuspension: suspensionPort
  })
  assert.equal(composition.provider.seams.deliverySuspension.value, suspensionPort)
  // The dual-root pairing coordinator, private isolation domain and branch-merge evidence ports are gone.
  assert.equal(composition.provider.seams.deliveryIsolation, undefined)
  assert.equal(composition.provider.seams.deliveryIntegrationEvidence, undefined)
  assert.equal(composition.provider.seams.coordinator, undefined)
  assert.deepEqual(composition.blockers, [])
  const installed = composition.install()
  assert.equal(installed.ok, true)
  assert.equal(typeof installed.host.relayRequest, 'undefined')
  const diagnosis = await installed.host.diagnose({ moduleDir })
  const states = Object.fromEntries(diagnosis.capabilities.map((item) => [item.id, item.state]))
  assert.equal(states['delivery-suspension'], 'connected')
  assert.notEqual(states['isolation-facts'], 'connected')
  assert.notEqual(states['integration-evidence'], 'connected')
  installed.dispose()
})

// --- V2.1 remaining: strict P4 / mixed-workspace ports and the read-only summary entry ------------

/** A small mixed module record: one real git area and one P4 area with a pre-registered CL. */
async function writeMixedP4Module(root) {
  const repo = await initRepo(join(root, 'repo'))
  const p4Root = join(root, 'repo-p4')
  await mkdir(join(p4Root, 'Assets'), { recursive: true })
  const moduleDir = join(root, 'module')
  await mkdir(moduleDir, { recursive: true })
  const doc = {
    schemaVersion: 1,
    module: 'v21remix',
    title: '混合样例',
    revision: 3,
    planGeneration: 1,
    workspaces: {
      main: { name: 'main', vcs: 'git', root: repo, build: [], tests: [] },
      art: {
        name: 'art', vcs: 'p4', root: p4Root, build: [], tests: [],
        p4: { client: 'v21sim-client', port: 'ssl:v21sim:1666', user: 'v21sim-user', charset: 'utf8', clientRoot: p4Root }
      }
    },
    slices: [
      { id: 'S01', title: 'Git 区', status: 'planned', workspace: 'main', dependsOn: [], focus: 'plugin-dev' },
      { id: 'S02', title: 'P4 区', status: 'planned', workspace: 'art', dependsOn: [], focus: 'plugin-dev' }
    ],
    cls: { art: { number: 4242 } },
    contract: { goal: '受信接线', nonGoals: [], acceptance: ['离线正反例'], decisions: [] }
  }
  await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  return { repo, p4Root, moduleDir, doc }
}

test('the default installation reports a P4/mixed module unqualified, never as pure Git; readSummary leaks no identity', async (t) => {
  const root = await tempDir(t)
  const { moduleDir } = await writeMixedP4Module(root)
  const ctx = { get: () => undefined }
  const host = createDeliveryProductHost(ctx, {
    inherit: false,
    provider: createDeliveryHostProvider({ installation: { installId: 'install-secret-1', hostId: 'host-secret-1' } })
  })
  const diag = await host.diagnose({ moduleDir })
  assert.equal(diag.p4.port, 'missing')
  assert.equal(diag.p4.realP4Enabled, false)
  assert.equal(diag.p4.realP4Allowed, false)
  assert.equal(diag.p4.mode, 'isolated-simulation')
  assert.equal(diag.workspaceSummary.kind, 'mixed')
  assert.equal(diag.workspaceSummary.hasP4, true)
  assert.equal(diag.workspaceSummary.ok, false)
  assert.equal(diag.canStartV2, false)
  assert.equal(diag.canRequestAuthorization, false)
  const main = diag.workspaces.find((area) => area.name === 'main')
  const art = diag.workspaces.find((area) => area.name === 'art')
  assert.equal(main.state, 'static-eligible')
  assert.equal(art.eligible, false)
  assert.equal(art.state, 'unqualified')
  assert.ok(art.gaps.some((gap) => /p4Trusted|P4/.test(gap)))
  assert.ok(diag.formalEntry.missing.includes('workspaces:art'))
  assert.ok(diag.gaps.some((gap) => gap.id === 'workspaces:art' && /不按纯 Git 放行/.test(gap.missing)))
  assert.equal(diag.capabilities.find((item) => item.id === 'p4-strict').state, 'missing')

  // A durable record that answers but no P4 seam: the ordinary legacy entry keeps its own path and is
  // never labelled as pure Git; the missing P4 qualification still shows in the diagnosis above.
  const noP4 = createDeliveryProductHost(ctx, {
    inherit: false,
    provider: createDeliveryHostProvider({
      installation: { installId: 'install-secret-1', hostId: 'host-secret-1' },
      holdAuthority: {
        async current() { return { ok: true, held: [] } },
        currentSync() { return { ok: true, held: [] } },
        async entries() { return { ok: true, all: true, scopes: [], entries: [] } }
      }
    })
  })
  const admittedLegacy = await noP4.admit({
    action: 'slice-start', params: { deliveryMode: 'team-v2' }, moduleDir, sliceId: 'S01'
  })
  assert.equal(admittedLegacy.ok, true)
  assert.equal(admittedLegacy.protocol, 'legacy')

  // The read-only summary returns only sanitized data although the raw diagnosis holds the identity.
  assert.equal(diag.installation.installId, 'install-secret-1')
  const read = await host.readSummary({ moduleDir })
  assert.equal(read.ok, true)
  assert.equal(read.readOnly, true)
  assert.equal(read.summary.readOnly, true)
  const text = JSON.stringify(read)
  for (const sentinel of ['install-secret-1', 'host-secret-1', 'authorizations', 'rootId', 'sessionId']) {
    assert.equal(text.includes(sentinel), false, `readSummary must not carry ${sentinel}`)
  }
  const missing = await host.readSummary({ moduleDir: join(root, 'missing-module') })
  assert.equal(missing.ok, false)
  assert.equal(missing.readOnly, true)
  assert.equal(JSON.stringify(missing).includes(root), false)
  assert.equal(JSON.stringify(missing).includes('authorizations'), false)
  // The pure summary projections are re-exported from the existing delivery-composition subpath.
  for (const fn of [hostSummaryFactsOf, moduleProgressSummaryOf]) {
    assert.equal(typeof fn, 'function')
  }
})

test('the trusted composition wires the strict P4 / per-item revert ports and refuses realP4Enabled', async (t) => {
  const root = await tempDir(t)
  const { moduleDir, p4Root } = await writeMixedP4Module(root)
  const ctx = { get: () => undefined }
  const p4 = { bin: join(p4Root, 'fake-p4.exe'), prefixArgs: [], env: {} }
  const p4Trusted = {
    identity: () => ({
      server: 'ssl:v21sim:1666', user: 'v21sim-user', client: 'v21sim-client',
      clientRoot: p4Root, unicode: 'enabled', charset: 'utf8', caseRule: 'sensitive'
    }),
    openedOwners: () => [],
    emptyOpened: () => true
  }
  const workspacesPort = { p4, p4Trusted }
  const revertPort = { timeoutMs: 1000, async authorizeItem() { return { ok: true } } }
  const composition = createTrustedDeliveryComposition(ctx, {
    installation: { installId: 'install-001', hostId: 'host-00001' },
    deliveryWorkspaces: workspacesPort,
    deliveryRevert: revertPort
  })
  assert.equal(composition.provider.seams.deliveryWorkspaces.value, workspacesPort)
  assert.equal(composition.provider.seams.deliveryRevert.value, revertPort)
  const host = createDeliveryProductHost(ctx, { provider: composition.provider, inherit: false })
  assert.equal(host.toolOptions.deliveryWorkspaces, workspacesPort)
  assert.equal(host.toolOptions.p4, p4)
  assert.equal(host.toolOptions.p4Trusted, p4Trusted)
  assert.equal(host.toolOptions.deliveryRevert, revertPort)
  const diag = await host.diagnose({ moduleDir })
  assert.equal(diag.p4.port, 'connected-simulation')
  assert.equal(diag.p4.realP4Enabled, false)
  const art = diag.workspaces.find((area) => area.name === 'art')
  assert.equal(art.p4.port, 'connected-simulation')
  assert.equal(art.p4.realP4Enabled, false)
  assert.equal(art.p4.preRegisteredCl, 4242)
  // The fixture has no explicit pre-registration binding, so the area is still unqualified; the port
  // itself is wired and reported honestly instead of the old static "P4 unsupported" sentence.
  assert.equal(art.eligible, false)
  assert.ok(art.gaps.some((gap) => /预登记|preRegistered/.test(gap)), JSON.stringify(art.gaps))
  assert.equal(diag.capabilities.find((item) => item.id === 'p4-strict').state, 'connected')
  assert.equal(diag.capabilities.find((item) => item.id === 'strict-revert').state, 'connected')

  // A port claiming real P4 is refused: nothing of it reaches the tool and the area stays unqualified.
  const realWorlds = { ...workspacesPort, p4Trusted: { ...p4Trusted, realP4Enabled: true } }
  const realComposition = createTrustedDeliveryComposition(ctx, {
    installation: { installId: 'install-001', hostId: 'host-00001' },
    deliveryWorkspaces: realWorlds
  })
  const realHost = createDeliveryProductHost(ctx, { provider: realComposition.provider, inherit: false })
  assert.equal(realHost.toolOptions.p4Trusted, undefined)
  assert.equal(realHost.toolOptions.p4, undefined)
  const realDiag = await realHost.diagnose({ moduleDir })
  assert.equal(realDiag.p4.realP4Enabled, false)
  assert.equal(realDiag.p4.port, 'missing')
  assert.equal(realDiag.workspaces.find((area) => area.name === 'art').eligible, false)
  assert.ok(realDiag.gaps.some((gap) => /realP4Enabled/.test(gap.missing)))

  // The real tool context receives the same trusted ports through the host (never a request parameter).
  let seen = null
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: '/p', getConfig: () => ({}), getDeliveryHost: () => host,
    handlers: { status: (call, context) => { seen = context; return { ok: true, text: 'stub' } } }
  }).definition)
  await tool.execute({ action: 'status', moduleDir })
  assert.ok(seen !== null)
  assert.equal(seen.p4Trusted, p4Trusted)
  assert.equal(seen.deliveryWorkspaces, workspacesPort)
  assert.equal(seen.deliveryRevert, revertPort)
})

/* ------------------------------------------------------------------------------------------------
 * Native single-root team — the retained real-entry regression (B owns it; the real product host and
 * its `admit` run through `tool.execute`, only the surrounding DSH services are in-memory fakes).
 *
 * Only the direct, continuable child named by the root's confirmed start-confirmation may run the
 * routine Slice actions inside that Slice; an unnamed child, another child or a grandchild cannot
 * advance or bypass the user/root actions, and the root's revoke ends the binding at once.
 * ---------------------------------------------------------------------------------------------- */

/** In-memory trusted durable-record port: holds and journal entries keyed by scope. */
function nativeHoldAuthority() {
  const state = { holds: {}, journal: {} }
  const key = (scope) => `${scope.moduleRef}#${scope.planGeneration}`
  const list = (map, scope) => map[key(scope)] ?? []
  return {
    state,
    async acquire({ scope, operation, kind, moduleDir, sliceId, subject, version, project }) {
      const holds = list(state.holds, scope)
      if (holds.some((item) => item.id === operation.id)) return { ok: false, duplicate: true }
      const record = {
        id: operation.id, kind, scope: { ...scope }, moduleDir, sliceId: sliceId || null,
        subject: { ...subject }, version, at: '2026-02-03T04:05:06.000Z', state: 'active', project: project ?? {}
      }
      state.holds[key(scope)] = [...holds, record]
      return { ok: true, held: true, record }
    },
    async revoke({ scope, operations = [] }) {
      state.holds[key(scope)] = list(state.holds, scope).filter((item) => !operations.includes(item.id))
      return { ok: true }
    },
    async current({ scope }) { return { ok: true, held: [...list(state.holds, scope)] } },
    currentSync({ scope }) {
      return scope ? { ok: true, held: [...list(state.holds, scope)] } : { ok: true, all: false, complete: false, held: [] }
    },
    async append({ scope, entry }) {
      state.journal[key(scope)] = [...list(state.journal, scope), { ...entry }]
      return { ok: true }
    },
    async entries({ scope }) { return { ok: true, entries: [...list(state.journal, scope)] } }
  }
}

/** Fake DSH services: live agents, real session-tree rows, answers to questions and a witness. */
function nativeHostServices(children) {
  const root = { id: 'root-session' }
  const agents = new Map([[root.id, root], ...children.map((child) => [child.agent.id, child.agent])])
  const rows = children.map((child) => child.row)
  const asked = []
  const approve = (question) => ({ answers: [{ id: question.id, selected: [question.intent.approve] }] })
  const services = {
    agents: { get: (id) => agents.get(id) },
    subagents: {
      rootOf: () => root,
      listDescendants: async (id, signal) => {
        if (signal?.aborted) throw new Error('cancelled')
        return rows.map((row) => ({ ...row }))
      }
    },
    sessionQuery: { readSession: async (id) => ({ session: { origin: id === root.id ? 'root' : 'subagent' } }) },
    userQuestions: { ask: async (input) => { asked.push(input.questions[0]); return approve(input.questions[0]) } },
    webServer: { register: () => () => {} }
  }
  const personVerifier = {
    async ask({ question }) { asked.push(question); return approve(question) },
    async verify(args) {
      return {
        ok: true, verified: true, subject: { rootId: args.subject.rootId },
        ...(args.scope ? { scope: args.scope } : {}),
        ...(Number.isSafeInteger(args.version) ? { version: args.version } : {})
      }
    }
  }
  return { root, services, personVerifier, asked }
}

/** One session-tree row: a direct continuable child of the root, or a deeper grandchild. */
function nativeChildAgent(id, name, { parentId = 'root-session', depth = 1 } = {}) {
  return {
    agent: { id },
    row: { id, kind: 'child', parentId, depth, mode: 'continuable', name, path: name, activity: 'inactive', hasChildren: false }
  }
}

/** Flow world whose module lives inside the real repo (`<repo>/AIOut/<name>`), as the host requires. */
async function nativeEntryWorld(t) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, 'src/legacy.js', 'export const legacy = 1\n')
  await writeFileIn(repo, 'src/shared.js', 'export const value = 1\n')
  await writeFileIn(repo, 'other/note.txt', 'note\n')
  await commitAll(repo, '初始提交')
  await writeFileIn(repo, 'src/legacy.js', 'export const legacy = 2\n')
  await writeFileIn(repo, 'other/new.txt', 'untracked before the baseline\n')
  const moduleDir = join(repo, 'AIOut', 'native-entry')
  const board = fakeAgentTeams()
  const tools = fakeTools()
  const setupTool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT, getConfig: () => CONFIG, getTeams: () => board.teams, getTools: () => tools,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  const exec = { agent: { id: 'lead-1' } }
  await setupTool.execute(initParams(moduleDir, repo, {
    workspaces: [{
      name: 'main', vcs: 'git', root: repo, build: [],
      tests: [{ name: 'unit', command: 'node -e "process.exit(0)"', timeoutMinutes: 30 }]
    }]
  }), exec)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeJson(outlinePath, { slices: outlineSlices() })
  await setupTool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, exec)
  await setupTool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, exec)
  return { repo, moduleDir, teams: board.teams, tools }
}

// This full real-host flow drives a real check (git snapshots, patch, commands) and is the heaviest test
// in the file: it gets its own per-test budget so a loaded full run never kills it at the 120s default.
test('native team: real host admits only the bound executor Lead on its Slice; root keeps user actions and revoke ends it', { timeout: 180000 }, async (t) => {
  const { repo, moduleDir, teams, tools } = await nativeEntryWorld(t)
  const executor = nativeChildAgent('exec-session-1', 'exec-lead')
  const other = nativeChildAgent('other-session-1', 'other-lead')
  const grand = nativeChildAgent('grand-session-1', 'grand-lead', { parentId: 'exec-session-1', depth: 2 })
  const fake = nativeHostServices([executor, other, grand])
  const holdAuthority = nativeHoldAuthority()
  const ctx = { get: (name) => (name === 'webServer' ? fake.services.webServer : fake.services[name]) }
  const host = createDeliveryProductHost(ctx, {
    provider: createDeliveryHostProvider({
      installation: { installId: 'install-joint-1', hostId: 'host-joint-01' }, holdAuthority,
      personVerifier: fake.personVerifier
    }),
    inherit: false
  })
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT, getConfig: () => CONFIG, getTeams: () => teams, getTools: () => tools,
    now: () => '2026-02-03T04:05:06.000Z', getDeliveryHost: () => host
  }).definition)
  const props = tool.parameters.properties
  assert.equal(Object.hasOwn(props, 'rootRelay'), false)
  assert.equal(Object.hasOwn(props, 'relaySources'), false)
  assert.equal(props.executorName.type, 'string')
  assert.equal(props.leadOperation.enum.includes('upgrade'), false)
  assert.ok(props.leadOperation.enum.includes('start-confirmation'))
  assert.ok(props.action.enum.includes('upgrade'))
  const rootExec = { agent: fake.root, callId: 'root-call' }
  const execExec = { agent: executor.agent, callId: 'exec-call' }
  const otherExec = { agent: other.agent }
  const grandExec = { agent: grand.agent }
  const base = { moduleDir, sliceId: 'S01' }
  const userRefusals = [
    { ...base, action: 'check', userOwned: ['src/shared.js'], userQuote: '我的' },
    { ...base, action: 'skip', stages: ['accept'], userQuote: '跳过' },
    { ...base, action: 'unskip', stages: ['accept'] },
    { ...base, action: 'accept', userQuote: '验收' },
    { ...base, action: 'host-operation', leadOperation: 'revoke' },
    { action: 'init', moduleDir: `${moduleDir}-other`, title: 'x', goal: 'y', workspaces: [] }
  ]

  // The root starts the Slice; before any binding no child or grandchild may advance or ask the person.
  assert.equal((await tool.execute({ ...base, action: 'slice-start' }, rootExec)).ok, true)
  for (const exec of [execExec, otherExec, grandExec]) {
    for (const params of [...userRefusals, { ...base, action: 'check' }, { ...base, action: 'report' }]) {
      await assert.rejects(
        () => tool.execute(params, exec), /执行 Lead|技术根|本人确认权/, `${exec.agent.id} ${params.action}`
      )
    }
  }

  // A start confirmation names both the started Slice and its real direct continuable child; an invalid
  // one never asks the person and never writes a binding.
  const askedBeforeStart = fake.asked.length
  for (const bad of [
    { leadOperation: 'start-confirmation', sliceId: 'S01' },
    { leadOperation: 'start-confirmation', executorName: 'exec-lead' },
    { leadOperation: 'upgrade', sliceId: 'S01', executorName: 'exec-lead' }
  ]) {
    await assert.rejects(
      () => tool.execute({ action: 'host-operation', moduleDir, ...bad }, rootExec),
      /executorName|sliceId|leadOperation 必须是/, JSON.stringify(bad)
    )
  }
  assert.equal(fake.asked.length, askedBeforeStart)
  assert.equal(Object.keys(holdAuthority.state.holds).length, 0)
  const confirmed = await tool.execute({
    ...base, action: 'host-operation', leadOperation: 'start-confirmation', executorName: 'exec-lead'
  }, rootExec)
  assert.equal(confirmed.ok, true, confirmed.text)
  assert.ok(confirmed.text.includes('exec-lead'), confirmed.text)
  // The host's synchronous recheck answers true while this very binding stays active; the tool hands
  // that same function to the action context (C's check publication calls it right before passing).
  const boundAdmission = await host.admit({
    action: 'check', exec: execExec, params: { moduleDir, sliceId: 'S01' }, moduleDir, sliceId: 'S01'
  })
  assert.equal(boundAdmission.nativeExecutor, true)
  assert.equal(boundAdmission.recheckNativeExecutor(), true)

  // After the binding only that child advances: another child or a grandchild stays refused.
  for (const exec of [otherExec, grandExec]) {
    for (const params of [
      { ...base, action: 'check' }, { ...base, action: 'accept', userQuote: '验收' },
      { ...base, action: 'host-operation', leadOperation: 'revoke' }
    ]) {
      await assert.rejects(
        () => tool.execute(params, exec), /执行 Lead|技术根|本人确认权/, `${exec.agent.id} ${params.action}`
      )
    }
  }

  // Only the bound Slice is covered; design confirmation stays with root/user; routine loop runs by the Lead.
  await assert.rejects(() => tool.execute({ ...base, sliceId: 'S02', action: 'check' }, execExec), /只授权片 S01|不能跨片|授权只覆盖片/)
  await writeDesign(moduleDir, 'S01')
  assert.equal((await tool.execute({ ...base, action: 'design-ingest' }, execExec)).ok, true)
  await assert.rejects(() => tool.execute({ ...base, action: 'design-confirm', userQuote: '按设计做' }, execExec), /执行 Lead/)
  const designed = await tool.execute({ ...base, action: 'design-confirm', userQuote: '按设计做' }, rootExec)
  assert.equal(designed.ok, true, designed.text ?? designed.reason)
  await writeFileIn(repo, 'src/shared.js', 'export const value = 2\n')
  const delivery = resultPathOf(moduleDir, 'S01')
  await writeDelivery(delivery, { filesTouched: ['src/shared.js'] })
  const checked = await tool.execute({ ...base, action: 'check', resultPath: delivery }, execExec)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  assert.equal(checked.nativeBindingLost, undefined, 'the active binding must pass the synchronous recheck')
  const rendered = await tool.execute({ ...base, action: 'review-render' }, execExec)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const reviewed = await tool.execute({ ...base, action: 'review-ingest', resultPath: rendered.resultPath }, execExec)
  assert.equal(reviewed.ok, true, reviewed.text ?? reviewed.reason)
  const reported = await tool.execute({ ...base, action: 'report' }, execExec)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)

  // Root-reserved actions and user assertions are refused at the tool entry for the executor Lead and
  // leave the module untouched.
  const beforeRefusals = await readModule(moduleDir)
  for (const params of [
    ...userRefusals,
    { ...base, action: 'decide', text: 'x', reason: 'y', userQuote: 'z' },
    { ...base, action: 'slice-start' },
    { ...base, action: 'scope-add', paths: ['src/shared.js'], reason: 'r' },
    { ...base, action: 'revert', userQuote: '退回' },
    { ...base, action: 'resolve', userQuote: '处理' },
    { ...base, action: 'review-recover', userQuote: '恢复' },
    { ...base, action: 'delivery-attempt', op: 'reconcile' },
    { ...base, action: 'evidence-add', evidenceKind: 'manual', by: 'user', caption: 'x', userQuote: '我给的' },
    { ...base, action: 'review-verify', verdicts: [{ id: 'I1', result: 'confirmed', evidence: 'x' }] }
  ]) {
    await assert.rejects(() => tool.execute(params, execExec), /执行 Lead/, JSON.stringify(params))
  }
  assert.equal((await readModule(moduleDir)).revision, beforeRefusals.revision)

  // The root accepts; then the root revokes: the binding ends at once (revoke is not an OS stop proof).
  const accepted = await tool.execute({ ...base, action: 'accept', userQuote: '验收通过' }, rootExec)
  assert.equal(accepted.ok, true, accepted.text ?? accepted.reason)
  assert.equal((await readModule(moduleDir)).slices[0].status, 'accepted')
  const askedBeforeRevoke = fake.asked.length
  const revoked = await tool.execute({ ...base, action: 'host-operation', leadOperation: 'revoke' }, rootExec)
  assert.equal(revoked.ok, true, revoked.text)
  assert.ok(fake.asked.length > askedBeforeRevoke, 'revocation must ask the person')
  assert.match(revoked.text, /不会谎报已停写|不自动终止/)
  assert.equal(holdAuthority.state.holds[Object.keys(holdAuthority.state.holds)[0]].length, 0)
  assert.equal(boundAdmission.recheckNativeExecutor(), false, 'the old binding must not survive a revoke')
  const afterRevoke = await readModule(moduleDir)
  for (const action of ['report', 'check']) {
    await assert.rejects(() => tool.execute({ ...base, action }, execExec), /撤销|重新.*确认|不能执行/, action)
  }
  const status = await tool.execute({ action: 'status', moduleDir }, execExec)
  assert.equal(status.ok, true, status.text)
  assert.equal(status.readOnly, true)
  assert.equal((await readModule(moduleDir)).revision, afterRevoke.revision)
  assert.equal((await readModule(moduleDir)).slices[0].status, 'accepted')
})
