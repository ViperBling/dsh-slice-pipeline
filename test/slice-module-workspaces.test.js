/**
 * Multi-workspace per-area evidence and consistency (V2.1 remaining).
 *
 * The offline sample is V21-REMIX-1: a real temporary Git area and a simulated P4 area
 * (`test/helpers/fake-p4.js`) that declares an explicit user/client/port/charset, a pre-registered
 * pending CL 4242 and opened records owned by that same identity. Everything here is simulated and
 * offline: no real p4 command, no real P4 server, no network, no real model or approval.
 *
 * The counter-examples come first: a mixed module whose P4 area lacks its strict qualification is
 * refused as a mixed project and is never allowed as pure Git; a Git Slice in that module is refused
 * too. The positive cases then show the existing trusted pilot entry (`deliveryPilot`) freezing the
 * per-area evidence beside the candidate and re-proving the same version later.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_BUDGET, DEFAULT_CODE_PROFILES, DEFAULT_FOCUS_RULES, DEFAULT_P4_CODE_EXTENSIONS,
  DEFAULT_PLAIN_WORDS, DEFAULT_REVIEW_TIERS, DEFAULT_SNAPSHOT_WARN_MB
} from '../lib/config.js'
import { parseZtag } from '../lib/slice-module/p4.js'
import {
  assessWorkspaceAreasOf, mixedWorkspaceGateOf, qualifyWorkspaceAreaOf, resumeWorkspaceGateOf,
  workspaceAreaForPathOf, workspaceAreasOf, workspaceAssignmentOf, workspaceEvidenceOf,
  workspaceEvidenceProblemsOf, workspaceEvidenceSectionOf, workspacePathsByAreaOf,
  workspaceStaticEligibilityOf
} from '../lib/slice-module/delivery-workspaces.js'
import { readModule, updateModule } from '../lib/slice-module/store.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, deliveryGuidanceFixture, fakeAgentTeams, fakeP4State, fakeTools, initParams, initRepo, tempDir,
  writeDelivery, writeFileIn
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))
const SAMPLE = 'V21-REMIX-1'
const PORT = 'ssl:v21sim:1666'
const USER = 'v21sim-user'
const CLIENT = 'v21sim-client'
const CL = 4242
const SOURCE = 'src/logic.js'
const P4_FILE = 'Assets/art.txt'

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

/** The trusted parsers of the simulated P4 answers (shape of the trusted P4 seam). */
function trustedP4(extra = {}) {
  return {
    identity: ({ stdout }) => {
      const r = parseZtag(stdout)[0] ?? {}
      return {
        server: r.serverAddress, user: r.user, client: r.clientName, clientRoot: r.clientRoot,
        unicode: r.unicode, charset: r.charset,
        caseRule: r.clientCase === '0' ? 'sensitive' : r.clientCase === '1' ? 'insensitive' : r.clientCase
      }
    },
    openedOwners: ({ stdout }) => parseZtag(stdout).map((r) => ({
      depotFile: r.depotFile, clientFile: r.clientFile, change: r.change, user: r.user, client: r.client
    })),
    emptyOpened: ({ stdout, stderr }) => String(stdout).trim() === '' && String(stderr).trim() === '',
    ...extra
  }
}

/** The simulated P4 world of the sample: identity, pending CL 4242 and the opened record in it. */
function p4StateOf(root, overrides = {}) {
  const opened = [{
    depotFile: `//depot/${P4_FILE}`, clientFile: `//${CLIENT}/${P4_FILE}`, action: 'edit',
    change: String(CL), user: USER, client: CLIENT
  }]
  return {
    info: { clientName: CLIENT, clientRoot: root, unicode: 'enabled', clientCase: '0' },
    identity: {
      client: CLIENT, user: USER, port: PORT, charset: 'utf8', clientRoot: root,
      unicode: 'enabled', clientCase: '0', strict: false, requireAll: false
    },
    opened,
    changes: {
      [String(CL)]: { status: 'pending', client: CLIENT, user: USER, files: [`//depot/${P4_FILE}`], description: [SAMPLE] }
    },
    ...overrides
  }
}

/** The model document of one mixed module: a Git area and a P4 area, one Slice in each. */
function mixedModuleOf({ repo, p4Root, p4 = {}, docOverrides = {} } = {}) {
  return {
    schemaVersion: 1,
    module: 'sample',
    title: `${SAMPLE} 混合样例`,
    primaryWorkspace: 'main',
    contract: { goal: '验证逐区证据', nonGoals: [], acceptance: ['逐区证据'], asOf: null, decisions: [] },
    workspaces: {
      main: { name: 'main', vcs: 'git', root: repo, build: [], tests: [] },
      art: {
        name: 'art', vcs: 'p4', root: p4Root,
        p4: { client: CLIENT, port: PORT, user: USER, charset: 'utf8', clientRoot: p4Root },
        build: [], tests: []
      }
    },
    slices: [
      {
        id: 'S01', title: 'Git 区', status: 'implementing', workspace: 'main',
        scope: ['src/'], dependsOn: [], focus: 'plugin-dev',
        snapshots: { base: 'b'.repeat(40) },
        deliveryV2: { schema: 1, baseline: { base: 'b'.repeat(40), head: 'h'.repeat(40), headState: 'commit', at: '2026-12-21T00:00:00.000Z' } },
        checks: [{ n: 1, passed: true, commit: 'c'.repeat(40), filesTouched: [SOURCE] }]
      },
      {
        id: 'S02', title: 'P4 区', status: 'planned', workspace: 'art',
        scope: ['Assets/'], dependsOn: [], focus: 'plugin-dev'
      }
    ],
    // The explicit pre-registration binding (`preRegistered`) is what counts; a bare `number` written by
    // an older automatic path is not accepted. Real bindings are produced by verifyP4PendingCl below.
    cls: { art: { number: CL, preRegistered: { number: CL } } },
    ...p4,
    ...docOverrides
  }
}

/** One temp world with a real Git repo and a simulated P4 area beside it. */
async function mixedWorld(t, { p4Overrides = {}, trusted = trustedP4(), withP4Trusted = true } = {}) {
  const root = await tempDir(t, 'v21-workspaces-')
  const repo = await initRepo(join(root, 'repo'))
  await writeFileIn(repo, SOURCE, 'export const value = 1\n')
  await commitAll(repo, 'initial commit')
  const p4Root = join(root, 'repo-p4')
  await mkdir(join(p4Root, 'Assets'), { recursive: true })
  await writeFileIn(p4Root, P4_FILE, 'art 1\n')
  const p4 = await fakeP4State(root, p4StateOf(p4Root, p4Overrides))
  const moduleDir = join(root, 'module')
  return { root, repo, p4Root, p4, moduleDir, trusted, withP4Trusted }
}

/** The pilot tool of the sample. `p4Trusted: null` removes the trusted P4 seam entirely. */
function sampleTool(world, { pilot = true, p4Trusted = world.trusted, config = FULL_CONFIG } = {}) {
  const board = fakeAgentTeams()
  return {
    board,
    tool: toCanonicalDefinition(createSliceModuleTool({
      pluginRoot: PLUGIN_ROOT,
      getConfig: () => config,
      getTeams: () => board.teams,
      getTools: () => fakeTools(),
      getSchedule: () => undefined,
      now: () => '2026-12-21T06:00:00.000Z',
      deliveryPilot: pilot,
      deliveryGuidance: deliveryGuidanceFixture(),
      ...(world.p4 === null ? {} : { p4: world.p4.override }),
      ...(p4Trusted === null || p4Trusted === undefined ? {} : { p4Trusted })
    }).definition)
  }
}

/** Initialize the mixed module through the trusted pilot entry; the P4 area passes its strict init read. */
async function initMixed(world) {
  const pilot = sampleTool(world)
  const created = await pilot.tool.execute(initParams(world.moduleDir, world.repo, {
    workflow: 'A1',
    acceptance: ['实现结果能通过检查并冻结为候选'],
    workspaces: [
      { name: 'main', vcs: 'git', root: world.repo, build: [], tests: [] },
      {
        name: 'art', vcs: 'p4', root: world.p4Root,
        p4: { client: CLIENT, port: PORT, user: USER }, build: [], tests: []
      }
    ]
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  // Only the legacy automatic number record is written here: a bare `number` must never count as the
  // owner's explicit pre-registration. The explicit entry is exercised separately (preRegisterExplicit).
  // The plugin itself never creates a CL.
  await updateModule(world.moduleDir, (await readModule(world.moduleDir)).revision, (draft) => {
    draft.cls = { art: { number: CL } }
    return null
  })
}

function resultPathOf(world) {
  return join(world.moduleDir, 'S01', 'results', 'S01-impl.json')
}

/**
 * Run the explicit P4 pending-CL pre-registration entry (strict-p4 library side) for the fixture module
 * and store the binding it returns, the way a trusted entry would persist it. This is read-only on the
 * server: it verifies the CL, never creates or moves one.
 */
async function preRegisterExplicit(world) {
  const { verifyP4PendingCl } = await import('../lib/slice-module/delivery-p4.js')
  const { p4Settings } = await import('../lib/slice-module/p4.js')
  const current = await readModule(world.moduleDir)
  const workspace = current.workspaces.art
  const verified = await verifyP4PendingCl({
    module: current, workspaceName: 'art', number: CL, workspace,
    settings: p4Settings(workspace, world.p4.override), trusted: world.trusted,
    at: '2026-12-21T06:00:00.000Z'
  })
  assert.equal(verified.ok, true, verified.problems.join('；'))
  await updateModule(world.moduleDir, current.revision, (draft) => {
    draft.cls = { art: { number: CL, preRegistered: verified.registration } }
    return null
  })
}

/** Attach a verified explicit pre-registration binding to a plain fixture module document. */
async function withExplicitRegistration(world, module) {
  const { verifyP4PendingCl } = await import('../lib/slice-module/delivery-p4.js')
  const { p4Settings } = await import('../lib/slice-module/p4.js')
  const workspace = module.workspaces.art
  const verified = await verifyP4PendingCl({
    module, workspaceName: 'art', number: CL, workspace,
    settings: p4Settings(workspace, world.p4.override), trusted: world.trusted,
    at: '2026-12-21T06:00:00.000Z'
  })
  assert.equal(verified.ok, true, verified.problems.join('；'))
  return { ...module, cls: { art: { number: CL, preRegistered: verified.registration } } }
}

/** Run one tool call that may throw; keep the refusal sentence from either shape. */
async function outcomeOf(factory) {
  try {
    const value = await factory()
    return { ok: value?.ok === true, value, text: String(value?.text ?? value?.reason ?? '') }
  } catch (error) {
    return { ok: false, value: null, text: String(error?.message ?? error) }
  }
}

test('mixed areas, Slice attribution and path-to-area mapping are told apart without probing', async (t) => {
  const world = await mixedWorld(t)
  const module = mixedModuleOf({ repo: world.repo, p4Root: world.p4Root })

  const info = workspaceAreasOf(module)
  assert.equal(info.ok, true)
  assert.equal(info.kind, 'mixed')
  assert.equal(info.mixed, true)
  assert.equal(info.hasP4, true)
  assert.equal(info.multi, true)
  assert.deepEqual(info.areas.map((area) => `${area.name}:${area.vcs}`), ['main:git', 'art:p4'])

  const assignment = workspaceAssignmentOf(module)
  assert.equal(assignment.ok, true)
  assert.deepEqual(assignment.assignments.map((item) => `${item.sliceId}@${item.area.name}`), ['S01@main', 'S02@art'])
  assert.deepEqual(assignment.areas.map((area) => `${area.name}=${area.slices.map((s) => s.id).join('+')}`), ['main=S01', 'art=S02'])

  // A relative path needs its area named when several areas are registered; silence is ambiguity, not a guess.
  const ambiguous = workspaceAreaForPathOf({ module, path: 'src/logic.js' })
  assert.equal(ambiguous.ok, false)
  assert.match(ambiguous.problem, /没有指明属于哪个工作区/)
  const gitHit = workspaceAreaForPathOf({ module, path: 'src/logic.js', workspaceName: 'main' })
  assert.equal(gitHit.ok, true)
  assert.equal(gitHit.area.name, 'main')
  const p4Hit = workspaceAreaForPathOf({ module, path: `Assets/art.txt`, workspaceName: 'art' })
  assert.equal(p4Hit.ok, true)
  assert.equal(p4Hit.area.name, 'art')
  // Absolute paths resolve by real containment of the registered roots.
  const absoluteP4 = workspaceAreaForPathOf({ module, path: join(world.p4Root, P4_FILE) })
  assert.equal(absoluteP4.ok, true)
  assert.equal(absoluteP4.area.name, 'art')
  assert.equal(absoluteP4.relPath, P4_FILE)
  const outside = workspaceAreaForPathOf({ module, path: join(world.root, 'elsewhere', 'x.txt') })
  assert.equal(outside.ok, false)
  assert.match(outside.problem, /不在任何登记工作区的真实根里/)
  const escape = workspaceAreaForPathOf({ module, path: '../outside.txt', workspaceName: 'main' })
  assert.equal(escape.ok, false)
  // A group containing one unattributable path is not a pass.
  const grouped = workspacePathsByAreaOf({
    module, workspaceName: 'main',
    files: ['src/logic.js', { path: P4_FILE, workspace: 'art' }, join(world.root, 'elsewhere', 'x.txt')]
  })
  assert.equal(grouped.ok, false)
  assert.deepEqual(grouped.groups.map((group) => `${group.area.name}:${group.paths.join(',')}`), ['main:src/logic.js', `art:${P4_FILE}`])
  assert.equal(grouped.unattributed.length, 1)

  // Unsupported version control and an orphan Slice are refused, not folded into a Git area.
  const broken = mixedModuleOf({
    repo: world.repo, p4Root: world.p4Root,
    docOverrides: {
      workspaces: { ...mixedModuleOf({ repo: world.repo, p4Root: world.p4Root }).workspaces, odd: { name: 'odd', vcs: 'svn', root: join(world.root, 'odd') } },
      slices: [{ id: 'S09', title: '漂片', status: 'planned', workspace: 'ghost', scope: ['x/'] }]
    }
  })
  const brokenInfo = workspaceAreasOf(broken)
  assert.equal(brokenInfo.ok, false)
  assert.equal(brokenInfo.kind, 'other')
  assert.ok(brokenInfo.problems.some((problem) => problem.includes('svn')))
  const brokenAssignment = workspaceAssignmentOf(broken)
  assert.equal(brokenAssignment.ok, false)
  assert.equal(brokenAssignment.orphans[0].sliceId, 'S09')
  assert.match(brokenAssignment.orphans[0].problem, /不在模块登记的工作区里/)

  // Static diagnostics never probe: a P4 area is unqualified until the trusted seams are declared.
  const noSeams = workspaceStaticEligibilityOf(module)
  assert.equal(noSeams.ok, false)
  const artNoSeams = noSeams.areas.find((area) => area.name === 'art')
  assert.equal(artNoSeams.state, 'unqualified')
  assert.equal(artNoSeams.eligible, false)
  assert.ok(artNoSeams.gaps.some((gap) => gap.includes('p4Trusted')))
  assert.ok(artNoSeams.gaps.some((gap) => gap.includes('绝对 p4 命令')))
  const withSeams = workspaceStaticEligibilityOf(module, { p4Trusted: true, p4Command: true })
  assert.equal(withSeams.ok, true)
  assert.deepEqual(withSeams.areas.map((area) => `${area.name}:${area.state}`), ['main:static-eligible', 'art:static-eligible'])
  const noCl = workspaceStaticEligibilityOf({ ...module, cls: {} }, { p4Trusted: true, p4Command: true })
  assert.equal(noCl.ok, false)
  assert.ok(noCl.areas[1].gaps.some((gap) => gap.includes('预登记')))
  // A bare legacy number is not an explicit pre-registration binding.
  const bareNumber = workspaceStaticEligibilityOf(
    { ...module, cls: { art: { number: CL } } }, { p4Trusted: true, p4Command: true }
  )
  assert.equal(bareNumber.ok, false)
  assert.ok(bareNumber.areas[1].gaps.some((gap) => gap.includes('显式预登记') && gap.includes('不算')))

  // Pure Git keeps the old shape: one area, kind git-only, no P4 flag.
  const gitOnly = workspaceAreasOf({ workspaces: { main: { name: 'main', vcs: 'git', root: world.repo } } })
  assert.equal(gitOnly.kind, 'git-only')
  assert.equal(gitOnly.hasP4, false)
  assert.equal(gitOnly.mixed, false)
})

test('read-only area qualification: Git and simulated P4 each pass, and a missing seam or bad CL fails closed', async (t) => {
  const world = await mixedWorld(t)
  const module = await withExplicitRegistration(world, mixedModuleOf({ repo: world.repo, p4Root: world.p4Root }))
  const context = { deliveryPilot: true, p4: world.p4.override, p4Trusted: world.trusted }

  const assessment = await assessWorkspaceAreasOf({ module, context })
  assert.equal(assessment.ok, true, assessment.problems.join('；'))
  assert.equal(assessment.kind, 'mixed')
  const git = assessment.areas.find((area) => area.name === 'main')
  const art = assessment.areas.find((area) => area.name === 'art')
  assert.equal(git.state, 'qualified')
  assert.deepEqual(git.checks.map((check) => `${check.id}=${check.ok}`), ['git-root=true', 'git-toplevel=true'])
  assert.equal(art.state, 'qualified')
  assert.ok(art.checks.every((check) => check.ok === true), JSON.stringify(art.checks))
  for (const id of ['identity', 'preRegisteredCl', 'opened']) {
    assert.ok(art.checks.some((check) => check.id === id), `strict P4 qualification must report ${id}`)
  }
  assert.equal(art.evidence.identity.user, USER)
  assert.equal(art.evidence.identity.client, CLIENT)
  assert.equal(art.evidence.identity.server, PORT)
  assert.equal(art.evidence.preRegisteredCl, CL)
  assert.match(art.digest, /^[0-9a-f]{64}$/)
  // Attribution and baseline records stay beside the qualification.
  assert.deepEqual(git.sliceIds, ['S01'])
  assert.deepEqual(art.sliceIds, ['S02'])
  assert.equal(art.baselines[0].sliceId, 'S02')
  assert.equal(art.baselines[0].scopeDigest.length, 64)

  // No trusted identity parser: the P4 area is unqualified and *no* p4 command is started at all.
  const beforeCalls = (await world.p4.read()).calls?.length ?? 0
  const noTrust = await assessWorkspaceAreasOf({ module, context: { deliveryPilot: true, p4: world.p4.override } })
  assert.equal(noTrust.ok, false)
  const artNoTrust = noTrust.areas.find((area) => area.name === 'art')
  assert.equal(artNoTrust.state, 'unqualified')
  assert.ok(artNoTrust.problems.some((problem) => problem.includes('受信')))
  assert.equal((await world.p4.read()).calls?.length ?? 0, beforeCalls, 'no p4 process may be started without the trusted parser')
  assert.ok(noTrust.problems.some((problem) => problem.includes('P4') && problem.includes('不按纯 Git 放行')))

  // No injected absolute command: refused before any p4 command too (never fall back to PATH).
  const noCommand = await assessWorkspaceAreasOf({ module, context: { deliveryPilot: true, p4Trusted: world.trusted } })
  assert.equal(noCommand.ok, false)
  assert.ok(noCommand.areas.find((area) => area.name === 'art').problems.some((problem) => problem.includes('绝对路径')))

  // A bare legacy `cls.art.number` left by an automatic path is not an explicit pre-registration: refused
  // before any P4 command and without treating the old number as the owner's approval.
  const bareModule = mixedModuleOf({
    repo: world.repo, p4Root: world.p4Root, docOverrides: { cls: { art: { number: CL } } }
  })
  const callsBeforeBare = (await world.p4.read()).calls?.length ?? 0
  const bare = await assessWorkspaceAreasOf({ module: bareModule, context })
  assert.equal(bare.ok, false)
  const bareArt = bare.areas.find((area) => area.name === 'art')
  assert.equal(bareArt.state, 'unqualified')
  assert.ok(bareArt.problems.some((problem) => problem.includes('显式预登记')), bareArt.problems.join('；'))
  assert.equal((await world.p4.read()).calls?.length ?? 0, callsBeforeBare, 'a bare number must not trigger a p4 command')

  // Another user's / submitted / default changelist is not our pre-registered pending CL.
  const submitted = await world.p4.read()
  submitted.changes[String(CL)].status = 'submitted'
  await world.p4.write(submitted)
  const badCl = await assessWorkspaceAreasOf({ module, context })
  assert.equal(badCl.ok, false)
  const badArt = badCl.areas.find((area) => area.name === 'art')
  assert.equal(badArt.state, 'unqualified')
  assert.ok(badArt.problems.some((problem) => problem.includes('pending')), badArt.problems.join('；'))

  // A Git area whose root is not the repository top level is not silently accepted either.
  const subDir = join(world.repo, 'src')
  const subModule = mixedModuleOf({
    repo: world.repo, p4Root: world.p4Root,
    docOverrides: { workspaces: {
      main: { name: 'main', vcs: 'git', root: subDir, build: [], tests: [] },
      art: { name: 'art', vcs: 'p4', root: world.p4Root, p4: { client: CLIENT, port: PORT, user: USER, charset: 'utf8', clientRoot: world.p4Root }, build: [], tests: [] }
    } }
  })
  const subResult = await qualifyWorkspaceAreaOf({ module: subModule, workspaceName: 'main', context })
  assert.equal(subResult.state, 'unqualified')
  assert.ok(subResult.problems.some((problem) => problem.includes('不是仓库顶层')))
})

test('a mixed project with an unqualified P4 area is refused as mixed, never allowed as pure Git', async (t) => {
  const world = await mixedWorld(t)
  const module = await withExplicitRegistration(world, mixedModuleOf({ repo: world.repo, p4Root: world.p4Root }))
  const qualified = { deliveryPilot: true, p4: world.p4.override, p4Trusted: world.trusted }

  const okGate = await mixedWorkspaceGateOf({ module, slice: module.slices[0], context: qualified })
  assert.equal(okGate.required, true)
  assert.equal(okGate.ok, true, okGate.problems.join('；'))

  // The Git Slice sits in the Git area, yet the project has a P4 area: without its qualification the
  // whole mixed project is refused as mixed and not treated as a Git-only project.
  const refused = await mixedWorkspaceGateOf({
    module, slice: module.slices[0], context: { deliveryPilot: true, p4: world.p4.override }
  })
  assert.equal(refused.required, true)
  assert.equal(refused.ok, false)
  assert.ok(refused.problems.some((problem) => problem.includes('P4') && problem.includes('不按纯 Git 放行')), refused.problems.join('；'))
  assert.ok(refused.problems.some((problem) => problem.includes('工作区 art')))

  // A persisted V2 Slice (deliveryV2.schema === 1) stays gated even in an instance without the isolated
  // switch: the default entry cannot fall back to a single-root Git/P4 path for it.
  const defaultEntry = await mixedWorkspaceGateOf({ module, slice: module.slices[0], context: { p4: world.p4.override } })
  assert.equal(defaultEntry.required, true)
  assert.equal(defaultEntry.ok, false)
  assert.ok(defaultEntry.problems.some((problem) => problem.includes('P4') && problem.includes('不按纯 Git 放行')))
  // An old-protocol Slice outside the isolated exercise keeps the old path unchanged (no probe, no gate).
  const legacySlice = { id: 'S03', title: '旧片', status: 'implementing', workspace: 'main', scope: ['src/'] }
  const legacy = await mixedWorkspaceGateOf({ module, slice: legacySlice, context: { p4: world.p4.override } })
  assert.equal(legacy.required, false)
  assert.equal(legacy.ok, true)

  // Pure Git (including several Git areas) never enters the gate: old path unchanged.
  const gitOnly = {
    workspaces: {
      main: { name: 'main', vcs: 'git', root: world.repo },
      side: { name: 'side', vcs: 'git', root: join(world.root, 'side') }
    },
    slices: [{ id: 'S01', workspace: 'main', status: 'planned' }]
  }
  const pureGit = await mixedWorkspaceGateOf({ module: gitOnly, slice: gitOnly.slices[0], context: { deliveryPilot: true } })
  assert.equal(pureGit.required, false)
  assert.equal(pureGit.ok, true)

  // The row reused by a trusted host / suspension re-check before resume: a missing Slice id cannot pass.
  const resumeOk = await resumeWorkspaceGateOf({ module, sliceId: 'S01', context: qualified })
  assert.equal(resumeOk.required, true)
  assert.equal(resumeOk.ok, true)
  const resumeRefused = await resumeWorkspaceGateOf({ module, sliceId: 'S01', context: { deliveryPilot: true, p4: world.p4.override } })
  assert.equal(resumeRefused.required, true)
  assert.equal(resumeRefused.ok, false)
  const resumeMissing = await resumeWorkspaceGateOf({ module, sliceId: 'S99', context: qualified })
  assert.equal(resumeMissing.required, true)
  assert.equal(resumeMissing.ok, false)
  assert.ok(resumeMissing.problems.some((problem) => problem.includes('S99')))
})

test('per-area evidence is bound to one candidate version; an area change or attribution change is detected', async (t) => {
  const world = await mixedWorld(t)
  const module = await withExplicitRegistration(world, mixedModuleOf({ repo: world.repo, p4Root: world.p4Root }))
  const context = { deliveryPilot: true, p4: world.p4.override, p4Trusted: world.trusted }
  const candidate = {
    candidateId: 'd'.repeat(64), snapshotId: 'c'.repeat(40), policyId: 'p'.repeat(32),
    verificationDigest: 'v'.repeat(64), environmentDigest: 'e'.repeat(64)
  }
  const check = { n: 1, files: [SOURCE], commit: 'c'.repeat(40), candidate }
  const slice = { ...module.slices[0], deliveryV2: { ...module.slices[0].deliveryV2, candidate } }

  const recorded = await workspaceEvidenceOf({ module, slice, context, at: '2026-12-21T06:10:00.000Z', check })
  assert.equal(recorded.ok, true, recorded.problems.join('；'))
  assert.equal(recorded.schema, 1)
  assert.equal(recorded.kind, 'mixed')
  assert.equal(recorded.hasP4, true)
  assert.equal(recorded.mixed, true)
  assert.equal(recorded.current.area, 'main')
  assert.deepEqual(recorded.current.files, [SOURCE])
  assert.deepEqual(recorded.current.scope, ['src/'])
  assert.equal(recorded.version.candidateId, candidate.candidateId)
  assert.equal(recorded.version.checkN, 1)
  assert.equal(recorded.areas.find((area) => area.current).name, 'main')
  assert.equal(recorded.areas.find((area) => area.name === 'art').current, false)

  // Re-proving the very same scene later gives the same digest: the report/acceptance path accepts it.
  const live = await workspaceEvidenceOf({ module, slice, context, at: '2026-12-21T07:00:00.000Z', check })
  assert.equal(live.digest, recorded.digest, 'the digest must not depend on the clock')
  assert.deepEqual(workspaceEvidenceProblemsOf({ recorded, live, sliceId: 'S01' }), [])

  // A missing record is a gap: a mixed Slice may not be reported or accepted as pure Git on the old path.
  const missing = workspaceEvidenceProblemsOf({ recorded: null, live, sliceId: 'S01' })
  assert.equal(missing.length, 1)
  assert.match(missing[0], /没有留下逐区证据/)
  assert.match(missing[0], /不能按纯 Git 放行/)

  // Another area's attribution (the P4 area Slice's scope) changed: the same-version digest no longer matches.
  const movedModule = mixedModuleOf({
    repo: world.repo, p4Root: world.p4Root,
    docOverrides: {
      slices: [{ ...module.slices[0] }, { ...module.slices[1], scope: ['Assets/', 'docs/'] }],
      cls: module.cls
    }
  })
  const movedLive = await workspaceEvidenceOf({ module: movedModule, slice, context, check })
  const movedProblems = workspaceEvidenceProblemsOf({ recorded, live: movedLive, sliceId: 'S01' })
  assert.ok(movedProblems.some((problem) => problem.includes('不是同一份') && problem.includes('art')), movedProblems.join('；'))

  // The P4 opened ownership changed (a file no longer belongs to CL 4242 / to this identity): the live
  // P4 area becomes unqualified, which is a gap even though the old record still looks green.
  const state = await world.p4.read()
  state.opened.push({
    depotFile: '//depot/Assets/other.txt', clientFile: `//${CLIENT}/Assets/other.txt`, action: 'edit',
    change: 'default', user: 'someone-else', client: CLIENT
  })
  await world.p4.write(state)
  const changedLive = await workspaceEvidenceOf({ module, slice, context, check })
  assert.equal(changedLive.ok, false)
  const changedProblems = workspaceEvidenceProblemsOf({ recorded, live: changedLive, sliceId: 'S01' })
  assert.ok(changedProblems.some((problem) => problem.includes('P4') || problem.includes('工作区 art')), changedProblems.join('；'))

  // The report appendix keeps the per-area scope, attribution and digest readable in the formal report.
  const section = workspaceEvidenceSectionOf(recorded, { slice })
  assert.ok(section.startsWith('## 附：多工作区逐区证据'))
  assert.ok(section.includes('### 工作区 main（git'))
  assert.ok(section.includes('### 工作区 art（p4'))
  assert.ok(section.includes('归属的 Slice：S02（planned）'))
  assert.ok(section.includes('本片范围：src/'))
  assert.ok(section.includes(`本次检查的真实差异文件：${SOURCE}`))
  assert.ok(section.includes(`P4 身份：${USER}@${CLIENT}`))
  assert.ok(section.includes(`预登记 CL：${CL}`))
  assert.ok(section.includes(recorded.digest.slice(0, 12)))
})

test('trusted pilot entry: mixed module refuses slice-start when P4 is unqualified, and admits it when qualified', async (t) => {
  const world = await mixedWorld(t)
  await initMixed(world)
  const planned = await readModule(world.moduleDir)
  assert.equal(planned.slices[0].status, 'planned')
  assert.equal(planned.workspaces.art.vcs, 'p4')

  // Counter-example 1: the module only carries a bare legacy `cls.art.number`; that old automatic number
  // is not the owner's explicit pre-registration. The Git Slice of the mixed module is refused before
  // any write and without sending a single p4 command.
  const good = sampleTool(world)
  const beforeCalls = (await world.p4.read()).calls?.length ?? 0
  const bareRefusal = await outcomeOf(() => good.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01',
    paths: ['src/'], userQuote: '开始做这一片'
  }, EXEC))
  assert.equal(bareRefusal.ok, false)
  assert.ok(bareRefusal.text.includes('显式预登记'), bareRefusal.text)
  assert.ok(bareRefusal.text.includes('不按纯 Git 放行'), bareRefusal.text)
  const afterBare = await readModule(world.moduleDir)
  assert.equal(afterBare.revision, planned.revision)
  assert.equal(afterBare.slices[0].status, 'planned')
  assert.equal(afterBare.slices[0].deliveryV2 ?? null, null)
  assert.equal(
    (await world.p4.read()).calls?.length ?? 0, beforeCalls,
    'no p4 command may be sent before an explicit pre-registration exists'
  )

  // The owner's explicit pre-registration entry verifies the pending CL read-only and stores the binding.
  await preRegisterExplicit(world)
  const afterRegistration = await readModule(world.moduleDir)
  assert.equal(afterRegistration.cls.art.preRegistered.number, CL)
  assert.equal(afterRegistration.cls.art.preRegistered.anchors.user, USER)
  assert.equal(afterRegistration.cls.art.preRegistered.mappingDigest.length, 64)

  // Counter-example 2: the trusted pilot is on but no trusted P4 parser is wired. The mixed module must
  // be refused before any write and without sending a p4 command.
  const callsAfterRegistration = (await world.p4.read()).calls?.length ?? 0
  const noTrust = sampleTool(world, { pilot: true, p4Trusted: null })
  const refused = await outcomeOf(() => noTrust.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01',
    paths: ['src/'], userQuote: '开始做这一片'
  }, EXEC))
  assert.equal(refused.ok, false)
  assert.ok(refused.text.includes('P4'), refused.text)
  assert.ok(refused.text.includes('不按纯 Git 放行'), refused.text)
  assert.equal((await readModule(world.moduleDir)).revision, afterRegistration.revision)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'planned')
  assert.equal(
    (await world.p4.read()).calls?.length ?? 0, callsAfterRegistration,
    'no p4 command may be sent without the trusted parser'
  )

  // Counter-example 3: a submitted (not pending) pre-registered CL is refused as well.
  const submitted = await world.p4.read()
  submitted.changes[String(CL)].status = 'submitted'
  await world.p4.write(submitted)
  const badClRefusal = await outcomeOf(() => good.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01',
    paths: ['src/'], userQuote: '开始做这一片'
  }, EXEC))
  assert.equal(badClRefusal.ok, false)
  assert.ok(badClRefusal.text.includes('pending'), badClRefusal.text)
  assert.equal((await readModule(world.moduleDir)).slices[0].status, 'planned')
  submitted.changes[String(CL)].status = 'pending'
  await world.p4.write(submitted)

  // Positive: with both areas qualified the same trusted pilot entry admits the Git Slice of the mixed
  // module, takes the Git baseline and freezes the per-area evidence beside the candidate.
  const started = await good.tool.execute({
    action: 'slice-start', moduleDir: world.moduleDir, sliceId: 'S01',
    paths: ['src/'], userQuote: '开始做这一片'
  }, EXEC)
  assert.equal(started.ok, true, started.text ?? started.reason)
  const afterStart = await readModule(world.moduleDir)
  assert.equal(afterStart.slices[0].status, 'implementing')
  assert.equal(afterStart.slices[0].deliveryV2.baseline.headState, 'commit')
  assert.ok(afterStart.slices[0].snapshots.base)
  assert.equal(afterStart.cls.art.number, CL)

  // Modify the Git area and hand in the delivery, then run the real check.
  await writeFileIn(world.repo, SOURCE, 'export const value = 2\n')
  await writeDelivery(resultPathOf(world), { filesTouched: [SOURCE] })
  const checked = await good.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world)
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  const afterCheck = await readModule(world.moduleDir)
  const slice = afterCheck.slices[0]
  assert.equal(slice.checks[slice.checks.length - 1].passed, true)
  assert.ok(slice.deliveryV2.candidate, 'a passed check freezes the candidate')
  const evidence = slice.deliveryV2.workspaces
  assert.ok(evidence, 'the merged module freezes the per-area evidence beside the candidate')
  assert.equal(evidence.schema, 1)
  assert.equal(evidence.kind, 'mixed')
  assert.equal(evidence.ok, true)
  assert.equal(evidence.current.area, 'main')
  assert.deepEqual(evidence.current.files, [SOURCE])
  assert.equal(evidence.version.candidateId, slice.deliveryV2.candidate.candidateId)
  assert.equal(evidence.version.snapshotId, slice.deliveryV2.candidate.snapshotId)
  assert.equal(evidence.version.checkN, 1)
  assert.deepEqual(evidence.areas.map((area) => `${area.name}:${area.state}`), ['main:qualified', 'art:qualified'])
  assert.ok(evidence.areas[1].evidence.identity !== null)
  assert.ok(evidence.digest.length === 64)
  const section = workspaceEvidenceSectionOf(evidence, { slice })
  assert.ok(section.includes('不按纯 Git 放行'))

  // Read-only guarantees: no CL was created or re-described, no revert command was sent, the module CL
  // record is still the pre-registered pending number.
  const p4Final = await world.p4.read()
  assert.equal(p4Final.calls.some((call) => call.includes('-i')), false, 'strict qualification must never create or edit a CL')
  assert.equal(p4Final.calls.some((call) => call.includes('revert')), false, 'strict qualification must never revert')
  assert.equal(String(p4Final.changes[String(CL)].status), 'pending')
  assert.equal(p4Final.cls ?? null, null, 'no CL field is invented by the workspace evidence')

  // The final re-verification is the same gate report and acceptance ask. On the untouched scene the
  // per-area evidence re-proves the same digest (ordinary gaps such as a missing strong review belong to
  // the review chain and are filtered here).
  const { deliveryFinalCheckOf } = await import('../lib/slice-module/slice-actions.js')
  const toolContext = {
    deliveryPilot: true,
    p4: world.p4.override,
    p4Trusted: world.trusted,
    config: FULL_CONFIG,
    pluginRoot: PLUGIN_ROOT,
    now: () => '2026-12-21T06:30:00.000Z'
  }
  const before = await readModule(world.moduleDir)
  const clean = await deliveryFinalCheckOf({
    moduleDir: world.moduleDir, module: before, slice: before.slices[0], sliceId: 'S01', context: toolContext, checkTree: true
  })
  assert.equal(clean.applies, true)
  assert.equal(clean.gaps.some((gap) => gap.includes('逐区') || gap.includes('P4')), false, clean.gaps.join('；'))
  assert.ok(clean.workspaces && clean.workspaces.digest === before.slices[0].deliveryV2.workspaces.digest)

  // Another area's attribution changes (a new Slice appears in the P4 area): the live evidence digest no
  // longer matches the frozen one, so the final check reports a gap instead of accepting the old view.
  const mutated = await updateModule(world.moduleDir, before.revision, (draft) => {
    draft.slices.push({ id: 'S02', title: 'P4 区后续片', status: 'planned', workspace: 'art', scope: ['Assets/new/'], dependsOn: [], focus: 'plugin-dev' })
    return null
  })
  const stale = await deliveryFinalCheckOf({
    moduleDir: world.moduleDir, module: mutated.module, slice: mutated.module.slices[0], sliceId: 'S01', context: toolContext, checkTree: true
  })
  assert.ok(stale.gaps.some((gap) => gap.includes('逐区证据') && gap.includes('不是同一份')), stale.gaps.join('；'))

  // A P4 area whose opened ownership changes is no longer qualified: the old green record may not be reused.
  await updateModule(world.moduleDir, mutated.module.revision, (draft) => {
    draft.slices = draft.slices.filter((item) => item.id !== 'S02')
    return null
  })
  const opened = await world.p4.read()
  opened.opened.push({
    depotFile: '//depot/Assets/late.txt', clientFile: `//${CLIENT}/Assets/late.txt`, action: 'edit',
    change: 'default', user: USER, client: CLIENT
  })
  await world.p4.write(opened)
  const afterOpened = await readModule(world.moduleDir)
  const staleOpened = await deliveryFinalCheckOf({
    moduleDir: world.moduleDir, module: afterOpened, slice: afterOpened.slices[0], sliceId: 'S01', context: toolContext, checkTree: true
  })
  assert.ok(
    staleOpened.gaps.some((gap) => gap.includes('逐区') || gap.includes('P4') || gap.includes('工作区 art')),
    staleOpened.gaps.join('；')
  )
})
