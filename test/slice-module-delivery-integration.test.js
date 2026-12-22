/**
 * Core regression for executable branch integration into the Slice's registered independent Git area.
 *
 * One closed loop on real temporary Git directories: a common baseline, the user's primary workspace
 * clone, the Slice's pre-registered independent integration workspace clone and two private branch
 * copies whose edits stay uncommitted (no manual commit is required). The merge reads only the branch
 * areas and the registered non-primary workspace, writes merged bytes only into the integration
 * workspace, hands in a normal delivery original and runs the product check. The check freezes a new
 * candidate only through the trusted integration evidence, and that new candidate still owes the
 * whole-slice strong review. The negative cases were exercised in the task's temporary test directory.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { createHash } from 'node:crypto'
import { cp, mkdir, readFile, readdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { promisify } from 'node:util'
import {
  tempDir, initRepo, writeFileIn, commitAll, writeJson
} from './helpers/slice-module.js'
import { stopCheckObservationOf } from './helpers/delivery-writers.js'
import { gitEnv } from '../lib/slice-module/git.js'
import {
  INTEGRATION_RECORD_DIR, baselineTreeDigestOf, branchChangesDigestOf, createDeliveryIntegrationEvidence,
  integrateBranchDeliveries
} from '../lib/slice-module/delivery-merge.js'
import {
  createFileWriterRegistry, createGitWriterGate, createHostWriterObserver
} from '../lib/slice-module/delivery-git-writer.js'
import { authorizationDigestOf } from '../lib/slice-module/delivery-isolation.js'
import {
  deliveryBlockers, deliveryCandidateOf, deliveryStrongReviewGapOf, deliveryStrongReviewRequiredOf,
  inputVersionDigestOf
} from '../lib/slice-module/delivery-contract.js'
import { snapshotCommit, snapshotDir, ensureSnapshotRepo } from '../lib/slice-module/snapshot-git.js'
import { taskBookFingerprintOf, writeTaskBook } from '../lib/slice-module/taskbook.js'
import { check } from '../lib/slice-module/slice-actions.js'
import {
  DEFAULT_BUDGET, DEFAULT_FOCUS_RULES, DEFAULT_P4_CODE_EXTENSIONS, DEFAULT_PLAIN_WORDS,
  DEFAULT_REVIEW_TIERS, DEFAULT_SNAPSHOT_WARN_MB
} from '../lib/config.js'

const execFileAsync = promisify(execFile)
const AT = '2026-12-21T04:00:00.000Z'
const LATER = '2026-12-21T04:05:00.000Z'
const HOST_ID = 'host-integration-trial'
const INSTALL_ID = 'install-integration-trial'
const POLICY_ID = 'policy-integration-1'
const SLICE = 'S01'

const FULL_CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: 'deepseek/deepseek-v4.1' },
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

function sha256Of(data) {
  return createHash('sha256').update(data).digest('hex')
}

/** Run one git command in a directory and return stdout. */
async function git(dir, args) {
  const { stdout } = await execFileAsync('git', args, {
    cwd: dir, env: gitEnv(), encoding: 'utf8', windowsHide: true, maxBuffer: 32 * 1024 * 1024
  })
  return stdout
}

/**
 * The product write-area authority over a real temporary file registry with controlled trial host
 * observations (same fixture shape as the existing native delivery tests): the gate and observer are
 * the product ones; only the host's process table, permission, coverage, stop and operation answers are
 * explicit trial facts. This proves the merge's whole-area occupation goes through the real gate.
 */
function trialWriterAuthority(registryDir) {
  const grant = { id: 'integration-trial-grant', kind: 'slice-window', quote: '开始做这一片' }
  const executionIdOf = (selector = {}) => {
    const explicit = typeof selector?.executionId === 'string' ? selector.executionId.trim() : ''
    if (explicit !== '') return explicit
    // The integration hold presents its own hold request id (`integration-<uuid>`); the trial host
    // attributes that operation to the integration execution the isolation proof names.
    if ((typeof selector?.requestId === 'string' && selector.requestId.startsWith('integration-'))
      || selector?.attemptId === 'A03' || selector?.taskId === 'T-int') {
      return 'exec-integration-1'
    }
    const own = typeof selector?.actor?.sessionId === 'string' && selector.actor.sessionId.trim() !== ''
      ? selector.actor.sessionId.trim()
      : (typeof selector?.sessionId === 'string' ? selector.sessionId.trim() : '')
    return `exec:${own || 'lead-1'}`
  }
  const registry = createFileWriterRegistry({
    dir: registryDir, authority: { installId: INSTALL_ID, hostId: HOST_ID }
  })
  const observe = createHostWriterObserver({
    hostId: HOST_ID, installId: INSTALL_ID,
    processesOf: (selector) => ({
      complete: true, executionId: executionIdOf(selector),
      items: [{ id: 'trial-tasker', pid: 4242, role: 'tasker', exited: true }],
      canStart: false, canReactivate: false
    }),
    // The host's own facts only ever carry the ordinary start grant; the independent integration grant
    // is added by delivery-merge's wrapped facts after the trusted authorization review, never here.
    permission: (facts) => ({ valid: facts?.authorization?.id === grant.id }),
    coverage: () => ({ complete: true, writeConstrained: true, uncovered: [], outputRoots: [], cacheRoots: [], tempRoots: [] }),
    stop: () => ({ delivered: true }),
    operationOf: (selector) => ({
      executionId: 'exec-integration-1', complete: true, state: 'ended', pending: [], canResume: false
    })
  })
  return {
    registryDir,
    gate: createGitWriterGate({ registry, observe }),
    factsOf: async () => ({
      installation: { installId: INSTALL_ID, hostId: HOST_ID },
      authorization: { ...grant }
    })
  }
}

/** One received (or running) attempt record bound to an artifact original. */
function attemptRecordOf({
  attemptId, taskId, childId, artifact, inputVersion, status = 'received',
  taskBookPath, taskBookSha12, taskBookFileSha256
}) {
  const received = status === 'received'
  const executorIdentity = {
    channel: 'builtin', source: 'host', parentSessionId: 'lead-1', childId, tool: 'subagent', role: 'tasker'
  }
  return {
    attemptId, attemptNumberSafe: true, taskId, requestId: `req-${attemptId}`, requestSha: 'fixture',
    role: 'tasker', stage: 'implementation', part: SLICE, round: null, sliceId: SLICE, planGeneration: 1,
    artifactPath: artifact.path, policyId: POLICY_ID,
    taskBookPath, taskBookSha12, taskBookFileSha256, taskBookKind: 'builtin', inputVersion,
    status, session: 'lead-1', channel: 'builtin',
    executorRef: `builtin:lead-1/${childId}/subagent/tasker`, executorIdentity,
    executorRun: { attemptId, runId: `run-${attemptId}`, childId, tool: 'subagent', role: 'tasker' },
    runRef: '', actualRoute: { provider: 'deepseek', model: 'deepseek-v4.1' }, actualEffort: 'high',
    routeCheckedAt: AT,
    result: received ? { path: artifact.path, sha256: artifact.sha256, sha12: artifact.sha12, at: AT } : null,
    budget: { reserved: !received, spent: received }, startState: 'started',
    createdAt: AT, startedAt: AT, receivedAt: received ? AT : null, endedAt: received ? AT : null,
    verifiedRun: { attemptId, runId: `run-${attemptId}`, childId, session: 'lead-1', observedAt: AT },
    hostStart: null, verifiedPublish: null, lateReceipts: []
  }
}

/** Build the real-directory fixture: two uncommitted branch edits into one registered integration area. */
async function integrationWorld(t) {
  const root = await tempDir(t, 'v21-integration-')
  const origin = join(root, 'origin')
  await initRepo(origin)
  await writeFileIn(origin, 'src/a.txt', 'alpha base\n')
  await writeFileIn(origin, 'src/b.txt', 'beta base\n')
  await writeFileIn(origin, 'src/shared.txt', 'shared base\nline two\n')
  await writeFileIn(origin, 'docs/notes.md', 'notes base\n')
  await commitAll(origin, 'base')
  const baseCommit = (await git(origin, ['rev-parse', 'HEAD'])).trim().toLowerCase()
  const copyRepo = async (name) => {
    const dest = join(root, name)
    await cp(origin, dest, { recursive: true })
    return dest
  }
  const main = await copyRepo('main')
  const integration = await copyRepo('integration')
  const branch1 = await copyRepo('branch1')
  const branch2 = await copyRepo('branch2')
  // Branch edits are deliberately uncommitted: integration must not require a manual commit.
  await writeFileIn(branch1, 'src/a.txt', 'alpha one\n')
  await writeFileIn(branch1, 'src/added-one.txt', 'added one\n')
  await writeFileIn(branch2, 'src/b.txt', 'beta two\n')

  const moduleDir = join(root, 'module')
  const resultsDir = join(moduleDir, SLICE, 'results')
  await mkdir(resultsDir, { recursive: true })
  const artifactOf = async (name, filesTouched) => {
    const path = join(resultsDir, `${name}.json`)
    await writeJson(path, { filesTouched, report: { done: `支线 ${name} 完成`, issues: '没有', next: '交整合者' } })
    const bytes = await readFile(path)
    return { path, sha256: sha256Of(bytes), sha12: sha256Of(bytes).slice(0, 12) }
  }
  const artifact1 = await artifactOf('A01', ['src/a.txt', 'src/added-one.txt'])
  const artifact2 = await artifactOf('A02', ['src/b.txt'])
  // The integrator first hands in its integration checklist original and receives it formally; the
  // trusted host then runs the merge on its behalf, bound to this already-received original.
  const artifact3 = await artifactOf('A03', ['src/a.txt', 'src/added-one.txt', 'src/b.txt'])
  const artifact3Path = artifact3.path

  const bookPath = join(moduleDir, SLICE, 'tasks', `${SLICE}-impl.md`)
  await writeTaskBook(bookPath, '# S01 实现任务\n\n按设计实现两路改动并由整合者统一交付。\n', { controlled: true })
  const bookBytes = await readFile(bookPath)
  const bookFields = {
    taskBookPath: bookPath,
    taskBookSha12: taskBookFingerprintOf(bookBytes.toString('utf8')),
    taskBookFileSha256: sha256Of(bookBytes)
  }
  const snapshotGitDir = snapshotDir(moduleDir, 'integration')
  await ensureSnapshotRepo(snapshotGitDir)
  const baseSnapshot = await snapshotCommit({
    gitDir: snapshotGitDir, workTree: integration, sliceId: SLICE, paths: ['src/'], ignoreRules: 'git',
    excludes: [], vcs: 'git', message: 'S01 实现基线'
  })
  const snapBase = baseSnapshot.commit
  const inputVersion = { kind: 'baseline', base: snapBase, policyId: POLICY_ID }
  const attempts = [
    attemptRecordOf({ attemptId: 'A01', taskId: 'T-1', childId: 'child-1', artifact: artifact1, inputVersion, ...bookFields }),
    attemptRecordOf({ attemptId: 'A02', taskId: 'T-2', childId: 'child-2', artifact: artifact2, inputVersion, ...bookFields }),
    attemptRecordOf({
      attemptId: 'A03', taskId: 'T-int', childId: 'child-int',
      artifact: artifact3, inputVersion, status: 'received', ...bookFields
    })
  ]
  const integrationProof = (await baselineTreeDigestOf({ root: integration, commit: baseCommit })).digest
  const authorization = {
    id: 'grant-integration-1', kind: 'slice-integration', sliceId: SLICE,
    quote: '在独立登记的 integration 工作区整合两路', workspace: 'integration', moduleRevision: 7
  }
  // The trusted environment snapshots each branch's actual declared files into a verifiable change
  // digest before the merge (no commit needed); the merge recomputes it from the branch areas.
  const branchDigestOf = async (root, rows) => branchChangesDigestOf(await Promise.all(rows.map(async (row) => ({
    path: row.path,
    status: row.status,
    branchSha256: row.status === 'D' ? '' : sha256Of(await readFile(join(root, ...row.path.split('/'))))
  }))))
  const branch1Digest = await branchDigestOf(branch1, [
    { path: 'src/a.txt', status: 'M' }, { path: 'src/added-one.txt', status: 'A' }
  ])
  const branch2Digest = await branchDigestOf(branch2, [{ path: 'src/b.txt', status: 'M' }])
  const slice = {
    id: SLICE, generation: 1, title: '演示片', workspace: 'integration', status: 'implementing',
    scope: ['src/'], snapshots: { base: snapBase },
    deliveryV2: {
      schema: 1,
      policy: {
        policyId: POLICY_ID, risk: 'high',
        requirements: { checks: [], rules: [], evidence: ['independent-review'] }, budget: {}
      },
      candidate: null, tasks: [], attempts, evidence: [], decisions: [],
      formalBuiltin: { at: AT, source: 'slice-start' },
      baseline: { base: snapBase, head: baseCommit, headState: 'commit', at: AT }
    }
  }
  const module = {
    schemaVersion: 1, module: 'integration-fixture', primaryWorkspace: 'main', planGeneration: 1,
    revision: 7, title: '演示模块',
    workspaces: {
      main: { name: 'main', vcs: 'git', root: main, build: [], tests: [] },
      integration: { name: 'integration', vcs: 'git', root: integration, build: [], tests: [] }
    },
    slices: [slice]
  }
  const moduleFile = join(moduleDir, 'module.json')
  await writeJson(moduleFile, module)
  const readModule = async () => JSON.parse(await readFile(moduleFile, 'utf8'))
  const writeModule = async (value) => { await writeJson(moduleFile, value) }
  const writerAuthority = trialWriterAuthority(join(root, 'writer-registry'))
  await mkdir(writerAuthority.registryDir, { recursive: true })
  const context = {
    now: () => LATER,
    deliveryWriterGate: writerAuthority.gate,
    deliveryWriterGateFactsOf: writerAuthority.factsOf,
    deliveryIntegrationAuthorization: async () => 'authorized'
  }
  const plan = {
    source: 'host', hostId: HOST_ID, planGeneration: 1, moduleDir, sliceId: SLICE,
    authorization: { ...authorization },
    baseline: { id: 'base-1', commit: baseCommit, sha256: integrationProof },
    isolation: {
      schema: 1, source: 'host', hostId: HOST_ID, installId: INSTALL_ID, proofId: 'proof-A03', observedAt: AT,
      moduleDir, planGeneration: 1, sliceId: SLICE, taskId: 'T-int', attemptId: 'A03', requestId: 'req-A03',
      session: 'lead-1',
      baseline: { id: 'base-1', commit: baseCommit, sha256: integrationProof },
      inputDigest: inputVersionDigestOf(inputVersion),
      authorizationDigest: authorizationDigestOf(authorization),
      independent: true, coexist: { id: 'batch-1', digest: sha256Of('batch-integration-1') }, interruption: null,
      domain: {
        realRoot: integration, writableRoots: [integration], outputRoots: [], cacheRoots: [], tempRoots: [],
        gitCommon: join(integration, '.git'), aliases: []
      },
      permissions: { readOnly: false, mode: 'bounded', canWrite: true, restricted: true, backgroundCovered: true, uncovered: [] },
      processes: { executionId: 'exec-integration-1', complete: true, items: [{ id: 'trial-tasker', role: 'tasker' }] }
    },
    integrator: { attemptId: 'A03', taskId: 'T-int', executorRef: attempts[2].executorRef },
    branches: [
      { attemptId: 'A01', taskId: 'T-1', executorRef: attempts[0].executorRef, root: branch1, treeDigest: branch1Digest },
      { attemptId: 'A02', taskId: 'T-2', executorRef: attempts[1].executorRef, root: branch2, treeDigest: branch2Digest }
    ]
  }
  return {
    root, moduleDir, main, integration, branch1, branch2, baseCommit, integrationProof, authorization,
    artifact1, artifact2, artifact3Path, inputVersion, attempts, plan, context, readModule, writeModule,
    snapshotGitDir, baseSnapshotCommit: snapBase, writerAuthority
  }
}

test('真实闭环：独立整合区合并→整合交付原件→统一 check 冻结新候选，候选仍欠同版强审', async (t) => {
  const world = await integrationWorld(t)
  // 1. Merge both uncommitted branches from the common baseline into the registered integration area.
  const merged = await integrateBranchDeliveries({
    moduleDir: world.moduleDir, sliceId: SLICE, attemptId: 'A03', plan: world.plan, context: world.context
  })
  assert.equal(merged.ok, true, merged.problems?.join('；'))
  assert.equal(merged.kind, 'integrated')
  assert.equal(await readFile(join(world.integration, 'src/a.txt'), 'utf8'), 'alpha one\n')
  assert.equal(await readFile(join(world.integration, 'src/b.txt'), 'utf8'), 'beta two\n')
  assert.equal(await readFile(join(world.integration, 'src/added-one.txt'), 'utf8'), 'added one\n')
  // Neither the user's primary workspace nor the branch areas were written by the merge.
  assert.equal(await readFile(join(world.main, 'src/a.txt'), 'utf8'), 'alpha base\n')
  assert.equal(await readFile(join(world.main, 'src/b.txt'), 'utf8'), 'beta base\n')
  assert.equal((await git(world.branch1, ['rev-parse', 'HEAD'])).trim(), world.baseCommit)
  // The record binds the real baseline commit/tree, the registered non-primary workspace and its files.
  assert.equal(merged.record.target.workspaceName, 'integration')
  assert.equal(merged.record.base.commit, world.baseCommit)
  assert.equal(merged.record.base.treeDigest, world.integrationProof)
  assert.deepEqual(merged.filesTouched, ['src/a.txt', 'src/added-one.txt', 'src/b.txt'])
  assert.equal(merged.record.integrator.resultSha256, world.attempts[2].result.sha256)
  assert.equal((await readdir(join(world.moduleDir, INTEGRATION_RECORD_DIR))).filter((name) => name.endsWith('.json')).length, 1)

  // 2. The trusted evidence port bound to the record id/digest the trusted environment holds.
  const evidence = createDeliveryIntegrationEvidence({
    hostId: HOST_ID, source: 'host', now: () => LATER,
    trustedRecords: [{
      recordId: merged.recordId, recordSha256: merged.recordSha256, sliceId: SLICE, attemptId: 'A03'
    }]
  })

  // 3. The real check snapshots the Slice's registered integration workspace and freezes a new candidate.
  const result = await check({
    action: 'check', moduleDir: world.moduleDir, sliceId: SLICE, resultPath: world.artifact3Path
  }, {
    agent: { id: 'lead-1' },
    exec: { agent: { id: 'lead-1' } },
    subagents: { rootOf: async (agent) => ({ id: agent.id }) },
    now: () => LATER,
    config: { ...FULL_CONFIG },
    deliveryAuthorization: () => 'authorized',
    deliveryWriteEvidence: async (request) => stopCheckObservationOf(request),
    deliveryIntegrationEvidence: evidence,
    deliveryWriterGate: world.context.deliveryWriterGate,
    deliveryWriterGateFactsOf: world.context.deliveryWriterGateFactsOf
  })
  assert.equal(result.ok, true, result.text ?? result.reason)
  const after = await world.readModule()
  const slice = after.slices[0]
  assert.equal(slice.status, 'checked')
  assert.equal(slice.pendingCheck, null)
  const candidate = deliveryCandidateOf(slice)
  assert.ok(candidate, '整合检查通过后应冻结新候选')
  assert.equal(candidate.policyId, POLICY_ID)
  assert.equal(slice.checks.length, 1)
  assert.equal(slice.checks[0].passed, true)
  // 4. The new candidate still owes the whole-slice strong review; branch results are not acceptance.
  assert.equal(deliveryStrongReviewRequiredOf(slice), true)
  const gap = deliveryStrongReviewGapOf(slice)
  assert.equal(gap.required, true)
  assert.equal(gap.satisfied, false)
  assert.equal(gap.candidateId, candidate.candidateId)
  assert.match(deliveryBlockers(slice).join('\n'), /强审/)
})
