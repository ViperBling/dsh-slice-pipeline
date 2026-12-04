import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { existsSync, readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ANTI_GRAVITY_MODEL_TIMEOUT_MS, ANTI_GRAVITY_THOUGHT_LEVELS, DEFAULT_ANTI_GRAVITY_MODEL_LABEL,
  classifyAntiGravityDenial, compileAntiGravitySchema, decideAntiGravityPermission,
  describeAntiGravityDenial, describeRefusedToolCall, execAntiGravityModelList, parseAntiGravityModelList,
  parseAntiGravityStructuredResult, readAntiGravityModelOptions, readAntiGravitySettingsStatus,
  resolveAntiGravityBinary, resolveAntiGravityConfigPath, resolveAntiGravitySessionTarget,
  terminateProcessTree, validateAntiGravityResult, verifyReadOnlyCommand
} from '../lib/antigravity-cli.js'

/** The executable name the adapter looks for on this platform. */
const BINARY_NAME = process.platform === 'win32' ? 'agy.exe' : 'agy'
const CANARY = 'canary-secret-value-42'
const POSIX_ONLY = process.platform === 'win32' ? 'POSIX execute bits only' : false
const WINDOWS_ONLY = process.platform === 'win32' ? false : 'Windows shims only'

async function tempDir(prefix) {
  return mkdtemp(join(tmpdir(), prefix))
}

/** Environment-like object pointing the adapter at a temporary home. */
function envFor(home, pathDir = '') {
  return { HOME: home, USERPROFILE: home, PATH: pathDir }
}

/** Give a stand-in the execute bit on platforms that need one. */
async function makeRunnable(path) {
  if (process.platform !== 'win32') await chmod(path, 0o755)
}

function sleep(ms) {
  return new Promise((resolve) => setTimeout(resolve, ms))
}

/**
 * Wait until the predicate holds, with a bound.
 * A stand-in process on a loaded machine needs an unpredictable amount of time
 * to start; waiting for the state the case is about is what keeps the case
 * honest instead of making it depend on how busy the machine is.
 */
async function waitUntil(predicate, timeoutMs = 15000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return true
    await sleep(25)
  }
  return predicate()
}

test('binary discovery finds the CLI on PATH and ignores missing or non-file entries', async () => {
  const dir = await tempDir('agy-bin-')
  try {
    const emptyPath = await tempDir('agy-empty-')
    assert.equal(resolveAntiGravityBinary(envFor(dir, emptyPath)), null)
    await mkdir(join(dir, BINARY_NAME))
    assert.equal(resolveAntiGravityBinary(envFor(dir, dir)), null)
    await rm(join(dir, BINARY_NAME), { recursive: true, force: true })
    await writeFile(join(dir, BINARY_NAME), '')
    await makeRunnable(join(dir, BINARY_NAME))
    const found = resolveAntiGravityBinary(envFor(dir, dir))
    assert.equal(found, join(dir, BINARY_NAME))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('binary discovery keeps an install directory containing spaces', async () => {
  const dir = await tempDir('agy installed-')
  try {
    await writeFile(join(dir, BINARY_NAME), '')
    await makeRunnable(join(dir, BINARY_NAME))
    assert.equal(resolveAntiGravityBinary(envFor(dir, dir)), join(dir, BINARY_NAME))
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a POSIX file this account may not execute does not count as the CLI', { skip: POSIX_ONLY }, async () => {
  const blocked = await tempDir('agy-blocked-')
  const real = await tempDir('agy-real-')
  try {
    await writeFile(join(blocked, 'agy'), '')
    await writeFile(join(real, 'agy'), '')
    await makeRunnable(join(real, 'agy'))
    const env = { HOME: blocked, USERPROFILE: blocked, PATH: blocked + ':' + real }
    assert.equal(resolveAntiGravityBinary(env), join(real, 'agy'))
  } finally {
    await rm(blocked, { recursive: true, force: true })
    await rm(real, { recursive: true, force: true })
  }
})

test('a Windows .cmd shim is not accepted as a directly runnable CLI', { skip: WINDOWS_ONLY }, async () => {
  const dir = await tempDir('agy-shim-')
  try {
    await writeFile(join(dir, 'agy.cmd'), '@echo off\r\n')
    assert.equal(resolveAntiGravityBinary(envFor(dir, dir)), null)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('settings status separates a ready, missing and invalid file', async () => {
  const dir = await tempDir('agy-settings-')
  try {
    assert.equal(resolveAntiGravityConfigPath(envFor(dir)), join(dir, '.gemini', 'antigravity-cli', 'settings.json'))
    assert.equal(readAntiGravitySettingsStatus(envFor(dir)), 'missing')
    const configDir = join(dir, '.gemini', 'antigravity-cli')
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'settings.json'), JSON.stringify({ trustedWorkspaces: {} }))
    assert.equal(readAntiGravitySettingsStatus(envFor(dir)), 'ready')
    await writeFile(join(configDir, 'settings.json'), '{ not json')
    assert.equal(readAntiGravitySettingsStatus(envFor(dir)), 'invalid')
    await writeFile(join(configDir, 'settings.json'), '[1,2]')
    assert.equal(readAntiGravitySettingsStatus(envFor(dir)), 'invalid')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('model list parsing keeps the verified ids and drops junk rows', () => {
  const stdout = [
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    '',
    'Fetching available models...',
    'orphan-id',
    'gemini-4-neon-high\tGemini 4 Neon (High)',
    ' bad id\tnot a model',
    '⠋ Fetching available models...',
    'claude-opus-5-5-low\tClaude Opus 5.5 (Low)'
  ].join('\r\n')
  assert.deepEqual(parseAntiGravityModelList(stdout), [
    { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { value: 'orphan-id', label: 'orphan-id' },
    { value: 'claude-opus-5-5-low', label: 'Claude Opus 5.5 (Low)' }
  ])
  assert.equal(parseAntiGravityModelList(stdout, { limit: 1 }).length, 1)
  assert.deepEqual(parseAntiGravityModelList(undefined), [])
})

test('the model id stays the value and the display column only becomes the label', () => {
  const parsed = parseAntiGravityModelList('gemini-4-neon-high\tGemini 4 Neon (High)\n')
  assert.deepEqual(parsed, [{ value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }])
})

test('a display name with control characters is cleaned up', () => {
  const parsed = parseAntiGravityModelList('gemini-4-neon-high\tGemini\u0007 4\u0000 Neon\n')
  assert.deepEqual(parsed, [{ value: 'gemini-4-neon-high', label: 'Gemini 4 Neon' }])
})

test('a missing or unusable display column falls back to the model id', () => {
  const stdout = [
    'gemini-4-neon-high',
    'gemini-4-neon-low\t',
    'gemini-4-carbon-low\t' + 'x'.repeat(200)
  ].join('\n')
  assert.deepEqual(parseAntiGravityModelList(stdout), [
    { value: 'gemini-4-neon-high', label: 'gemini-4-neon-high' },
    { value: 'gemini-4-neon-low', label: 'gemini-4-neon-low' },
    { value: 'gemini-4-carbon-low', label: 'gemini-4-carbon-low' }
  ])
})

test('columns are taken on the raw tab boundaries', () => {
  const stdout = [
    '\tFetching\tRetrying later',
    '  \tAlso not a model',
    'gemini-4-neon-high\tGemini 4 Neon (High)\t' + CANARY,
    'gemini-4-neon-low'
  ].join('\n')
  assert.deepEqual(parseAntiGravityModelList(stdout), [
    { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' },
    { value: 'gemini-4-neon-low', label: 'gemini-4-neon-low' }
  ])
  assert.equal(JSON.stringify(parseAntiGravityModelList(stdout)).includes(CANARY), false)
})

test('model options keep the native default first and add the listed models', async () => {
  const dir = await tempDir('agy-models-')
  try {
    const calls = []
    const catalog = await readAntiGravityModelOptions({
      env: envFor(dir),
      binary: 'agy',
      run: async (request) => {
        calls.push(request)
        return 'gemini-4-neon-high\tGemini 4 Neon (High)\n'
      }
    })
    assert.deepEqual(calls, [{ binary: 'agy', timeoutMs: undefined }])
    assert.equal(catalog.status, 'missing')
    assert.equal(catalog.modelsReady, true)
    assert.deepEqual(catalog.options, [
      { value: '', label: DEFAULT_ANTI_GRAVITY_MODEL_LABEL },
      { value: 'gemini-4-neon-high', label: 'Gemini 4 Neon (High)' }
    ])
    assert.deepEqual(catalog.current, { model: '' })
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('no executable means no model list command at all', async () => {
  const dir = await tempDir('agy-skip-')
  try {
    let called = 0
    const catalog = await readAntiGravityModelOptions({
      env: envFor(dir),
      binary: null,
      run: async () => {
        called += 1
        return ''
      }
    })
    assert.equal(called, 0)
    assert.equal(catalog.modelsReady, false)
    assert.deepEqual(catalog.options, [{ value: '', label: DEFAULT_ANTI_GRAVITY_MODEL_LABEL }])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('a failing or empty model list leaves the channel readable but unavailable', async () => {
  const dir = await tempDir('agy-fail-')
  try {
    const threw = await readAntiGravityModelOptions({
      env: envFor(dir),
      binary: 'agy',
      run: async () => { throw new Error('spawn ' + CANARY + ' ENOENT') }
    })
    assert.equal(threw.modelsReady, false)
    assert.deepEqual(threw.options, [{ value: '', label: DEFAULT_ANTI_GRAVITY_MODEL_LABEL }])
    const empty = await readAntiGravityModelOptions({ env: envFor(dir), binary: 'agy', run: async () => '⠋ Fetching...\n' })
    assert.equal(empty.modelsReady, false)
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('settings and model data never come back with credential fields', async () => {
  const dir = await tempDir('agy-canary-')
  try {
    const configDir = join(dir, '.gemini', 'antigravity-cli')
    await mkdir(configDir, { recursive: true })
    await writeFile(join(configDir, 'settings.json'), JSON.stringify({
      token: CANARY,
      oauth: CANARY,
      cookie: CANARY,
      secret: CANARY,
      env: { ANTIGRAVITY_TOKEN: CANARY }
    }))
    const catalog = await readAntiGravityModelOptions({
      env: envFor(dir),
      binary: 'agy',
      run: async () => 'gemini-4-neon-high\tGemini 4 Neon (High)\n'
    })
    assert.equal(catalog.status, 'ready')
    assert.equal(JSON.stringify(catalog).includes(CANARY), false)
    assert.deepEqual(Object.keys(catalog).sort(), ['current', 'modelsReady', 'options', 'status'])
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the model probe starts the CLI itself, so arguments are never shell-processed', async () => {
  const dir = await tempDir('agy args-')
  try {
    const script = join(dir, 'stand-in.mjs')
    await writeFile(script, 'process.stdout.write(process.argv.slice(2).join("|"))\n')
    const stdout = await execAntiGravityModelList({
      binary: process.execPath,
      args: [script, 'a b', 'c&d', 'e"f']
    })
    assert.equal(stdout, 'a b|c&d|e"f')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

test('the model probe runs a CLI installed under a path containing spaces', { skip: process.platform === 'win32' ? 'POSIX script stand-in' : false }, async () => {
  const dir = await tempDir('agy install-')
  try {
    const target = join(dir, 'agy')
    await writeFile(target, '#!/bin/sh\nprintf "gemini-4-neon-high\\tGemini 4 Neon\\n"\n')
    await makeRunnable(target)
    assert.equal(await execAntiGravityModelList({ binary: target }), 'gemini-4-neon-high\tGemini 4 Neon\n')
  } finally {
    await rm(dir, { recursive: true, force: true })
  }
})

/**
 * Kill whatever one stand-in started, even after a failed assertion.
 * A stand-in on a loaded machine may start after the case already gave up, so
 * its pid file is awaited here: a failed case must not leave a timer process
 * behind.
 */
async function killLeftovers(startedFile) {
  await waitUntil(() => existsSync(startedFile), 5000)
  let leftover = []
  try {
    leftover = readFileSync(startedFile, 'utf8').split(' ').map(Number)
  } catch {
    leftover = []
  }
  for (const pid of leftover) {
    if (pid > 0 && isRunning(pid)) {
      try {
        process.kill(pid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
  }
}

function isRunning(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

test('the model probe timeout ends the whole process tree before it rejects', async () => {
  const dir = await tempDir('agy tree-')
  const startedFile = join(dir, 'started.txt')
  let grandchildPid = 0
  try {
    const script = join(dir, 'stand-in.mjs')
    // On Windows the stand-in detaches its child so only a real tree kill can
    // reach it; on POSIX the child stays in the stand-in's process group.
    await writeFile(script, [
      'import { spawn } from "node:child_process"',
      'import { writeFileSync } from "node:fs"',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {',
      '  stdio: "ignore", detached: process.platform === "win32"',
      '})',
      'if (process.platform === "win32") child.unref()',
      'writeFileSync(' + JSON.stringify(startedFile) + ', String(child.pid))',
      'setInterval(() => {}, 1000)'
    ].join('\n'))
    let failure = null
    try {
      await execAntiGravityModelList({ binary: process.execPath, args: [script], timeoutMs: 4000 })
    } catch (error) {
      failure = error
    }
    assert.match(String(failure?.message ?? ''), /timed out/)
    // Read and check the instant the process tree is gone: the call must not
    // hand back while a descendant is still alive.
    assert.ok(await waitUntil(() => existsSync(startedFile)), 'the stand-in never started its child')
    grandchildPid = Number(readFileSync(startedFile, 'utf8'))
    assert.ok(grandchildPid > 0, 'the stand-in never started its child')
    assert.equal(isRunning(grandchildPid), false, 'the CLI child was still alive when the timeout rejected')
  } finally {
    if (grandchildPid > 0 && isRunning(grandchildPid)) {
      try {
        process.kill(grandchildPid, 'SIGKILL')
      } catch {
        // Already gone.
      }
    }
    await rm(dir, { recursive: true, force: true })
  }
})

/** Replace `execFile` for one test so the terminate command can fail on demand. */
function mockExecFileFailure(failure) {
  const original = childProcess.execFile
  childProcess.execFile = (file, args, options, callback) => {
    const done = typeof options === 'function' ? options : callback
    setImmediate(() => done(failure))
    return { on() {} }
  }
  syncBuiltinESMExports()
  return () => {
    childProcess.execFile = original
    syncBuiltinESMExports()
  }
}

test('a timeout that cannot end the probe tree reports the failed cleanup', { skip: WINDOWS_ONLY }, async () => {
  const dir = await tempDir('agy cleanup-')
  const startedFile = join(dir, 'started.txt')
  const restore = mockExecFileFailure(Object.assign(new Error('spawn taskkill ENOENT'), { code: 'ENOENT' }))
  try {
    const script = join(dir, 'stand-in.mjs')
    await writeFile(script, [
      'import { spawn } from "node:child_process"',
      'import { writeFileSync } from "node:fs"',
      'const child = spawn(process.execPath, ["-e", "setInterval(() => {}, 1000)"], {',
      '  stdio: "ignore", detached: process.platform === "win32"',
      '})',
      'if (process.platform === "win32") child.unref()',
      'writeFileSync(' + JSON.stringify(startedFile) + ', process.pid + " " + child.pid)',
      'setInterval(() => {}, 1000)'
    ].join('\n'))
    let failure = null
    try {
      await execAntiGravityModelList({ binary: process.execPath, args: [script], timeoutMs: 600 })
    } catch (error) {
      failure = error
    }
    assert.equal(failure?.code, 'anti-gravity-model-cleanup-failed')
    assert.notEqual(String(failure?.message), 'AntiGravity model list timed out')
    assert.match(String(failure?.message), /could not be ended \(terminate-command-failed\)/)
    // The refused tree kill leaves both processes running, so the pids are read
    // as soon as the stand-in has written them.
    assert.ok(await waitUntil(() => existsSync(startedFile)), 'the stand-in never started')
    const pids = readFileSync(startedFile, 'utf8').split(' ').map(Number)
    assert.equal(isRunning(pids[0]), true, 'the probe process should still be running when cleanup failed')
    assert.equal(isRunning(pids[1]), true, 'the descendant should still be running when cleanup failed')
  } finally {
    restore()
    // A failed assertion above must not leave the stand-in or its children behind.
    await killLeftovers(startedFile)
    await rm(dir, { recursive: true, force: true })
  }
})

test('a probe whose parent exits first is not reported as a clean timeout', { skip: WINDOWS_ONLY }, async () => {
  const dir = await tempDir('agy orphan-')
  const startedFile = join(dir, 'started.txt')
  const restore = mockExecFileFailure(Object.assign(new Error('taskkill exited with code 128'), { code: 128 }))
  try {
    const script = join(dir, 'stand-in.mjs')
    // The probe exits by itself while a detached descendant keeps the inherited
    // stdout open, so the request stays pending and the tree kill is refused for
    // the missing parent pid.
    await writeFile(script, [
      'import { spawn } from "node:child_process"',
      'import { writeFileSync } from "node:fs"',
      'const child = spawn(process.execPath, ["-e", "setTimeout(() => {}, 6000)"], {',
      '  stdio: ["ignore", 1, "ignore"], detached: true',
      '})',
      'child.unref()',
      'writeFileSync(' + JSON.stringify(startedFile) + ', process.pid + " " + child.pid)',
      'process.exit(0)'
    ].join('\n'))
    let failure = null
    try {
      await execAntiGravityModelList({ binary: process.execPath, args: [script], timeoutMs: 1200 })
    } catch (error) {
      failure = error
    }
    assert.equal(failure?.code, 'anti-gravity-model-cleanup-failed')
    assert.match(String(failure?.message), /could not be ended \(terminate-command-failed\)/)
    assert.ok(await waitUntil(() => existsSync(startedFile)), 'the stand-in never started')
    const pids = readFileSync(startedFile, 'utf8').split(' ').map(Number)
    assert.ok(await waitUntil(() => !isRunning(pids[0])), 'the probe process should have exited by itself')
    assert.equal(isRunning(pids[1]), true, 'the descendant should still be running when cleanup failed')
  } finally {
    restore()
    // A failed assertion above must not leave the stand-in or its children behind.
    await killLeftovers(startedFile)
    await rm(dir, { recursive: true, force: true })
  }
})

test('a probe that ends on its own is never reported as a cleanup failure', async () => {
  const stdout = await execAntiGravityModelList({
    binary: process.execPath,
    args: ['-e', 'process.stdout.write("gemini-4-neon-high\\tGemini 4 Neon (High)")'],
    timeoutMs: 4000
  })
  assert.equal(stdout, 'gemini-4-neon-high\tGemini 4 Neon (High)')
})

test('a pipe that closes later does not clear a refused tree kill', { skip: WINDOWS_ONLY }, async () => {
  const dir = await tempDir('agy pipe-')
  const startedFile = join(dir, 'started.txt')
  const restore = mockExecFileFailure(Object.assign(new Error('taskkill exited with code 128'), { code: 128 }))
  try {
    const script = join(dir, 'stand-in.mjs')
    // The probe exits by itself. One detached descendant inherits stdout and
    // drops it later, during the cleanup wait; another one never holds the pipe
    // and keeps running, so a late pipe close must not be taken as proof that
    // the whole tree is gone.
    await writeFile(script, [
      'import { spawn } from "node:child_process"',
      'import { writeFileSync } from "node:fs"',
      'const holder = spawn(process.execPath, ["-e", "setTimeout(() => {}, 2250)"], {',
      '  stdio: ["ignore", 1, "ignore"], detached: true',
      '})',
      'const runner = spawn(process.execPath, ["-e", "setTimeout(() => {}, 8500)"], {',
      '  stdio: "ignore", detached: true',
      '})',
      'holder.unref()',
      'runner.unref()',
      'writeFileSync(' + JSON.stringify(startedFile) + ', process.pid + " " + holder.pid + " " + runner.pid)',
      'setTimeout(() => process.exit(0), 200)'
    ].join('\n'))
    let failure = null
    try {
      await execAntiGravityModelList({ binary: process.execPath, args: [script], timeoutMs: 1300 })
    } catch (error) {
      failure = error
    }
    assert.equal(failure?.code, 'anti-gravity-model-cleanup-failed')
    assert.match(String(failure?.message), /could not be ended \(terminate-command-failed\)/)
    assert.ok(await waitUntil(() => existsSync(startedFile)), 'the stand-in never started')
    const pids = readFileSync(startedFile, 'utf8').split(' ').map(Number)
    assert.equal(isRunning(pids[1]), true, 'the pipe holder should still be alive when cleanup is decided')
    assert.equal(isRunning(pids[2]), true, 'the descendant that never held the pipe should still be alive')
  } finally {
    restore()
    // A failed assertion above must not leave the stand-in or its children behind.
    await killLeftovers(startedFile)
    await rm(dir, { recursive: true, force: true })
  }
})

test('the model list uses a short bounded timeout constant', () => {
  assert.ok(ANTI_GRAVITY_MODEL_TIMEOUT_MS > 0 && ANTI_GRAVITY_MODEL_TIMEOUT_MS <= 60000)
})

const PERMISSION_OPTIONS = [
  { optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' },
  { optionId: 'allow-once', name: 'Allow once', kind: 'allow_once' },
  { optionId: 'reject-once', name: 'Reject', kind: 'reject_once' }
]

test('permission decisions never trust a command name and never grant a lasting approval', () => {
  const read = decideAntiGravityPermission({ kind: 'read', rawInput: { file_path: 'a.md' } }, PERMISSION_OPTIONS)
  assert.deepEqual(read, { behavior: 'allow', optionId: 'allow-once', reason: 'read' })
  const think = decideAntiGravityPermission({ kind: 'think' }, PERMISSION_OPTIONS)
  assert.equal(think.optionId, 'allow-once')
  // A proven read-only command is allowed, but only once.
  for (const command of ['git status --porcelain', 'rg -n foo lib', 'codegraph query foo', 'Get-ChildItem -Recurse -File']) {
    const decision = decideAntiGravityPermission({ kind: 'execute', rawInput: { command } }, PERMISSION_OPTIONS)
    assert.equal(decision.behavior, 'allow', command)
    assert.equal(decision.optionId, 'allow-once', command)
    assert.equal(decision.reason, 'execute:read-only', command)
  }
  // ACP permission requests may carry the command in another documented input shape.
  const alternateInputs = [
    { input: { command: 'codegraph callers externalArgsOf' } },
    { arguments: { command: 'codegraph callers externalArgsOf' } },
    { parameters: { command: 'codegraph callers externalArgsOf' } },
    { params: { command: 'codegraph callers externalArgsOf' } },
    { rawInput: 'codegraph callers externalArgsOf' },
    { rawInput: '{"command":"codegraph callers externalArgsOf"}' }
  ]
  for (const input of alternateInputs) {
    const decision = decideAntiGravityPermission({ kind: 'execute', ...input }, PERMISSION_OPTIONS)
    assert.equal(decision.behavior, 'allow', JSON.stringify(input))
    assert.equal(decision.optionId, 'allow-once', JSON.stringify(input))
  }
  // Everything unproven is refused with the precise reason.
  const unproven = [
    ['git status && rm -rf .', 'execute:chaining'],
    ['rg foo > out.txt', 'execute:redirection'],
    ['C:' + String.fromCharCode(92) + 'tools' + String.fromCharCode(92) + 'rg.exe -n x', 'execute:disallowed-command'],
    ['cmd /c dir', 'execute:disallowed-command'],
    ['rg --pre cat foo', 'execute:disallowed-option']
  ]
  for (const [command, reason] of unproven) {
    const decision = decideAntiGravityPermission({ kind: 'execute', rawInput: { command } }, PERMISSION_OPTIONS)
    assert.equal(decision.behavior, 'deny', command)
    assert.equal(decision.optionId, 'reject-once', command)
    assert.equal(decision.reason, reason, command)
  }
  // An execute call without any command cannot be proven, so it is refused.
  assert.equal(decideAntiGravityPermission({ kind: 'execute', rawInput: {} }, PERMISSION_OPTIONS).reason, 'execute:missing-command')
  // A read tool that carries a command is a shell call in disguise.
  assert.equal(decideAntiGravityPermission({ kind: 'read', rawInput: { command: 'cat a.md' } }, PERMISSION_OPTIONS).reason, 'read:command')
  for (const kind of ['edit', 'delete', 'move', 'fetch', 'switch_mode', 'other', '', undefined]) {
    assert.equal(decideAntiGravityPermission({ kind }, PERMISSION_OPTIONS).behavior, 'deny', String(kind))
  }
  // Without a one-shot allow option there is no way to say yes.
  const noAllowOnce = decideAntiGravityPermission(
    { kind: 'read', rawInput: { file_path: 'a.md' } },
    [{ optionId: 'allow-always', name: 'Allow always', kind: 'allow_always' }]
  )
  assert.deepEqual(noAllowOnce, { behavior: 'deny', optionId: '', reason: 'no-allow-option' })
  // An offered remembered approval never becomes the chosen one.
  const remembered = decideAntiGravityPermission({ kind: 'execute', rawInput: { command: 'git status' } }, PERMISSION_OPTIONS)
  assert.equal(remembered.optionId, 'allow-once')
})

test('read-only command verification allows the documented read commands', () => {
  const allowed = [
    'Get-ChildItem -Recurse -File',
    'gci -Path src -Filter *.ts',
    'dir /s /b',
    'ls -la',
    'Get-Content a.md -TotalCount 20',
    'cat -n a.md',
    'type a.md',
    'Select-String -Pattern foo -Path a.md',
    'rg -n "foo|bar" lib',
    'rg --glob=*.md foo',
    'rg -ni -C3 foo',
    'grep -rn foo lib',
    'grep --include=*.ts -n foo lib',
    'findstr /s /c:foo x',
    'codegraph query foo',
    'codegraph callers foo -j',
    'git status --porcelain',
    'git -C repo log --oneline -20',
    'git --no-pager diff --stat',
    'git ls-files -z',
    'git rev-parse HEAD',
    'Get-ChildItem -Recurse | Select-Object -First 10',
    'Get-Content a.md | Measure-Object -Line',
    'Get-ChildItem | Sort-Object -Property Name',
    'rg foo lib | Select-String bar',
    'rg -l foo lib | sort -u',
    'git ls-files | sort -rn',
    'git log --pretty=oneline',
    'git diff --submodule=short',
    'git diff -M',
    'git log -n 5',
    'grep --color=never foo',
    'rg "foo$" lib'
  ]
  for (const command of allowed) {
    assert.deepEqual(verifyReadOnlyCommand(command), { ok: true, reason: 'execute:read-only' }, command)
  }
})

test('read-only command verification refuses chaining, redirection, expansion and unknown programs', () => {
  const refused = [
    [undefined, 'execute:missing-command'],
    [42, 'execute:missing-command'],
    ['', 'execute:missing-command'],
    ['   ', 'execute:missing-command'],
    ['git status && rm -rf .', 'execute:chaining'],
    ['rg foo ; rm x', 'execute:chaining'],
    ['rg foo & whoami', 'execute:chaining'],
    ['rg foo\r\nrm x', 'execute:chaining'],
    ['rg foo > out.txt', 'execute:redirection'],
    ['rg foo 2>&1', 'execute:redirection'],
    ['cat < a.md', 'execute:redirection'],
    ['rg $(whoami)', 'execute:unverifiable'],
    ['rg ' + String.fromCharCode(96) + 'whoami' + String.fromCharCode(96), 'execute:unverifiable'],
    ['rg "${HOME}" lib', 'execute:unverifiable'],
    ['Get-ChildItem | Where-Object { $_.Name }', 'execute:unverifiable'],
    ['rg "unclosed', 'execute:unparseable'],
    ['rg a | | rg b', 'execute:unparseable'],
    ['rg a | cat | cat | cat | cat', 'execute:disallowed-pipe'],
    ['rg foo | Out-File x', 'execute:disallowed-pipe'],
    ['rg foo | Tee-Object x', 'execute:disallowed-pipe'],
    ['powershell -c dir', 'execute:disallowed-command'],
    ['pwsh -Command dir', 'execute:disallowed-command'],
    ['cmd /c dir', 'execute:disallowed-command'],
    ['bash -c dir', 'execute:disallowed-command'],
    ['node -e 1', 'execute:disallowed-command'],
    ['python -c 1', 'execute:disallowed-command'],
    ['rm -rf .', 'execute:disallowed-command'],
    ['./git status', 'execute:disallowed-command'],
    ['"git" status', 'execute:disallowed-command'],
    ['codegraph init', 'execute:disallowed-command'],
    ['codegraph sync', 'execute:disallowed-command'],
    ['rg ' + String.fromCharCode(92) + "';rm -rf .;echo" + String.fromCharCode(92) + "'", 'execute:unverifiable'],
    ['rg ' + String.fromCharCode(92) + '" ; rm -rf . ; # "', 'execute:unverifiable'],
    ['rg “\'$(Set-Content pwned.txt hi)\'”', 'execute:unverifiable'],
    ['rg ^" & del /q a.md & rem "', 'execute:unverifiable'],
    ["rg ' ; rm -rf . ; # '", 'execute:unverifiable'],
    ['rg –version', 'execute:unverifiable'],
    ['rg ' + String.fromCharCode(92) + '--pre=evil foo', 'execute:unverifiable'],
    ['git diff ' + String.fromCharCode(92) + '--output=pwned.txt', 'execute:unverifiable'],
    ['rg foo\u00A0--pre=evil\u00A0.', 'execute:unverifiable'],
    ['git diff HEAD\u00A0--output=pwned.txt', 'execute:unverifiable'],
    ['rg foo | sort -bottom -', 'execute:disallowed-option'],
    ['git ls-files | sort -bottom package.json', 'execute:disallowed-option'],
    ['rg \'"\' " && del /q a.md & rem "', 'execute:unverifiable'],
    ['rg %COMSPEC%', 'execute:unverifiable'],
    ['rg !', 'execute:unverifiable'],
    ['rg a" ; Set-Content pwned.txt hi ; #"', 'execute:unverifiable'],
    ["rg 'a --pre=evil x' package.json", 'execute:unverifiable'],
    ["git diff 'a --output=pwned.txt --'", 'execute:unverifiable'],
    ['type package.json | sort /o pwned.txt', 'execute:disallowed-argument'],
    ['type package.json | sort /output pwned.txt', 'execute:disallowed-argument'],
    ['rg foo\u200Bbar', 'execute:unverifiable'],
    ['rg foo\uFEFFbar', 'execute:unverifiable'],
    ['git -c core.pager=evil log', 'execute:disallowed-option'],
    ['git --exec-path=/tmp log', 'execute:disallowed-option'],
    ['git --work-tree=/tmp status', 'execute:disallowed-option'],
    ['git diff --submodule --output=x', 'execute:disallowed-option'],
    ['git log --pretty --output=x', 'execute:disallowed-option'],
    ['git diff --submodule --ext-diff', 'execute:disallowed-option'],
    ['git diff -Mn --output=pwned.txt', 'execute:disallowed-option'],
    ['git log -Mn --output=pwned.txt', 'execute:disallowed-option'],
    ['git show -Mn --output=pwned.txt', 'execute:disallowed-option'],
    ['git diff -Mn --ext-diff', 'execute:disallowed-option'],
    ['grep --color --unknown', 'execute:disallowed-option'],
    ['git diff --output=x', 'execute:disallowed-option'],
    ['git log --exec=evil', 'execute:disallowed-option'],
    ['rg --pre cat foo', 'execute:disallowed-option'],
    ['rg --pre=cat foo', 'execute:disallowed-option'],
    ['rg --generate foo', 'execute:disallowed-option'],
    ['rg --totally-unknown foo', 'execute:disallowed-option'],
    ['grep --totally-unknown foo', 'execute:disallowed-option'],
    ['Get-ChildItem -OutVariable x', 'execute:disallowed-option'],
    ['Get-Content a.md -Wait', 'execute:disallowed-option'],
    ['rg -A', 'execute:missing-option-value'],
    ['git -C', 'execute:missing-option-value']
  ]
  for (const [command, reason] of refused) {
    const verdict = verifyReadOnlyCommand(command)
    assert.equal(verdict.ok, false, String(command))
    assert.equal(verdict.reason, reason, String(command))
  }
})

test('a denial reason is attributed to the tool category it really belongs to', () => {
  for (const reason of ['kind-edit', 'kind-delete', 'kind-move']) {
    assert.equal(classifyAntiGravityDenial(reason), 'write', reason)
    assert.match(describeAntiGravityDenial(reason), /^写入类工具拒绝/)
  }
  for (const reason of ['execute:chaining', 'execute:read-only', 'read:command', 'search:command']) {
    assert.equal(classifyAntiGravityDenial(reason), 'command', reason)
    assert.match(describeAntiGravityDenial(reason), /^只读命令拒绝/)
  }
  for (const reason of ['kind-fetch', 'kind-switch_mode', 'kind-other', 'kind-unknown', 'no-allow-option', undefined]) {
    assert.equal(classifyAntiGravityDenial(reason), 'other', String(reason))
    assert.match(describeAntiGravityDenial(reason), /^非只读工具拒绝/)
  }
})

test('the session target splits a full model id and lets an explicit effort win', () => {
  assert.deepEqual(ANTI_GRAVITY_THOUGHT_LEVELS, ['low', 'medium', 'high', 'xhigh'])
  assert.deepEqual(resolveAntiGravitySessionTarget({}), {
    ok: true, baseModel: '', suffixTier: '', thoughtLevel: '', source: 'native', overriddenSuffix: ''
  })
  // A model without a depth suffix is a model, not a family: nothing is guessed.
  assert.deepEqual(resolveAntiGravitySessionTarget({ model: 'gemini-4-neon' }), {
    ok: true, baseModel: 'gemini-4-neon', suffixTier: '', thoughtLevel: '', source: 'native', overriddenSuffix: ''
  })
  assert.deepEqual(resolveAntiGravitySessionTarget({ model: 'gemini-pro-orchestrator' }), {
    ok: true, baseModel: 'gemini-pro-orchestrator', suffixTier: '', thoughtLevel: '', source: 'native', overriddenSuffix: ''
  })
  // Every supported depth splits off the model id.
  for (const tier of ANTI_GRAVITY_THOUGHT_LEVELS) {
    assert.deepEqual(resolveAntiGravitySessionTarget({ model: 'gemini-4-neon-' + tier }), {
      ok: true, baseModel: 'gemini-4-neon', suffixTier: tier, thoughtLevel: tier, source: 'model-suffix', overriddenSuffix: ''
    })
  }
  // A literal id the session publishes is never split, even if it ends in a word
  // that also names a depth.
  assert.deepEqual(resolveAntiGravitySessionTarget({
    model: 'gemini-4-neon-high', advertisedModels: ['gemini-4-neon-high']
  }), {
    ok: true, baseModel: 'gemini-4-neon-high', suffixTier: '', thoughtLevel: '', source: 'native', overriddenSuffix: ''
  })
  // An explicit effort wins over the suffix and the override is reported.
  assert.deepEqual(resolveAntiGravitySessionTarget({ model: 'gemini-4-neon-low', effort: 'xhigh' }), {
    ok: true, baseModel: 'gemini-4-neon', suffixTier: 'low', thoughtLevel: 'xhigh', source: 'effort', overriddenSuffix: 'low'
  })
  assert.deepEqual(resolveAntiGravitySessionTarget({ effort: 'medium' }), {
    ok: true, baseModel: '', suffixTier: '', thoughtLevel: 'medium', source: 'effort', overriddenSuffix: ''
  })
  // A depth the ACP surface does not publish is refused instead of downgraded.
  for (const effort of ['max', 'ultra', 'MAX']) {
    const refused = resolveAntiGravitySessionTarget({ effort })
    assert.equal(refused.ok, false, effort)
    assert.equal(refused.problem, 'unsupported-effort', effort)
    assert.match(refused.message, /不会自动降档/)
  }
  const suffixMax = resolveAntiGravitySessionTarget({ model: 'gemini-4-neon-max' })
  assert.equal(suffixMax.ok, false)
  assert.equal(suffixMax.problem, 'unsupported-thought-level')
  // An unknown suffix is not a depth, so the whole id stays the model.
  assert.deepEqual(resolveAntiGravitySessionTarget({ model: 'gemini-4-neon-ultra' }), {
    ok: true, baseModel: 'gemini-4-neon-ultra', suffixTier: '', thoughtLevel: '', source: 'native', overriddenSuffix: ''
  })
})

test('a refused call masks the credential carried by a string command', () => {
  const call = { kind: 'execute', rawInput: 'curl -H "authorization: Bearer sk-canary-42" https://example.invalid' }
  const described = describeRefusedToolCall(call)
  assert.equal(described.toolKind, 'execute')
  assert.equal(described.inputPreview.includes('sk-canary-42'), false)
  assert.equal(described.inputPreview.includes('***'), true)
  // The command around the secret is still quoted, so the preview stays usable.
  assert.match(described.inputPreview, /curl -H/)
})

test('a structured result is recovered from the last intact message', () => {
  const result = { verdict: 'pass', findings: [] }
  const body = JSON.stringify(result, null, 2)
  // Plain text is the result itself.
  assert.deepEqual(parseAntiGravityStructuredResult(body), { ok: true, value: result })
  // A fenced block after an explanation wins over the explanation.
  const fenced = 'I could not run that { not json.\n\n' + '`'.repeat(3) + 'json\n' + body + '\n' + '`'.repeat(3) + '\n'
  assert.deepEqual(parseAntiGravityStructuredResult(fenced), { ok: true, value: result })
  // A later untagged block is still found when no JSON-tagged one exists.
  const untagged = 'intro { broken\n\n' + '`'.repeat(3) + '\n' + body + '\n' + '`'.repeat(3) + '\n'
  assert.deepEqual(parseAntiGravityStructuredResult(untagged), { ok: true, value: result })
  // An unbalanced brace in the explanation does not hide a complete object.
  assert.deepEqual(parseAntiGravityStructuredResult('first { oops\n' + body), { ok: true, value: result })
  // A brace inside a JSON string neither ends nor unbalances the scan.
  const bracesInString = JSON.stringify({ detail: 'a { b } c', verdict: 'pass', findings: [] }, null, 2)
  assert.deepEqual(parseAntiGravityStructuredResult('note\n' + bracesInString), {
    ok: true, value: { detail: 'a { b } c', verdict: 'pass', findings: [] }
  })
  // The design body may itself contain a JSON code fence: the last block wins.
  const design = { verdict: 'pass', findings: [], designMd: '正文\n\n' + '`'.repeat(3) + 'json\n{"inner":true}\n' + '`'.repeat(3) + '\n' }
  const withDesign = 'chatter\n\n' + '`'.repeat(3) + 'json\n' + JSON.stringify(design, null, 2) + '\n' + '`'.repeat(3) + '\n'
  assert.deepEqual(parseAntiGravityStructuredResult(withDesign), { ok: true, value: design })
  // Nothing usable is reported instead of guessed at.
  assert.deepEqual(parseAntiGravityStructuredResult(''), { ok: false, reason: 'empty' })
  assert.deepEqual(parseAntiGravityStructuredResult('no json here'), { ok: false, reason: 'unparsable' })
})

test('a comment that hides a trailing comma is repaired by the second pass', () => {
  assert.deepEqual(parseAntiGravityStructuredResult('{"a":1,//注释\n}'), { ok: true, value: { a: 1 } })
})

test('a candidate that already parses is returned without any repair', () => {
  // Every repair in the chain would rewrite this text if it ran before the parse.
  const text = JSON.stringify({ note: '“引用” 与 a,b', path: 'a//b' })
  assert.deepEqual(parseAntiGravityStructuredResult(text), {
    ok: true, value: { note: '“引用” 与 a,b', path: 'a//b' }
  })
})

test('structured result selection keeps the root object and honors the schema', () => {
  const expected = { designMd: 'real', design: {}, items: Array.from({ length: 40 }, (_, id) => ({ id })) }
  const body = JSON.stringify(expected)
  const validate = (value) => value?.designMd === 'real' && value?.design !== undefined
  // Forty nested objects do not consume the scan budget for the root object.
  assert.deepEqual(parseAntiGravityStructuredResult('explanation\n' + body, validate), { ok: true, value: expected })
  // Quotes in the explanation are not JSON string state for the result.
  assert.deepEqual(parseAntiGravityStructuredResult('an unmatched " quote\n' + body, validate), { ok: true, value: expected })
  // A parseable example block cannot win over the later schema-valid result.
  const example = '```json\n{"note":"example only"}\n```\n'
  assert.deepEqual(parseAntiGravityStructuredResult(example + body, validate), { ok: true, value: expected })
  const outer = '```json\n' + body + '\n```\n'
  assert.deepEqual(parseAntiGravityStructuredResult(example + outer, validate), { ok: true, value: expected })
  const crlfExample = '```json\r\n{"note":"example only"}\r\n```\r\n\r\n'
  const crlfOuter = '```json\r\n' + body + '\r\n```'
  assert.deepEqual(parseAntiGravityStructuredResult(crlfExample + crlfOuter, validate), { ok: true, value: expected })
  const invalidOuter = 'Tool failed with { reason\n' + body + '\n(end })'
  assert.deepEqual(parseAntiGravityStructuredResult(invalidOuter, validate), { ok: true, value: expected })
})

test('an async result validator is refused before the task starts', async () => {
  await assert.rejects(
    () => compileAntiGravitySchema({ $async: true, type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }),
    /异步校验/
  )
  const validate = await compileAntiGravitySchema({ type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } })
  assert.equal(validateAntiGravityResult(validate, { ok: true }), null)
  // The refused field is named together with what the validator said about it.
  assert.deepEqual(validateAntiGravityResult(validate, {}), [
    { path: '(root)', rule: 'required', detail: '缺少必填项：ok' }
  ])
})

test('a validator that answers with a Promise is reported instead of judged', () => {
  const rejecting = () => Promise.reject(new Error('async validation'))
  assert.deepEqual(validateAntiGravityResult(rejecting, { ok: true }), [{ path: '(root)', rule: 'async-validator' }])
})

test('a direct exit is never proof that the whole tree ended, and an unkillable child is not either', async () => {
  const exited = await terminateProcessTree({ pid: 4242, exitCode: 0, signalCode: null, once() {} }, { graceMs: 20, waitMs: 20 })
  assert.deepEqual(exited, { cleaned: false, reason: 'process-already-exited' })
  const stubborn = {
    pid: 2147483646,
    exitCode: null,
    signalCode: null,
    once() {},
    kill() { throw new Error('no such process') }
  }
  const outcome = await terminateProcessTree(stubborn, { graceMs: 20, waitMs: 20 })
  assert.equal(outcome.cleaned, false, JSON.stringify(outcome))
})
