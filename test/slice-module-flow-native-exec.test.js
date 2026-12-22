/**
 * Regression for the single-root native team C boundary: an authorized executor Lead may run the
 * routine slice actions inside its own Slice, is refused every root/user-reserved action and every
 * user-confirmation input, uses the full DSH path when continuing a child, and never rebuilds or
 * rewrites the legacy fixed-slot task board.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync, readFileSync } from 'node:fs'
import { join } from 'node:path'
import { setupWorld, startAndConfirm, writeDesign, resultPathOf, EXEC, CONFIG, PLUGIN_ROOT } from './helpers/flow-world.js'
import { writeDelivery, writeFileIn, writeReview, reviewResult } from './helpers/slice-module.js'
import { readModule, updateModule } from '../lib/slice-module/store.js'
import {
  nativeExecutorActionProblemOf, nativeAgentPathOf,
  nativeExecutorBindingActiveOf, NATIVE_EXECUTOR_ALLOWED_ACTIONS
} from '../lib/slice-module/native-exec.js'
import { check, sliceStart, accept, designConfirm, designIngest, report } from '../lib/slice-module/slice-actions.js'
import {
  reviewRender, reviewIngest, reviewVerify, resolve, reviewRecover, submitted, close
} from '../lib/slice-module/review-actions.js'

/** The action context the tool hands a designated executor Lead (B writes the first two fields). */
function nativeContext(world, extra = {}) {
  return {
    exec: { agent: { id: 'exec-1' } },
    config: CONFIG,
    teams: world.teams,
    tools: world.tools,
    pluginRoot: PLUGIN_ROOT,
    now: () => '2026-02-03T04:05:06.000Z',
    nativeExecutor: true,
    executorName: 'exec-1',
    // Direct handler tests simulate the host's synchronous binding recheck; revoke / re-auth / failing
    // seam cases override it explicitly.
    recheckNativeExecutor: () => true,
    ...extra
  }
}

test('native executor policy: root-reserved actions are refused, routine actions are allowed', () => {
  const ctx = { nativeExecutor: true, executorName: 'exec-1', nativeSliceId: 'S01' }
  const rootReserved = [
    'init', 'host-operation', 'decide', 'outline-ingest', 'outline-approve', 'skip', 'unskip', 'upgrade',
    'schedule', 'suspend', 'resume', 'slice-start', 'design-confirm', 'scope-add', 'accept', 'submitted',
    'close', 'abandon', 'replan', 'revert', 'resolve', 'review-recover', 'delivery-attempt', 'unknown-action'
  ]
  for (const action of rootReserved) {
    assert.equal(NATIVE_EXECUTOR_ALLOWED_ACTIONS.includes(action), false, `${action} 不应在放行名单里`)
    const problem = nativeExecutorActionProblemOf(ctx, action, { sliceId: 'S01' })
    assert.equal(typeof problem, 'string', `${action} 应被拒绝`)
    assert.match(problem, /执行 Lead/)
    assert.match(problem, /不能调用/)
  }
  for (const action of NATIVE_EXECUTOR_ALLOWED_ACTIONS) {
    const params = { sliceId: 'S01', ...(action === 'evidence-add' ? { by: 'lead' } : {}) }
    assert.equal(nativeExecutorActionProblemOf(ctx, action, params), null, `${action} 应放行`)
  }
  // A non-executor context is never touched by the executor boundary.
  assert.equal(nativeExecutorActionProblemOf({}, 'accept', { sliceId: 'S01' }), null)
  assert.equal(nativeExecutorActionProblemOf({ nativeExecutor: false, executorName: 'x' }, 'accept', {}), null)
  // The flag without a real executor identity fails closed.
  assert.match(String(nativeExecutorActionProblemOf({ nativeExecutor: true }, 'status', {})), /executorName|授权信息/)
  // User-confirmation inputs stay with the technical root.
  const base = { nativeExecutor: true, executorName: 'exec-1' }
  assert.match(
    String(nativeExecutorActionProblemOf(base, 'check', { sliceId: 'S01', userOwned: ['src/a.js'], userQuote: '我的' })),
    /userOwned|用户/
  )
  assert.match(
    String(nativeExecutorActionProblemOf(base, 'check', { sliceId: 'S01', userQuote: '我的' })),
    /userQuote|用户/
  )
  assert.equal(nativeExecutorActionProblemOf(base, 'check', { sliceId: 'S01' }), null)
  assert.match(
    String(nativeExecutorActionProblemOf(base, 'evidence-add', { sliceId: 'S01', by: 'user', userQuote: '我跑的' })),
    /user|用户/
  )
  assert.equal(nativeExecutorActionProblemOf(base, 'evidence-add', { sliceId: 'S01', by: 'lead' }), null)
  assert.match(
    String(nativeExecutorActionProblemOf(base, 'review-verify', {
      sliceId: 'S01', verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: '复现了' }]
    })),
    /verdicts|裁决/
  )
  assert.equal(nativeExecutorActionProblemOf(base, 'review-verify', { sliceId: 'S01' }), null)
  // The routine ordinary-group disposition of the concentrated review stays allowed for the executor.
  assert.equal(nativeExecutorActionProblemOf(base, 'review-verify', { sliceId: 'S01', choices: { items: [] } }), null)
  // No allowed action may carry the user's own words on the user's behalf.
  assert.match(String(nativeExecutorActionProblemOf(base, 'report', { sliceId: 'S01', userQuote: '用户同意' })), /userQuote|用户原话/)
})

test('native executor policy: a bound slice/module is not left for another slice or module', () => {
  const ctx = { nativeExecutor: true, executorName: 'exec-1', nativeSliceId: 'S01', nativeModuleDir: 'C:/mod/a' }
  assert.match(String(nativeExecutorActionProblemOf(ctx, 'check', { sliceId: 'S02', moduleDir: 'C:/mod/a' })), /只覆盖片|跨片/)
  assert.equal(nativeExecutorActionProblemOf(ctx, 'check', { sliceId: 'S01', moduleDir: 'C:/mod/a' }), null)
  assert.match(String(nativeExecutorActionProblemOf(ctx, 'check', { sliceId: 'S01', moduleDir: 'C:/mod/b' })), /只覆盖模块|跨模块/)
  // A read-only status is not narrowed to the bound slice.
  assert.equal(nativeExecutorActionProblemOf(ctx, 'status', { sliceId: 'S02' }), null)
})

test('native agent continuation addresses the child by its full DSH path', () => {
  const ctx = { nativeExecutor: true, executorName: 'exec-1' }
  assert.equal(nativeAgentPathOf(ctx, 'tasker-s01'), 'exec-1/tasker-s01')
  assert.equal(nativeAgentPathOf(ctx, 'exec-1/tasker-s01'), 'exec-1/tasker-s01')
  assert.equal(nativeAgentPathOf({ nativeExecutor: true, executorName: 'exec-1/lead-2' }, 'tasker-s01'), 'exec-1/lead-2/tasker-s01')
  // Non-executor calls keep their short child names unchanged.
  assert.equal(nativeAgentPathOf({}, 'tasker-s01'), 'tasker-s01')
  assert.equal(nativeAgentPathOf(ctx, ''), '')
})

test('the binding recheck is strict synchronous: only a real boolean true keeps the check passable', () => {
  const withRecheck = (recheckNativeExecutor) => ({ nativeExecutor: true, executorName: 'exec-1', recheckNativeExecutor })
  assert.equal(nativeExecutorBindingActiveOf(withRecheck(() => true)), true)
  assert.equal(nativeExecutorBindingActiveOf(withRecheck(() => false)), false)
  assert.equal(nativeExecutorBindingActiveOf({ nativeExecutor: true, executorName: 'exec-1' }), false)
  assert.equal(nativeExecutorBindingActiveOf(withRecheck(() => { throw new Error('host gone') })), false)
  assert.equal(nativeExecutorBindingActiveOf(withRecheck(async () => true)), false)
  assert.equal(nativeExecutorBindingActiveOf(withRecheck(() => ({ then: () => {} }))), false)
  assert.equal(nativeExecutorBindingActiveOf(withRecheck(() => 'true')), false)
  assert.equal(nativeExecutorBindingActiveOf(withRecheck(() => 1)), false)
  // A non-executor call is never narrowed by this helper.
  assert.equal(nativeExecutorBindingActiveOf({}), true)
})

test('native executor Lead runs check → review → report and leaves the legacy fixed-slot board untouched', { timeout: 180000 }, async (t) => {
  const world = await setupWorld(t)
  const { confirmed } = await startAndConfirm(world, 'S01')
  const taskCountBefore = world.teams.listTasks().length
  assert.ok(taskCountBefore > 0, '根开工应创建旧槽位任务作为历史')
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const ctx = nativeContext(world)
  const checked = await check({
    moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, ctx)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const rendered = await reviewRender({ moduleDir: world.moduleDir, sliceId: 'S01' }, ctx)
  assert.equal(rendered.ok, true, rendered.text ?? rendered.reason)
  assert.equal(rendered.dispatchHint.transport, 'new')
  // The child session neither builds nor completes fixed slots; the root's historical board stays as is.
  assert.equal(world.teams.listTasks().length, taskCountBefore)
  await writeReview(rendered.resultPath, reviewResult({ checklistSize: rendered.checklistSize }))
  const ingested = await reviewIngest({
    moduleDir: world.moduleDir, sliceId: 'S01', resultPath: rendered.resultPath
  }, ctx)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const reported = await report({ moduleDir: world.moduleDir, sliceId: 'S01' }, ctx)
  assert.equal(reported.ok, true, reported.text ?? reported.reason)
  assert.equal(world.teams.listTasks().length, taskCountBefore)
  const slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.board.callerId, 'lead-1', '根建的任务板仍是历史，不会被执行子改写')
})

test('a native executor check send-back names the Tasker by its full DSH path', { timeout: 180000 }, async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01')
  const stored = await readModule(world.moduleDir)
  await updateModule(world.moduleDir, stored.revision, (draft) => {
    draft.workspaces.main.tests[0].command = 'node -e "process.exit(1)"'
    return null
  })
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const checked = await check({
    moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, nativeContext(world))
  assert.equal(checked.ok, false)
  assert.equal(checked.sentBack, true, checked.text)
  assert.match(String(checked.text), /exec-1\/tasker-s01/)
})

test('native executor action handlers refuse root-reserved and user-confirmation inputs without writing', { timeout: 180000 }, async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01')
  const before = await readModule(world.moduleDir)
  const ctx = nativeContext(world)
  const params = { moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '用户说的' }
  await assert.rejects(sliceStart({ moduleDir: world.moduleDir, sliceId: 'S01' }, ctx), /执行 Lead/)
  await assert.rejects(designConfirm(params, ctx), /执行 Lead/)
  await assert.rejects(accept(params, ctx), /执行 Lead/)
  await assert.rejects(resolve(params, ctx), /执行 Lead/)
  await assert.rejects(reviewRecover(params, ctx), /执行 Lead/)
  await assert.rejects(submitted({ moduleDir: world.moduleDir, sliceId: 'S01' }, ctx), /执行 Lead/)
  await assert.rejects(close(params, ctx), /执行 Lead/)
  const resultPath = resultPathOf(world.moduleDir, 'S01')
  await assert.rejects(
    check({ moduleDir: world.moduleDir, sliceId: 'S01', resultPath, userOwned: ['src/legacy.js'], userQuote: '我的改动' }, ctx),
    /userOwned|用户/
  )
  await assert.rejects(
    reviewVerify({
      moduleDir: world.moduleDir, sliceId: 'S01',
      verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: '复现了' }]
    }, ctx),
    /verdicts|裁决/
  )
  await assert.rejects(
    check({ moduleDir: world.moduleDir, sliceId: 'S02', resultPath }, nativeContext(world, { nativeSliceId: 'S01' })),
    /只覆盖片|跨片/
  )
  const after = await readModule(world.moduleDir)
  assert.equal(after.revision, before.revision, '被拒动作不得改模块状态')
})

test('ordinary check refuses a delivery that claims files without a real diff', { timeout: 180000 }, async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01')
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  // src/legacy.js carries the user's change from before the baseline: it has no difference in this
  // check and cannot be claimed as this delivery's work.
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js', 'src/legacy.js'] })
  const checked = await check({
    moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, nativeContext(world))
  assert.equal(checked.ok, false, checked.text)
  assert.match(String(checked.text), /没有真实差异/)
  assert.match(String(checked.text), /src[\\/]legacy\.js/)
  assert.doesNotMatch(String(checked.text), /src[\\/]shared\.js.*没有真实差异/)
})

test('ordinary check refuses a real change that filesTouched does not name', { timeout: 180000 }, async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01')
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeFileIn(world.repo, 'src/second.js', 'export const second = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/shared.js'] })
  const checked = await check({
    moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, nativeContext(world))
  assert.equal(checked.ok, false, checked.text)
  assert.match(String(checked.text), /没有出现在交付文件的 filesTouched 里/)
  assert.match(String(checked.text), /src[\\/]second\.js/)
  assert.match(String(checked.text), /userOwned/)
  assert.match(String(checked.text), /scope-add/)
})

test('root userOwned clears a user change outside scope and stays out of the delivery claim', { timeout: 180000 }, async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01')
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeFileIn(world.repo, 'other/user-own.txt', 'mine\n')
  const resultPath = resultPathOf(world.moduleDir, 'S01')
  await writeDelivery(resultPath, { filesTouched: ['src/shared.js'] })
  const without = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath
  }, EXEC)
  assert.equal(without.ok, false)
  assert.match(String(without.text ?? without.reason), /范围外/)
  const rootOwned = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath,
    userOwned: ['other/user-own.txt'], userQuote: '这是我自己的改动'
  }, EXEC)
  assert.equal(rootOwned.ok, true, rootOwned.text ?? rootOwned.reason)
  // The same confirmation can never be given by the executor Lead.
  await assert.rejects(
    check({ moduleDir: world.moduleDir, sliceId: 'S01', resultPath, userOwned: ['other/user-own.txt'], userQuote: '我确认' }, nativeContext(world)),
    /userOwned|不能代替用户/
  )
})

test('an ordinary root-only multi-part or fix round keeps its old incremental delivery semantics', { timeout: 180000 }, async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01')
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeFileIn(world.repo, 'src/second.js', 'export const second = 1\n')
  const resultPath = resultPathOf(world.moduleDir, 'S01')
  await writeDelivery(resultPath, { filesTouched: ['src/shared.js', 'src/second.js'] })
  const first = await world.tool.execute({ action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath }, EXEC)
  assert.equal(first.ok, true, first.text ?? first.reason)
  // A later round lists only the file it changed this time; the earlier part's file is not re-listed.
  await writeFileIn(world.repo, 'src/second.js', 'export const second = 2\n')
  await writeFileIn(world.repo, 'src/third.js', 'export const third = 3\n')
  await writeDelivery(resultPath, { filesTouched: ['src/third.js'] })
  const later = await world.tool.execute({ action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath }, EXEC)
  assert.equal(later.ok, true, later.text ?? later.reason)
})

test('native executor A2 design-ingest auto-confirms a non-high-risk design without the root design-confirm', { timeout: 180000 }, async (t) => {
  const world = await setupWorld(t)
  const stored = await readModule(world.moduleDir)
  await updateModule(world.moduleDir, stored.revision, (draft) => {
    draft.workflow = 'A2'
    return null
  })
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const tasksBefore = world.teams.listTasks().length
  await writeDesign(world.moduleDir, 'S01', { guidance: '按设计做。' })
  const ingested = await designIngest({ moduleDir: world.moduleDir, sliceId: 'S01' }, nativeContext(world))
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.activeExecutor?.name, 'tasker-s01')
  assert.ok(typeof ingested.taskBookPath === 'string' && existsSync(ingested.taskBookPath), '实现任务书应已写出')
  // The internal A2 auto-confirm never rebuilds or takes over the root's legacy fixed slots.
  assert.equal(world.teams.listTasks().length, tasksBefore)
})

test('native executor A2 keeps a high-risk design waiting for the root; direct design-confirm stays refused', { timeout: 180000 }, async (t) => {
  const world = await setupWorld(t)
  const stored = await readModule(world.moduleDir)
  await updateModule(world.moduleDir, stored.revision, (draft) => {
    draft.workflow = 'A2'
    return null
  })
  const started = await world.tool.execute({ action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01' }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  await writeDesign(world.moduleDir, 'S01', { risk: 'high', guidance: '按设计做。' })
  const ingested = await designIngest({ moduleDir: world.moduleDir, sliceId: 'S01' }, nativeContext(world))
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  assert.equal(ingested.needsUser, true)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'designed')
  await assert.rejects(
    designConfirm({ moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '高风险确认' }, nativeContext(world)),
    /执行 Lead.*不能调用 design-confirm|授权范围/
  )
  // A model request cannot carry the internal A2 capability through parameters.
  await assert.rejects(
    designConfirm({
      moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '高风险确认',
      internal: true, internalA2: true, autoA2: true
    }, nativeContext(world)),
    /执行 Lead.*不能调用 design-confirm|授权范围/
  )
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'designed', '被拒的直接确认不改状态')
})

test('a native executor check whose original binding was revoked or re-authorized before publish stops without a pass', { timeout: 180000 }, async (t) => {
  const world = await setupWorld(t)
  await startAndConfirm(world, 'S01')
  // The marker stands for the binding identity this check started under. The configured test command
  // switches it to a new start-confirmation (revoke + re-authorize) while the check runs; the new
  // authorization is a new operation, so the old check's recheck must answer false at publish time.
  const markerPath = join(world.root, 'binding-state.txt')
  await writeFileIn(world.root, 'binding-state.txt', 'op-1')
  const stored = await readModule(world.moduleDir)
  await updateModule(world.moduleDir, stored.revision, (draft) => {
    draft.workspaces.main.tests = [{
      name: 'unit',
      command: `node -e "require('node:fs').writeFileSync('${markerPath.replace(/\\/g, '/')}','op-2')"`,
      timeoutMinutes: 30
    }]
    return null
  })
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  const resultPath = resultPathOf(world.moduleDir, 'S01')
  await writeDelivery(resultPath, { filesTouched: ['src/shared.js'] })
  const ctx = nativeContext(world, {
    recheckNativeExecutor: () => readFileSync(markerPath, 'utf8').trim() === 'op-1'
  })
  const checked = await check({ moduleDir: world.moduleDir, sliceId: 'S01', resultPath }, ctx)
  assert.equal(checked.ok, false, checked.text)
  assert.equal(checked.cancelled, true)
  assert.equal(checked.verdict, 'stopped')
  assert.equal(checked.nativeBindingLost, true)
  assert.match(String(checked.text), /绑定已经失效/)
  assert.ok(existsSync(checked.checkFile), '停止记录仍保留')
  const slice = (await readModule(world.moduleDir)).slices[0]
  assert.equal(slice.status, 'implementing', '授权复核失败后停在可恢复状态，不进可审查')
  assert.equal(slice.checks.at(-1)?.passed, false)
  assert.equal(slice.checks.at(-1)?.stopped, true)
  // A check stopped by a lost binding is not reviewable.
  await assert.rejects(
    reviewRender({ moduleDir: world.moduleDir, sliceId: 'S01' }, nativeContext(world)),
    /状态|只用于|review-render|检查/
  )
})
