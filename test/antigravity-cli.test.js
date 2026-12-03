import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { readFileSync } from 'node:fs'
import { chmod, mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import test from 'node:test'
import {
  ANTI_GRAVITY_MODEL_TIMEOUT_MS, DEFAULT_ANTI_GRAVITY_MODEL_LABEL,
  compileAntiGravitySchema, decideAntiGravityPermission,
  execAntiGravityModelList, parseAntiGravityModelList, readAntiGravityModelOptions, readAntiGravitySettingsStatus,
  resolveAntiGravityBinary, resolveAntiGravityConfigPath, terminateProcessTree, validateAntiGravityResult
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
      await execAntiGravityModelList({ binary: process.execPath, args: [script], timeoutMs: 1500 })
    } catch (error) {
      failure = error
    }
    assert.match(String(failure?.message ?? ''), /timed out/)
    // Read and check synchronously the instant the promise settles: the call
    // must not hand back while a descendant is still alive.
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
    const pids = readFileSync(startedFile, 'utf8').split(' ').map(Number)
    assert.equal(isRunning(pids[0]), true, 'the probe process should still be running when cleanup failed')
    assert.equal(isRunning(pids[1]), true, 'the descendant should still be running when cleanup failed')
  } finally {
    restore()
    // Read the pids again so a failed assertion above cannot leave them behind.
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
    const pids = readFileSync(startedFile, 'utf8').split(' ').map(Number)
    assert.equal(isRunning(pids[0]), false, 'the probe process should have exited by itself')
    assert.equal(isRunning(pids[1]), true, 'the descendant should still be running when cleanup failed')
  } finally {
    restore()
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
    const pids = readFileSync(startedFile, 'utf8').split(' ').map(Number)
    assert.equal(isRunning(pids[1]), true, 'the pipe holder should still be alive when cleanup is decided')
    assert.equal(isRunning(pids[2]), true, 'the descendant that never held the pipe should still be alive')
  } finally {
    restore()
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
  // A shell call is refused whatever it points at, including a plain status query.
  for (const command of ['git status --porcelain', 'rg -n x', 'codegraph query a', 'C:\tools\rg.exe -n x']) {
    const decision = decideAntiGravityPermission({ kind: 'execute', rawInput: { command } }, PERMISSION_OPTIONS)
    assert.equal(decision.behavior, 'deny', command)
    assert.equal(decision.optionId, 'reject-once', command)
    assert.equal(decision.reason, 'execute:unverifiable', command)
  }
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
})

test('an async result validator is refused before the task starts', async () => {
  await assert.rejects(
    () => compileAntiGravitySchema({ $async: true, type: 'object', properties: { ok: { type: 'boolean' } }, required: ['ok'] }),
    /异步校验/
  )
  const validate = await compileAntiGravitySchema({ type: 'object', required: ['ok'], properties: { ok: { type: 'boolean' } } })
  assert.equal(validateAntiGravityResult(validate, { ok: true }), null)
  assert.deepEqual(validateAntiGravityResult(validate, {}), [{ path: '(root)', rule: 'required' }])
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
