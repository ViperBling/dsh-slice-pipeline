/**
 * Ordinary native P4 flow regression: no module changelist is created or required.
 *
 * The relaxed checks accept a changed file opened in any pending changelist or in default and do not
 * stop on a foreign changelist; the old strict/V2 rules stay exactly as they were when a moduleCl is
 * supplied. The Tasker book of the ordinary flow tells the Tasker to edit files in place (keeping their
 * old changelist, never reopening) while the controlled book keeps the fixed module-CL contract.
 * The end-to-end case runs only against the offline fake P4 command; no real P4 or network is used.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { checkP4Changes } from '../lib/slice-module/p4-rules.js'
import { taskerPrompt } from '../lib/slice-module/taskbook.js'
import { readModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  fakeAgentTeams, fakeP4State, fakeTools, initParams, outlineSlices, tempDir, writeDelivery, writeFileIn
} from './helpers/slice-module.js'
import { CONFIG, EXEC, PLUGIN_ROOT, claimTask, completeTask, resultPathOf, writeDesign } from './helpers/flow-world.js'

const OLD_CL = 5567764
const MODULE_CL = 4242

function openedOf(rel, { change = String(OLD_CL), action = 'edit' } = {}) {
  return { rel, change, action }
}

// --- checkP4Changes: relaxed mode ---------------------------------------------------------------

test('checkP4Changes relaxed mode accepts old-CL, default and action-mismatched opened files without stops', async (t) => {
  const root = await tempDir(t)
  const options = { root, scope: ['Assets/'], codeExtensions: ['.cs'] }

  // A non-empty moduleCl is the strict mode; undefined / null / empty all select the relaxed mode.
  for (const moduleCl of [undefined, null, '']) {
    const result = await checkP4Changes({
      changes: [{ status: 'M', path: 'Assets/Old.cs' }],
      opened: [openedOf('Assets/Old.cs', { change: String(OLD_CL), action: 'edit' })],
      moduleCl,
      ...options
    })
    assert.deepEqual(result.failures, [], `moduleCl=${String(moduleCl)}`)
    assert.deepEqual(result.stops, [], `moduleCl=${String(moduleCl)}`)
    assert.deepEqual(result.hints, [], `moduleCl=${String(moduleCl)}`)
  }

  // A file open in default is accepted in the relaxed mode.
  const defaultOpen = await checkP4Changes({
    changes: [{ status: 'M', path: 'Assets/Default.cs' }],
    opened: [openedOf('Assets/Default.cs', { change: 'default', action: 'edit' })],
    moduleCl: null,
    ...options
  })
  assert.deepEqual(defaultOpen.failures, [])
  assert.deepEqual(defaultOpen.stops, [])

  // The opened action is not compared in the relaxed mode: an M opened as delete and a D opened as edit
  // both pass without a failure or a stop.
  const mismatch = await checkP4Changes({
    changes: [
      { status: 'M', path: 'Assets/Mismatch.cs' },
      { status: 'D', path: 'Assets/DeleteMismatch.cs' }
    ],
    opened: [
      openedOf('Assets/Mismatch.cs', { change: String(OLD_CL), action: 'delete' }),
      openedOf('Assets/DeleteMismatch.cs', { change: 'default', action: 'edit' })
    ],
    moduleCl: null,
    ...options
  })
  assert.deepEqual(mismatch.failures, [])
  assert.deepEqual(mismatch.stops, [])

  // A newly added code file still gets the `.meta` reminder, now phrased without any module CL.
  const added = await checkP4Changes({
    changes: [{ status: 'A', path: 'Assets/New.cs' }],
    opened: [openedOf('Assets/New.cs', { change: String(OLD_CL), action: 'edit' })],
    moduleCl: null,
    ...options
  })
  assert.deepEqual(added.failures, [])
  assert.deepEqual(added.stops, [])
  assert.ok(added.hints.includes(
    'Assets/New.cs 还没有 .meta：让 Unity 刷新一次生成 .meta，再 p4 add Assets/New.cs.meta'
      + '（代码文件已开在某个旧 CL 就加 -c <旧 CL>，否则进 default），然后重新 check'
  ), added.hints.join('；'))
  assert.equal(added.hints.some((hint) => hint.includes('模块 CL')), false, added.hints.join('；'))
})

test('checkP4Changes relaxed mode still refuses unopened and non-code changes and reports scope hints', async (t) => {
  const root = await tempDir(t)
  const options = { root, scope: ['Assets/'], codeExtensions: ['.cs'], moduleCl: null }

  const unopened = await checkP4Changes({
    changes: [{ status: 'M', path: 'Assets/Missing.cs' }],
    opened: [],
    ...options
  })
  assert.deepEqual(unopened.failures, [
    'Assets/Missing.cs 改了但没有 check out 到 P4（已有文件用 p4 edit，新文件用 p4 add；任意 pending CL 或 default 都可以）'
  ])
  assert.deepEqual(unopened.stops, [])
  assert.equal(unopened.failures.some((line) => line.includes('模块 CL')), false)

  const nonCode = await checkP4Changes({
    changes: [{ status: 'M', path: 'Assets/Scene.unity' }],
    opened: [openedOf('Assets/Scene.unity', { change: String(OLD_CL), action: 'edit' })],
    ...options
  })
  assert.deepEqual(nonCode.failures, [
    '改了非代码文件 Assets/Scene.unity：场景和资产不能改，需要的话写进交付文件的 assetRequests 交给用户'
  ])
  assert.deepEqual(nonCode.stops, [])

  // Opened-but-unchanged files inside scope are hinted regardless of their CL; out-of-scope records are
  // not. The relaxed hint no longer tells the Tasker to run `p4 revert`.
  const hints = await checkP4Changes({
    changes: [{ status: 'M', path: 'Assets/Changed.cs' }],
    opened: [
      openedOf('Assets/Changed.cs', { change: String(OLD_CL), action: 'edit' }),
      openedOf('Assets/UntouchedOld.cs', { change: String(OLD_CL), action: 'edit' }),
      openedOf('Assets/UntouchedDefault.cs', { change: 'default', action: 'edit' }),
      openedOf('Docs/Outside.cs', { change: String(OLD_CL), action: 'edit' })
    ],
    ...options
  })
  assert.deepEqual(hints.failures, [])
  assert.deepEqual(hints.stops, [])
  assert.ok(hints.hints.includes('Assets/UntouchedOld.cs check out 了但没改，可以在 P4 里撤销这个打开状态'), hints.hints.join('；'))
  assert.ok(hints.hints.includes('Assets/UntouchedDefault.cs check out 了但没改，可以在 P4 里撤销这个打开状态'), hints.hints.join('；'))
  assert.equal(hints.hints.some((hint) => hint.includes('Docs/Outside.cs')), false)
  assert.equal(hints.hints.some((hint) => hint.includes('p4 revert') || hint.includes('模块 CL')), false)
})

// --- checkP4Changes: strict mode keeps the old fixed-CL rules -----------------------------------

test('checkP4Changes strict mode with a moduleCl keeps every old fixed-CL rule', async (t) => {
  const root = await tempDir(t)
  const options = { root, scope: ['Assets/'], codeExtensions: ['.cs'], moduleCl: MODULE_CL }

  const inCl = await checkP4Changes({
    changes: [{ status: 'M', path: 'Assets/InCl.cs' }],
    opened: [openedOf('Assets/InCl.cs', { change: String(MODULE_CL), action: 'edit' })],
    ...options
  })
  assert.deepEqual(inCl.failures, [])
  assert.deepEqual(inCl.stops, [])
  assert.deepEqual(inCl.hints, [])

  const foreign = await checkP4Changes({
    changes: [{ status: 'M', path: 'Assets/Foreign.cs' }],
    opened: [openedOf('Assets/Foreign.cs', { change: String(OLD_CL), action: 'edit' })],
    ...options
  })
  assert.deepEqual(foreign.failures, [])
  assert.deepEqual(foreign.stops, [`Assets/Foreign.cs 已经在 CL ${OLD_CL} 里（别的工作），按约定停下问用户`])

  const defaultOpen = await checkP4Changes({
    changes: [{ status: 'M', path: 'Assets/Default.cs' }],
    opened: [openedOf('Assets/Default.cs', { change: 'default', action: 'edit' })],
    ...options
  })
  assert.deepEqual(defaultOpen.failures, [
    'Assets/Default.cs 开在 default CL 里，用 p4 reopen -c 4242 Assets/Default.cs 挪到模块 CL'
  ])
  assert.deepEqual(defaultOpen.stops, [])

  const unopened = await checkP4Changes({
    changes: [{ status: 'M', path: 'Assets/Missing.cs' }],
    opened: [],
    ...options
  })
  assert.deepEqual(unopened.failures, [
    'Assets/Missing.cs 改了但没有 check out 到模块 CL 4242（已有文件用 p4 edit -c 4242，新文件用 p4 add -c 4242）'
  ])

  const mismatch = await checkP4Changes({
    changes: [{ status: 'M', path: 'Assets/Mismatch.cs' }],
    opened: [openedOf('Assets/Mismatch.cs', { change: String(MODULE_CL), action: 'delete' })],
    ...options
  })
  assert.deepEqual(mismatch.failures, [
    'Assets/Mismatch.cs 的 P4 操作是 delete，和实际改动（新增 / 删除 / 修改）对不上'
  ])
  assert.deepEqual(mismatch.stops, [])

  const nonCode = await checkP4Changes({
    changes: [{ status: 'M', path: 'Assets/Scene.unity' }],
    opened: [openedOf('Assets/Scene.unity', { change: String(MODULE_CL), action: 'edit' })],
    ...options
  })
  assert.deepEqual(nonCode.failures, [
    '改了非代码文件 Assets/Scene.unity：场景和资产不能改，需要的话写进交付文件的 assetRequests 交给用户'
  ])

  // Strict unchanged hints only cover files in the module CL and keep the old `-c <cl>` wording.
  const hints = await checkP4Changes({
    changes: [{ status: 'M', path: 'Assets/Changed.cs' }],
    opened: [
      openedOf('Assets/Changed.cs', { change: String(MODULE_CL), action: 'edit' }),
      openedOf('Assets/UntouchedInCl.cs', { change: String(MODULE_CL), action: 'edit' }),
      openedOf('Assets/UntouchedForeign.cs', { change: String(OLD_CL), action: 'edit' })
    ],
    ...options
  })
  assert.deepEqual(hints.failures, [])
  assert.deepEqual(hints.stops, [])
  assert.ok(hints.hints.includes(
    'Assets/UntouchedInCl.cs check out 了但没改，可以让 Tasker 用 p4 revert -a -c 4242 Assets/UntouchedInCl.cs 撤掉'
  ), hints.hints.join('；'))
  assert.equal(hints.hints.some((hint) => hint.includes('UntouchedForeign.cs')), false)

  const added = await checkP4Changes({
    changes: [{ status: 'A', path: 'Assets/New.cs' }],
    opened: [openedOf('Assets/New.cs', { change: String(MODULE_CL), action: 'add' })],
    ...options
  })
  assert.ok(added.hints.includes(
    'Assets/New.cs 还没有 .meta：让 Unity 刷新一次生成 .meta，再 p4 add -c 4242 Assets/New.cs.meta，然后重新 check'
  ), added.hints.join('；'))
})

// --- taskerPrompt: ordinary vs controlled P4 rules ----------------------------------------------

const P4_MODULE = {
  contract: { goal: 'P4 轻量化', nonGoals: [], acceptance: [], decisions: [] },
  workspaces: { main: { name: 'main', vcs: 'p4', root: '/repo' } },
  slices: []
}

const P4_SLICE = {
  id: 'S01',
  title: 'P4 片',
  workspace: 'main',
  scope: ['Assets/'],
  acceptance: ['改动都在旧 CL 里'],
  design: { focus: 'plugin-dev', risks: [], reviewTier: 'standard' },
  parts: []
}

function p4TaskerBook(overrides = {}) {
  return taskerPrompt({
    module: P4_MODULE,
    slice: P4_SLICE,
    moduleDir: '/module',
    sliceDir: '/module/S01',
    implTaskId: 'T1',
    addedDecisions: [],
    userQuote: '按设计做',
    asOf: '2026-02-03',
    resultPath: '/module/S01/results/S01-impl.json',
    moduleCl: null,
    codeExtensions: ['.cs'],
    pluginRoot: PLUGIN_ROOT,
    ...overrides
  })
}

test('taskerPrompt ordinary P4 book drops the fixed module CL contract and keeps the in-place edit/default rules', () => {
  const text = p4TaskerBook()
  assert.ok(text.includes('## P4 规则'), text)
  for (const expected of [
    '- 插件不要求固定的 CL，也不新建或改写 CL；只要改动文件已经在 P4 里 check out（任意 pending CL 或 default）即可。',
    '- 改文件前先 `p4 opened <文件>`：已经开在某个 pending CL 中的，直接改、保持原 CL、不要 reopen/迁移；开在 default 的直接改。',
    '- 未打开的文件：已有文件用 `p4 edit <文件>`，新文件用 `p4 add <文件> <文件>.meta`。',
    '如果 Lead 或用户指定了沿用某个 CL，就加 `-c <CL>`',
    '没有指定时，若本片范围内已有文件开在同一个旧 CL，新文件也加入那个旧 CL；没有旧 CL 就进 default。',
    '- 只能 check out 这些扩展名的文件和它们的 `.meta`：.cs。',
    '场景和资产一律不改、不 check out，需要改的写进 `assetRequests`。',
    '没有 Unity 时不要手写 `.meta` 和 GUID',
    '- 不能去掉只读属性来改文件，也不能用 `git apply` 往没 check out 的文件上打补丁。',
    '- 不要执行 `p4 submit`、`p4 shelve`、`p4 sync`、`p4 change`、`p4 revert`、`p4 delete`：提交与回退由用户决定。'
  ]) {
    assert.ok(text.includes(expected), `missing: ${expected}\n${text}`)
  }
  for (const forbidden of ['模块 CL', 'p4 edit -c', 'p4 reopen -c', '别的 CL', '还没建，先问 Lead']) {
    assert.equal(text.includes(forbidden), false, `ordinary book must not contain ${forbidden}\n${text}`)
  }
  // A stale moduleCl passed on the ordinary path does not bring the fixed-CL requirement back.
  const withStaleNumber = p4TaskerBook({ moduleCl: MODULE_CL })
  assert.equal(withStaleNumber.includes('模块 CL'), false, withStaleNumber)
  assert.equal(withStaleNumber.includes('p4 edit -c'), false, withStaleNumber)
})

test('taskerPrompt controlled P4 book keeps the old fixed module-CL rules', () => {
  const text = p4TaskerBook({ controlled: true, moduleCl: MODULE_CL })
  for (const expected of [
    '- 模块 CL：`4242`。',
    '已经开在别的 CL',
    '`p4 edit -c 4242 <文件>`',
    '`p4 delete -c 4242 <文件> <文件>.meta`',
    '`p4 add -c 4242 <文件> <文件>.meta`',
    '`p4 revert -a -c 4242 <文件>`',
    '`p4 reopen -c 4242 <文件>`',
    '只能 check out 这些扩展名的文件和它们的 `.meta`：.cs。'
  ]) {
    assert.ok(text.includes(expected), `missing: ${expected}\n${text}`)
  }
  assert.equal(text.includes('不要求固定的 CL'), false, text)
  assert.equal(text.includes('不要 reopen/迁移'), false, text)
})

// --- end-to-end ordinary P4 flow -----------------------------------------------------------------

async function p4RelaxedWorld(t) {
  const root = await tempDir(t)
  const p4Root = join(root, 'p4ws')
  await mkdir(join(p4Root, 'Assets'), { recursive: true })
  await writeFileIn(p4Root, 'Assets/A.cs', 'export const value = 1\n')
  const oldCl = String(OLD_CL)
  const p4 = await fakeP4State(root, {
    info: { clientName: 'test-client', clientRoot: p4Root, unicode: 'enabled', clientCase: '0' },
    opened: [{
      depotFile: '//depot/Assets/A.cs', clientFile: '//test-client/Assets/A.cs',
      action: 'edit', change: oldCl
    }],
    changes: {
      [oldCl]: {
        status: 'pending', client: 'test-client', user: 'tester',
        files: ['//depot/Assets/A.cs'], description: []
      }
    }
  })
  const board = fakeAgentTeams()
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => CONFIG,
    getTeams: () => board.teams,
    getTools: () => fakeTools(),
    p4: p4.override,
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
  const moduleDir = join(root, 'module')
  const inited = await tool.execute(initParams(moduleDir, p4Root, {
    workspaces: [{ name: 'main', vcs: 'p4', root: p4Root, build: [], tests: [] }]
  }), EXEC)
  assert.equal(inited.ok, true, inited.text ?? inited.reason)
  const outlinePath = join(moduleDir, 'outline.json')
  await writeFile(outlinePath, JSON.stringify({ slices: outlineSlices() }), 'utf8')
  const outlineIngested = await tool.execute({ action: 'outline-ingest', moduleDir, outlinePath }, EXEC)
  assert.equal(outlineIngested.ok, true, outlineIngested.text ?? outlineIngested.reason)
  const outlineApproved = await tool.execute({ action: 'outline-approve', moduleDir, userQuote: '大纲可以' }, EXEC)
  assert.equal(outlineApproved.ok, true, outlineApproved.text ?? outlineApproved.reason)
  return { root, p4Root, p4, board, tool, moduleDir, oldCl }
}

test('ordinary P4 end to end: design-confirm creates no CL, an old-CL edit passes check, and revert only restores the file content', async (t) => {
  const w = await p4RelaxedWorld(t)
  const sliceId = 'S01'

  const started = await w.tool.execute({ action: 'slice-start', moduleDir: w.moduleDir, sliceId }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await claimTask(w.board.teams, started.designTaskId)
  await writeDesign(w.moduleDir, sliceId, { scope: ['Assets/'] })
  const ingested = await w.tool.execute({ action: 'design-ingest', moduleDir: w.moduleDir, sliceId }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)

  // design-confirm succeeds on the ordinary path without creating or recording any module CL.
  const confirmed = await w.tool.execute({
    action: 'design-confirm', moduleDir: w.moduleDir, sliceId, userQuote: '按设计做'
  }, EXEC)
  assert.equal(confirmed.ok, true, confirmed.text ?? confirmed.reason)
  assert.equal(confirmed.text.includes('模块 CL'), false, confirmed.text)
  assert.ok(confirmed.text.includes(
    'P4：不要求固定 CL；Tasker 只需把改动文件 check out 到 P4（已在旧 CL 的直接改，不迁移；新文件加入同一旧 CL 或 default）。'
  ), confirmed.text)
  const afterConfirmState = await w.p4.read()
  assert.equal(afterConfirmState.calls.some((call) => call.includes('-i')), false, JSON.stringify(afterConfirmState.calls))
  assert.deepEqual(Object.keys(afterConfirmState.changes ?? {}), [w.oldCl])
  const afterConfirmModule = await readModule(w.moduleDir)
  assert.equal(afterConfirmModule.cls ?? null, null)
  assert.equal(afterConfirmModule.slices[0].status, 'implementing')

  // The Tasker edits a file already opened in the old CL and hands in the delivery.
  await claimTask(w.board.teams, confirmed.implTaskId)
  await writeFileIn(w.p4Root, 'Assets/A.cs', 'export const value = 2\n')
  await writeDelivery(resultPathOf(w.moduleDir, sliceId), { filesTouched: ['Assets/A.cs'] })
  await completeTask(w.board.teams, confirmed.implTaskId)

  const checked = await w.tool.execute({
    action: 'check', moduleDir: w.moduleDir, sliceId, resultPath: resultPathOf(w.moduleDir, sliceId)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const afterCheckModule = await readModule(w.moduleDir)
  const lastCheck = afterCheckModule.slices[0].checks.at(-1)
  assert.equal(lastCheck.passed, true)
  // The full P4 facts live in the check record the check returned, not in the history summary.
  const checkRecord = JSON.parse(await readFile(checked.checkFile, 'utf8'))
  assert.equal(checkRecord.passed, true)
  assert.equal(checkRecord.p4?.moduleCl ?? null, null)
  assert.deepEqual(checkRecord.p4?.failures ?? [], [])
  assert.equal((checkRecord.failures ?? []).some((line) => line.includes('模块 CL')), false,
    JSON.stringify(checkRecord.failures))
  assert.ok((checkRecord.p4?.hints ?? []).includes(
    'P4：不要求固定 CL；改动文件已在 P4 中 check out（任意 pending CL 或 default）即可。'
  ), JSON.stringify(checkRecord.p4?.hints))
  assert.equal((afterCheckModule.cls?.['main']?.number) ?? null, null)

  // Revert restores only the workspace content: no P4 revert/print command and the opened records stay.
  const beforeRevertState = await w.p4.read()
  const callsBeforeRevert = beforeRevertState.calls.length
  const reverted = await w.tool.execute({
    action: 'revert', moduleDir: w.moduleDir, sliceId, userQuote: '退回'
  }, EXEC)
  assert.equal(reverted.ok, true, reverted.text ?? reverted.reason)
  assert.equal(await readFile(join(w.p4Root, 'Assets/A.cs'), 'utf8'), 'export const value = 1\n')
  assert.ok(reverted.text.includes(
    'P4：普通原生 P4 路径只还原工作区文件内容，不自动改 P4 打开状态；已 check out 的文件请按需在 P4 中处理。'
  ), reverted.text)
  const afterRevertState = await w.p4.read()
  const revertCalls = afterRevertState.calls.slice(callsBeforeRevert)
  assert.equal(revertCalls.some((call) => call.includes('revert') || call.includes('print')), false, JSON.stringify(revertCalls))
  assert.deepEqual(afterRevertState.opened, beforeRevertState.opened)
  assert.deepEqual(afterRevertState.changes, beforeRevertState.changes)
  const finalSlice = (await readModule(w.moduleDir)).slices[0]
  assert.equal(finalSlice.status, 'reverted')
  assert.deepEqual(finalSlice.revert?.p4Reverted ?? [], [])
  assert.deepEqual(finalSlice.revert?.p4Kept ?? [], [])
})
