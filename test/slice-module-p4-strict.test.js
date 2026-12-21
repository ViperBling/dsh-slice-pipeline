/**
 * Strict P4 qualification skeleton: absolute trusted client, real identity/workspace/charset,
 * client View mapping, explicitly pre-registered pending CL and per-item ownership, plus the
 * per-item revert binding. Runs only against the offline fake P4 command; no real P4 is called.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { mkdtemp, mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { parseZtag, p4Settings } from '../lib/slice-module/p4.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import { readModule, updateModule } from '../lib/slice-module/store.js'
import { fakeAgentTeams, fakeTools, writeFileIn } from './helpers/slice-module.js'
import {
  compareP4Attribution, p4RevertApply, p4RevertPlan, preRegisteredClOf, qualifyP4Workspace,
  readP4Attribution, readP4Identity, resolveOpened, settingsProblem, verifyP4PendingCl
} from '../lib/slice-module/delivery-p4.js'

const FAKE = fileURLToPath(new URL('./helpers/fake-p4.js', import.meta.url))
const PORT = 'ssl:v21sim:1666'
const USER = 'v21sim-user'
const CLIENT = 'v21sim-client'
const CHARSET = 'utf8'
const CL = 4242
const CHANGE = `//depot/Assets/A.cs`
const CHANGED = [{ status: 'M', path: 'Assets/A.cs' }]

function trustedOf(extra = {}) {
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
    noHave: ({ stderr }) => /no #have/.test(String(stderr)),
    ...extra
  }
}

function openedOf(rel, { action = 'edit', change = String(CL), user = USER, client = CLIENT } = {}) {
  return {
    depotFile: `//depot/${rel}`, clientFile: `//${CLIENT}/${rel}`, action, change,
    ...(user === null ? {} : { user }), ...(client === null ? {} : { client })
  }
}

async function fixture(t, {
  opened = [openedOf('Assets/A.cs')],
  changes = { [String(CL)]: { status: 'pending', client: CLIENT, user: USER, files: [CHANGE], description: [] } },
  clientView, clientSpec, rootMode = 'dir', stateExtra = {}, p4Overrides = {}
} = {}) {
  const base = await mkdtemp(join(tmpdir(), 'p4-strict-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const repoRoot = join(base, 'repo-p4')
  await mkdir(join(base, 'other-root'), { recursive: true })
  let root = repoRoot
  if (rootMode === 'subdir') {
    await mkdir(join(repoRoot, 'sub', 'Assets'), { recursive: true })
    await writeFile(join(repoRoot, 'sub', 'Assets', 'A.cs'), 'base\n')
    root = join(repoRoot, 'sub')
  } else if (rootMode === 'link') {
    await mkdir(join(base, 'outside', 'Assets'), { recursive: true })
    await writeFile(join(base, 'outside', 'Assets', 'A.cs'), 'base\n')
    await symlink(join(base, 'outside'), repoRoot, 'junction')
  } else {
    await mkdir(join(repoRoot, 'Assets'), { recursive: true })
    await writeFile(join(repoRoot, 'Assets', 'A.cs'), 'base\n')
    await writeFile(join(repoRoot, 'Assets', 'B.cs'), 'base b\n')
  }
  const state = {
    info: { clientName: CLIENT, clientRoot: repoRoot, unicode: 'enabled', clientCase: '0' },
    identity: {
      client: CLIENT, user: USER, port: PORT, charset: CHARSET, clientRoot: repoRoot,
      unicode: 'enabled', clientCase: '0', strict: true, requireAll: true
    },
    opened,
    changes,
    ...(clientView === undefined ? {} : { clientView }),
    ...(clientSpec === undefined ? {} : { clientSpec }),
    ...stateExtra
  }
  const statePath = join(base, 'state.json')
  const write = async (value) => writeFile(statePath, `${JSON.stringify(value, null, 2)}\n`)
  await write(state)
  const override = { bin: process.execPath, prefixArgs: [FAKE], env: { FAKE_P4_STATE: statePath }, ...p4Overrides }
  const workspace = {
    name: 'main', vcs: 'p4', root,
    p4: { client: CLIENT, port: PORT, user: USER, charset: CHARSET, clientRoot: repoRoot }
  }
  const module = {
    name: 'p4mod', revision: 7, workspaces: { main: workspace },
    cls: { main: { number: CL, files: { 'Assets/A.cs': ['S01'] } } }
  }
  const settings = p4Settings(workspace, override)
  const read = async () => JSON.parse(await readFile(statePath, 'utf8'))
  return { base, repoRoot, root, statePath, workspace, module, settings, override, trusted: trustedOf(), read, write }
}

test('strict P4 qualification: fixed V21-REMIX-1 fixture passes read-only and binds registration', async (t) => {
  const w = await fixture(t)
  const verified = await verifyP4PendingCl({
    module: w.module, workspaceName: 'main', number: CL, settings: w.settings,
    trusted: w.trusted, at: '2026-12-21T15:00:00.000Z'
  })
  assert.equal(verified.ok, true, verified.problems?.join('；'))
  assert.equal(verified.registration.number, CL)
  assert.equal(verified.registration.identity.mappingDigest.length, 64)
  assert.deepEqual(verified.registration.anchors, { client: CLIENT, port: PORT, user: USER, charset: CHARSET })
  w.module.cls.main.preRegistered = verified.registration
  assert.deepEqual(
    { number: preRegisteredClOf(w.module, 'main').number, source: preRegisteredClOf(w.module, 'main').source },
    { number: CL, source: 'preRegistered' }
  )

  const result = await qualifyP4Workspace({ module: w.module, workspaceName: 'main', settings: w.settings, trusted: w.trusted })
  assert.equal(result.ok, true, result.problems.join('；'))
  assert.deepEqual(result.checks.map((item) => [item.id, item.ok]), [
    ['binary', true], ['identity', true], ['mapping', true], ['preRegisteredCl', true], ['opened', true]
  ])
  assert.equal(result.identity.user, USER)
  assert.equal(result.identity.client, CLIENT)
  assert.equal(result.identity.charset, CHARSET)
  assert.equal(result.identity.server, PORT)
  assert.equal(result.identity.caseRule, 'sensitive')
  assert.deepEqual(result.identity.mapping.rules, [{ depot: '//depot', client: '', kind: 'recursive' }])
  assert.equal(result.mappingDigest, result.identity.mappingDigest)
  assert.equal(result.registration.number, CL)
  assert.deepEqual(result.snapshot.opened, [{
    rel: 'Assets/A.cs', depotFile: CHANGE, clientFile: `//${CLIENT}/Assets/A.cs`, action: 'edit', change: String(CL),
    owner: { user: USER, client: CLIENT }
  }])

  // No command in the whole qualification run can write, create, move or submit anything.
  const end = await w.read()
  assert.equal(end.calls.some((call) => call.includes('-i') || call.includes('revert') || call.includes('submit')), false)
  const commands = end.calls.map((call) => {
    const rest = []
    for (let i = 0; i < call.length; i += 1) {
      if (['-c', '-p', '-u', '-C'].includes(call[i])) { i += 1; continue }
      rest.push(call[i])
    }
    return rest[0] === '-ztag' ? rest[1] : rest[0]
  })
  assert.equal(commands.every((name) => ['info', 'opened', 'change', 'client'].includes(name)), true, JSON.stringify(commands))
})

test('pre-registered pending CL: missing, default, other-user, non-pending and mismatched Files are refused', async (t) => {
  const w = await fixture(t)
  const raw = await readFile(w.statePath, 'utf8')
  for (const [name, number, workspaceName, module] of [
    ['missing workspace', CL, 'nope', w.module],
    ['missing module', CL, 'main', null],
    ['zero', 0, 'main', w.module],
    ['default word', 'default', 'main', w.module],
    ['string number', String(CL), 'main', w.module],
    ['null', null, 'main', w.module]
  ]) {
    const result = await verifyP4PendingCl({ module, workspaceName, number, settings: w.settings, trusted: w.trusted })
    assert.equal(result.ok, false, name)
    assert.equal(result.registration, null, name)
  }
  assert.equal(await readFile(w.statePath, 'utf8'), raw, 'no P4 command may run for a missing/invalid pre-registration')

  const other = await fixture(t, {
    changes: { [String(CL)]: { status: 'pending', client: CLIENT, user: 'other-user', files: [CHANGE] } }
  })
  const otherResult = await verifyP4PendingCl({ module: other.module, workspaceName: 'main', number: CL, settings: other.settings, trusted: other.trusted })
  assert.equal(otherResult.ok, false)
  assert.ok(otherResult.problems.some((line) => line.includes('User') && line.includes('other-user')), otherResult.problems.join('；'))

  const submitted = await fixture(t, {
    changes: { [String(CL)]: { status: 'submitted', client: CLIENT, user: USER, files: [CHANGE] } }
  })
  const submittedResult = await verifyP4PendingCl({ module: submitted.module, workspaceName: 'main', number: CL, settings: submitted.settings, trusted: submitted.trusted })
  assert.equal(submittedResult.ok, false)
  assert.ok(submittedResult.problems.some((line) => line.includes('不是 pending')), submittedResult.problems.join('；'))

  const mismatched = await fixture(t, {
    changes: { [String(CL)]: { status: 'pending', client: CLIENT, user: USER, files: [CHANGE, '//depot/Assets/B.cs'] } }
  })
  const mismatchResult = await verifyP4PendingCl({ module: mismatched.module, workspaceName: 'main', number: CL, settings: mismatched.settings, trusted: mismatched.trusted })
  assert.equal(mismatchResult.ok, false)
  assert.ok(mismatchResult.problems.some((line) => line.includes('//depot/Assets/B.cs') && line.includes('opened')), mismatchResult.problems.join('；'))
})

test('registration binding is tied to identity and View mapping; foreign opened owners are refused', async (t) => {
  const w = await fixture(t, { clientView: ['//depot/Assets/... //v21sim-client/Assets/...'] })
  const verified = await verifyP4PendingCl({ module: w.module, workspaceName: 'main', number: CL, settings: w.settings, trusted: w.trusted })
  assert.equal(verified.ok, true, verified.problems?.join('；'))
  w.module.cls.main.preRegistered = verified.registration
  assert.equal((await qualifyP4Workspace({ module: w.module, workspaceName: 'main', settings: w.settings, trusted: w.trusted })).ok, true)

  // A disjoint extra View rule is a real mapping change: the old registration no longer binds.
  const current = await w.read()
  await w.write({
    ...current,
    clientView: ['//depot/Assets/... //v21sim-client/Assets/...', '//other/... //v21sim-client/other/...']
  })
  const drifted = await qualifyP4Workspace({ module: w.module, workspaceName: 'main', settings: w.settings, trusted: w.trusted })
  assert.equal(drifted.ok, false)
  assert.equal(drifted.checks.find((item) => item.id === 'preRegisteredCl').ok, false)
  assert.ok(drifted.problems.some((line) => line.includes('mappingDigest')), drifted.problems.join('；'))

  const foreign = await fixture(t, { opened: [openedOf('Assets/A.cs', { user: 'mallory' })] })
  const foreignResult = await verifyP4PendingCl({ module: foreign.module, workspaceName: 'main', number: CL, settings: foreign.settings, trusted: foreign.trusted })
  assert.equal(foreignResult.ok, false)
  assert.ok(foreignResult.problems.some((line) => line.includes('mallory')), foreignResult.problems.join('；'))
})

test('strict settings: PATH/relative/missing binary and untrusted or real-P4 seams stop before any command', async (t) => {
  const w = await fixture(t)
  const raw = await readFile(w.statePath, 'utf8')
  const cases = [
    ['PATH fallback', { ...w.settings, bin: 'p4' }, w.trusted],
    ['relative binary', { ...w.settings, bin: 'tools/p4.exe' }, w.trusted],
    ['missing binary file', { ...w.settings, bin: join(w.base, 'no-such-p4.exe') }, w.trusted],
    ['no trusted identity parser', w.settings, trustedOf({ identity: undefined })],
    ['real P4 declared enabled', w.settings, trustedOf({ realP4Enabled: true })],
    ['trusted binary pin mismatch', w.settings, trustedOf({ binary: join(w.base, 'trusted-p4.exe') })],
    ['shifted global anchor value', { ...w.settings, globalArgs: ['-c', 'someone-else', '-C', CHARSET, '-p', PORT, '-u', USER] }, w.trusted],
    ['identity env override', { ...w.settings, env: { ...w.settings.env, P4CLIENT: 'someone-else' } }, w.trusted]
  ]
  for (const [name, settings, trusted] of cases) {
    if (['PATH fallback', 'relative binary', 'identity env override'].includes(name)) {
      assert.notEqual(settingsProblem(settings), null, name)
    }
    const result = await readP4Identity({ workspace: w.workspace, settings, trusted })
    assert.equal(result.ok, false, name)
  }
  assert.equal(await readFile(w.statePath, 'utf8'), raw, 'all rejected preconditions must stop before the first P4 command')
})

test('identity checks: server, charset, case rule and effective client/user identity must match', async (t) => {
  const baseIdentity = { client: CLIENT, user: USER, port: PORT, charset: CHARSET, clientRoot: null, unicode: 'enabled', clientCase: '0', strict: false, requireAll: false }
  const wrongCharset = await fixture(t, {
    stateExtra: { identity: { ...baseIdentity, charset: 'latin1' }, info: { clientName: CLIENT, unicode: 'enabled', clientCase: '0' } }
  })
  const charsetResult = await readP4Identity({ workspace: wrongCharset.workspace, settings: wrongCharset.settings, trusted: wrongCharset.trusted })
  assert.equal(charsetResult.ok, false)
  assert.ok(charsetResult.problems.some((line) => line.includes('字符集')), charsetResult.problems.join('；'))

  const wrongServer = await fixture(t, {
    stateExtra: { identity: { ...baseIdentity, port: 'ssl:evil:1666' } }
  })
  const serverResult = await readP4Identity({ workspace: wrongServer.workspace, settings: wrongServer.settings, trusted: wrongServer.trusted })
  assert.equal(serverResult.ok, false)
  assert.ok(serverResult.problems.some((line) => line.includes('服务端')), serverResult.problems.join('；'))

  const badCase = await fixture(t, {
    stateExtra: { identity: { ...baseIdentity, clientCase: 'weird' }, info: { clientName: CLIENT, unicode: 'enabled', clientCase: 'weird' } }
  })
  const caseResult = await readP4Identity({ workspace: badCase.workspace, settings: badCase.settings, trusted: badCase.trusted })
  assert.equal(caseResult.ok, false)
  assert.ok(caseResult.problems.some((line) => line.includes('大小写规则')), caseResult.problems.join('；'))

  const wrongEffective = await fixture(t, {
    stateExtra: { responses: { 'change -o': { stdout: `Client: ${CLIENT}\n\nUser: other-user\n\nStatus: new\n\nFiles:\n`, stderr: '', exitCode: 0 } } }
  })
  const effectiveResult = await readP4Identity({ workspace: wrongEffective.workspace, settings: wrongEffective.settings, trusted: wrongEffective.trusted })
  assert.equal(effectiveResult.ok, false)
  assert.ok(effectiveResult.problems.some((line) => line.includes('有效身份')), effectiveResult.problems.join('；'))
})

test('mapping checks: duplicate, root-outside, exclusion, wildcard, empty and mismatched client forms are refused', async (t) => {
  const cases = [
    ['duplicate/overlap', { clientView: ['//depot/... //v21sim-client/...', '//depot/Assets/... //v21sim-client/Assets/...'] }, /重复或重叠/],
    ['root-outside rule', { rootMode: 'subdir', clientView: ['//depot/... //v21sim-client/...'] }, /根外映射/],
    ['exclusion rule', { clientView: ['-//depot/Secret/... //v21sim-client/Secret/...', '//depot/... //v21sim-client/...'] }, /排除/],
    ['wildcard rule', { clientView: ['//depot/*.cs //v21sim-client/*.cs'] }, /通配/],
    ['empty view', { clientView: [] }, /View 是空的/],
    ['client form root differs', { clientSpec: { client: CLIENT, root: null, view: ['//depot/... //v21sim-client/...'] } }, /Root/],
    ['client -o fails', { stateExtra: { clientError: 'Client not found' } }, /client -o/]
  ]
  for (const [name, options, pattern] of cases) {
    const w = await fixture(t, options)
    if (name === 'client form root differs') {
      // Root is filled from the temp directory created by the fixture, which differs from p4 info.
      await w.write({ ...(await w.read()), clientSpec: { client: CLIENT, root: join(w.base, 'other-root'), view: ['//depot/... //v21sim-client/...'] } })
    }
    const result = await readP4Identity({ workspace: w.workspace, settings: w.settings, trusted: w.trusted })
    assert.equal(result.ok, false, name)
    assert.ok(result.problems.some((line) => pattern.test(line)), `${name}: ${result.problems.join('；')}`)
    assert.equal(result.identity, null, name)
  }
})

test('attribution refuses wrong mapping, foreign actual owner and non-pending/default changelists', async (t) => {
  const wrongMapping = await fixture(t, {
    opened: [{ ...openedOf('Assets/A.cs'), depotFile: '//elsewhere/Assets/A.cs' }],
    changes: { [String(CL)]: { status: 'pending', client: CLIENT, user: USER, files: ['//elsewhere/Assets/A.cs'] } },
    clientView: ['//depot/... //v21sim-client/...']
  })
  const mappingResult = await readP4Attribution({
    workspace: wrongMapping.workspace, settings: wrongMapping.settings, changes: CHANGED, moduleCl: CL, trusted: wrongMapping.trusted
  })
  assert.equal(mappingResult.ok, false)
  assert.ok(mappingResult.problems.some((line) => line.includes('View')), mappingResult.problems.join('；'))

  const foreign = await fixture(t, { opened: [openedOf('Assets/A.cs', { user: 'mallory' })] })
  const foreignResult = await readP4Attribution({
    workspace: foreign.workspace, settings: foreign.settings, changes: CHANGED, moduleCl: CL, trusted: foreign.trusted
  })
  assert.equal(foreignResult.ok, false)
  assert.ok(foreignResult.problems.some((line) => line.includes('mallory')), foreignResult.problems.join('；'))

  const defaultCl = await fixture(t, { opened: [openedOf('Assets/A.cs', { change: 'default' })] })
  const defaultResult = await readP4Attribution({
    workspace: defaultCl.workspace, settings: defaultCl.settings, changes: CHANGED, moduleCl: CL, trusted: defaultCl.trusted
  })
  assert.equal(defaultResult.ok, false)
  assert.ok(defaultResult.problems.some((line) => line.includes('pending CL')), defaultResult.problems.join('；'))

  const ownerless = await fixture(t, { opened: [openedOf('Assets/A.cs', { user: null, client: null })] })
  const openedResult = await resolveOpened({ workspace: ownerless.workspace, settings: ownerless.settings, trusted: ownerless.trusted })
  assert.equal(openedResult.ok, false)
  assert.ok(openedResult.problems.some((line) => line.includes('实际拥有者')), openedResult.problems.join('；'))
})

test('mapping drift breaks recorded attribution; revert plan/apply keep commandSent per item', async (t) => {
  const both = [openedOf('Assets/A.cs'), openedOf('Assets/B.cs')]
  const w = await fixture(t, {
    opened: both,
    changes: { [String(CL)]: { status: 'pending', client: CLIENT, user: USER, files: [CHANGE, '//depot/Assets/B.cs'] } },
    clientView: ['//depot/Assets/... //v21sim-client/Assets/...'],
    stateExtra: { have: { 'Assets/A.cs': { text: 'base\n' }, 'Assets/B.cs': { text: 'base b\n' } } }
  })
  const changes = [{ status: 'M', path: 'Assets/A.cs' }, { status: 'M', path: 'Assets/B.cs' }]
  const attribution = await readP4Attribution({ workspace: w.workspace, settings: w.settings, changes, moduleCl: CL, trusted: w.trusted })
  assert.equal(attribution.ok, true, attribution.problems?.join('；'))
  assert.equal(attribution.items.length, 2)
  assert.ok(attribution.identity.mappingDigest)

  // Same CL and opened rows, but the View gained a disjoint rule: the recorded mapping no longer holds.
  const current = await w.read()
  await w.write({
    ...current,
    clientView: ['//depot/Assets/... //v21sim-client/Assets/...', '//other/... //v21sim-client/other/...']
  })
  const ownershipOf = async (rel) => (rel === 'Assets/A.cs'
    ? { number: CL, owned: true, remaining: 0 }
    : { number: CL, owned: true, remaining: 1 })
  const baselineOf = async () => ({ known: true, opened: false })
  const drifted = await p4RevertPlan({
    workspace: w.workspace, settings: w.settings, items: changes.map((item) => ({ rel: item.path, status: item.status })), ownershipOf, baselineOf,
    recorded: attribution, trusted: w.trusted
  })
  assert.equal(drifted.ok, false)
  assert.ok(drifted.problems.some((line) => line.includes('mappingDigest')), drifted.problems.join('；'))

  await w.write({ ...current })
  const plan = await p4RevertPlan({
    workspace: w.workspace, settings: w.settings, items: changes.map((item) => ({ rel: item.path, status: item.status })), ownershipOf, baselineOf,
    recorded: attribution, trusted: w.trusted
  })
  assert.equal(plan.ok, true, plan.problems?.join('；'))
  assert.deepEqual(plan.plans.map((item) => [item.rel, item.decision]), [['Assets/A.cs', 'unopen'], ['Assets/B.cs', 'keep']])

  const applied = await p4RevertApply({
    workspace: w.workspace, settings: w.settings, plans: plan.plans, ownershipOf,
    readLocal: async (rel) => ({ exists: true, bytes: Buffer.from(rel === 'Assets/A.cs' ? 'base\n' : 'base b\n'), error: null }),
    beforeItem: async () => ({ ok: true, reason: null }), trusted: w.trusted
  })
  assert.equal(applied.ok, true)
  assert.deepEqual(applied.items.map((item) => [item.rel, item.outcome, item.commandSent]), [
    ['Assets/A.cs', 'full', true],
    ['Assets/B.cs', 'kept-open', false]
  ])
  const end = await w.read()
  assert.deepEqual(end.opened.map((item) => item.depotFile), ['//depot/Assets/B.cs'])
  assert.equal(end.calls.filter((call) => call.includes('revert')).length, 1)
})

test('revert timeout stops remaining items, records unknown/local-only with commandSent and leaves no replay', async (t) => {
  const w = await fixture(t, {
    stateExtra: {
      have: { 'Assets/A.cs': { text: 'base\n' }, 'Assets/B.cs': { text: 'base b\n' } },
      reverts: { 'Assets/A.cs': { outcome: 'timeout', hangMs: 15000 }, 'Assets/B.cs': { outcome: 'reverted' } }
    },
    opened: [openedOf('Assets/A.cs'), openedOf('Assets/B.cs')],
    changes: { [String(CL)]: { status: 'pending', client: CLIENT, user: USER, files: [CHANGE, '//depot/Assets/B.cs'] } }
  })
  const changes = [{ status: 'M', path: 'Assets/A.cs' }, { status: 'M', path: 'Assets/B.cs' }]
  const attribution = await readP4Attribution({ workspace: w.workspace, settings: w.settings, changes, moduleCl: CL, trusted: w.trusted })
  assert.equal(attribution.ok, true, attribution.problems?.join('；'))
  const ownershipOf = async () => ({ number: CL, owned: true, remaining: 0 })
  const baselineOf = async () => ({ known: true, opened: false })
  const plan = await p4RevertPlan({
    workspace: w.workspace, settings: w.settings, items: changes.map((item) => ({ rel: item.path, status: item.status })), ownershipOf, baselineOf,
    recorded: attribution, trusted: w.trusted
  })
  assert.equal(plan.ok, true, plan.problems?.join('；'))
  const trusted = trustedOf({ timeoutMs: 5000 })
  const applied = await p4RevertApply({
    workspace: w.workspace, settings: w.settings, plans: plan.plans, ownershipOf,
    readLocal: async (rel) => ({ exists: true, bytes: Buffer.from(rel === 'Assets/A.cs' ? 'base\n' : 'base b\n'), error: null }),
    beforeItem: async () => ({ ok: true, reason: null }), trusted
  })
  assert.equal(applied.ok, false)
  assert.equal(applied.stopped, true)
  assert.deepEqual(applied.items.map((item) => [item.rel, item.outcome, item.commandSent]), [
    ['Assets/A.cs', 'local-only', true],
    ['Assets/B.cs', 'local-only', false]
  ])
  const end = await w.read()
  assert.equal(end.calls.filter((call) => call.includes('revert')).length, 1)
  assert.equal(end.opened.length, 2, 'A is still open (unknown/failed), B was never touched')
})

// --- explicit pre-registration through the existing trusted entry and trial authorization ---

async function registrationWorld(t, { clientView, stateOverrides = {} } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'p4-reg-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const p4Root = join(base, 'repo-p4')
  await mkdir(join(p4Root, 'Assets'), { recursive: true })
  await writeFileIn(p4Root, 'Assets/art.txt', 'art 1\n')
  const statePath = join(base, 'state.json')
  const state = {
    info: { clientName: CLIENT, clientRoot: p4Root, unicode: 'enabled', clientCase: '0' },
    identity: {
      client: CLIENT, user: USER, port: PORT, charset: CHARSET, clientRoot: p4Root,
      unicode: 'enabled', clientCase: '0', strict: true, requireAll: true
    },
    opened: [{
      depotFile: '//depot/Assets/art.txt', clientFile: `//${CLIENT}/Assets/art.txt`,
      action: 'edit', change: String(CL), user: USER, client: CLIENT
    }],
    changes: {
      [String(CL)]: {
        status: 'pending', client: CLIENT, user: USER,
        files: ['//depot/Assets/art.txt'], description: []
      }
    },
    ...(clientView === undefined ? {} : { clientView }),
    ...stateOverrides
  }
  await writeFile(statePath, `${JSON.stringify(state, null, 2)}\n`)
  const override = { bin: process.execPath, prefixArgs: [FAKE], env: { FAKE_P4_STATE: statePath } }
  const trusted = trustedOf()
  const moduleDir = join(p4Root, 'AIOut', 'p4mod')
  const read = async () => JSON.parse(await readFile(statePath, 'utf8'))
  const write = async (value) => writeFile(statePath, `${JSON.stringify(value, null, 2)}\n`)
  const asks = []
  const makeTool = ({ deliveryWorkspaces, consent = true, callerRoot = 'self', answer = 'approve' } = {}) => toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: '/p',
    getConfig: () => ({ roles: {}, externalAgents: {} }),
    getTeams: () => fakeAgentTeams().teams,
    getTools: () => fakeTools(),
    getSchedule: () => undefined,
    now: () => '2026-12-21T15:30:00.000Z',
    deliveryPilot: true,
    deliveryGuidance: { guidance: () => ({}), facts: () => ({}) },
    ...(consent
      ? {
        deliveryConsent: {
          ask: async ({ questions }) => {
            asks.push(questions[0])
            return {
              answers: [{
                id: questions[0].id,
                selected: [answer === 'reject' ? questions[0].intent.reject : questions[0].intent.approve]
              }]
            }
          }
        }
      }
      : {}),
    getSubagents: () => ({ rootOf: async (agent) => ({ id: callerRoot === 'self' ? agent.id : 'other-root' }) }),
    p4: override,
    p4Trusted: trusted,
    ...(deliveryWorkspaces === undefined ? {} : { deliveryWorkspaces })
  }).definition)
  const initParams = (extra = {}) => ({
    action: 'init', moduleDir, title: 'P4 预登记', goal: '受信入口预登记与试用',
    workspaces: [{
      name: 'art', vcs: 'p4', root: p4Root,
      p4: { client: CLIENT, port: PORT, user: USER }, build: [], tests: []
    }],
    ...extra
  })
  const exec = { agent: { id: 'root-1' }, callId: 'call-p4-reg' }
  const decideParams = (extra = {}) => ({
    action: 'decide', moduleDir, text: '启用团队交付协议试用', reason: '受信离线样例',
    userQuote: '同意启用', deliveryMode: 'team-v2', ...extra
  })
  return { base, p4Root, statePath, moduleDir, override, trusted, read, write, asks, makeTool, initParams, decideParams, exec }
}

async function outcomeOf(factory) {
  try {
    return { ok: true, value: await factory() }
  } catch (error) {
    return { ok: false, message: String(error?.message ?? error) }
  }
}

test('trusted pre-registration entry: init lands the binding in revision 1; trial re-verifies it and refuses drift', async (t) => {
  const w = await registrationWorld(t, { clientView: ['//depot/Assets/... //v21sim-client/Assets/...'] })
  const trustedPort = { p4: w.override, p4Trusted: w.trusted, pendingChanges: { art: CL } }
  const tool = w.makeTool({ deliveryWorkspaces: trustedPort })
  const created = await tool.execute(w.initParams(), w.exec)
  assert.equal(created.ok, true, created.text ?? created.reason)
  assert.deepEqual(created.p4Registrations, { art: CL })
  const doc = await readModule(w.moduleDir)
  assert.equal(doc.revision, 1)
  assert.equal(doc.cls.art.number, CL)
  assert.equal(doc.cls.art.preRegistered.number, CL)
  assert.deepEqual(doc.cls.art.preRegistered.anchors, { client: CLIENT, port: PORT, user: USER, charset: CHARSET })
  assert.equal(doc.cls.art.preRegistered.identity.mappingDigest.length, 64)
  assert.deepEqual(doc.cls.art.preRegistered.identity.mapping.rules, [
    { depot: '//depot/Assets', client: 'Assets', kind: 'recursive' }
  ])
  assert.equal((await w.read()).calls.some((argv) => argv.includes('-i') || argv.includes('revert')), false)

  // Mapping drift after registration: the trial authorization must re-prove the saved binding before
  // asking the person anything and must not write a decision.
  const current = await w.read()
  await w.write({
    ...current,
    clientView: ['//depot/Assets/... //v21sim-client/Assets/...', '//other/... //v21sim-client/other/...']
  })
  const drifted = await outcomeOf(() => tool.execute(w.decideParams(), { ...w.exec, callId: 'call-drift' }))
  assert.equal(drifted.ok, false)
  assert.ok(drifted.message.includes('mappingDigest') || drifted.message.includes('P4 资格复核不过'), drifted.message)
  assert.equal(w.asks.length, 0)
  assert.equal((await readModule(w.moduleDir)).revision, 1)
  assert.equal((await w.read()).calls.some((argv) => argv.includes('-i')), false)

  await w.write(current)
  const approved = await tool.execute(w.decideParams(), { ...w.exec, callId: 'call-trial-ok' })
  assert.equal(approved.ok, true, approved.text ?? approved.reason)
  assert.equal(w.asks.length, 1)
  assert.equal(w.asks[0].header, '项目试用授权')
  assert.ok(w.asks[0].detail.includes('当前版本：1'), 'the trial question names the registered module version')
  const final = await readModule(w.moduleDir)
  assert.equal(final.revision, 2)
  assert.equal(final.cls.art.preRegistered.number, CL)
  assert.ok(final.contract.decisions.some((decision) => decision.deliveryConsent?.mode === 'team-v2'))
  assert.equal((await w.read()).calls.some((argv) => argv.includes('-i') || argv.includes('revert')), false)
})

test('pre-registration entry: missing, wrong-workspace and malformed candidates stop before commands; request input is not a seam', async (t) => {
  const w = await registrationWorld(t)
  const rawBefore = await readFile(w.statePath, 'utf8')
  for (const [name, port] of [
    ['no pendingChanges map', { p4: w.override, p4Trusted: w.trusted }],
    ['empty pendingChanges map', { p4: w.override, p4Trusted: w.trusted, pendingChanges: {} }],
    ['candidate only for another workspace', { p4: w.override, p4Trusted: w.trusted, pendingChanges: { other: CL } }],
    ['default word candidate', { p4: w.override, p4Trusted: w.trusted, pendingChanges: { art: 'default' } }],
    ['zero candidate', { p4: w.override, p4Trusted: w.trusted, pendingChanges: { art: 0 } }]
  ]) {
    const tool = w.makeTool({ deliveryWorkspaces: port })
    const result = await outcomeOf(() => tool.execute(w.initParams(), w.exec))
    assert.equal(result.ok, false, name)
    assert.ok(result.message.includes('预登记候选号'), `${name}: ${result.message}`)
    assert.equal(existsSync(w.moduleDir), false, `${name}: module directory must not be created`)
  }
  assert.equal(await readFile(w.statePath, 'utf8'), rawBefore, 'no P4 command may run before a missing/malformed candidate is refused')
  assert.equal(w.asks.length, 0)

  // A request parameter called pendingChanges is not the trusted port: it neither registers nor makes
  // the trial consent pass.
  const legit = w.makeTool()
  const created = await legit.execute(w.initParams({ pendingChanges: { art: CL } }), w.exec)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const doc = await readModule(w.moduleDir)
  assert.equal(doc.cls, undefined)
  const callsBefore = (await w.read()).calls?.length ?? 0
  const refused = await outcomeOf(() => legit.execute(w.decideParams(), { ...w.exec, callId: 'call-no-binding' }))
  assert.equal(refused.ok, false)
  assert.ok(refused.message.includes('显式预登记绑定'), refused.message)
  assert.equal(w.asks.length, 0)
  assert.equal((await readModule(w.moduleDir)).revision, doc.revision)
  assert.equal((await w.read()).calls?.length ?? 0, callsBefore, 'no P4 command may run for a missing explicit binding at trial')
})

test('existing module: a bare legacy CL alone is refused; trusted decide registers atomically then re-verifies at consent', async (t) => {
  const w = await registrationWorld(t)
  const bareTool = w.makeTool()
  const created = await bareTool.execute(w.initParams(), w.exec)
  assert.equal(created.ok, true, created.text ?? created.reason)
  await updateModule(w.moduleDir, 1, (draft) => {
    draft.cls = { art: { number: CL } }
    return null
  })
  const bare = await readModule(w.moduleDir)
  assert.equal(bare.revision, 2)
  assert.equal(bare.cls.art.preRegistered, undefined)

  // Bare legacy `cls.art.number` is not an explicit pre-registration: the trial consent is refused
  // before asking and before any P4 command.
  const callsBefore = (await w.read()).calls?.length ?? 0
  const bareRefused = await outcomeOf(() => bareTool.execute(w.decideParams(), { ...w.exec, callId: 'call-bare' }))
  assert.equal(bareRefused.ok, false)
  assert.ok(bareRefused.message.includes('旧的裸') && bareRefused.message.includes('显式预登记'), bareRefused.message)
  assert.equal(w.asks.length, 0)
  assert.equal((await readModule(w.moduleDir)).revision, 2)
  assert.equal((await w.read()).calls?.length ?? 0, callsBefore)

  // A candidate only for another workspace cannot stand in for `art`.
  const wrongKeyTool = w.makeTool({
    deliveryWorkspaces: { p4: w.override, p4Trusted: w.trusted, pendingChanges: { other: CL } }
  })
  const wrongKey = await outcomeOf(() => wrongKeyTool.execute(w.decideParams(), { ...w.exec, callId: 'call-wrong-key' }))
  assert.equal(wrongKey.ok, false)
  assert.ok(wrongKey.message.includes('预登记候选号'), wrongKey.message)
  assert.equal(w.asks.length, 0)
  assert.equal((await readModule(w.moduleDir)).revision, 2)

  // A candidate CL that cannot be read is refused before registering or asking.
  const unknownClTool = w.makeTool({
    deliveryWorkspaces: { p4: w.override, p4Trusted: w.trusted, pendingChanges: { art: 999 } }
  })
  const unknownCl = await outcomeOf(() => unknownClTool.execute(w.decideParams(), { ...w.exec, callId: 'call-bad-cl' }))
  assert.equal(unknownCl.ok, false)
  assert.ok(unknownCl.message.includes('核验不过'), unknownCl.message)
  assert.equal(w.asks.length, 0)
  assert.equal((await readModule(w.moduleDir)).revision, 2)
  assert.equal((await w.read()).calls.some((argv) => argv.includes('-i')), false)

  // With the trusted candidate the decision entry verifies it read-only, saves `number + preRegistered`
  // under the module version lock, then re-verifies the saved binding for the trial consent itself.
  const goodTool = w.makeTool({
    deliveryWorkspaces: { p4: w.override, p4Trusted: w.trusted, pendingChanges: { art: CL } }
  })
  // A malformed decision is refused by its own validation before any candidate is verified or saved.
  const badDecision = await outcomeOf(() => goodTool.execute(
    w.decideParams({ affects: ['S99'] }), { ...w.exec, callId: 'call-bad-affects' }
  ))
  assert.equal(badDecision.ok, false)
  assert.ok(badDecision.message.includes('affects'), badDecision.message)
  assert.equal(w.asks.length, 0)
  assert.equal((await readModule(w.moduleDir)).revision, 2)
  assert.equal((await w.read()).calls.some((argv) => argv.includes('-i')), false)

  const approved = await goodTool.execute(w.decideParams(), { ...w.exec, callId: 'call-register-decide' })
  assert.equal(approved.ok, true, approved.text ?? approved.reason)
  assert.equal(w.asks.length, 1)
  const final = await readModule(w.moduleDir)
  assert.equal(final.revision, 4)
  assert.equal(final.cls.art.number, CL)
  assert.equal(final.cls.art.preRegistered.number, CL)
  assert.equal(final.cls.art.preRegistered.anchors.user, USER)
  assert.equal(final.cls.art.preRegistered.mappingDigest.length, 64)
  assert.ok(final.contract.decisions.some((decision) => decision.deliveryConsent?.mode === 'team-v2'))
  assert.equal((await w.read()).calls.some((argv) => argv.includes('-i') || argv.includes('revert')), false)
})

test('ordinary decide never registers a P4 binding; only an explicit team-v2 enable does', async (t) => {
  const w = await registrationWorld(t)
  const legacy = w.makeTool()
  const created = await legacy.execute(w.initParams(), w.exec)
  assert.equal(created.ok, true, created.text ?? created.reason)
  assert.equal((await readModule(w.moduleDir)).cls, undefined)
  const trusted = w.makeTool({
    deliveryWorkspaces: { p4: w.override, p4Trusted: w.trusted, pendingChanges: { art: CL } }
  })
  const callsBefore = (await w.read()).calls?.length ?? 0
  const ordinary = await trusted.execute(
    w.decideParams({ deliveryMode: undefined, text: '普通决定', reason: '普通决定不应登记' }),
    { ...w.exec, callId: 'call-ordinary' }
  )
  assert.equal(ordinary.ok, true, ordinary.text ?? ordinary.reason)
  const afterOrdinary = await readModule(w.moduleDir)
  assert.equal(afterOrdinary.cls, undefined)
  assert.equal((await w.read()).calls?.length ?? 0, callsBefore)
  assert.equal(w.asks.length, 0)

  const enabled = await trusted.execute(w.decideParams(), { ...w.exec, callId: 'call-enable' })
  assert.equal(enabled.ok, true, enabled.text ?? enabled.reason)
  const final = await readModule(w.moduleDir)
  assert.equal(final.cls.art.preRegistered.number, CL)
  assert.equal(w.asks.length, 1)
  assert.ok(final.contract.decisions.some((decision) => decision.deliveryConsent?.mode === 'team-v2'))
  assert.equal((await w.read()).calls.some((argv) => argv.includes('-i') || argv.includes('revert')), false)
})

test('explicit enable refuses corrupt bindings and old ownership files tied to another CL without writing', async (t) => {
  const w = await registrationWorld(t)
  const legacy = w.makeTool()
  const created = await legacy.execute(w.initParams(), w.exec)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const trusted = w.makeTool({
    deliveryWorkspaces: { p4: w.override, p4Trusted: w.trusted, pendingChanges: { art: CL } }
  })
  await updateModule(w.moduleDir, 1, (draft) => {
    draft.cls = { art: { number: CL, preRegistered: { number: 999 } } }
    return null
  })
  const corrupt = await outcomeOf(() => trusted.execute(w.decideParams(), { ...w.exec, callId: 'call-corrupt' }))
  assert.equal(corrupt.ok, false)
  assert.ok(corrupt.message.includes('不一致或损坏'), corrupt.message)
  let doc = await readModule(w.moduleDir)
  assert.equal(doc.revision, 2)
  assert.equal(doc.cls.art.preRegistered.number, 999)
  assert.equal(w.asks.length, 0)

  await updateModule(w.moduleDir, 2, (draft) => {
    draft.cls = { art: { number: 111, files: { 'Assets/art.txt': ['S01'] } } }
    return null
  })
  const callsBefore = (await w.read()).calls?.length ?? 0
  const oldFiles = await outcomeOf(() => trusted.execute(w.decideParams(), { ...w.exec, callId: 'call-old-files' }))
  assert.equal(oldFiles.ok, false)
  assert.ok(oldFiles.message.includes('旧号 111') && oldFiles.message.includes('files'), oldFiles.message)
  doc = await readModule(w.moduleDir)
  assert.equal(doc.revision, 3)
  assert.equal(doc.cls.art.number, 111)
  assert.deepEqual(doc.cls.art.files, { 'Assets/art.txt': ['S01'] })
  assert.equal(doc.cls.art.preRegistered, undefined)
  assert.equal(w.asks.length, 0)
  assert.equal((await w.read()).calls?.length ?? 0, callsBefore)
})

test('non-root caller and suspended module do not register; a denied approval leaves at most the binding', async (t) => {
  const w = await registrationWorld(t)
  assert.equal((await w.makeTool().execute(w.initParams(), w.exec)).ok, true)
  const port = { p4: w.override, p4Trusted: w.trusted, pendingChanges: { art: CL } }

  // A delegated caller cannot trigger the pre-registration write: the caller check runs first.
  const callsBefore = (await w.read()).calls?.length ?? 0
  const delegated = w.makeTool({ deliveryWorkspaces: port, callerRoot: 'other' })
  const delegatedResult = await outcomeOf(() => delegated.execute(w.decideParams(), { ...w.exec, callId: 'call-delegated' }))
  assert.equal(delegatedResult.ok, false)
  assert.ok(delegatedResult.message.includes('不是当前根会话'), delegatedResult.message)
  let doc = await readModule(w.moduleDir)
  assert.equal(doc.revision, 1)
  assert.equal(doc.cls, undefined)
  assert.equal(w.asks.length, 0)
  assert.equal((await w.read()).calls?.length ?? 0, callsBefore)

  // The human refuses: only the verified registration may remain, no consent decision and no delivery.
  const rejectTool = w.makeTool({ deliveryWorkspaces: port, answer: 'reject' })
  const rejected = await outcomeOf(() => rejectTool.execute(w.decideParams(), { ...w.exec, callId: 'call-reject' }))
  assert.equal(rejected.ok, false)
  doc = await readModule(w.moduleDir)
  assert.equal(doc.revision, 2)
  assert.equal(doc.cls.art.preRegistered.number, CL)
  assert.equal(w.asks.length, 1)
  assert.equal(doc.contract.decisions.some((decision) => decision.deliveryConsent !== undefined), false)
  assert.equal((doc.slices ?? []).some((slice) => slice.deliveryV2 !== undefined), false)

  // A suspended module is refused by the tool guard before the handler can register anything.
  const s = await registrationWorld(t)
  assert.equal((await s.makeTool().execute(
    s.initParams({ workflow: 'A1', acceptance: ['预登记'], userQuote: '开始', paths: ['Assets/'] }), s.exec
  )).ok, true)
  const docPath = join(s.moduleDir, 'module.json')
  const suspended = JSON.parse(await readFile(docPath, 'utf8'))
  suspended.slices.push({ id: 'S02', title: '插队片', status: 'planned', workspace: 'art', dependsOn: [], focus: 'plugin-dev' })
  suspended.slices[0].suspension = {
    status: 'suspended', id: 'SUS-S01-1', interruptId: 'S02',
    requestedAt: '2026-12-21T04:00:00.000Z', problem: ''
  }
  suspended.slices[1].interruption = {
    suspensionId: 'SUS-S01-1', suspendedSliceId: 'S01', status: 'active',
    areaRoot: join(s.base, 'independent'), sharedWithMain: false,
    baseline: { id: 'b1', commit: 'abc', sha256: 'def' }, assignedAt: '2026-12-21T04:01:00.000Z'
  }
  await writeFile(docPath, `${JSON.stringify(suspended, null, 2)}\n`)
  const bytesBefore = await readFile(docPath, 'utf8')
  const sCallsBefore = (await s.read()).calls?.length ?? 0
  const suspendedTool = s.makeTool({
    deliveryWorkspaces: { p4: s.override, p4Trusted: s.trusted, pendingChanges: { art: CL } }
  })
  const blocked = await outcomeOf(() => suspendedTool.execute(s.decideParams(), { ...s.exec, callId: 'call-suspended' }))
  assert.equal(blocked.ok, false)
  assert.ok(blocked.message.includes('挂起'), blocked.message)
  assert.equal(await readFile(docPath, 'utf8'), bytesBefore)
  assert.equal(s.asks.length, 0)
  assert.equal((await s.read()).calls?.length ?? 0, sCallsBefore)
})
