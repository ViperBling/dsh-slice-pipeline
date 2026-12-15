/**
 * Regression: `status` keeps the two collaboration sides apart. A Slice on the delivery protocol is
 * coordinated on the native team board by the Lead, so `status` must neither rebuild the old fixed role
 * chain for it (no task, no probe, no team-mode switch) nor lose the old wiring of an old Slice in the
 * same module. The shorter counter-example is an `implementing` Slice: that is the state whose old
 * wiring creates the implementation task.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { readModule, updateModule } from '../lib/slice-module/store.js'
import { EXEC, makeTool, setupWorld } from './helpers/flow-world.js'

/** A second Lead session: another root must not make the plugin rebuild or reuse a fixed slot. */
const OTHER_EXEC = { agent: { id: 'lead-2' } }

/** The frozen protocol record a V2 Slice carries; `status` only reads it, no host seam is needed. */
function deliveryRecord() {
  return {
    schema: 1,
    policy: {
      policyId: 'policy-1',
      risk: 'low',
      requirements: { checks: [], rules: [], evidence: [] },
      budget: { dispatches: 3, fixRounds: 1 },
      authorization: { quote: '开始做这一片' }
    },
    candidate: null,
    tasks: [],
    attempts: [],
    evidence: [],
    decisions: []
  }
}

/**
 * A board that records every call, so the test can see one create the plugin should not have made and
 * whether a module of delivery Slice records read or changed the team switch at all.
 */
function recordingBoard(raw) {
  const calls = { create: [], get: [], update: [], enabled: 0, set: [] }
  return {
    calls,
    teams: {
      isEnabled(agent) {
        calls.enabled += 1
        return raw.isEnabled(agent)
      },
      setEnabled(agent, value) {
        calls.set.push(value)
        return raw.setEnabled(agent, value)
      },
      async createTask(agent, request) {
        calls.create.push(request)
        return raw.createTask(agent, request)
      },
      getTask(agent, id) {
        calls.get.push(id)
        return raw.getTask(agent, id)
      },
      async updateTask(agent, request) {
        calls.update.push(request)
        return raw.updateTask(agent, request)
      },
      listTasks: () => raw.listTasks()
    }
  }
}

/** Move one Slice into `implementing`, optionally installing the V2 record on it. */
async function moveToImplementing(world, sliceId, { delivery = false } = {}) {
  const before = await readModule(world.moduleDir)
  await updateModule(world.moduleDir, before.revision, (draft) => {
    const slice = draft.slices.find((item) => item.id === sliceId)
    slice.status = 'implementing'
    if (delivery) slice.deliveryV2 = deliveryRecord()
    return null
  })
}

test('status gives a V2 Slice no fixed slot and an old Slice the old wiring', async (t) => {
  // V2: repeated status calls, including one from another root, ask the old board for nothing at all.
  const v2World = await setupWorld(t)
  await moveToImplementing(v2World, 'S01', { delivery: true })
  // Every Slice is on the delivery protocol: the module keeps no old Slice, so it has no old board.
  const onlyDelivery = await readModule(v2World.moduleDir)
  await updateModule(v2World.moduleDir, onlyDelivery.revision, (draft) => {
    draft.slices.find((slice) => slice.id === 'S02').deliveryV2 = deliveryRecord()
    return null
  })
  const v2Board = recordingBoard(v2World.teams)
  const v2Tool = makeTool({ teams: v2Board.teams, tools: v2World.tools })
  for (const exec of [EXEC, EXEC, OTHER_EXEC]) {
    const status = await v2Tool.execute({ action: 'status', moduleDir: v2World.moduleDir }, exec)
    assert.equal(status.ok, true, status.text ?? status.reason)
    assert.doesNotMatch(status.text, /团队模式还没开|任务板这次没接上/)
  }
  assert.deepEqual(v2Board.calls.create, [])
  assert.deepEqual(v2Board.calls.update, [])
  assert.deepEqual(v2Board.calls.get, [])
  // No old Slice in the module: the old board is not even asked whether the team switch is on, and
  // nothing turns it on.
  assert.equal(v2Board.calls.enabled, 0)
  assert.deepEqual(v2Board.calls.set, [])

  // Control: the same state without a delivery record keeps the old behaviour and builds one task.
  const oldWorld = await setupWorld(t)
  await moveToImplementing(oldWorld, 'S01')
  const oldBoard = recordingBoard(oldWorld.teams)
  const oldTool = makeTool({ teams: oldBoard.teams, tools: oldWorld.tools })
  const oldStatus = await oldTool.execute({ action: 'status', moduleDir: oldWorld.moduleDir }, EXEC)
  assert.equal(oldStatus.ok, true, oldStatus.text ?? oldStatus.reason)
  assert.equal(oldBoard.calls.create.length, 1, JSON.stringify(oldBoard.calls.create))
  assert.equal((await readModule(oldWorld.moduleDir)).slices[0].board.tasks.impl !== undefined, true)
})

test('a damaged schema-1 delivery record is reported, not read as normal or as an old Slice', async (t) => {
  const world = await setupWorld(t)
  await moveToImplementing(world, 'S01', { delivery: true })
  const before = await readModule(world.moduleDir)
  await updateModule(world.moduleDir, before.revision, (draft) => {
    draft.slices.find((slice) => slice.id === 'S02').deliveryV2 = deliveryRecord()
    // The schema is the one this version knows, but the record cannot be read: a delivery Slice that
    // silently counts as normal would run on a record nobody checked.
    draft.slices[0].deliveryV2.tasks = 'not-a-list'
    return null
  })
  const revision = (await readModule(world.moduleDir)).revision
  const board = recordingBoard(world.teams)
  const tool = makeTool({ teams: board.teams, tools: world.tools })

  const status = await tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.ok, true, status.text ?? status.reason)
  // The broken record is reported by Slice id, with the reason `deliveryProblemOf` gives.
  assert.ok(status.text.includes('S01：'), status.text)
  assert.match(status.text, /记录已经损坏/)
  assert.doesNotMatch(status.text, /团队模式还没开/)
  // Neither an old fixed task nor a team-switch probe: the record itself is the problem to look at.
  assert.deepEqual(board.calls.create, [])
  assert.deepEqual(board.calls.update, [])
  assert.equal(board.calls.enabled, 0)
  assert.equal((await readModule(world.moduleDir)).revision, revision)
})

test('a mixed module still rebuilds the old Slice and leaves the delivery Slice alone', async (t) => {
  const world = await setupWorld(t)
  const before = await readModule(world.moduleDir)
  await updateModule(world.moduleDir, before.revision, (draft) => {
    const v2 = draft.slices.find((slice) => slice.id === 'S01')
    v2.status = 'implementing'
    v2.deliveryV2 = deliveryRecord()
    draft.slices.find((slice) => slice.id === 'S02').status = 'implementing'
    return null
  })
  const board = recordingBoard(world.teams)
  const tool = makeTool({ teams: board.teams, tools: world.tools })
  const v2BoardBefore = JSON.stringify((await readModule(world.moduleDir)).slices.find((slice) => slice.id === 'S01').board ?? null)
  const status = await tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.ok, true, status.text ?? status.reason)
  assert.equal(board.calls.enabled, 1)
  // Only the old Slice gets its fixed slot rebuilt; the delivery Slice is coordinated by the Lead.
  assert.equal(board.calls.create.length, 1, JSON.stringify(board.calls.create))
  const saved = await readModule(world.moduleDir)
  assert.equal(saved.slices.find((slice) => slice.id === 'S02').board.tasks.impl !== undefined, true)
  assert.equal(JSON.stringify(saved.slices.find((slice) => slice.id === 'S01').board ?? null), v2BoardBefore)
})
