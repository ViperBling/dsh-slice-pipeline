/**
 * Regression: every `status` is a pure read. It renders the state and writes nothing, whether the
 * Slice is an old one or one on the delivery protocol: no fixed role chain is rebuilt, no task is
 * created, no board is written back and no team-mode switch is probed or flipped. The shorter
 * counter-example is an `implementing` Slice: that is the state whose old wiring used to create the
 * implementation task on a status read.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { promisify } from 'node:util'
import { mkdir, realpath, symlink } from 'node:fs/promises'
import { join } from 'node:path'
import { readModule, updateModule } from '../lib/slice-module/store.js'
import {
  createFileWriterRegistry, createGitWriterGate, createHostWriterObserver
} from '../lib/slice-module/delivery-git-writer.js'
import {
  writerAdmissionOf, writerTargetOfAttempt
} from '../lib/slice-module/delivery-collaboration.js'
import { authorizationDigestOf, isolationDomainPathsOf } from '../lib/slice-module/delivery-isolation.js'
import { inputVersionDigestOf } from '../lib/slice-module/delivery-contract.js'
import { gitEnv } from './helpers/git-env.js'
import { commitAll, initRepo, tempDir, writeFileIn } from './helpers/slice-module.js'
import { EXEC, makeTool, setupWorld } from './helpers/flow-world.js'

const execFileAsync = promisify(execFile)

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

test('status is a pure read for V2 and old Slices: no fixed slot, no board write, no team-mode probe', async (t) => {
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

  // Control: the same state without a delivery record is read-only too: no task is built, no board is
  // written back and the team switch is not even probed on a status read.
  const oldWorld = await setupWorld(t)
  await moveToImplementing(oldWorld, 'S01')
  const oldBoard = recordingBoard(oldWorld.teams)
  const oldTool = makeTool({ teams: oldBoard.teams, tools: oldWorld.tools })
  const oldBefore = await readModule(oldWorld.moduleDir)
  const oldStatus = await oldTool.execute({ action: 'status', moduleDir: oldWorld.moduleDir }, EXEC)
  assert.equal(oldStatus.ok, true, oldStatus.text ?? oldStatus.reason)
  assert.equal(oldStatus.readOnly, true)
  assert.deepEqual(oldBoard.calls.create, [])
  assert.deepEqual(oldBoard.calls.update, [])
  assert.equal(oldBoard.calls.enabled, 0)
  assert.deepEqual(oldBoard.calls.set, [])
  const oldAfter = await readModule(oldWorld.moduleDir)
  assert.equal(oldAfter.revision, oldBefore.revision)
  assert.equal(oldAfter.slices[0].board?.tasks?.impl, undefined)
  assert.equal(JSON.stringify(oldAfter.slices[0].board ?? null), JSON.stringify(oldBefore.slices[0].board ?? null))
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

test('a mixed module status is read-only: neither the old Slice nor the delivery Slice gets a board rebuild', async (t) => {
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
  const revisionBefore = (await readModule(world.moduleDir)).revision
  const oldBoardBefore = JSON.stringify((await readModule(world.moduleDir)).slices.find((slice) => slice.id === 'S02').board ?? null)
  const v2BoardBefore = JSON.stringify((await readModule(world.moduleDir)).slices.find((slice) => slice.id === 'S01').board ?? null)
  const status = await tool.execute({ action: 'status', moduleDir: world.moduleDir }, EXEC)
  assert.equal(status.ok, true, status.text ?? status.reason)
  assert.equal(status.readOnly, true)
  assert.equal(board.calls.enabled, 0)
  // No Slice gets a fixed slot rebuilt or written back on a status read.
  assert.deepEqual(board.calls.create, [])
  assert.deepEqual(board.calls.update, [])
  const saved = await readModule(world.moduleDir)
  assert.equal(saved.revision, revisionBefore)
  assert.equal(JSON.stringify(saved.slices.find((slice) => slice.id === 'S02').board ?? null), oldBoardBefore)
  assert.equal(JSON.stringify(saved.slices.find((slice) => slice.id === 'S01').board ?? null), v2BoardBefore)
})

/* ------------------------------------------------------------------------------------------------
 * Trusted isolated write domains — minimal regression
 *
 * Real temporary Git repositories, the real file occupation gate and the module-record admission with
 * a probe-backed host observation. The wider scenario matrix (shared cache, linked Git metadata,
 * suspended-Slice interrupt, read-only preparation and restricted child processes) is a temporary
 * test under .superpowers/sdd/2026-12-21-v21-scheduling/task-3/.
 * ---------------------------------------------------------------------------------------------- */

const ISO_INSTALL = { installId: 'install-isolation-regression', hostId: 'host-isolation-regression' }
const ISO_AT = '2026-01-01T00:00:00.000Z'
const isoHash = (text) => createHash('sha256').update(text).digest('hex')
const isoAuth = (policyId) => ({ id: `grant-${policyId}`, quote: `授权 ${policyId}` })

async function isoGit(cwd, args) {
  return (await execFileAsync('git', args, { cwd, env: gitEnv(), windowsHide: true })).stdout.trim()
}

/** One real source repository plus two independent clones with their own Git metadata. */
async function isoWorld(t) {
  const base = await tempDir(t, 'slice-module-isolation-')
  const source = await initRepo(join(base, 'source'))
  await writeFileIn(source, 'src/app.js', 'export const value = 1\n')
  await commitAll(source, 'base')
  const commit = await isoGit(source, ['rev-parse', 'HEAD'])
  const tree = await isoGit(source, ['rev-parse', 'HEAD^{tree}'])
  const cloneOf = async (name) => {
    const dir = join(base, name)
    await execFileAsync('git', ['clone', '-q', source, dir], { env: gitEnv(), windowsHide: true })
    for (const sub of ['out', 'cache', 'temp']) await mkdir(join(dir, sub), { recursive: true })
    return realpath(dir)
  }
  const [rootA, rootB] = await Promise.all([cloneOf('rootA'), cloneOf('rootB')])
  return {
    base, source, commit, rootA, rootB, moduleDir: join(base, 'module'),
    baseline: { id: `baseline-${commit.slice(0, 12)}`, commit, sha256: isoHash(`baseline:${commit}:${tree}`) }
  }
}

/** Real file-backed writer gate plus the controlled host observation over real processes and paths. */
async function isoGate(world, name) {
  const registryDir = join(world.base, `registry-${name}`)
  await mkdir(registryDir, { recursive: true })
  const alive = new Set()
  const execIdOf = (selector) => String(selector?.executionId ?? '').trim()
    || `exec:${String(selector?.requestId ?? 'x').trim()}`
  const observe = createHostWriterObserver({
    hostId: ISO_INSTALL.hostId,
    installId: ISO_INSTALL.installId,
    processesOf: (selector) => {
      const executionId = execIdOf(selector)
      return {
        complete: true,
        executionId,
        items: [{ id: `proc-${executionId}`, pid: process.pid, exited: !alive.has(executionId) }],
        canStart: false,
        canReactivate: false
      }
    },
    permission: (facts) => ({ valid: facts?.authorization?.valid !== false }),
    coverage: (facts) => facts?.isolation?.domain
      ? {
        complete: true, writeConstrained: true, uncovered: [],
        outputRoots: facts.isolation.domain.outputRoots,
        cacheRoots: facts.isolation.domain.cacheRoots,
        tempRoots: facts.isolation.domain.tempRoots
      }
      : { complete: true, writeConstrained: true, uncovered: [], outputRoots: [], cacheRoots: [], tempRoots: [] },
    stop: () => ({ delivered: true }),
    operationOf: (selector) => ({
      executionId: execIdOf(selector), complete: true, state: 'ended', pending: [], canResume: false
    })
  })
  const registry = createFileWriterRegistry({ dir: registryDir, authority: { ...ISO_INSTALL } })
  return { alive, gate: createGitWriterGate({ registry, observe, now: () => new Date().toISOString() }) }
}

const isoInputVersion = (world, policyId) => ({
  kind: 'baseline', base: world.commit, origin: world.commit, policyId
})

async function isoProof(world, { root, sliceId, taskId, requestId, policyId, executionId, coexist = 'batch-1' }) {
  const authorization = isoAuth(policyId)
  return {
    schema: 1, source: 'host', hostId: ISO_INSTALL.hostId, installId: ISO_INSTALL.installId,
    proofId: `proof-${sliceId}-${taskId}-${requestId}`, observedAt: new Date().toISOString(),
    moduleDir: world.moduleDir, planGeneration: 1, sliceId, taskId, attemptId: '', requestId,
    session: 'lead-1', baseline: world.baseline,
    inputDigest: inputVersionDigestOf(isoInputVersion(world, policyId)),
    authorizationDigest: authorizationDigestOf(authorization),
    independent: true,
    coexist: { id: coexist, digest: isoHash(coexist) },
    interruption: null,
    domain: {
      realRoot: root,
      writableRoots: [root],
      outputRoots: [join(root, 'out')],
      cacheRoots: [join(root, 'cache')],
      tempRoots: [join(root, 'temp')],
      gitCommon: await realpath(join(root, '.git')),
      aliases: []
    },
    permissions: { readOnly: false, mode: 'bounded', canWrite: true, restricted: true, backgroundCovered: true, uncovered: [] },
    processes: { executionId, complete: true, items: [{ id: `proc-${executionId}`, pid: process.pid, role: 'tasker' }] }
  }
}

function isoGateFacts(world, { sliceId, taskId, requestId, policyId, isolation }) {
  return {
    phase: 'register', intent: 'write', requestId, attemptId: '', protocol: 'team-v2',
    moduleDir: world.moduleDir, sliceId, taskId, planGeneration: 1,
    baselineDigest: isolation?.inputDigest ?? '', stage: 'implementing', role: 'tasker',
    actor: { sessionId: 'lead-1', executionId: '' },
    areas: [world.source],
    installation: { ...ISO_INSTALL },
    authorization: isoAuth(policyId),
    ...(isolation === undefined ? {} : { isolation })
  }
}

function isoProbes(proof, forbiddenPaths) {
  return {
    positive: {
      ok: true, wrote: true, target: join(proof.domain.realRoot, 'probe-marker.txt'),
      before: { exists: false }, after: { exists: true, sha256: 'marker-digest' }, raw: { probe: 'own' }
    },
    negative: {
      ok: true, denied: true,
      targets: [...new Set(forbiddenPaths)].map((path) => ({
        path, denied: true, before: { exists: true, sha256: 'same' }, after: { exists: true, sha256: 'same' }
      })),
      raw: { probe: 'forbidden' }
    }
  }
}

function isoExecution(proof, forbiddenPaths) {
  return {
    complete: true,
    permissions: { readOnly: false, mode: 'bounded', writableRoots: [...proof.domain.writableRoots] },
    tools: { canWrite: true, restricted: true, backgroundCovered: true, uncovered: [] },
    roots: {
      realRoot: proof.domain.realRoot,
      outputRoots: [...proof.domain.outputRoots],
      cacheRoots: [...proof.domain.cacheRoots],
      tempRoots: [...proof.domain.tempRoots],
      aliases: []
    },
    probes: isoProbes(proof, forbiddenPaths)
  }
}

function isoAttemptEntity(writer, extra = {}) {
  return {
    kind: 'attempt', sliceId: writer.sliceId, planGeneration: writer.planGeneration,
    taskId: writer.taskId, attemptId: writer.attemptId,
    ...(writer.requestId === undefined ? {} : { requestId: writer.requestId }),
    ...(writer.baselineDigest === undefined ? {} : { baselineDigest: writer.baselineDigest }),
    ...(writer.policyId === undefined ? {} : { policyId: writer.policyId }),
    ...(writer.session === undefined ? {} : { session: writer.session }),
    executionId: writer.executionId,
    ...extra
  }
}

/**
 * Fresh host observation: target and active isolated peers with real probe records. A Slice that is
 * still writing gets no slice-level exit proof here: its Slice blocker is cleared only after every
 * attempt of it was cleared as a live isolated peer.
 */
function isoEvidence({ targetProof, activePeers, moduleRoots }) {
  const paths = (proof) => isolationDomainPathsOf(proof.domain).map((item) => item.path)
  return async (request) => {
    const targetPaths = paths(targetProof)
    const peerPaths = activePeers.flatMap((peer) => paths(peer.proof))
    const others = request.writers.map((writer) => {
      if (writer.kind === 'slice') return null
      const peer = activePeers.find((item) => item.attemptId === writer.attemptId)
      if (peer !== undefined) {
        return isoAttemptEntity(writer, {
          executionId: writer.executionId || peer.proof.processes.executionId,
          execution: isoExecution(peer.proof, [...new Set([
            ...moduleRoots, ...targetPaths,
            ...activePeers.filter((other) => other !== peer).flatMap((other) => paths(other.proof))
          ])])
        })
      }
      return {
        ...isoAttemptEntity(writer),
        release: {
          state: 'exited', complete: true, raw: { ok: true }, processes: [{ id: 'proc', status: 'exited' }],
          canStart: false, canReactivate: false, allWritableProcessesExited: true
        }
      }
    }).filter((item) => item !== null)
    return {
      requestId: request.requestId,
      source: 'host',
      hostId: ISO_INSTALL.hostId,
      observedAt: new Date().toISOString(),
      raw: { requestId: request.requestId },
      target: isoAttemptEntity(request.target, {
        executionId: targetProof.processes.executionId,
        execution: isoExecution(targetProof, [...new Set([...moduleRoots, ...peerPaths])])
      }),
      others
    }
  }
}

/** One minimal regression: real gate join + default single + alias refusal + probe-backed admission. */
test('trusted isolation: disjoint real Git domains join, plain writers stay single, aliases fail, and a running peer clears only with fresh probes', async (t) => {
  const world = await isoWorld(t)
  const proofA = await isoProof(world, { root: world.rootA, sliceId: 'S01', taskId: 'T01', requestId: 'rA', policyId: 'policy-a', executionId: 'exec:rA' })
  const proofB = await isoProof(world, { root: world.rootB, sliceId: 'S02', taskId: 'T01', requestId: 'rB', policyId: 'policy-b', executionId: 'exec:rB' })

  // Default: one ordinary writer in the shared source area; the second is refused while the first runs.
  const plainGate = await isoGate(world, 'plain')
  const plainFacts = (requestId, policyId) => isoGateFacts(world, { sliceId: 'S01', taskId: 'T01', requestId, policyId })
  assert.equal((await plainGate.gate.claim(plainFacts('pA', 'policy-a'))).ok, true)
  plainGate.alive.add('exec:pA')
  const plainSecond = await plainGate.gate.claim(plainFacts('pB', 'policy-b'))
  assert.equal(plainSecond.ok, false)
  assert.match(plainSecond.problems.join('；'), /进程还在运行|不交接/)

  // Two trusted isolated clones (different policy, authorization and input digest; same baseline and
  // parallel batch) are admitted side by side; a plain writer on the shared area still waits.
  const joinGate = await isoGate(world, 'join')
  const joinedA = await joinGate.gate.claim(isoGateFacts(world, { sliceId: 'S01', taskId: 'T01', requestId: 'rA', policyId: 'policy-a', isolation: proofA }))
  assert.equal(joinedA.ok, true, joinedA.problems.join('；'))
  joinGate.alive.add('exec:rA')
  const joinedB = await joinGate.gate.claim(isoGateFacts(world, { sliceId: 'S02', taskId: 'T01', requestId: 'rB', policyId: 'policy-b', isolation: proofB }))
  assert.equal(joinedB.ok, true, joinedB.problems.join('；'))
  joinGate.alive.add('exec:rB')
  assert.notEqual(joinedA.occupationId, joinedB.occupationId)
  const plainDuring = await joinGate.gate.claim(isoGateFacts(world, { sliceId: 'S03', taskId: 'T01', requestId: 'pC', policyId: 'policy-a' }))
  assert.equal(plainDuring.ok, false)
  // A junction resolving to another writer's real root is an alias, not an independent domain.
  const aliasPath = join(world.base, 'aliasA')
  await symlink(world.rootA, aliasPath, 'junction')
  const aliasProof = await isoProof(world, { root: aliasPath, sliceId: 'S04', taskId: 'T01', requestId: 'rAlias', policyId: 'policy-b', executionId: 'exec:rAlias' })
  aliasProof.domain = {
    realRoot: aliasPath, writableRoots: [aliasPath], outputRoots: [join(aliasPath, 'out')],
    cacheRoots: [join(aliasPath, 'cache')], tempRoots: [join(aliasPath, 'temp')],
    gitCommon: join(aliasPath, '.git'), aliases: []
  }
  const aliasGate = await isoGate(world, 'alias')
  const alias = await aliasGate.gate.claim(isoGateFacts(world, { sliceId: 'S04', taskId: 'T01', requestId: 'rAlias', policyId: 'policy-b', isolation: aliasProof }))
  assert.equal(alias.ok, false)
  assert.match(alias.problems.join('；'), /别名|链接|实际指向/)

  // Module admission: the first isolated writer gets an isolated boundary (not single); a second Slice
  // joins only with fresh probe-backed evidence for both sides, never from the old module summary.
  const admissionGate = await isoGate(world, 'admission')
  const delivery = (policyId) => ({
    schema: 1,
    policy: {
      policyId, risk: 'low', requirements: { checks: [], rules: [], evidence: [] },
      budget: { dispatches: 5, fixRounds: 1 }, authorization: { quote: 'q' }
    },
    candidate: null, tasks: [], attempts: [], evidence: [], decisions: []
  })
  const module = {
    name: 'isolation-regression', planGeneration: 1, revision: 1, primaryWorkspace: 'main',
    workspaces: { main: { name: 'main', root: world.source } },
    slices: [
      { id: 'S01', status: 'implementing', dependsOn: [], workspace: 'main', scope: ['src/'], deliveryV2: delivery('policy-a') },
      { id: 'S02', status: 'planned', dependsOn: [], workspace: 'main', scope: ['src/'], deliveryV2: delivery('policy-b') }
    ]
  }
  const targetOf = (sliceId, requestId, policyId) => {
    const slice = module.slices.find((item) => item.id === sliceId)
    const preview = {
      requestId, taskId: 'T01', stage: 'implementing', role: 'tasker', channel: 'builtin',
      session: 'lead-1', policyId, inputVersion: isoInputVersion(world, policyId), createdAt: ISO_AT
    }
    return writerTargetOfAttempt(module, slice, preview, { attemptId: '', executionId: '' })
  }
  const admit = (sliceId, requestId, policyId, isolation, hostEvidence) => writerAdmissionOf({
    module, moduleDir: world.moduleDir, action: 'register',
    target: targetOf(sliceId, requestId, policyId),
    hostEvidence,
    gate: admissionGate.gate,
    gateFacts: { installation: { ...ISO_INSTALL }, authorization: isoAuth(policyId), ...(isolation ? { isolation } : {}) },
    now: new Date().toISOString()
  })
  const first = await admit('S01', 'rA', 'policy-a', proofA, null)
  assert.equal(first.ok, true, first.problems.join('；'))
  assert.equal(first.targetKind, 'isolated')
  assert.equal(first.boundary.kind, 'isolated')
  admissionGate.alive.add('exec:rA')
  module.slices[0].deliveryV2.attempts.push({
    attemptId: 'A1', taskId: 'T01', requestId: 'rA', stage: 'implementing', role: 'tasker',
    channel: 'builtin', session: 'lead-1', policyId: 'policy-a',
    inputVersion: isoInputVersion(world, 'policy-a'), status: 'reserved', createdAt: ISO_AT,
    writerBoundary: first.boundary
  })
  module.slices[1].status = 'implementing'
  const withoutEvidence = await admit('S02', 'rB', 'policy-b', proofB, null)
  assert.equal(withoutEvidence.ok, false)
  assert.match(withoutEvidence.problems.join('；'), /deliveryWriteEvidence|没有安装可信宿主的写区观察/)
  const evidence = isoEvidence({
    targetProof: proofB,
    activePeers: [{ sliceId: 'S01', taskId: 'T01', attemptId: 'A1', proof: proofA }],
    moduleRoots: [world.source]
  })
  const second = await admit('S02', 'rB', 'policy-b', proofB, evidence)
  assert.equal(second.ok, true, second.problems.join('；'))
  assert.ok(second.cleared.some((item) => item.sliceId === 'S01' && item.how === 'isolated'))
  assert.ok(second.occupation?.occupationId)
})
