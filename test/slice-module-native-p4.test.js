/**
 * Native single-root P4 ownership regression.
 *
 * The ordinary native flow proves a P4 workspace's project ownership through the ordinary P4 CLI
 * (`p4Info` / `p4 -ztag info`) instead of the old strict pipeline that required a trusted parser, an
 * injected absolute binary, an explicit pre-registered pending CL and a read-only approval port.
 * Everything here runs only against the offline fake P4 command; no real P4, no network and no real
 * approval is involved.
 */
import test from 'node:test'
import assert from 'node:assert/strict'
import { existsSync } from 'node:fs'
import { chmod, mkdtemp, mkdir, readFile, readdir, realpath, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { delimiter, isAbsolute, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import { p4Info, p4Settings, parseZtag, resolveP4CliPath } from '../lib/slice-module/p4.js'
import { workspaceStaticEligibilityOf } from '../lib/slice-module/delivery-workspaces.js'
import { assessProjectOwnership } from '../lib/slice-module/module-actions.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import { pathKey, resolveAbsolute, toSlash } from '../lib/slice-module/fs-utils.js'
import { createDeliveryHostProvider, createDeliveryProductHost } from '../lib/slice-module/delivery-product-host.js'
import { createHoldAuthority } from '../lib/slice-module/live-records.js'

const FAKE = fileURLToPath(new URL('./helpers/fake-p4.js', import.meta.url))
const PORT = 'ssl:native-p4-sim:1666'
const USER = 'native-p4-user'
const CLIENT = 'native-p4-client'
const CHARSET = 'utf8'
const MODULE = 'nativep4'

/** Path comparison key: forward slashes, trailing slashes dropped, folded on Windows. */
function slashKey(value) {
  const text = toSlash(String(value ?? '')).replace(/\/+$/, '')
  return process.platform === 'win32' ? text.toLowerCase() : text
}

/** Real-path comparison key of a directory, falling back to the declared path when it cannot be probed. */
async function realKey(value) {
  try {
    return slashKey(await realpath(value))
  } catch {
    return slashKey(value)
  }
}

/** A fake trusted port, only needed for the default-strict control that must stop before any command. */
function trustedOf() {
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
    emptyOpened: ({ stdout, stderr }) => String(stdout).trim() === '' && String(stderr).trim() === ''
  }
}

/** The read-only P4 command names (after dropping the four identity globals and `-ztag`). */
function commandsOf(calls = []) {
  return calls.map((argv) => {
    const rest = []
    for (let i = 0; i < argv.length; i += 1) {
      if (['-c', '-p', '-u', '-C'].includes(argv[i])) {
        i += 1
        continue
      }
      rest.push(argv[i])
    }
    if (rest[0] === '-ztag') rest.shift()
    return rest.slice(0, 2).join(' ').trim()
  })
}

/** The value right after one flag in a recorded fake P4 invocation, or null when the flag is absent. */
function flagValueOf(argv, flag) {
  const index = argv.indexOf(flag)
  return index === -1 ? null : (argv[index + 1] ?? null)
}

/**
 * One offline P4 world: a temp workspace root, the project-local module directory
 * `<root>/AIOut/nativep4` with a module.json, and the fake P4 state file.
 * `clientRootOf` builds the client root the fake `p4 info` reports; `state` (object or callback) adds
 * fake state such as an info error or a drifted `clientName` / `userName`. `docOverrides` extends the
 * module document (for example an explicit pre-registration binding).
 */
async function fixture(t, { p4 = {}, withModule = true, state = {}, clientRootOf = null, docOverrides = {} } = {}) {
  const base = await mkdtemp(join(tmpdir(), 'native-p4-'))
  t.after(() => rm(base, { recursive: true, force: true }))
  const p4Root = join(base, 'p4-root')
  await mkdir(join(p4Root, 'Assets'), { recursive: true })
  await writeFile(join(p4Root, 'Assets', 'art.txt'), 'art 1\n')
  const reportedRoot = typeof clientRootOf === 'function' ? clientRootOf(p4Root, base) : (clientRootOf ?? p4Root)
  if (reportedRoot !== p4Root) await mkdir(reportedRoot, { recursive: true }).catch(() => {})
  const moduleDir = join(p4Root, 'AIOut', MODULE)
  const doc = {
    schemaVersion: 1,
    module: MODULE,
    title: '原生单根 P4',
    revision: 3,
    planGeneration: 1,
    workspaces: {
      main: {
        name: 'main', vcs: 'p4', root: p4Root, build: [], tests: [],
        p4: { client: CLIENT, port: PORT, user: USER, charset: CHARSET, clientRoot: p4Root, ...p4 }
      }
    },
    slices: [
      {
        id: 'S01', title: 'P4 片', status: 'implementing', workspace: 'main', scope: ['Assets/'],
        dependsOn: [], focus: 'plugin-dev'
      }
    ],
    contract: { goal: '原生单根 P4 归属核验', nonGoals: [], acceptance: [], decisions: [] },
    ...docOverrides
  }
  let moduleJsonBytes = null
  if (withModule) {
    await mkdir(moduleDir, { recursive: true })
    moduleJsonBytes = `${JSON.stringify(doc, null, 2)}\n`
    await writeFile(join(moduleDir, 'module.json'), moduleJsonBytes)
  }
  const defaultInfo = { clientName: CLIENT, clientRoot: reportedRoot, unicode: 'enabled', clientCase: '0' }
  const defaultIdentity = {
    client: CLIENT, user: USER, port: PORT, charset: CHARSET, clientRoot: reportedRoot,
    unicode: 'enabled', clientCase: '0', strict: true, requireAll: true
  }
  const extra = typeof state === 'function' ? state({ base, p4Root, reportedRoot, moduleDir }) : (state ?? {})
  const stateObj = {
    ...extra,
    info: { ...defaultInfo, ...(extra.info ?? {}) },
    identity: { ...defaultIdentity, ...(extra.identity ?? {}) },
    opened: [],
    changes: {}
  }
  const statePath = join(base, 'state.json')
  await writeFile(statePath, `${JSON.stringify(stateObj, null, 2)}\n`)
  const override = { bin: process.execPath, prefixArgs: [FAKE], env: { FAKE_P4_STATE: statePath } }
  const readState = async () => JSON.parse(await readFile(statePath, 'utf8'))
  return { base, p4Root, moduleDir, doc, statePath, override, moduleJsonBytes, readState }
}

// --- workspaceStaticEligibilityOf ---------------------------------------------------------------

const STATIC_BASE = join(tmpdir(), 'dsh-native-p4-static')
const GIT_ROOT = join(STATIC_BASE, 'repo')
const P4_STATIC_ROOT = join(STATIC_BASE, 'p4-root')
const ANCHORS = { client: CLIENT, port: PORT, user: USER, charset: CHARSET }

function p4WorkspaceOf({ name = 'art', root = P4_STATIC_ROOT, anchors = {} } = {}) {
  return {
    name, vcs: 'p4', root, build: [], tests: [],
    p4: { ...ANCHORS, ...anchors }
  }
}

function gitWorkspaceOf(name = 'main') {
  return { name, vcs: 'git', root: GIT_ROOT, build: [], tests: [] }
}

function staticModuleOf(workspaces, extra = {}) {
  return {
    schemaVersion: 1,
    module: 'staticp4',
    title: '静态资格样例',
    workspaces: Object.fromEntries(workspaces.map((item) => [item.name, item])),
    slices: workspaces.map((item, index) => ({
      id: `S0${index + 1}`, title: item.name, status: 'planned', workspace: item.name, dependsOn: [], focus: 'plugin-dev'
    })),
    contract: { goal: '', nonGoals: [], acceptance: [], decisions: [] },
    ...extra
  }
}

function areaOf(info, name) {
  const area = info.areas.find((item) => item.name === name)
  assert.ok(area, `missing area ${name}`)
  return area
}

function checkIdsOf(area) {
  return area.checks.map((check) => `${check.id}=${check.ok}`)
}

test('workspaceStaticEligibilityOf: nativeP4 admits an anchored P4 area without pre-registration or trusted port; default stays strict', () => {
  const p4Only = staticModuleOf([p4WorkspaceOf()])

  // default (nativeP4 omitted) is the old strict gate: pre-registered CL, trusted port and strict command.
  const oldDefault = workspaceStaticEligibilityOf(p4Only, { p4Trusted: true, p4Command: true })
  assert.equal(oldDefault.ok, false)
  const oldArea = areaOf(oldDefault, 'art')
  assert.equal(oldArea.eligible, false)
  assert.equal(oldArea.state, 'unqualified')
  assert.deepEqual(checkIdsOf(oldArea), [
    'vcs=true', 'root=true', 'anchors=true',
    'preRegisteredCl=false', 'trusted-p4-port=true', 'strict-p4-command=true'
  ])
  assert.ok(oldArea.gaps.some((gap) => gap.includes('预登记')), oldArea.gaps.join('；'))
  assert.ok(oldDefault.problems.some((line) => line.includes('不按纯 Git 放行')), oldDefault.problems.join('；'))

  // No options at all: still unqualified, with the pre-registration, trusted-port and command gaps all named.
  const oldBare = workspaceStaticEligibilityOf(p4Only)
  assert.equal(oldBare.ok, false)
  const bareArea = areaOf(oldBare, 'art')
  assert.deepEqual(checkIdsOf(bareArea), [
    'vcs=true', 'root=true', 'anchors=true',
    'preRegisteredCl=false', 'trusted-p4-port=false', 'strict-p4-command=false'
  ])
  for (const needle of ['预登记', 'p4Trusted', '绝对 p4 命令']) {
    assert.ok(bareArea.gaps.some((gap) => gap.includes(needle)), `${needle}: ${bareArea.gaps.join('；')}`)
  }

  // Explicit nativeP4: false keeps the old default behavior.
  const explicitFalse = workspaceStaticEligibilityOf(p4Only, { p4Trusted: true, p4Command: true, nativeP4: false })
  assert.equal(explicitFalse.ok, false)
  assert.ok(areaOf(explicitFalse, 'art').gaps.some((gap) => gap.includes('预登记')))

  // nativeP4 true: only vcs / root / explicit anchors are checked; trusted port, strict command and old
  // pre-registration are not required and produce no gaps or checks.
  const native = workspaceStaticEligibilityOf(p4Only, { nativeP4: true })
  assert.equal(native.ok, true, native.problems.join('；'))
  assert.equal(native.kind, 'p4-only')
  assert.equal(native.hasP4, true)
  const nativeArea = areaOf(native, 'art')
  assert.equal(nativeArea.eligible, true)
  assert.equal(nativeArea.state, 'static-eligible')
  assert.deepEqual(nativeArea.gaps, [])
  assert.deepEqual(checkIdsOf(nativeArea), ['vcs=true', 'root=true', 'anchors=true'])
  assert.equal(nativeArea.checks.some((check) => (
    ['preRegisteredCl', 'trusted-p4-port', 'strict-p4-command'].includes(check.id)
  )), false)
  assert.equal(native.problems.some((line) => (
    line.includes('预登记') || line.includes('p4Trusted') || line.includes('绝对 p4 命令')
  )), false, native.problems.join('；'))

  // Passing false flags explicitly does not make nativeP4 require them either.
  const nativeFlagsFalse = workspaceStaticEligibilityOf(p4Only, {
    p4Trusted: false, p4Command: false, nativeP4: true
  })
  assert.equal(nativeFlagsFalse.ok, true)
  assert.equal(areaOf(nativeFlagsFalse, 'art').eligible, true)

  // The old gate still passes when its old requirements are all present.
  const registered = staticModuleOf([p4WorkspaceOf()], {
    cls: { art: { number: 4242, preRegistered: { number: 4242 } } }
  })
  const registeredDefault = workspaceStaticEligibilityOf(registered, { p4Trusted: true, p4Command: true })
  assert.equal(registeredDefault.ok, true, registeredDefault.problems.join('；'))
  assert.equal(areaOf(registeredDefault, 'art').state, 'static-eligible')
})

test('workspaceStaticEligibilityOf: nativeP4 still requires anchors and a real root, and keeps mixed/git-only shapes', () => {
  // Missing any explicit P4 anchor keeps the P4 area unqualified under nativeP4, even with trusted/command true.
  for (const [label, missing] of [
    ['missing charset', { charset: '' }],
    ['missing port', { port: '' }],
    ['missing user', { user: '' }],
    ['missing client', { client: '' }]
  ]) {
    const info = workspaceStaticEligibilityOf(staticModuleOf([p4WorkspaceOf({ anchors: missing })]), {
      nativeP4: true, p4Trusted: true, p4Command: true
    })
    assert.equal(info.ok, false, label)
    const area = areaOf(info, 'art')
    assert.equal(area.eligible, false, label)
    assert.equal(area.state, 'unqualified', label)
    assert.deepEqual(checkIdsOf(area), ['vcs=true', 'root=true', 'anchors=false'], label)
    assert.ok(area.gaps.some((gap) => gap.includes(label.replace('missing ', ''))), `${label}: ${area.gaps.join('；')}`)
    assert.equal(area.checks.some((check) => (
      ['preRegisteredCl', 'trusted-p4-port', 'strict-p4-command'].includes(check.id)
    )), false, label)
  }

  // A relative or empty root is still refused under nativeP4.
  for (const [label, root] of [['relative root', 'relative/p4-root'], ['empty root', '']]) {
    const info = workspaceStaticEligibilityOf(staticModuleOf([p4WorkspaceOf({ root })]), { nativeP4: true })
    assert.equal(info.ok, false, label)
    const area = areaOf(info, 'art')
    assert.equal(area.eligible, false, label)
    assert.ok(area.gaps.some((gap) => gap.includes('root')), `${label}: ${area.gaps.join('；')}`)
  }

  // Mixed module: default still refuses the P4 area for lack of pre-registration and never passes it as pure Git;
  // nativeP4 admits every area with the Git checks unchanged.
  const mixed = staticModuleOf([gitWorkspaceOf('main'), p4WorkspaceOf()])
  const mixedDefault = workspaceStaticEligibilityOf(mixed, { p4Trusted: true, p4Command: true })
  assert.equal(mixedDefault.ok, false)
  assert.equal(areaOf(mixedDefault, 'main').state, 'static-eligible')
  assert.equal(areaOf(mixedDefault, 'art').state, 'unqualified')
  assert.ok(areaOf(mixedDefault, 'art').gaps.some((gap) => gap.includes('预登记')))
  assert.ok(mixedDefault.problems.some((line) => line.includes('混合') && line.includes('不按纯 Git 放行')), mixedDefault.problems.join('；'))

  const mixedNative = workspaceStaticEligibilityOf(mixed, { nativeP4: true })
  assert.equal(mixedNative.ok, true, mixedNative.problems.join('；'))
  assert.equal(mixedNative.kind, 'mixed')
  assert.deepEqual(mixedNative.areas.map((area) => `${area.name}:${area.state}`), [
    'main:static-eligible', 'art:static-eligible'
  ])
  assert.deepEqual(checkIdsOf(areaOf(mixedNative, 'main')), ['vcs=true', 'root=true'])
  assert.deepEqual(checkIdsOf(areaOf(mixedNative, 'art')), ['vcs=true', 'root=true', 'anchors=true'])

  // A mixed module whose P4 anchors are incomplete still fails under nativeP4.
  const mixedMissing = workspaceStaticEligibilityOf(
    staticModuleOf([gitWorkspaceOf('main'), p4WorkspaceOf({ anchors: { charset: '' } })]),
    { nativeP4: true }
  )
  assert.equal(mixedMissing.ok, false)
  assert.ok(areaOf(mixedMissing, 'art').gaps.some((gap) => gap.includes('charset')))

  // Pure Git keeps the old shape under both modes.
  const gitOnly = staticModuleOf([gitWorkspaceOf('main')])
  for (const options of [{}, { nativeP4: true }]) {
    const info = workspaceStaticEligibilityOf(gitOnly, options)
    assert.equal(info.ok, true)
    assert.equal(info.kind, 'git-only')
    assert.equal(info.hasP4, false)
    assert.deepEqual(info.areas.map((area) => `${area.name}:${area.state}`), ['main:static-eligible'])
    assert.deepEqual(checkIdsOf(areaOf(info, 'main')), ['vcs=true', 'root=true'])
  }
})

// --- p4Info new fields ---------------------------------------------------------------------------

test('p4Info reads serverAddress, userName and charset from the fake P4 info answer, with legacy fallback and empty defaults', async (t) => {
  const w = await fixture(t, { withModule: false })
  const workspace = { root: w.p4Root, p4: { client: CLIENT, port: PORT, user: USER, charset: CHARSET } }
  const info = await p4Info(p4Settings(workspace, w.override))
  assert.deepEqual(info, {
    clientName: CLIENT,
    clientRoot: toSlash(w.p4Root),
    serverAddress: PORT,
    userName: USER,
    charset: CHARSET,
    unicode: 'enabled',
    clientCase: '0'
  })

  // `userName` is canonical; a legacy `user` field is only the fallback.
  const canonical = await fixture(t, {
    withModule: false,
    state: {
      responses: {
        info: {
          stdout: [
            '... userName canonical-user',
            '... user legacy-user',
            `... clientName ${CLIENT}`,
            `... clientRoot ${toSlash(w.p4Root)}`,
            `... serverAddress ${PORT}`,
            '... unicode enabled',
            '... clientCase 0',
            ''
          ].join('\n'),
          stderr: '',
          exitCode: 0
        }
      }
    }
  })
  const canonicalInfo = await p4Info(p4Settings(workspace, canonical.override))
  assert.equal(canonicalInfo.userName, 'canonical-user')
  assert.equal(canonicalInfo.serverAddress, PORT)
  assert.equal(canonicalInfo.charset, '')
  assert.equal(canonicalInfo.clientName, CLIENT)

  // When the server answer omits the optional fields, the new fields stay empty strings.
  const bare = await fixture(t, {
    withModule: false,
    state: { identity: { user: '', port: '', charset: '', strict: false, requireAll: false } }
  })
  const bareInfo = await p4Info(p4Settings(workspace, bare.override))
  assert.equal(bareInfo.serverAddress, '')
  assert.equal(bareInfo.userName, '')
  assert.equal(bareInfo.charset, '')
})

test('resolveP4CliPath only selects an absolute executable from host PATH directories, never the current directory', async (t) => {
  const base = await mkdtemp(join(tmpdir(), 'native-p4-cli-'))
  const originalCwd = process.cwd()
  t.after(async () => {
    try {
      process.chdir(originalCwd)
    } catch {
      /* the fallback path may already be gone */
    }
    await rm(base, { recursive: true, force: true })
  })
  const absDir = join(base, 'host-bin')
  const emptyAbsDir = join(base, 'empty-bin')
  const cwdDir = join(base, 'work-cwd')
  await mkdir(absDir, { recursive: true })
  await mkdir(emptyAbsDir, { recursive: true })
  await mkdir(cwdDir, { recursive: true })
  const p4Name = process.platform === 'win32' ? 'p4.exe' : 'p4'
  // A same-named decoy in the working directory and a real candidate in the absolute host PATH directory.
  await writeFile(join(cwdDir, p4Name), '#!/bin/sh\nexit 97\n')
  await writeFile(join(absDir, p4Name), '#!/bin/sh\nexit 0\n')
  if (process.platform !== 'win32') {
    await chmod(join(cwdDir, p4Name), 0o755)
    await chmod(join(absDir, p4Name), 0o755)
  }
  const envOf = (pathValue) => (process.platform === 'win32'
    ? { PATH: pathValue, Path: pathValue }
    : { PATH: pathValue })
  // `.`, `..` and the relative `work-cwd` all point at directories holding the decoy; only absDir may be chosen.
  process.chdir(cwdDir)
  let found
  try {
    found = resolveP4CliPath(envOf(['.', '..', 'work-cwd', absDir].join(delimiter)))
  } finally {
    process.chdir(originalCwd)
  }
  assert.equal(isAbsolute(found), true, `the resolved path must be absolute, got ${JSON.stringify(found)}`)
  assert.equal(slashKey(found), slashKey(join(absDir, p4Name)))
  assert.notEqual(slashKey(found), slashKey(join(cwdDir, p4Name)), 'the decoy in cwd must never be selected')
  assert.equal(slashKey(found).startsWith(slashKey(absDir)), true, found)

  // No absolute PATH directory carries p4: return '' instead of falling back to the current directory.
  process.chdir(cwdDir)
  let missing
  try {
    missing = resolveP4CliPath(envOf(['.', '..', 'work-cwd', emptyAbsDir].join(delimiter)))
  } finally {
    process.chdir(originalCwd)
  }
  assert.equal(missing, '')
})

// --- assessProjectOwnership nativeP4 --------------------------------------------------------------

test('assessProjectOwnership nativeP4 proves P4 ownership through the read-only p4 info CLI with no preRegistered or trusted port', async (t) => {
  const w = await fixture(t)
  const beforeDoc = JSON.parse(JSON.stringify(w.doc))
  const beforeBytes = await readFile(join(w.moduleDir, 'module.json'), 'utf8')
  const beforeEntries = (await readdir(w.moduleDir)).sort()

  // Control: without nativeP4 the old strict path still runs and refuses before sending any P4 command:
  // it requires the trusted parser and an explicit pre-registered pending CL.
  const noTrust = await assessProjectOwnership({ module: w.doc, moduleDir: w.moduleDir, context: { p4: w.override } })
  assert.equal(noTrust.ok, false)
  assert.equal(noTrust.binding, null)
  assert.ok(noTrust.problem.includes('p4Trusted'), noTrust.problem)
  const strictNoBinding = await assessProjectOwnership({
    module: w.doc, moduleDir: w.moduleDir, context: { p4: w.override, p4Trusted: trustedOf() }
  })
  assert.equal(strictNoBinding.ok, false)
  assert.equal(strictNoBinding.binding, null)
  assert.ok(strictNoBinding.problem.includes('预登记'), strictNoBinding.problem)
  assert.equal((await w.readState()).calls, undefined, 'strict refusals must stop before any P4 command')

  // Native: only the ordinary read-only `p4 info` answer is needed; no trusted port, exec, approval or CL.
  const result = await assessProjectOwnership({
    module: w.doc, moduleDir: w.moduleDir, context: { p4: w.override }, nativeP4: true
  })
  assert.equal(result.ok, true, result.problem)
  assert.equal(result.problem, '')
  assert.ok(result.binding !== null)
  assert.equal(result.binding.moduleName, MODULE)
  assert.equal(result.binding.workspace.name, 'main')
  assert.equal(result.binding.workspace.vcs, 'p4')
  assert.equal(result.binding.roots.length, 1)
  assert.equal(result.binding.roots[0].name, 'main')
  assert.equal(result.binding.roots[0].vcs, 'p4')
  assert.equal(await realKey(result.binding.roots[0].root), await realKey(w.p4Root),
    `P4 binding root ${result.binding.roots[0].root} must be the reported clientRoot ${w.p4Root}`)

  // The whole ownership call only ran read-only `p4 info` commands; it wrote no CL and no module state.
  const after = await w.readState()
  const names = commandsOf(after.calls)
  assert.ok(names.length >= 1, 'native ownership must read p4 info')
  assert.deepEqual([...new Set(names)], ['info'], `only p4 info may run, got ${names.join(', ')}`)
  assert.equal(after.calls.some((argv) => argv.includes('-i') || argv.includes('revert') || argv.includes('submit')), false)
  assert.equal(existsSync(`${w.statePath}.creates`), false)
  assert.deepEqual(after.changes, {})
  assert.deepEqual(after.opened, [])
  assert.equal(after.lastInput, undefined)
  assert.deepEqual(w.doc, beforeDoc, 'native ownership must not add a preRegistered binding or mutate the module')
  assert.equal('cls' in w.doc, false)
  assert.equal(await readFile(join(w.moduleDir, 'module.json'), 'utf8'), beforeBytes)
  assert.deepEqual((await readdir(w.moduleDir)).sort(), beforeEntries)
})

test('assessProjectOwnership nativeP4 accepts a broker entry port even when p4 info reports a different serverAddress', async (t) => {
  const BROKER = 'ssl:broker-entry:1666'
  const BACKEND = 'ssl:backend-server:1666'
  const w = await fixture(t, {
    p4: { port: BROKER },
    state: { identity: { port: BACKEND, strict: false, requireAll: false } }
  })
  const result = await assessProjectOwnership({
    module: w.doc, moduleDir: w.moduleDir, context: { p4: w.override }, nativeP4: true
  })
  assert.equal(result.ok, true, result.problem)
  assert.equal(result.problem, '')
  assert.ok(result.binding !== null)
  assert.equal(result.binding.roots.length, 1)
  assert.equal(result.binding.roots[0].vcs, 'p4')
  assert.equal(await realKey(result.binding.roots[0].root), await realKey(w.p4Root))

  const after = await w.readState()
  assert.deepEqual(commandsOf(after.calls), ['info'], 'native ownership only reads p4 info')
  const call = after.calls[0]
  assert.equal(flagValueOf(call, '-p'), BROKER, 'the stored broker entry must be passed as the explicit -p connection')
  assert.equal(flagValueOf(call, '-c'), CLIENT)
  assert.equal(flagValueOf(call, '-u'), USER)
  assert.equal(flagValueOf(call, '-C'), CHARSET)

  // The fake answer really reports a different backend serverAddress; the native proof compares no connection port.
  const info = await p4Info(p4Settings({ root: w.p4Root, p4: { ...w.doc.workspaces.main.p4 } }, w.override))
  assert.equal(info.serverAddress, BACKEND)
  assert.notEqual(info.serverAddress, BROKER)
})

test('assessProjectOwnership nativeP4 refuses missing anchors before any P4 command or question', async (t) => {
  const cases = [
    ['missing client', { client: '' }, 'client'],
    ['missing port', { port: '' }, 'port'],
    ['missing user', { user: '' }, 'user'],
    ['missing charset', { charset: '' }, 'charset'],
    ['missing port and user', { port: '', user: '' }, 'port、user'],
    ['blank anchors', { client: '   ', port: ' ', user: '\t', charset: '  ' }, 'client、port、user、charset']
  ]
  for (const [label, anchors, missingText] of cases) {
    const w = await fixture(t, { p4: anchors })
    const beforeRaw = await readFile(w.statePath, 'utf8')
    let asked = 0
    const context = {
      p4: w.override,
      deliveryConsent: {
        ask: async () => {
          asked += 1
          throw new Error('a missing anchor must not ask the person')
        }
      }
    }
    const result = await assessProjectOwnership({
      module: w.doc, moduleDir: w.moduleDir, context, nativeP4: true
    })
    assert.equal(result.ok, false, label)
    assert.equal(result.binding, null, label)
    assert.equal(typeof result.problem, 'string', label)
    assert.ok(result.problem.startsWith('工作区 main 的 P4 身份核验不过：'), `${label}: ${result.problem}`)
    assert.ok(result.problem.endsWith('；没有发起人工确认'), `${label}: ${result.problem}`)
    assert.ok(result.problem.includes(`缺显式 P4 身份锚点：${missingText}`), `${label}: ${result.problem}`)
    assert.ok(result.problem.includes('不发任何 P4 命令'), `${label}: ${result.problem}`)
    assert.equal(asked, 0, `${label}: no question may be asked`)

    // Zero P4 commands: the fake state file keeps its exact bytes and gains no `calls` or ledgers.
    const rawAfter = await readFile(w.statePath, 'utf8')
    assert.equal(rawAfter, beforeRaw, `${label}: fake p4 state must stay untouched`)
    assert.equal(JSON.parse(rawAfter).calls, undefined, `${label}: no P4 command may have run`)
    for (const suffix of ['.creates', '.calls.jsonl', '.prints.jsonl', '.reverts.jsonl']) {
      assert.equal(existsSync(`${w.statePath}${suffix}`), false, `${label}: no ${suffix} ledger may be created`)
    }
  }
})

test('assessProjectOwnership nativeP4 refuses drifted or incomplete P4 identities with a clear P4 check problem and no binding', async (t) => {
  const cases = [
    {
      name: 'clientName drift',
      options: { state: { info: { clientName: 'drifted-client' } } },
      detail: /drifted-client/
    },
    {
      name: 'clientRoot does not cover the workspace root',
      options: { clientRootOf: (p4Root, base) => join(base, 'other-client-root') },
      detail: /clientRoot/
    },
    {
      name: 'unicode server disabled',
      options: { state: { info: { unicode: 'disabled' } } },
      detail: /unicode/
    },
    {
      name: 'stored user differs from userName',
      options: { p4: { user: 'stale-user' }, state: { identity: { strict: false, requireAll: false } } },
      detail: /stale-user|用户/
    },
    {
      name: 'p4 info reports an unknown client',
      options: { state: { info: { clientName: '*unknown*' } } },
      detail: /clientName/
    },
    {
      name: 'p4 info command failure',
      options: { state: { infoError: 'Connect to server failed' } },
      detail: /p4 info 失败|Connect to server failed/
    }
  ]

  for (const entry of cases) {
    const w = await fixture(t, entry.options)
    const beforeBytes = await readFile(join(w.moduleDir, 'module.json'), 'utf8')
    const result = await assessProjectOwnership({
      module: w.doc, moduleDir: w.moduleDir, context: { p4: w.override }, nativeP4: true
    })
    assert.equal(result.ok, false, entry.name)
    assert.equal(result.binding, null, entry.name)
    assert.equal(typeof result.problem, 'string', entry.name)
    assert.ok(result.problem.startsWith('工作区 main 的 P4 身份核验不过：'), `${entry.name}: ${result.problem}`)
    assert.ok(result.problem.endsWith('；没有发起人工确认'), `${entry.name}: ${result.problem}`)
    assert.match(result.problem, entry.detail, entry.name)

    const after = await w.readState()
    const names = commandsOf(after.calls)
    assert.equal(names.every((name) => name === 'info'), true, `${entry.name}: ${JSON.stringify(names)}`)
    assert.equal(existsSync(`${w.statePath}.creates`), false, entry.name)
    assert.equal(after.lastInput, undefined, entry.name)
    assert.equal(await readFile(join(w.moduleDir, 'module.json'), 'utf8'), beforeBytes,
      `${entry.name}: module.json must stay unchanged`)
    assert.equal('cls' in w.doc, false, entry.name)
  }
})

// --- p4Info anchors feed legacy init --------------------------------------------------------------

async function legacyInitOf(t, { p4 = { client: CLIENT }, state = {} } = {}) {
  const w = await fixture(t, { withModule: false, state })
  const tool = toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: '/p',
    getConfig: () => ({ roles: {}, externalAgents: {}, defaultWorkflow: 'C' }),
    getTeams: () => undefined,
    getTools: () => undefined,
    getSchedule: () => undefined,
    now: () => '2026-12-22T10:00:00.000Z',
    // Factory-level legacy P4 injection plus the ordinary-product marker: this is the old init route.
    p4: w.override,
    getDeliveryHost: () => ({ toolOptions: { productInstance: true } })
  }).definition)
  const created = await tool.execute({
    action: 'init',
    moduleDir: w.moduleDir,
    title: '原生 P4 锚点补全',
    goal: '验证 legacy init 对 P4 锚点的存储',
    workspaces: [{ name: 'main', vcs: 'p4', root: w.p4Root, p4, build: [], tests: [] }]
  }, { agent: { id: 'root-1' }, callId: 'call-native-p4-init' })
  const doc = JSON.parse(await readFile(join(w.moduleDir, 'module.json'), 'utf8'))
  return { w, created, doc }
}

test('legacy init anchors: omitted port stays null, user/charset fill from p4 info; explicit anchors are preserved', async (t) => {
  // Omitted port/user: the port is NOT copied from p4 info serverAddress (broker route stays with the effective
  // P4PORT); user is filled from info.userName; an empty server charset falls back to utf8.
  const omitted = await legacyInitOf(t, {
    state: { identity: { port: 'ssl:backend-only:1666', charset: '', user: USER, strict: false, requireAll: false } }
  })
  assert.equal(omitted.created.ok, true, omitted.created.text ?? omitted.created.reason)
  const storedOmitted = omitted.doc.workspaces.main
  assert.equal(storedOmitted.vcs, 'p4')
  assert.equal(toSlash(storedOmitted.root), toSlash(omitted.w.p4Root))
  assert.deepEqual(storedOmitted.p4, {
    client: CLIENT,
    clientRoot: toSlash(omitted.w.p4Root),
    charset: 'utf8',
    port: null,
    user: USER
  })
  const omittedState = await omitted.w.readState()
  assert.equal(commandsOf(omittedState.calls).every((name) => ['info', 'opened'].includes(name)), true,
    `init must stay read-only, got ${commandsOf(omittedState.calls).join(', ')}`)
  assert.equal(omittedState.calls.some((argv) => argv.includes('-p')), false,
    'an omitted port must not route later commands to the server-reported backend address')
  assert.equal(omittedState.calls.some((argv) => argv.includes('-i') || argv.includes('revert')), false)

  // Explicit anchors: the declared broker port and user are stored as-is even when p4 info reports a different
  // serverAddress, and the explicit -p connection entry is what the init commands actually carry.
  const explicitPort = 'ssl:broker-entry:1666'
  const explicit = await legacyInitOf(t, {
    p4: { client: CLIENT, port: explicitPort, user: USER },
    state: { identity: { port: 'ssl:backend-only:1666', charset: CHARSET, strict: false, requireAll: false } }
  })
  assert.equal(explicit.created.ok, true, explicit.created.text ?? explicit.created.reason)
  assert.deepEqual(explicit.doc.workspaces.main.p4, {
    client: CLIENT,
    clientRoot: toSlash(explicit.w.p4Root),
    charset: CHARSET,
    port: explicitPort,
    user: USER
  })
  const explicitState = await explicit.w.readState()
  assert.equal(explicitState.calls.some((argv) => flagValueOf(argv, '-p') === explicitPort), true,
    'the explicit port must be passed as -p')
  assert.equal(explicitState.calls.some((argv) => argv.includes('-i') || argv.includes('revert')), false)
})

// --- non-product host keeps the strict empty-context boundary --------------------------------------

test('non-product host start-confirmation keeps the empty strict P4 context: refused before any P4 command or question', async (t) => {
  const w = await fixture(t, {
    docOverrides: { cls: { main: { number: 4242, preRegistered: { number: 4242 } } } }
  })
  const installation = { installId: 'install-native-p4-host', hostId: 'host-native-p4-01' }
  const root = { id: 'root-session' }
  const executor = { id: 'exec-session-1' }
  const childRow = {
    id: executor.id, kind: 'child', parentId: root.id, depth: 1, mode: 'continuable',
    name: 'exec-lead', path: 'exec-lead', activity: 'inactive', hasChildren: false
  }
  const asked = []
  const agents = new Map([[root.id, root], [executor.id, executor]])
  const ctx = {
    get(name) {
      if (name === 'agents') return { get: (id) => agents.get(id) }
      if (name === 'subagents') {
        return {
          rootOf: () => root,
          listDescendants: async () => [{ ...childRow }]
        }
      }
      if (name === 'sessionQuery') return { readSession: async (id) => ({ session: { origin: id === root.id ? 'root' : 'subagent' } }) }
      if (name === 'userQuestions') {
        return {
          ask: async ({ questions }) => {
            asked.push(questions[0])
            return { answers: [] }
          }
        }
      }
      return undefined
    }
  }
  const personVerifier = {
    async ask({ question }) {
      asked.push(question)
      return { answers: [] }
    },
    async verify() {
      return { ok: false, verified: false }
    }
  }
  const holdAuthority = createHoldAuthority({
    storageDir: join(w.base, 'authority'), installation, now: () => '2026-12-22T10:00:00.000Z'
  })
  // A complete, connected isolated strict P4 port and a matching explicit pre-registration: if the non-product
  // host still leaked this port into assessProjectOwnership, it would actually read the fake P4 server.
  const port = { p4: w.override, p4Trusted: trustedOf(), pendingChanges: { main: 4242 } }
  const provider = createDeliveryHostProvider({ installation, holdAuthority, personVerifier, deliveryWorkspaces: port })
  const host = createDeliveryProductHost(ctx, { provider, inherit: false })
  t.after(() => host.dispose())

  const beforeRaw = await readFile(w.statePath, 'utf8')
  const result = await host.requestLeadOperation({
    kind: 'start-confirmation',
    agent: root,
    moduleDir: w.moduleDir,
    sliceId: 'S01',
    expectedRevision: w.doc.revision,
    executorName: 'exec-lead'
  })
  assert.equal(result.ok, false)
  assert.match(result.problem, /p4Trusted|受信/, result.problem)
  assert.match(result.problem, /没有发起人工确认/)
  assert.equal(asked.length, 0, 'the non-product host must refuse before asking the person')
  assert.equal(await readFile(w.statePath, 'utf8'), beforeRaw, 'no P4 command may be sent')
  assert.equal(JSON.parse(beforeRaw).calls, undefined)
  const held = await holdAuthority.current({
    installation, scope: { moduleRef: pathKey(resolveAbsolute(w.moduleDir)), planGeneration: 1 }
  })
  assert.deepEqual(held.held, [])
})
