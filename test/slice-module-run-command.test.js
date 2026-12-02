import test from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join } from 'node:path'
import { runCommand, summarizeLog } from '../lib/slice-module/run-command.js'

async function workDir(t) {
  const dir = await mkdtemp(join(tmpdir(), 'slice-module-run-'))
  t.after(async () => {
    await rm(dir, { recursive: true, force: true })
  })
  return dir
}

function toSlash(value) {
  return String(value ?? '').replace(/\\/g, '/')
}

function commandFor(scriptPath) {
  return '"' + process.execPath + '" "' + scriptPath + '"'
}

function countOf(text, word) {
  return String(text).split(word).length - 1
}

test('records a passing command and writes its output to the log', async (t) => {
  const dir = await workDir(t)
  const script = join(dir, 'ok.js')
  await writeFile(script, 'console.log("all good")\nprocess.exit(0)\n', 'utf8')
  const logPath = join(dir, 'logs', 'unit.log')

  const record = await runCommand({
    name: ' unit ',
    command: commandFor(script),
    cwd: dir,
    logPath
  })

  assert.equal(record.name, 'unit')
  assert.equal(record.exitCode, 0)
  assert.equal(record.timedOut, false)
  assert.equal(record.cwd, toSlash(dir))
  assert.equal(record.logPath, toSlash(logPath))
  assert.ok(Number.isInteger(record.durationMs))
  assert.ok(record.durationMs >= 0)
  assert.match(record.startedAt, /^\d{4}-\d{2}-\d{2}T\d{2}:\d{2}:\d{2}/)
  assert.ok(record.summary.includes('all good'))
  const log = await readFile(logPath, 'utf8')
  assert.ok(log.includes('all good'))
})

test('records a failing command with its error output', async (t) => {
  const dir = await workDir(t)
  const script = join(dir, 'fail.js')
  await writeFile(script, 'console.error("error: boom")\nprocess.exit(3)\n', 'utf8')
  const logPath = join(dir, 'logs', 'unit.log')

  const record = await runCommand({
    name: 'unit',
    command: commandFor(script),
    cwd: dir,
    logPath
  })

  assert.equal(record.exitCode, 3)
  assert.equal(record.timedOut, false)
  assert.ok(record.summary.includes('error: boom'))
  assert.equal(countOf(record.summary, 'error: boom'), 1, 'the error line is repeated in the summary')
  const log = await readFile(logPath, 'utf8')
  assert.ok(log.includes('error: boom'))
})

function isAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return false
  }
}

async function untilGone(pid) {
  for (let attempt = 0; attempt < 30; attempt += 1) {
    if (!isAlive(pid)) return true
    await new Promise((resolve) => {
      setTimeout(resolve, 100)
    })
  }
  return false
}

test('kills a command that runs past its time limit', async (t) => {
  const dir = await workDir(t)
  const script = join(dir, 'slow.js')
  const pidPath = join(dir, 'slow.pid')
  await writeFile(script, [
    'const fs = require("node:fs")',
    'fs.writeFileSync(' + JSON.stringify(pidPath) + ', String(process.pid))',
    'console.log("started")',
    'setTimeout(() => {}, 60000)',
    ''
  ].join('\n'), 'utf8')
  const logPath = join(dir, 'logs', 'slow.log')

  const record = await runCommand({
    name: 'slow',
    command: commandFor(script),
    cwd: dir,
    timeoutMinutes: 0.02,
    logPath
  })

  assert.equal(record.timedOut, true)
  assert.equal(record.exitCode, null)
  assert.ok(record.durationMs >= 900, 'stopped too early: ' + record.durationMs)
  assert.ok(record.durationMs < 20000, 'stopped too late: ' + record.durationMs)

  const log = await readFile(logPath, 'utf8')
  assert.ok(log.includes('started'), 'the log lost what the command printed before the timeout')

  // The command runs under a shell, so its own process is a grandchild: finding it gone proves the
  // whole tree was killed rather than just the shell.
  const childPid = Number(await readFile(pidPath, 'utf8'))
  assert.ok(Number.isInteger(childPid) && childPid > 0)
  assert.equal(await untilGone(childPid), true, 'the command process is still running')
})

test('waits for a long command instead of cutting it short', async (t) => {
  const dir = await workDir(t)
  const script = join(dir, 'long.js')
  await writeFile(script, [
    'let tick = 0',
    'const timer = setInterval(() => {',
    '  tick += 1',
    '  console.log("tick " + tick)',
    '  if (tick === 20) {',
    '    clearInterval(timer)',
    '    console.log("final line reached")',
    '    process.exit(0)',
    '  }',
    '}, 1000)',
    ''
  ].join('\n'), 'utf8')
  const logPath = join(dir, 'logs', 'long.log')

  const record = await runCommand({
    name: 'long',
    command: commandFor(script),
    cwd: dir,
    timeoutMinutes: 1,
    logPath
  })

  assert.equal(record.timedOut, false)
  assert.equal(record.exitCode, 0, 'the real exit code was lost')
  assert.ok(record.durationMs >= 19000, 'the command was cut short: ' + record.durationMs)
  const log = await readFile(logPath, 'utf8')
  assert.ok(log.includes('final line reached'), 'the log lost the last line the command printed')
})

test('rejects missing arguments', async () => {
  await assert.rejects(() => runCommand({ command: 'x', cwd: '/', logPath: '/tmp/x.log' }), /name/)
  await assert.rejects(() => runCommand({ name: 'x', cwd: '/', logPath: '/tmp/x.log' }), /command/)
  await assert.rejects(() => runCommand({ name: 'x', command: 'x', logPath: '/tmp/x.log' }), /cwd/)
  await assert.rejects(() => runCommand({ name: 'x', command: 'x', cwd: '/' }), /logPath/)
  await assert.rejects(
    () => runCommand({ name: 'x', command: 'x', cwd: '/', logPath: '/tmp/x.log', timeoutMinutes: 0 }),
    /timeoutMinutes/
  )
})

test('summarizes error lines first and then the tail', () => {
  assert.equal(summarizeLog(['ok', 'error: bad', 'done']), 'error: bad\n\nok\ndone')
  assert.equal(summarizeLog(['line1', 'line2']), 'line1\nline2')
  assert.equal(summarizeLog([]), '（没有输出）')
})

test('lists each collected error line once', () => {
  const summary = summarizeLog(['start', 'error: boom', 'end'], ['error: boom'])
  assert.equal(summary, 'error: boom\n\nstart\nend')
  assert.equal(countOf(summary, 'error: boom'), 1)
})

test('caps the summary at twenty error lines and twenty tail lines', () => {
  const lines = [
    ...Array.from({ length: 25 }, (_, index) => 'error ' + index),
    ...Array.from({ length: 25 }, (_, index) => 'line ' + index)
  ]
  const rows = summarizeLog(lines).split('\n')
  assert.equal(rows[0], 'error 0')
  assert.equal(rows[19], 'error 19')
  assert.equal(rows[20], '')
  assert.equal(rows[21], 'line 5')
  assert.equal(rows.length, 41)
})

test('keeps the summary within four thousand characters', () => {
  const lines = Array.from({ length: 25 }, (_, index) => 'error ' + index + ' ' + 'x'.repeat(190))
  const summary = summarizeLog(lines)
  assert.ok(summary.length <= 4000, 'summary too long: ' + summary.length)
  assert.ok(summary.startsWith('error 0'), 'error block must stay first')
})

test('a command leaves no abort listener behind on a shared signal', async (t) => {
  const dir = await workDir(t)
  const first = join(dir, 'first.js')
  await writeFile(first, 'console.log("quick")\nprocess.exit(0)\n', 'utf8')
  const controller = new AbortController()
  const record = await runCommand({
    name: '第一条',
    command: commandFor(first),
    cwd: dir,
    logPath: join(dir, 'logs', 'first.log'),
    signal: controller.signal
  })
  assert.equal(record.passed, true)
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])

  // The second command gets the same signal; aborting it must not reach the finished first one.
  const second = join(dir, 'second.js')
  await writeFile(second, 'setTimeout(() => {}, 60000)\n', 'utf8')
  const pending = runCommand({
    name: '第二条',
    command: commandFor(second),
    cwd: dir,
    logPath: join(dir, 'logs', 'second.log'),
    signal: controller.signal
  })
  controller.abort('手动停止')
  const cancelled = await pending
  assert.equal(cancelled.cancelled, true)
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
})

test('a missing library is a real failure, a locked build output is a lock hint', async (t) => {
  const dir = await workDir(t)
  const libraryError = join(dir, 'lib.js')
  await writeFile(libraryError, 'console.error(\'LINK : fatal error LNK1104: cannot open file "third_party.lib"\')\nprocess.exit(1)\n', 'utf8')
  const library = await runCommand({
    name: '缺库', command: commandFor(libraryError), cwd: dir, logPath: join(dir, 'logs', 'lib.log')
  })
  assert.equal(library.passed, false)
  assert.deepEqual(library.lockHints, [])

  const outputError = join(dir, 'output.js')
  await writeFile(outputError, 'console.error(\'LINK : fatal error LNK1104: cannot open file "Game.exe"\')\nprocess.exit(1)\n', 'utf8')
  const output = await runCommand({
    name: '输出被占', command: commandFor(outputError), cwd: dir, logPath: join(dir, 'logs', 'output.log')
  })
  assert.equal(output.passed, false)
  assert.equal(output.lockHints.length, 1)
  assert.ok(output.lockHints[0].includes('Game.exe'))

  const usedBy = join(dir, 'used.js')
  await writeFile(usedBy, 'console.error(\'LNK1168: cannot open a.obj for writing; being used by another process\')\nprocess.exit(1)\n', 'utf8')
  const locked = await runCommand({
    name: '被占用', command: commandFor(usedBy), cwd: dir, logPath: join(dir, 'logs', 'used.log')
  })
  assert.equal(locked.lockHints.length, 1)
})

test('only five lines of lock hints are kept', async (t) => {
  const dir = await workDir(t)
  const script = join(dir, 'many.js')
  const lines = Array.from({ length: 12 }, (_, index) => `console.error("file${index}.exe being used by another process")`)
  await writeFile(script, `${lines.join('\n')}\nprocess.exit(1)\n`, 'utf8')
  const record = await runCommand({
    name: '很多条', command: commandFor(script), cwd: dir, logPath: join(dir, 'logs', 'many.log')
  })
  assert.equal(record.lockHints.length, 5)
})
