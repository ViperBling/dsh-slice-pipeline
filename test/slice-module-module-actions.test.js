/**
 * Dynamic scheduling inside one approved plan: a read-only preview bound to a `previewId`, a host
 * approval with explicit options that publishes exactly that preview, and which changes are refused
 * whole (stale preview, started Slice, invalid references, tampered fields).
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { replan } from '../lib/slice-module/lifecycle-actions.js'
import { schedule } from '../lib/slice-module/schedule-actions.js'
import { status } from '../lib/slice-module/module-actions.js'
import { readModule, updateModule } from '../lib/slice-module/store.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import { initRepo, tempDir } from './helpers/slice-module.js'

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const NOW = '2026-12-21T04:00:00.000Z'

test('a schedule preview is read-only and only the same preview approved by the host is published', async (t) => {
  const root = await tempDir(t, 'module-actions-')
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(root, 'module')
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => ({}),
    getTeams: () => undefined,
    getTools: () => undefined,
    now: () => NOW
  }).definition)
  const exec = { agent: { id: 'lead-1' }, callId: 'call-schedule-1' }
  const context = { now: () => NOW, exec }
  const created = await tool.execute({
    action: 'init', moduleDir, title: '排期骨架', goal: '验证动态排期',
    workspaces: [{ name: 'main', vcs: 'git', root: repo, build: [], tests: [] }]
  }, { agent: { id: 'lead-1' } })
  assert.equal(created.ok, true, created.text ?? created.reason)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, `${JSON.stringify({
    slices: [
      {
        id: 'S01', title: '已完成首项', delivers: '首项交付', acceptance: ['首项验收'],
        dependsOn: [], size: 'small', focus: 'plugin-dev'
      },
      {
        id: 'S02', title: '待做第二片', delivers: '第二片交付', acceptance: ['第二片验收'],
        dependsOn: ['S01'], size: 'small', focus: 'plugin-dev'
      },
      {
        id: 'S03', title: '待做第三片', delivers: '第三片交付', acceptance: ['第三片验收'],
        dependsOn: ['S01'], size: 'small', focus: 'plugin-dev'
      }
    ]
  }, null, 2)}\n`, 'utf8')
  assert.equal((await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, exec)).ok, true)
  assert.equal((await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, exec)).ok, true)
  const seeded = await readModule(moduleDir)
  await updateModule(moduleDir, seeded.revision, (draft) => {
    Object.assign(draft.slices.find((slice) => slice.id === 'S01'), {
      status: 'accepted', dispatches: 1, acceptedAt: '2026-12-20T01:00:00.000Z', acceptQuote: '首项验收通过'
    })
  })
  const before = await readModule(moduleDir)
  const beforeBytes = await readFile(join(moduleDir, 'module.json'))
  const changes = [
    {
      op: 'insert', before: 'S02',
      slice: {
        title: '插队片', delivers: '插队目标', acceptance: ['插队验收甲', '插队验收乙'],
        dependsOn: ['S01'], size: 'small', focus: 'plugin-dev'
      }
    },
    { op: 'append', slice: { title: '追加片', delivers: '追加目标', acceptance: ['追加验收'], dependsOn: ['S03'], size: 'small', focus: 'plugin-dev' } },
    { op: 'move', sliceId: 'S03', before: 'S02' }
  ]

  const preview = await schedule({ moduleDir, changes, preview: true }, context)
  assert.equal(preview.ok, true)
  assert.equal(preview.action, 'schedule')
  assert.equal(preview.preview, true)
  assert.match(preview.previewId, /^pv_[0-9a-f]{24}$/)
  assert.ok(preview.text.includes(preview.previewId), preview.text)
  assert.deepEqual(preview.afterIds, ['S01', 'S04', 'S03', 'S02', 'S05'])
  assert.ok(preview.text.includes('插队目标') && preview.text.includes('插队验收乙'))
  assert.ok(preview.text.includes('追加目标') && preview.text.includes('追加验收'))
  assert.deepEqual(await readFile(join(moduleDir, 'module.json')), beforeBytes)

  // Confirmation without the same preview id or with a tampered payload is refused whole.
  let asked = 0
  const ask = async (request) => {
    asked += 1
    return { answers: [{ id: request.questions[0].id, selected: [request.questions[0].intent.approve] }] }
  }
  await assert.rejects(
    () => schedule({ moduleDir, changes: [{ op: 'move', sliceId: 'S03' }], previewId: preview.previewId }, { ...context, scheduleApproval: { ask } }),
    /previewId 和当前的 changes/
  )
  assert.equal(asked, 0)
  await assert.rejects(
    () => schedule({ moduleDir, changes, previewId: preview.previewId }, context),
    /没有接入受信宿主排期审批/
  )

  let question = null
  const confirmed = await schedule(
    { moduleDir, changes, previewId: preview.previewId },
    {
      ...context,
      scheduleApproval: {
        ask: async (request) => {
          asked += 1
          question = request.questions[0]
          return { answers: [{ id: question.id, selected: [question.intent.approve] }] }
        }
      }
    }
  )
  assert.equal(confirmed.ok, true)
  assert.equal(confirmed.preview, false)
  assert.equal(confirmed.previewId, preview.previewId)
  assert.equal(confirmed.revision, before.revision + 1)
  assert.equal(asked, 1)
  assert.equal(question.id, 'call-schedule-1')
  assert.equal(question.intent.kind, 'approval')
  assert.ok(question.detail.includes(preview.previewId))
  assert.ok(question.detail.includes('插队目标') && question.detail.includes('插队验收甲'))
  assert.ok(question.detail.includes('追加目标') && question.detail.includes('追加验收'))
  const after = await readModule(moduleDir)
  assert.deepEqual(after.slices.map((slice) => slice.id), ['S01', 'S04', 'S03', 'S02', 'S05'])
  assert.deepEqual(after.slices.find((slice) => slice.id === 'S01'), before.slices.find((slice) => slice.id === 'S01'))
  assert.equal(after.planGeneration, before.planGeneration)
  assert.deepEqual(after.slices.find((slice) => slice.id === 'S04').acceptance, ['插队验收甲', '插队验收乙'])
  assert.ok((await status({ moduleDir }, { now: () => NOW, config: {} })).text.includes('S04 可以开工'))
  // A status marked as a legacy delivery record is still a pure read and says the record is kept only.
  const legacyNotice = '这个模块带有旧正式 deliveryV2 记录：旧记录只读保留，不接管，不自动迁移或清除'
  const legacyStatus = await status({ moduleDir }, {
    now: () => NOW, config: {}, admission: { legacyV2: true, notice: legacyNotice }
  })
  assert.equal(legacyStatus.readOnly, true)
  assert.ok(legacyStatus.text.includes(legacyNotice), legacyStatus.text)

  // A started Slice returned to planned is still pinned: it cannot be moved, even though its status
  // says planned. A preview taken before another write is stale and refused as well.
  const afterBytes = await readFile(join(moduleDir, 'module.json'))
  await updateModule(moduleDir, after.revision, (draft) => {
    const s04 = draft.slices.find((slice) => slice.id === 'S04')
    s04.status = 'planned'
    s04.dispatches = 1
  })
  await assert.rejects(
    () => schedule({ moduleDir, changes: [{ op: 'move', sliceId: 'S04' }], preview: true }, context),
    /不能移动|已经真实开工/
  )
  const startedAt = await readModule(moduleDir)
  const stalePreviewId = (await schedule({ moduleDir, changes: [{ op: 'move', sliceId: 'S05', before: 'S02' }], preview: true }, context)).previewId
  await updateModule(moduleDir, startedAt.revision, (draft) => {
    draft.slices.find((slice) => slice.id === 'S05').title = '另一会话改过的标题'
  })
  await assert.rejects(
    () => schedule(
      { moduleDir, changes: [{ op: 'move', sliceId: 'S05', before: 'S02' }], previewId: stalePreviewId },
      { ...context, scheduleApproval: { ask } }
    ),
    /previewId 和当前的 changes/
  )
  const finalModule = await readModule(moduleDir)
  assert.equal(finalModule.revision, startedAt.revision + 1)
  assert.equal(finalModule.slices.find((slice) => slice.id === 'S05').title, '另一会话改过的标题')
  assert.notDeepEqual(await readFile(join(moduleDir, 'module.json')), afterBytes)

  // Same-batch new Slices keep their allocated ids when they are moved in the same batch: dependency
  // order is judged from the final order, not from the id number. Append three, move the first new
  // one to the end and make it depend on the third new one; the final order is legal.
  const batchChanges = [
    { op: 'append', slice: { title: '同批新片一', delivers: '同批一目标', acceptance: ['同批一验收'], size: 'small', focus: 'plugin-dev' } },
    { op: 'append', slice: { title: '同批新片二', delivers: '同批二目标', acceptance: ['同批二验收'], size: 'small', focus: 'plugin-dev' } },
    { op: 'append', slice: { title: '同批新片三', delivers: '同批三目标', acceptance: ['同批三验收'], size: 'small', focus: 'plugin-dev' } },
    { op: 'move', sliceId: 'S06' },
    { op: 'dependencies', sliceId: 'S06', dependsOn: ['S08'] }
  ]
  const batchBefore = await readModule(moduleDir)
  const batchBytes = await readFile(join(moduleDir, 'module.json'))
  const batchPreview = await schedule({ moduleDir, changes: batchChanges, preview: true }, context)
  assert.equal(batchPreview.ok, true)
  assert.deepEqual(batchPreview.afterIds, ['S01', 'S04', 'S03', 'S02', 'S05', 'S07', 'S08', 'S06'])
  assert.deepEqual(batchPreview.dependencyDiff.added, [{ sliceId: 'S06', dependsOn: 'S08' }])
  assert.ok(batchPreview.blockers.includes('S06 还等 S08 交付'))
  assert.ok(batchPreview.text.includes('S06 同批新片一（新增）'))
  const batchAfter = await readModule(moduleDir)
  assert.equal(batchAfter.revision, batchBefore.revision)
  assert.deepEqual(await readFile(join(moduleDir, 'module.json')), batchBytes)
})

test('replan awaits the host recovery recheck after reading the module and refuses before archiving', async (t) => {
  const root = await tempDir(t, 'replan-recheck-')
  const repo = await initRepo(join(root, 'repo'))
  const moduleDir = join(repo, 'AIOut', 'recheckmod')
  await mkdir(moduleDir, { recursive: true })
  const doc = {
    schemaVersion: 1,
    module: 'recheckmod',
    title: '恢复后复核',
    revision: 3,
    planGeneration: 1,
    workspaces: { main: { name: 'main', vcs: 'git', root: repo, build: [], tests: [] } },
    slices: [
      { id: 'S01', title: '第一片', status: 'implementing', workspace: 'main', dependsOn: [], focus: 'plugin-dev', reviewFlow: 2 }
    ],
    contract: { goal: '复核', nonGoals: [], acceptance: ['可核对'], decisions: [] }
  }
  await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(doc, null, 2)}\n`, 'utf8')
  let calls = 0
  // A non-ok answer after the recovered module is read back stops the replan before anything is archived.
  await assert.rejects(
    () => replan({ moduleDir, userQuote: '重排' }, {
      nativeRecheckReplan: async () => { calls += 1; return { ok: false, problem: '另一个根持有绑定' } }
    }),
    /复核没有通过|另一个根持有绑定/
  )
  assert.equal(calls, 1)
  assert.deepEqual(await readdir(join(moduleDir, '.archive')).catch(() => []), [])
  assert.equal((await readModule(moduleDir)).planGeneration, 1)
  // A thrown refusal propagates (never caught into a pass).
  await assert.rejects(
    () => replan({ moduleDir, userQuote: '重排' }, {
      nativeRecheckReplan: async () => { throw new Error('宿主拒绝重新规划') }
    }),
    /宿主拒绝重新规划/
  )
  assert.equal((await readModule(moduleDir)).planGeneration, 1)
  // An absent closure (host without admission) or an explicit ok lets the replan proceed.
  const done = await replan({ moduleDir, userQuote: '重排' }, { nativeRecheckReplan: async () => undefined })
  assert.equal(done.ok, true)
  assert.equal((await readModule(moduleDir)).planGeneration, 2)
})
