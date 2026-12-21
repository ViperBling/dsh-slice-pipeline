import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdtemp, mkdir, writeFile, readFile, rm } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { renderModuleDoc } from '../lib/slice-module/module-doc.js'
import { deliveryReadinessOf } from '../lib/slice-module/delivery-readiness.js'
import {
  deliveryProgressOf, hostSummaryFactsOf, moduleProgressSummaryOf, workspaceModuleGroupsOf
} from '../lib/slice-module/delivery-progress.js'
import { statusReadOnly } from '../lib/slice-module/module-actions.js'

function deliveryOf({ tasks = [], attempts = [], ...rest } = {}) {
  return {
    schema: 1,
    policy: { policyId: 'p1', risk: 'medium', requirements: { checks: [], rules: [], evidence: [] }, budget: {} },
    candidate: null,
    tasks,
    attempts,
    evidence: [],
    decisions: [],
    ...rest
  }
}

function moduleOf(slices) {
  return {
    module: 'demo',
    title: '演示模块',
    revision: 4,
    planGeneration: 1,
    workflow: 'C',
    contract: { goal: '演示', nonGoals: [], acceptance: [], decisions: [], asOf: '2026-12-21' },
    slices
  }
}

const runningAttempt = (overrides = {}) => ({
  attemptId: 'A03', taskId: 'T01', sliceId: 'S02', planGeneration: 1,
  role: 'tasker', stage: 'implementation', part: null, round: 1, channel: 'builtin', status: 'running',
  hostStart: {
    parentSessionId: 'lead-1', childId: 'child-1', runId: 'run-1', messageId: 'msg-1',
    sliceId: 'S02', planGeneration: 1, observedAt: '2026-12-21T05:00:00.000Z'
  },
  ...overrides
})

test('status readiness hints come from module records only: old modules stay silent, V2 hints name read-only prep, release and integration', () => {
  const oldOnly = moduleOf([{ id: 'S01', title: '旧片', delivers: 'x', dependsOn: [], size: 'medium', status: 'implementing' }])
  assert.equal(deliveryReadinessOf(oldOnly, { teams: { listTasks() { throw new Error('must not read the board') } } }).text, null)

  let boardReads = 0
  const running = {
    id: 'S02', title: '实现片', delivers: 'x', acceptance: ['x'], dependsOn: [], size: 'medium', status: 'implementing',
    deliveryV2: deliveryOf({
      tasks: [{ taskId: 'T01', role: 'tasker', stage: 'implementation', part: null, round: 1, status: 'active', currentAttemptId: 'A03', attemptCount: 1 }],
      attempts: [runningAttempt()]
    })
  }
  const planned = { id: 'S03', title: '后续片', delivers: 'y', dependsOn: ['S02'], size: 'medium', status: 'planned' }
  const inFlight = deliveryReadinessOf(moduleOf([running, planned]), {
    teams: { listTasks() { boardReads += 1; return [{ id: 'task-9', subject: '别的模块的任务', blockedBy: [] }] } }
  })
  assert.equal(boardReads, 0)
  assert.match(inFlight.text, /写入与放行：S02 有已证实启动的在途尝试 A03（任务 T01，Tasker\/实现）/)
  assert.match(inFlight.text, /不要重复派发/)
  assert.match(inFlight.text, /依赖未满足：S03 已排期未开工，依赖 S02（实现中） 尚未交付/)
  assert.match(inFlight.text, /不授权正式开工或写入/)
  assert.match(inFlight.text, /只读边界：只读准备不需要等写区空闲，也不代表获准开工、派发、登记或写入/)
  assert.doesNotMatch(inFlight.text, /别的模块|task-9/)

  const twoBranches = {
    id: 'S02', title: '并行片', delivers: 'x', dependsOn: [], size: 'medium', status: 'verifying',
    deliveryV2: deliveryOf({
      attempts: [
        runningAttempt({ attemptId: 'A02', taskId: 'T02', status: 'received', hostStart: undefined, result: { path: '/tmp/a02.json', sha256: 'a'.repeat(64), sha12: 'a'.repeat(12) } }),
        runningAttempt({ attemptId: 'A03', taskId: 'T03', status: 'received', hostStart: undefined, result: { path: '/tmp/a03.json', sha256: 'b'.repeat(64), sha12: 'b'.repeat(12) } })
      ]
    })
  }
  const branches = deliveryReadinessOf(moduleOf([twoBranches]))
  assert.match(branches.text, /先整合：S02 同一段轮已收多路支线 A02（任务 T02）、A03（任务 T03）/)
  assert.match(branches.text, /单一整合者按共同基准整合成统一候选/)
  assert.match(branches.text, /分路各自通过或任务板完成不算整片验收/)
  assert.match(branches.text, /提醒：已收、任务板完成或分路检查通过都不等于整片验收/)
})

test('damaged or unknown records are pending verification and never read as stopped, received or allowed', () => {
  const broken = moduleOf([{ id: 'S02', title: '坏片', delivers: 'x', dependsOn: [], size: 'medium', status: 'implementing', deliveryV2: { schema: 2 } }])
  const brokenText = deliveryReadinessOf(broken).text
  assert.match(brokenText, /S02 交付记录读不出来/)
  assert.match(brokenText, /待核/)
  assert.doesNotMatch(brokenText, /在途|已收|先整合|可先只读准备/)

  const unknown = moduleOf([{
    id: 'S02', title: '坏状态', delivers: 'x', dependsOn: [], size: 'medium', status: 'implementing',
    deliveryV2: deliveryOf({ attempts: [runningAttempt({ attemptId: 'A01', status: 'weird' })] })
  }])
  assert.match(deliveryReadinessOf(unknown).text, /A01 的状态读不出来（weird）/)

  const unproven = moduleOf([{
    id: 'S02', title: '未证实', delivers: 'x', dependsOn: [], size: 'medium', status: 'implementing',
    deliveryV2: deliveryOf({ attempts: [runningAttempt({ attemptId: 'A09', hostStart: null, startState: 'unknown' })] })
  }])
  const unprovenText = deliveryReadinessOf(unproven).text
  assert.match(unprovenText, /状态记为在途，但没有可信的启动记录/)
  assert.match(unprovenText, /不当作已证实启动或已停/)
})

test('module.md renders original stage, yielding target, pending or resume hints and suspension history', () => {
  const suspended = {
    id: 'S02', title: '原片', delivers: 'x', acceptance: ['x'], dependsOn: [], size: 'medium', status: 'implementing',
    suspension: {
      status: 'suspended', id: 'SUS-S02-1', interruptId: 'S03', held: { stage: 'implementing' },
      stoppedAt: '2026-12-21T04:00:00.000Z', stop: { state: 'stopped', problems: [] },
      writeArea: { areaRoot: '/tmp/area', baseline: { id: 'b1', commit: 'abc', sha256: 'def' } },
      problem: '', conflict: { at: '2026-12-21T05:00:00.000Z', problems: ['依赖 S04 已变'] }
    },
    suspensionHistory: [{ id: 'SUS-S02-0', interruptId: 'S04', outcome: 'resumed', resumedAt: '2026-12-21T02:00:00.000Z' }]
  }
  const interrupt = {
    id: 'S03', title: '插队片', delivers: 'y', dependsOn: [], size: 'medium', status: 'implementing',
    interruption: { suspensionId: 'SUS-S02-1', suspendedSliceId: 'S02', status: 'active', areaRoot: '/tmp/area', baseline: { id: 'b1' } }
  }
  const doc = renderModuleDoc(moduleOf([suspended, interrupt]))
  assert.match(doc, /## 挂起与恢复/)
  assert.match(doc, /S02 已挂起：原阶段 实现中，让位给 S03（独立写区 \/tmp\/area；共同基准 b1）/)
  assert.match(doc, /恢复提示：等 S03 交还写权后调用 resume/)
  assert.match(doc, /有冲突会保留原件并拒绝，不自动接管/)
  assert.match(doc, /上次恢复被拒（2026-12-21T05:00:00.000Z）：依赖 S04 已变/)
  assert.match(doc, /S03 是插队片：在独立写区 \/tmp\/area 承接 S02 的让位/)
  assert.match(doc, /挂起历史：让位给 S04，已恢复（2026-12-21T02:00:00.000Z）/)
  assert.match(doc, /实现中（已挂起，让位 S03）/)
  assert.match(doc, /实现中（插队片）/)

  const stopping = renderModuleDoc(moduleOf([{
    id: 'S02', title: '停写片', delivers: 'x', dependsOn: [], size: 'medium', status: 'implementing',
    suspension: {
      status: 'stopping', id: 'SUS-S02-2', interruptId: 'S03', held: { stage: 'implementing' },
      stop: { state: 'unknown', problems: ['停写尚未核对'] }, problem: '', conflict: null
    }
  }]))
  assert.match(stopping, /S02 挂起中（停写待核）：原阶段 实现中，计划让位给 S03/)
  assert.match(stopping, /尚未让位/)
  assert.match(stopping, /停写尚未核对/)
  assert.match(stopping, /实现中（挂起停写待核，让位 S03）/)

  const invalid = renderModuleDoc(moduleOf([{
    id: 'S02', title: '坏记录', delivers: 'x', dependsOn: [], size: 'medium', status: 'implementing', suspension: true
  }]))
  assert.match(invalid, /S02 挂起状态待核/)
  assert.match(invalid, /不当作已停止或已让位/)
  assert.match(invalid, /实现中（挂起记录待核）/)

  const oldOnly = renderModuleDoc(moduleOf([{ id: 'S01', title: '旧片', delivers: 'x', dependsOn: [], size: 'medium', status: 'implementing' }]))
  assert.doesNotMatch(oldOnly, /挂起与恢复/)
})

test('module progress summary: protocol/lifecycle/host gaps are read-only and old modules stay silent', () => {
  const oldOnly = moduleOf([{ id: 'S01', title: '旧片', delivers: 'x', dependsOn: [], size: 'medium', status: 'implementing' }])
  assert.equal(deliveryProgressOf(oldOnly).text, null)

  const secretStart = runningAttempt({
    hostStart: {
      parentSessionId: 'secret-parent', childId: 'secret-child', runId: 'secret-run', messageId: 'secret-msg',
      sliceId: 'S02', planGeneration: 1, observedAt: '2026-12-21T05:00:00.000Z'
    },
    session: 'secret-lead'
  })
  const v2 = moduleOf([{
    id: 'S02', title: '实现片', delivers: 'x', acceptance: ['x'], dependsOn: [], size: 'medium', status: 'implementing',
    deliveryV2: deliveryOf({
      tasks: [{ taskId: 'T01', role: 'tasker', stage: 'implementation', part: null, round: 1, status: 'active', currentAttemptId: 'A03', attemptCount: 1 }],
      attempts: [secretStart],
      formalBuiltin: { at: '2026-12-21T04:00:00.000Z', source: 'slice-start' }
    })
  }])
  const report = {
    ok: true, canRequestAuthorization: false, canStartV2: false,
    installation: { installId: 'secret-install', hostId: 'secret-host', version: '0.16.0' },
    formalEntry: { connected: false, complete: false, missing: ['person-verification'], unproven: [] },
    consent: { state: 'none', mode: null, decisionId: '' }, heldOperations: [],
    capabilities: [{ id: 'human-approval', required: true, state: 'signature-only', facts: { subject: 'secret-root' }, gaps: ['宿主没有 userQuestions.ask'] }],
    gaps: [{ id: 'human-approval', missing: '宿主没有 userQuestions.ask' }],
    workspaces: [{ name: 'main', vcs: 'git', root: '/secret/root', eligible: true, gaps: [] }],
    nextSteps: ['先补齐能力'], authorizations: [{ subject: { rootId: 'secret-root', sessionId: 'secret-session' } }],
    relay: { keys: ['secret-relay'] },
    facts: { durableRecordReadable: true, coldStartRestore: { attempted: false, ok: true }, pendingOperations: [] }
  }
  const facts = hostSummaryFactsOf(report)
  for (const secret of ['secret-install', 'secret-host', 'secret-root', 'secret-session', 'secret-relay', '/secret/root']) {
    assert.equal(JSON.stringify(facts).includes(secret), false, `facts leaked ${secret}`)
  }
  const summary = moduleProgressSummaryOf(v2, { hostReport: report })
  assert.equal(summary.protocol.state, 'v2')
  assert.equal(summary.authorization.state, 'blocked')
  assert.deepEqual(summary.authorization.missingCapabilities, ['person-verification'])
  assert.equal(summary.lifecycle.issued[0].kind, 'formal-builtin')
  assert.equal(summary.lifecycle.started[0].attemptId, 'A03')
  assert.match(summary.text, /模块进度（只读摘要）/)
  assert.match(summary.text, /已签发（正式内置任务书/)
  assert.match(summary.text, /已启动 A03/)
  assert.match(summary.text, /person-verification/)
  assert.match(summary.text, /只读边界/)
  for (const secret of ['secret-parent', 'secret-child', 'secret-run', 'secret-msg', 'secret-lead', 'secret-root', 'secret-session', 'secret-install', 'secret-host', 'secret-relay']) {
    assert.equal(JSON.stringify(summary).includes(secret), false, `summary leaked ${secret}`)
    assert.equal(summary.text.includes(secret), false, `text leaked ${secret}`)
  }

  const suspended = moduleOf([{
    id: 'S02', title: '原片', delivers: 'x', dependsOn: [], size: 'medium', status: 'implementing',
    suspension: {
      status: 'suspended', id: 'SUS-S02-1', interruptId: 'S03', held: { stage: 'implementing' },
      stoppedAt: '2026-12-21T04:00:00.000Z', stop: { state: 'stopped', problems: [] },
      writeArea: { areaRoot: '/tmp/area', baseline: { id: 'b1' } }, problem: '', conflict: null
    }
  }, {
    id: 'S03', title: '插队片', delivers: 'y', dependsOn: [], size: 'medium', status: 'implementing',
    interruption: { suspensionId: 'SUS-S02-1', suspendedSliceId: 'S02', status: 'active', areaRoot: '/tmp/area', baseline: { id: 'b1' } }
  }])
  const suspendedResult = deliveryProgressOf(suspended)
  assert.ok(suspendedResult.text.includes('S02 已挂起'))
  assert.equal(suspendedResult.summary.suspension.active, true)
})

test('the new progress projection drops raw suspension text, host gap sentences, paths and other-scope pending operations', () => {
  const moduleDoc = moduleOf([
    {
      id: 'S02', title: '原片', delivers: 'x', dependsOn: [], size: 'medium', status: 'implementing',
      suspension: {
        status: 'suspended', id: 'SUS-1', interruptId: 'S03', held: { stage: 'implementing' },
        stoppedAt: '2026-12-21T04:00:00.000Z', stop: { state: 'stopped', problems: ['SENTINEL_STOP'] },
        writeArea: { areaRoot: 'C:/SENTINEL_AREA', baseline: { id: 'SENTINEL_BASE' } },
        problem: 'SENTINEL_PROBLEM', conflict: { at: 'SENTINEL_AT', problems: ['SENTINEL_CONFLICT'] }
      }
    },
    {
      id: 'S03', title: '插队片', delivers: 'y', dependsOn: [], size: 'medium', status: 'implementing',
      interruption: {
        suspensionId: 'SUS-1', suspendedSliceId: 'S02', status: 'active',
        areaRoot: 'C:/SENTINEL_INTERRUPT_AREA', baseline: { id: 'SENTINEL_INTERRUPT_BASE' }
      }
    }
  ])
  const scope = { moduleRef: 'c:/sentinel-current', planGeneration: 1 }
  const report = {
    ok: true, scope, canStartV2: false, canRequestAuthorization: false,
    formalEntry: { connected: false, complete: false, missing: ['person-verification', 'SENTINEL_MISSING'], unproven: [] },
    capabilities: [{ id: 'human-approval', required: true, state: 'signature-only', gaps: ['SENTINEL_CAP_GAP'] }],
    gaps: [{ id: 'human-approval', missing: 'SENTINEL_GAP C:/SENTINEL_GAP_PATH' }],
    workspaces: [{ name: 'SENTINEL_WS', vcs: 'git', root: 'C:/SENTINEL_ROOT', eligible: false, gaps: ['SENTINEL_WS_GAP'] }],
    workspaceSummary: {
      kind: 'mixed', hasP4: true, mixed: true, ok: false,
      gaps: [{ id: 'workspaces:SENTINEL_WS', missing: 'SENTINEL_WS_SUMMARY' }]
    },
    experimental: [{ id: 'SENTINEL_EXP', reason: 'SENTINEL_EXP_REASON' }],
    nextSteps: ['SENTINEL_NEXT C:/SENTINEL_NEXT_PATH'],
    facts: {
      durableRecordReadable: true,
      pendingOperations: [
        {
          id: 'op-other-scope', kind: 'revoke',
          scope: { moduleRef: 'c:/sentinel-other', planGeneration: 1 },
          stage: 'SENTINEL_STAGE', problem: 'SENTINEL_OTHER C:/SENTINEL_OTHER_PATH'
        },
        {
          id: 'op-current-safe', kind: 'upgrade', scope,
          stage: 'SENTINEL_STAGE', problem: 'SENTINEL_PENDING'
        }
      ]
    }
  }
  const facts = hostSummaryFactsOf(report)
  const progress = deliveryProgressOf(moduleDoc, { hostReport: report })
  assert.equal(JSON.stringify({ facts, progress }).includes('SENTINEL'), false)
  assert.deepEqual(facts.pendingOperations, [{ id: 'op-current-safe', kind: 'upgrade' }])
  assert.ok(progress.text.includes('S02 已挂起'))
  assert.equal(progress.summary.readiness, null)
  assert.ok(progress.summary.nextSteps.some((step) => step.includes('还有未结清的操作')))
  // The old authorized readiness text stays available for troubleshooting, unchanged.
  assert.ok(deliveryReadinessOf(moduleDoc).text.includes('SENTINEL_AREA'))
})

test('workspace module grouping: explicit upgrade, stable order and fail-closed native rows', () => {
  const contribution = (overrides = {}) => ({
    moduleKey: 'alpha', displayName: '甲模块', workspaceId: 'ws-1', order: 10, upgraded: true, upgradeRecordId: 'up-1',
    technicalSessionId: 's-tech', executionSessionId: 's-exec', progressKey: 'alpha', ...overrides
  })
  const snapshot = () => ({
    contributions: [contribution()],
    workspaces: [{ workspaceId: 'ws-1', sessions: [
      { sessionId: 's-plain', nativeMember: true, visible: true, archived: false, permission: 'allowed' },
      { sessionId: 's-tech', nativeMember: true, visible: true, archived: false, permission: 'allowed' },
      { sessionId: 's-exec', nativeMember: true, visible: true, archived: false, permission: 'allowed' }
    ] }]
  })
  const happy = workspaceModuleGroupsOf({
    contributions: [
      contribution({ moduleKey: 'beta', displayName: '乙模块', order: 20, technicalSessionId: 's-beta', executionSessionId: null, progressKey: 'beta' }),
      contribution()
    ],
    workspaces: [{ workspaceId: 'ws-1', sessions: ['s-plain', 's-tech', 's-exec', 's-beta'] }]
  })
  assert.deepEqual(happy.workspaces[0].groups.map((group) => group.moduleKey), ['alpha', 'beta'])
  assert.deepEqual(happy.workspaces[0].groups[0].foldedSessionIds, ['s-tech', 's-exec'])
  assert.deepEqual(happy.workspaces[0].groups[1].entries[1], { key: 'execution', kind: 'not-started', label: '开发执行', state: 'not-started' })
  assert.deepEqual(happy.workspaces[0].groups[1].entries[2], { key: 'progress', kind: 'read-only-view', label: '任务进度', progressKey: 'beta' })
  assert.deepEqual(happy.keptNativeSessionIds, ['s-plain'])
  assert.deepEqual(happy.createdSessionIds, [])
  const changed = workspaceModuleGroupsOf({
    contributions: [
      contribution({ moduleKey: 'beta', displayName: '乙模块', order: 20, technicalSessionId: 's-beta', executionSessionId: null, progressKey: 'beta', progress: { percent: 100 } }),
      contribution({ progress: { percent: 0 } })
    ],
    workspaces: [{ workspaceId: 'ws-1', sessions: ['s-plain', 's-tech', 's-exec', 's-beta'] }]
  })
  const shape = (result) => result.workspaces[0].groups.map((group) => [group.moduleKey, group.foldedSessionIds])
  assert.deepEqual(shape(changed), shape(happy), 'progress changes must not reorder groups or folded sessions')

  const notUpgraded = workspaceModuleGroupsOf({ ...snapshot(), contributions: [contribution({ upgraded: false })] })
  assert.deepEqual(notUpgraded.foldedSessionIds, [])
  assert.ok(notUpgraded.keptNativeSessionIds.includes('s-tech') && notUpgraded.keptNativeSessionIds.includes('s-exec'))
  assert.equal(notUpgraded.refusedContributions[0].code, 'not-upgraded')

  const archived = snapshot()
  archived.workspaces[0].sessions.find((session) => session.sessionId === 's-exec').archived = true
  const archivedResult = workspaceModuleGroupsOf(archived)
  assert.deepEqual(archivedResult.foldedSessionIds, [])
  assert.ok(archivedResult.keptNativeSessionIds.includes('s-tech') && archivedResult.keptNativeSessionIds.includes('s-exec'))
  assert.equal(archivedResult.refusedContributions[0].code, 'archived')

  const cross = snapshot()
  cross.contributions[0].workspaceId = 'ws-2'
  cross.workspaces.push({ workspaceId: 'ws-2', sessions: ['s-other'] })
  const crossResult = workspaceModuleGroupsOf(cross)
  assert.deepEqual(crossResult.foldedSessionIds, [])
  assert.equal(crossResult.refusedContributions[0].code, 'cross-workspace')

  const denied = snapshot()
  denied.workspaces[0].sessions.find((session) => session.sessionId === 's-exec').permission = 'denied'
  const deniedResult = workspaceModuleGroupsOf(denied)
  assert.deepEqual(deniedResult.foldedSessionIds, [])
  assert.equal(JSON.stringify(deniedResult).includes('s-exec'), false)
  assert.equal(deniedResult.refusedContributions[0].code, 'permission-denied')

  const shared = workspaceModuleGroupsOf({
    contributions: [contribution(), contribution({ moduleKey: 'beta', order: 20, technicalSessionId: 's-tech', executionSessionId: null })],
    workspaces: [{ workspaceId: 'ws-1', sessions: ['s-tech', 's-exec'] }]
  })
  assert.deepEqual(shared.foldedSessionIds, [])
  assert.equal(shared.refusedContributions.length, 2)
  assert.ok(shared.refusedContributions.every((item) => item.code === 'binding-conflict'))

  const accessed = []
  const guarded = (sessionId) => {
    const entry = { sessionId, nativeMember: true, visible: true, archived: false, permission: 'allowed' }
    Object.defineProperty(entry, 'title', { enumerable: true, get() { accessed.push(sessionId); throw new Error('must not read session content') } })
    return entry
  }
  const guardedResult = workspaceModuleGroupsOf({
    contributions: [contribution()],
    workspaces: [{ workspaceId: 'ws-1', sessions: [guarded('s-tech'), guarded('s-exec'), guarded('s-plain')] }]
  })
  assert.deepEqual(accessed, [])
  assert.deepEqual(guardedResult.workspaces[0].keptNativeSessionIds, ['s-plain'])
})

test('status appends the read-only progress block for V2 modules and leaves old modules untouched', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'slice-progress-'))
  t.after(() => rm(root, { recursive: true, force: true }))
  const v2Dir = join(root, 'v2')
  await mkdir(join(v2Dir, '.snapshots'), { recursive: true })
  const v2Doc = moduleOf([{
    id: 'S02', title: '实现片', delivers: 'x', acceptance: ['x'], dependsOn: [], size: 'medium', status: 'implementing',
    deliveryV2: deliveryOf({
      attempts: [runningAttempt()],
      formalBuiltin: { at: '2026-12-21T04:00:00.000Z', source: 'slice-start' }
    })
  }])
  await writeFile(join(v2Dir, 'module.json'), `${JSON.stringify(v2Doc, null, 2)}\n`, 'utf8')
  const before = await readFile(join(v2Dir, 'module.json'), 'utf8')
  const answer = await statusReadOnly({ moduleDir: v2Dir }, { now: '2026-12-21T06:00:00.000Z' })
  assert.equal(answer.ok, true, answer.text)
  assert.match(answer.text, /模块进度（只读摘要）/)
  assert.match(answer.text, /已签发（正式内置任务书/)
  assert.match(answer.text, /已登记 A03/)
  assert.match(answer.text, /已启动 A03/)
  assert.equal(answer.progress.readOnly, true)
  assert.equal(answer.progress.lifecycle.started[0].attemptId, 'A03')
  assert.equal(await readFile(join(v2Dir, 'module.json'), 'utf8'), before, 'status must not rewrite module.json')

  const oldDir = join(root, 'old')
  await mkdir(oldDir, { recursive: true })
  const oldDoc = moduleOf([{ id: 'S01', title: '旧片', delivers: 'x', dependsOn: [], size: 'medium', status: 'implementing' }])
  await writeFile(join(oldDir, 'module.json'), `${JSON.stringify(oldDoc, null, 2)}\n`, 'utf8')
  const oldAnswer = await statusReadOnly({ moduleDir: oldDir }, { now: '2026-12-21T06:00:00.000Z' })
  assert.equal(oldAnswer.ok, true, oldAnswer.text)
  assert.equal(oldAnswer.text.includes('模块进度（只读摘要）'), false)
  assert.equal(Object.hasOwn(oldAnswer, 'progress'), false)
})
