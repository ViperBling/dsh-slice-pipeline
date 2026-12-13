/**
 * The bounded codegraph lookup and the interface rules that decide whether an increment round stays
 * an increment. Everything here runs without a real index: a fake `codegraph` executable or an
 * injected lookup stands in, so the tests do not depend on what is installed on the machine.
 */

import test from 'node:test'
import assert from 'node:assert/strict'
import { getEventListeners } from 'node:events'
import { chmod, readFile, writeFile } from 'node:fs/promises'
import { delimiter, join } from 'node:path'
import {
  callersOf, collectCallers, definitionNameOf, symbolsFromPatch
} from '../lib/slice-module/codegraph.js'
import { detectInterfaceChange, renderIncrementPackage } from '../lib/slice-module/review-pack.js'
import { callersAreUnknown, decideReviewScope, reviewRender } from '../lib/slice-module/review-actions.js'
import {
  commitAll, gitOutput, initRepo, makeLegacySlice, reviewFinding, reviewResult, runFixtureSetup, tempDir,
  withFakeCodegraph, writeDelivery, writeFileIn, writeReview
} from './helpers/slice-module.js'
import {
  CONFIG, EXEC, PLUGIN_ROOT, claimTask, completeTask, resultPathOf, setupWorld, startAndConfirm
} from './helpers/flow-world.js'

/** One unified-diff hunk entry: the marker and the line after it. */
function hunkLine(marker, text) {
  return `${marker}${text}`
}

/**
 * Build a plain unified diff from a few file changes.
 * @param files - `[{ path, header?, lines: string[] }]`; `lines` already carry their ` ` / `+` / `-`
 *   marker and the header is the text after the second `@@`
 * @returns patch text
 */
function makePatch(files) {
  let text = ''
  for (const file of files) {
    text += `diff --git a/${file.path} b/${file.path}\n--- a/${file.path}\n+++ b/${file.path}\n`
    text += `@@ -1,4 +1,4 @@${file.header === undefined ? '' : ` ${file.header}`}\n`
    for (const line of file.lines) text += `${line}\n`
  }
  return text
}

/** Put a `codegraph` stand-in on PATH that writes its own pid and then sleeps. */
async function withSleepingCodegraph(t, { sleepSeconds = 30 } = {}) {
  const dir = await tempDir(t, 'sleep-codegraph-')
  const script = join(dir, 'codegraph')
  const pidFile = join(dir, 'pid')
  await writeFile(script, [
    '#!/bin/sh',
    '# Setup probe: exit 0 before writing the pid (see runFixtureSetup).',
    '[ "$1" = "--setup-only" ] && exit 0',
    `echo $$ > "${pidFile}"`,
    `sleep ${sleepSeconds}`,
    ''
  ].join('\n'), 'utf8')
  await chmod(script, 0o755)
  await runFixtureSetup(script)
  const previous = process.env.PATH ?? ''
  process.env.PATH = `${dir}${delimiter}${previous}`
  t?.after?.(() => {
    process.env.PATH = previous
  })
  return { dir, pidFile }
}

/** Whether a process id still exists. */
function processExists(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch {
    return false
  }
}

/** Wait until a process is gone; false when it is still there at the deadline. */
async function waitUntilGone(pid, timeoutMs = 3000) {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (!processExists(pid)) return true
    await new Promise((resolve) => setTimeout(resolve, 25))
  }
  return !processExists(pid)
}

test('a symbol that is not a plain name is refused before any process starts', async () => {
  for (const symbol of ['', 'Foo Bar', 'foo;rm -rf /', '1bad', 'foo-bar']) {
    const answer = await callersOf(symbol, { root: '/tmp' })
    assert.equal(answer.ok, false)
    assert.equal(answer.errorKind, 'invalid-symbol', symbol)
    assert.deepEqual(answer.callers, [])
  }
})

test('a good answer is parsed into the caller list the package prints', async (t) => {
  await withFakeCodegraph(t, {
    Save: {
      stdout: JSON.stringify({
        callers: [
          { name: 'main', filePath: 'src/main.js', startLine: 7 },
          { name: 'panel', filePath: 'src/panel.js', startLine: 12 }
        ]
      }),
      code: 0
    }
  })
  const answer = await callersOf('Save', { root: '/tmp', timeoutMs: 4000 })
  assert.equal(answer.ok, true)
  assert.equal(answer.errorKind, null)
  assert.equal(answer.reason, null)
  assert.deepEqual(answer.callers, [
    { name: 'main', file: 'src/main.js', line: 7 },
    { name: 'panel', file: 'src/panel.js', line: 12 }
  ])
})

test('a symbol missing from an existing index is told apart from an unusable command', async (t) => {
  await withFakeCodegraph(t, {
    Missing: { stdout: '', stderr: 'Symbol Missing not found', code: 1 },
    Broken: { stdout: '', stderr: 'codegraph: index not found, run codegraph init', code: 1 },
    'No command': { stdout: '', stderr: '/bin/sh: codegraph: command not found', code: 127 }
  })
  const missing = await callersOf('Missing', { root: '/tmp', timeoutMs: 4000 })
  // One absent symbol is not a broken repository: the other lookups must go on.
  assert.equal(missing.errorKind, 'not-found')
  assert.match(missing.reason, /索引里没有这个符号/)
  const noIndex = await callersOf('Broken', { root: '/tmp', timeoutMs: 4000 })
  assert.equal(noIndex.errorKind, 'unavailable')
  const noCommand = await callersOf('No command', { root: '/tmp', timeoutMs: 4000 })
  // `No command` has a space and never reaches the command line, so this one is refused first.
  assert.equal(noCommand.errorKind, 'invalid-symbol')
})

test('a missing executable and a missing index are both unavailable', async () => {
  const previous = process.env.PATH ?? ''
  // A PATH without codegraph at all, so the shell itself reports the missing command.
  process.env.PATH = '/nonexistent-bin'
  try {
    const answer = await callersOf('Save', { root: '/tmp', timeoutMs: 4000 })
    assert.equal(answer.errorKind, 'unavailable')
  } finally {
    process.env.PATH = previous
  }
})

test('a broken output document is a parse error, not an empty caller list', async (t) => {
  await withFakeCodegraph(t, {
    Garbled: { stdout: 'not json at all', code: 0 },
    OddShape: { stdout: JSON.stringify({ result: [] }), code: 0 }
  })
  const garbled = await callersOf('Garbled', { root: '/tmp', timeoutMs: 4000 })
  assert.equal(garbled.ok, false)
  assert.equal(garbled.errorKind, 'parse-error')
  const odd = await callersOf('OddShape', { root: '/tmp', timeoutMs: 4000 })
  assert.equal(odd.errorKind, 'parse-error')
})

test('a single-symbol timeout kills the process tree and hands the caller back', { skip: process.platform === 'win32' }, async (t) => {
  const { pidFile } = await withSleepingCodegraph(t)
  const started = Date.now()
  const answer = await callersOf('Stuck', { root: '/tmp', timeoutMs: 1500 })
  assert.equal(answer.ok, false)
  assert.equal(answer.errorKind, 'timeout')
  assert.match(answer.reason, /超时/)
  assert.ok(Date.now() - started < 5000, `lookup took ${Date.now() - started} ms`)
  const pid = Number((await readFile(pidFile, 'utf8')).trim())
  assert.ok(Number.isInteger(pid) && pid > 0)
  assert.equal(await waitUntilGone(pid), true, `child process ${pid} is still alive`)
})

test('a round that already used up its time starts nothing at all', async () => {
  const controller = new AbortController()
  controller.abort()
  const started = Date.now()
  const answer = await callersOf('Save', { root: '/tmp', signal: controller.signal })
  assert.equal(answer.errorKind, 'total-timeout')
  assert.ok(Date.now() - started < 200)
})

test('an abort in flight kills the lookup and removes its listener', { skip: process.platform === 'win32' }, async (t) => {
  const { pidFile } = await withSleepingCodegraph(t)
  const controller = new AbortController()
  const timer = setTimeout(() => controller.abort(), 1200)
  try {
    const started = Date.now()
    const answer = await callersOf('Stuck', { root: '/tmp', timeoutMs: 30000, signal: controller.signal })
    assert.equal(answer.errorKind, 'total-timeout')
    assert.ok(Date.now() - started < 5000, `lookup took ${Date.now() - started} ms`)
    assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
    // The timeout test above already proves the process tree dies; here the listener is the point.
    let pid = null
    try {
      pid = Number((await readFile(pidFile, 'utf8')).trim())
    } catch {
      pid = null
    }
    if (Number.isInteger(pid) && pid > 0) {
      assert.equal(await waitUntilGone(pid), true, `child process ${pid} is still alive`)
    }
  } finally {
    clearTimeout(timer)
  }
})

test('a normal lookup leaves no abort listener behind', async (t) => {
  await withFakeCodegraph(t, { Save: { stdout: JSON.stringify({ callers: [] }), code: 0 } })
  const controller = new AbortController()
  const answer = await callersOf('Save', { root: '/tmp', timeoutMs: 4000, signal: controller.signal })
  assert.equal(answer.ok, true)
  assert.deepEqual(getEventListeners(controller.signal, 'abort'), [])
})

test('collectCallers removes repeated names and keeps the order it was handed', async () => {
  const asked = []
  const answer = await collectCallers(['beta', 'alpha', 'beta', '', 'gamma'], {
    totalMs: 2000,
    concurrency: 2,
    lookup: async (symbol) => {
      asked.push(symbol)
      return { ok: true, callers: [], reason: null, errorKind: null }
    }
  })
  assert.deepEqual(asked, ['beta', 'alpha', 'gamma'])
  assert.deepEqual(answer.results.map((entry) => entry.symbol), ['beta', 'alpha', 'gamma'])
  assert.deepEqual(answer.skipped, [])
  assert.equal(answer.timedOut, false)
  assert.equal(answer.budgetMs, 2000)
})

test('the lookups run in bounded parallel, and the bound cannot be exceeded', async () => {
  let active = 0
  let peak = 0
  const lookup = async () => {
    active += 1
    peak = Math.max(peak, active)
    await new Promise((resolve) => setTimeout(resolve, 20))
    active -= 1
    return { ok: true, callers: [], reason: null, errorKind: null }
  }
  const names = Array.from({ length: 12 }, (_, index) => `symbol${index}`)
  await collectCallers(names, { totalMs: 2000, concurrency: 3, lookup })
  assert.equal(peak, 3)
  peak = 0
  await collectCallers(names, { totalMs: 2000, concurrency: 100, lookup })
  assert.equal(peak, 8)
  peak = 0
  await collectCallers(names.slice(0, 2), { totalMs: 2000, concurrency: 0, lookup })
  assert.equal(peak, 1)
})

test('the defaults are a 25 second round, four workers and eight second per symbol', async () => {
  const seenTimeouts = []
  const answer = await collectCallers(
    Array.from({ length: 8 }, (_, index) => `symbol${index}`),
    {
      lookup: async (symbol, options) => {
        seenTimeouts.push(options.timeoutMs)
        return { ok: true, callers: [], reason: null, errorKind: null }
      }
    }
  )
  assert.equal(answer.budgetMs, 25000)
  assert.equal(answer.results.length, 8)
  assert.equal(answer.timedOut, false)
  // Each single lookup may never claim more time than the round has left.
  assert.ok(seenTimeouts.every((value) => value > 0 && value <= 25000), JSON.stringify(seenTimeouts))
})

test('per-symbol time is cut to what is left of the round, never padded up', async () => {
  const seen = []
  await collectCallers(['one', 'two'], {
    totalMs: 150,
    concurrency: 1,
    perSymbolTimeoutMs: 8000,
    lookup: async (symbol, options) => {
      seen.push(options.timeoutMs)
      await new Promise((resolve) => setTimeout(resolve, 30))
      return { ok: true, callers: [], reason: null, errorKind: null }
    }
  })
  assert.ok(seen.length >= 1)
  assert.ok(seen.every((value) => value > 0 && value <= 150), JSON.stringify(seen))
})

test('a symbol timeout is reported and does not stop the other symbols', async () => {
  const answer = await collectCallers(['stuck', 'fine'], {
    totalMs: 2000,
    lookup: async (symbol) => (symbol === 'stuck'
      ? { ok: false, callers: [], reason: '查 stuck 的调用方超时了（8 秒）', errorKind: 'timeout' }
      : { ok: true, callers: [{ name: 'x', file: 'a.js', line: 1 }], reason: null, errorKind: null })
  })
  assert.deepEqual(answer.results.map((entry) => entry.errorKind), ['timeout', null])
  assert.deepEqual(answer.skipped, [])
})

test('a missing command or index stops the round instead of starting a process per name', async () => {
  let calls = 0
  const names = Array.from({ length: 8 }, (_, index) => `symbol${index}`)
  const answer = await collectCallers(names, {
    totalMs: 2000,
    concurrency: 2,
    lookup: async () => {
      calls += 1
      return { ok: false, callers: [], reason: 'codegraph 命令用不了', errorKind: 'unavailable' }
    }
  })
  assert.ok(calls <= 2, `lookup ran ${calls} times`)
  assert.deepEqual(answer.results.map((entry) => entry.errorKind), names.map(() => 'unavailable'))
  assert.deepEqual(answer.skipped, [])
  for (const entry of answer.results) assert.equal(entry.reason, 'codegraph 命令用不了')
})

test('the round timeout hands back the in-flight symbols and lists the rest as skipped', async () => {
  const started = Date.now()
  const answer = await collectCallers(['one', 'two', 'three', 'four'], {
    totalMs: 60,
    concurrency: 1,
    perSymbolTimeoutMs: 8000,
    lookup: async () => {
      await new Promise((resolve) => setTimeout(resolve, 400))
      return { ok: true, callers: [], reason: null, errorKind: null }
    }
  })
  assert.equal(answer.timedOut, true)
  assert.equal(answer.budgetMs, 60)
  assert.deepEqual(answer.results.map((entry) => entry.symbol), ['one'])
  assert.equal(answer.results[0].errorKind, 'total-timeout')
  assert.deepEqual(answer.skipped, ['two', 'three', 'four'])
  assert.ok(Date.now() - started < 2000, `round took ${Date.now() - started} ms`)
})

test('no name is silently dropped, whatever mix of answers the round gets', async () => {
  const answer = await collectCallers(['ok', 'timeout', 'not-found', 'outside'], {
    totalMs: 2000,
    concurrency: 2,
    lookup: async (symbol) => {
      if (symbol === 'timeout') return { ok: false, callers: [], reason: '超时', errorKind: 'timeout' }
      if (symbol === 'not-found') return { ok: false, callers: [], reason: '没有', errorKind: 'not-found' }
      return { ok: true, callers: [], reason: null, errorKind: null }
    }
  })
  const seen = [...answer.results.map((entry) => entry.symbol), ...answer.skipped]
  assert.deepEqual([...seen].sort(), ['not-found', 'ok', 'outside', 'timeout'].sort())
  assert.equal(answer.results.length, 4)
  assert.deepEqual(answer.skipped, [])
})

test('a header function declaration is the interface symbol, with no layout change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    header: 'namespace sample',
    lines: [hunkLine('-', 'void Save(int value);'), hunkLine('+', 'void Save(int value, int flags);')]
  }]))
  assert.equal(result.changed, true)
  assert.deepEqual(result.interfaceSymbols, ['Save'])
  assert.equal(result.untrackedLayoutChange, false)
  assert.deepEqual(result.nonInterfaceSymbols, [])
  assert.match(result.reasons[0], /Save/)
})

test('a header layout change is marked as one callers cannot assess', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'include/widget.h',
    header: 'struct Widget',
    lines: [hunkLine(' ', '    int width;'), hunkLine('+', '    int height;'), hunkLine(' ', '    int depth;')]
  }]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
  assert.deepEqual(result.interfaceSymbols, [])
})

test('an inline header body change is a surface a caller count cannot settle', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'include/math.h',
    header: 'inline int Add(int a)',
    lines: [hunkLine(' ', 'inline int Add(int a) {'), hunkLine('-', '    return a;'), hunkLine('+', '    return a + 1;')]
  }]))
  assert.equal(result.changed, true)
  // The body change names no key interface symbol, so it counts as a surface on its own instead of
  // disappearing behind another named symbol in the same round.
  assert.equal(result.untrackedLayoutChange, true)
  assert.deepEqual(result.interfaceSymbols, [])
})

test('a header function body named only by the hunk header is a surface on its own', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'include/math.h',
    header: 'inline int Add(int a)',
    lines: [hunkLine('+', '    return a + 1;')]
  }]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
  assert.deepEqual(result.interfaceSymbols, [])
})

test('blank lines and comments alone never touch the interface', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    lines: [hunkLine(' ', '// note'), hunkLine('+', '// another note'), hunkLine(' ', ''), hunkLine('+', '   ')]
  }]))
  assert.equal(result.changed, false)
  assert.deepEqual(result.reasons, [])
})

test('a comment block added across lines is skipped as a whole', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    lines: [
      hunkLine('+', '/*'), hunkLine('+', ' * only a note'), hunkLine('+', ' */'),
      hunkLine(' ', 'void Save(int value);')
    ]
  }]))
  assert.equal(result.changed, false)
})

test('a pointer line that starts with a star is code, not a comment', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/math.cpp',
    header: 'void Internal(int* p)',
    lines: [hunkLine(' ', 'void Internal(int* p) {'), hunkLine('+', '*p = 0;')]
  }]))
  // A source body line is not an export, so nothing changes.
  assert.equal(result.changed, false)
})

test('an ordinary internal C++ function no longer looks like an interface change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/thing.cpp',
    header: 'void Internal()',
    lines: [
      hunkLine(' ', 'void Internal() {'),
      hunkLine('-', '    helper(a);'),
      hunkLine('+', '    helper(a, b);'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(result.changed, false)
})

test('an explicit export marker in a C or C++ source file is the interface change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/api.cpp',
    lines: [hunkLine('+', 'extern "C" void PublicApi(int value);')]
  }]))
  assert.equal(result.changed, true)
  assert.deepEqual(result.interfaceSymbols, ['PublicApi'])
})

test('a shader layout change inside a cbuffer is a layout change, not a caller count', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'shaders/common.hlsl',
    header: 'cbuffer PerFrame',
    lines: [
      hunkLine(' ', 'cbuffer PerFrame : register(b0) {'),
      hunkLine(' ', '    float4x4 view;'),
      hunkLine('+', '    float4x4 projection;'),
      hunkLine(' ', '};')
    ]
  }]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
})

test('a shader local calculation does not touch the interface', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'shaders/common.hlsl',
    header: 'float4 Shade(float3 n)',
    lines: [
      hunkLine(' ', 'float4 Shade(float3 n) {'),
      hunkLine('-', '    float3 x = normalize(n);'),
      hunkLine('+', '    float3 x = normalize(n) * 0.5;'),
      hunkLine(' ', '    return float4(x, 1);'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(result.changed, false)
})

test('a shader variant directive is a layout change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'shaders/effect.shader',
    lines: [hunkLine('+', '#pragma multi_compile _ QUALITY_LOW QUALITY_HIGH')]
  }]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
})

test('a shared shader header function signature is an interface symbol', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'shaders/lighting.cginc',
    header: 'float3 ComputeLight(float3 normal)',
    lines: [
      hunkLine('-', 'float3 ComputeLight(float3 normal)'),
      hunkLine('+', 'float3 ComputeLight(float3 normal, float3 view)')
    ]
  }]))
  assert.equal(result.changed, true)
  assert.deepEqual(result.interfaceSymbols, ['ComputeLight'])
})

test('C# layout attributes and public fields are layout changes', () => {
  const attribute = detectInterfaceChange(makePatch([{
    path: 'src/Data.cs',
    lines: [hunkLine('-', '[StructLayout(LayoutKind.Sequential)]'), hunkLine('+', '[StructLayout(LayoutKind.Explicit)]')]
  }]))
  assert.equal(attribute.changed, true)
  assert.equal(attribute.untrackedLayoutChange, true)
  const field = detectInterfaceChange(makePatch([{
    path: 'src/Data.cs',
    lines: [hunkLine(' ', 'public class Data {'), hunkLine('+', '    public int count;'), hunkLine(' ', '}')]
  }]))
  assert.equal(field.changed, true)
  assert.equal(field.untrackedLayoutChange, true)
})

test('a parameter change inside a multi-line public C# signature is an interface symbol', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/Data.cs',
    lines: [
      hunkLine(' ', '    public void Apply('),
      hunkLine(' ', '        int a,'),
      hunkLine('-', '        int b)'),
      hunkLine('+', '        int b, int c)'),
      hunkLine(' ', '    {'),
      hunkLine(' ', '    }')
    ]
  }]))
  assert.equal(result.changed, true)
  assert.deepEqual(result.interfaceSymbols, ['Apply'])
  assert.equal(result.untrackedLayoutChange, false)
})

test('a parameter change inside a multi-line header declaration is an interface symbol', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    lines: [
      hunkLine(' ', 'void Save('),
      hunkLine(' ', '    int value,'),
      hunkLine('-', '    int flags)'),
      hunkLine('+', '    int flags, int mode)'),
      hunkLine(' ', '{'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(result.changed, true)
  assert.deepEqual(result.interfaceSymbols, ['Save'])
  assert.equal(result.untrackedLayoutChange, false)
})

test('a parameter change inside a multi-line shader header signature is an interface symbol', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'shaders/lighting.cginc',
    lines: [
      hunkLine(' ', 'float3 ComputeLight('),
      hunkLine(' ', '    float3 normal,'),
      hunkLine('-', '    float3 view)'),
      hunkLine('+', '    float3 view, float roughness)'),
      hunkLine(' ', '{'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(result.changed, true)
  assert.deepEqual(result.interfaceSymbols, ['ComputeLight'])
  assert.equal(result.untrackedLayoutChange, false)
})

test('a private C# method body is not an interface change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/Data.cs',
    header: 'private void Apply(int a)',
    lines: [
      hunkLine(' ', '    private void Apply(int a) {'),
      hunkLine('-', '        Hidden(a);'),
      hunkLine('+', '        Hidden(a, 1);'),
      hunkLine(' ', '    }')
    ]
  }]))
  assert.equal(result.changed, false)
})

test('JavaScript exports are told apart from internal code', () => {
  const exported = detectInterfaceChange(makePatch([{
    path: 'src/api.js',
    lines: [hunkLine('-', 'export function save(value) {'), hunkLine('+', 'export function save(value, options) {')]
  }]))
  assert.equal(exported.changed, true)
  assert.deepEqual(exported.interfaceSymbols, ['save'])
  const constant = detectInterfaceChange(makePatch([{
    path: 'src/api.js',
    lines: [hunkLine('-', 'export const LIMIT = 10;'), hunkLine('+', 'export const LIMIT = 20;')]
  }]))
  assert.equal(constant.changed, true)
  assert.equal(constant.untrackedLayoutChange, true)
  const internal = detectInterfaceChange(makePatch([{
    path: 'src/api.js',
    header: 'export function save(value)',
    lines: [
      hunkLine(' ', 'export function save(value) {'),
      hunkLine('-', '  const local = value + 1;'),
      hunkLine('+', '  const local = value + 2;'),
      hunkLine(' ', '  return local;'),
      hunkLine(' ', '}')
    ]
  }]))
  // The body of an exported function is not the interface itself.
  assert.equal(internal.changed, false)
  const commonjs = detectInterfaceChange(makePatch([{
    path: 'src/api.cjs',
    lines: [hunkLine('+', 'exports.read = function read(input) {')]
  }]))
  assert.equal(commonjs.changed, true)
  assert.deepEqual(commonjs.interfaceSymbols, ['read'])
  const object = detectInterfaceChange(makePatch([{
    path: 'src/api.cjs',
    lines: [hunkLine('+', 'module.exports = { read };')]
  }]))
  assert.equal(object.changed, true)
  assert.equal(object.untrackedLayoutChange, true)
})

test('a TypeScript declaration file change is a layout change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'types/api.d.ts',
    lines: [hunkLine('-', 'export declare function save(value: number): number;'), hunkLine('+', 'export declare function save(value: string): string;')]
  }]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
})

test('a cross-language contract file change is a layout change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'proto/api.proto',
    lines: [hunkLine(' ', 'message Request {'), hunkLine('-', '  int32 id = 1;'), hunkLine('+', '  int64 id = 1;'), hunkLine(' ', '}')]
  }]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
})

test('a change to a test file never counts as an interface change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'test/api.test.js',
    lines: [hunkLine('-', 'export function helper(a) {'), hunkLine('+', 'export function helper(a, b) {')]
  }]))
  assert.equal(result.changed, false)
  // A helper of a test file is not a product symbol either, so it takes no lookup slot.
  assert.deepEqual(result.symbols, [])
})

test('the key interface symbols are capped and the cut is reported', () => {
  const lines = Array.from({ length: 22 }, (_, index) => hunkLine('+', `void Fn${index}(int value);`))
  const result = detectInterfaceChange(makePatch([{ path: 'include/many.h', lines }]))
  assert.equal(result.changed, true)
  assert.equal(result.interfaceSymbols.length, 20)
  assert.equal(result.interfaceSymbolsTruncated, true)
  assert.deepEqual(result.symbols.slice(0, 20), result.interfaceSymbols)
})

test('the backward-compatible symbol list puts the key interface names first', () => {
  const result = detectInterfaceChange(makePatch([
    { path: 'include/api.h', lines: [hunkLine('-', 'void Save(int value);'), hunkLine('+', 'void Save(int value, int flags);')] },
    { path: 'src/internal.js', lines: [hunkLine('-', 'function helper(a) {'), hunkLine('+', 'function helper(a, b) {')] }
  ]))
  assert.deepEqual(result.interfaceSymbols, ['Save'])
  assert.ok(result.symbols.indexOf('Save') < result.symbols.indexOf('helper'))
  assert.ok(result.nonInterfaceSymbols.includes('helper'))
})

test('definitions are still read the same way for the lookup and the interface rule', () => {
  assert.equal(definitionNameOf('void Save(int value) {'), 'Save')
  assert.equal(definitionNameOf('list.push(value)'), null)
  assert.equal(definitionNameOf('await save(value)'), null)
  assert.deepEqual(symbolsFromPatch(makePatch([{
    path: 'src/a.cpp',
    header: 'void Listed()',
    lines: [hunkLine('+', 'void Added() {'), hunkLine('-', 'void Removed() {')]
  }])), ['Listed', 'Added', 'Removed'])
})

test('only the key interface symbols decide whether the caller count is unknown', () => {
  const known = {
    results: [
      { symbol: 'Save', ok: true, callers: [{ name: 'x', file: 'a.js', line: 1 }], reason: null },
      { symbol: 'helper', ok: false, callers: [], reason: '索引里没有这个符号' }
    ],
    skipped: []
  }
  assert.equal(callersAreUnknown({ interfaceSymbols: ['Save'], callers: known }), false)
  // The old entry points that pass only `symbols` keep working.
  assert.equal(callersAreUnknown({ symbols: ['Save', 'helper'], callers: known }), true)
  assert.equal(callersAreUnknown({ interfaceSymbols: [], callers: known }), true)
  assert.equal(callersAreUnknown({ interfaceSymbols: ['Save'], callers: { ...known, skipped: ['Save'] } }), true)
  assert.equal(callersAreUnknown({ interfaceSymbols: ['Save'], callers: { results: [], skipped: [] } }), true)
  assert.equal(callersAreUnknown({ interfaceSymbols: ['Save'], truncated: true, callers: known }), true)
  assert.equal(callersAreUnknown({ interfaceSymbols: ['Save'], untrackedLayoutChange: true, callers: known }), true)
})

test('the increment package names the reason of every failed or unstarted lookup', () => {
  const rendered = renderIncrementPackage({
    slice: { title: '测试片', delivers: '做点事', acceptance: ['能跑'], scope: ['src/'] },
    partId: 'test-part',
    round: 2,
    incrementText: 'diff --git a/src/api.js b/src/api.js\n',
    callers: {
      results: [
        { symbol: 'Save', ok: false, callers: [], reason: '查 Save 的调用方超时了（8 秒）', errorKind: 'timeout' },
        { symbol: 'Load', ok: false, callers: [], reason: '这个仓库还没有 codegraph 索引', errorKind: 'unavailable' }
      ],
      skipped: ['Other'],
      timedOut: true,
      budgetMs: 25000
    },
    interfaceChange: {
      changed: true,
      reasons: ['头文件 `include/api.h` 改了函数声明或内联函数（`Save`）'],
      interfaceSymbols: ['Save'],
      untrackedLayoutChange: false,
      interfaceSymbolsTruncated: false
    },
    reason: '只审这一轮新改的内容'
  })
  for (const piece of [
    '查 Save 的调用方超时了（8 秒）', '这个仓库还没有 codegraph 索引',
    '预查总超时（25 秒）已到', '关键接口函数：`Save`',
    '只能靠调用方以外方式确认影响面的共享布局或类型改动：没有'
  ]) {
    assert.ok(rendered.text.includes(piece), `${piece} 不在材料包里`)
  }
})

test('the increment package says when there was nothing to look up', () => {
  const rendered = renderIncrementPackage({
    slice: { title: '测试片', delivers: '做点事', acceptance: ['能跑'], scope: [] },
    partId: 'test-part',
    round: 2,
    incrementText: 'diff --git a/src/note.md b/src/note.md\n',
    callers: { results: [], skipped: [], timedOut: false, budgetMs: 25000 },
    interfaceChange: { changed: false, reasons: [], interfaceSymbols: [], untrackedLayoutChange: false },
    reason: '只审这一轮新改的内容'
  })
  assert.ok(rendered.text.includes('这次改动没有提取到函数名，没有要查的调用方。'), rendered.text)
  assert.ok(rendered.text.includes('结论：没有看出接口变化。'), rendered.text)
})

/** A real repository with commits, so the scope decision reads real diffs. */
async function commitWorld(t) {
  const root = await tempDir(t)
  const repo = await initRepo(join(root, 'repo'))
  let count = 0
  const commit = async (files) => {
    for (const [path, content] of Object.entries(files)) await writeFileIn(repo, path, content)
    await commitAll(repo, `commit-${count += 1}`)
    const head = await gitOutput(repo, ['rev-parse', 'HEAD'])
    return head.trim()
  }
  return { root, repo, gitDir: join(repo, '.git'), commit }
}

/** A first round big enough that a one-line fix stays well under a third of it. */
function firstRoundFiles() {
  const files = {}
  for (let index = 0; index < 20; index += 1) {
    files[`src/feature${index}.js`] = `export const value${index} = ${index}\n`
  }
  return files
}

test('an ordinary internal change stays an increment even when every lookup fails', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({
    ...firstRoundFiles(),
    'src/internal.js': 'function helper(value) {\n  return value\n}\n'
  })
  const increment = await world.commit({ 'src/internal.js': 'function helper(value, twice) {\n  return value\n}\n' })
  const asked = []
  const decided = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: increment,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo,
    collectCallersFn: async (symbols) => {
      asked.push([...symbols])
      return {
        results: symbols.map((symbol) => ({
          symbol, ok: false, callers: [], reason: 'codegraph 命令用不了', errorKind: 'unavailable'
        })),
        skipped: []
      }
    }
  })
  assert.equal(decided.scope, 'increment', decided.reason)
  assert.equal(decided.interfaceChange.changed, false)
  assert.deepEqual(asked, [['helper']])
})

test('a public header signature with known callers stays an increment', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({
    ...firstRoundFiles(),
    'include/api.h': 'void Save(int value);\n'
  })
  const increment = await world.commit({ 'include/api.h': 'void Save(int value, int flags);\n' })
  const asked = []
  const decided = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: increment,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo,
    collectCallersFn: async (symbols) => {
      asked.push([...symbols])
      return {
        results: symbols.map((symbol) => ({
          symbol,
          ok: true,
          callers: symbol === 'Save' ? [{ name: 'main', file: 'src/main.js', line: 3 }] : [],
          reason: null,
          errorKind: null
        })),
        skipped: []
      }
    }
  })
  assert.equal(decided.scope, 'increment', decided.reason)
  assert.deepEqual(decided.interfaceChange.interfaceSymbols, ['Save'])
  assert.equal(asked[0][0], 'Save')
})

test('a key interface symbol with unknown callers becomes a full review', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({
    ...firstRoundFiles(),
    'include/api.h': 'void Save(int value);\n'
  })
  const increment = await world.commit({ 'include/api.h': 'void Save(int value, int flags);\n' })
  const decided = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: increment,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo,
    collectCallersFn: async (symbols) => ({
      results: symbols.map((symbol) => ({
        symbol, ok: false, callers: [], reason: '索引里没有这个符号', errorKind: 'not-found'
      })),
      skipped: []
    })
  })
  assert.equal(decided.scope, 'full')
  assert.match(decided.reason, /关键接口函数/)
})

test('more than ten callers of the key interface functions becomes a full review', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({
    ...firstRoundFiles(),
    'include/api.h': 'void Save(int value);\n'
  })
  const increment = await world.commit({ 'include/api.h': 'void Save(int value, int flags);\n' })
  const many = Array.from({ length: 11 }, (_, index) => ({ name: 'caller' + index, file: 'src/use.js', line: index + 1 }))
  const decided = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: increment,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo,
    collectCallersFn: async (symbols) => ({
      results: symbols.map((symbol) => ({ symbol, ok: true, callers: symbol === 'Save' ? many : [], reason: null, errorKind: null })),
      skipped: []
    })
  })
  assert.equal(decided.scope, 'full')
  assert.match(decided.reason, /11 处/)
})

test('a key interface symbol the round did not reach becomes a full review', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({
    ...firstRoundFiles(),
    'include/api.h': 'void Save(int value);\n'
  })
  const increment = await world.commit({ 'include/api.h': 'void Save(int value, int flags);\n' })
  const decided = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: increment,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo,
    collectCallersFn: async () => ({ results: [], skipped: ['Save'] })
  })
  assert.equal(decided.scope, 'full')
})

test('an ordinary internal symbol that is missing does not upgrade a key interface change', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({
    ...firstRoundFiles(),
    'include/api.h': 'void Save(int value);\n',
    'src/internal.js': 'function helper(value) {\n  return value\n}\n'
  })
  const increment = await world.commit({
    'include/api.h': 'void Save(int value, int flags);\n',
    'src/internal.js': 'function helper(value, twice) {\n  return value\n}\n'
  })
  const decided = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: increment,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo,
    collectCallersFn: async (symbols) => ({
      results: symbols.map((symbol) => (symbol === 'Save'
        ? { symbol, ok: true, callers: [{ name: 'main', file: 'src/main.js', line: 1 }], reason: null, errorKind: null }
        : { symbol, ok: false, callers: [], reason: '索引里没有这个符号', errorKind: 'not-found' })),
      skipped: []
    })
  })
  assert.equal(decided.scope, 'increment', decided.reason)
})

test('a shared layout change becomes a full review without spending a lookup', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({
    ...firstRoundFiles(),
    'include/widget.h': 'struct Widget {\n  int width;\n};\n'
  })
  const increment = await world.commit({ 'include/widget.h': 'struct Widget {\n  int width;\n  int height;\n};\n' })
  let calls = 0
  const decided = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: increment,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo,
    collectCallersFn: async () => {
      calls += 1
      return { results: [], skipped: [] }
    }
  })
  assert.equal(decided.scope, 'full')
  assert.match(decided.reason, /共享布局/)
  assert.equal(calls, 0)
})

test('the older scope rules still come first', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({ 'src/a.js': 'export const value = 1\n' })
  const requested = await decideReviewScope({
    params: { full: true },
    gitDir: world.gitDir,
    partBase: base,
    commit: firstCommit,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo
  })
  assert.equal(requested.scope, 'full')
  assert.equal(requested.reason, '你要求全量')
  const newFileCommit = await world.commit({ 'src/brand-new.js': 'export const added = 1\n' })
  const newFile = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: newFileCommit,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo
  })
  assert.equal(newFile.scope, 'full')
  assert.match(newFile.reason, /之前没碰过的文件/)
})

test('an increment over four tenths of the first round becomes a full review', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({ 'src/a.js': 'export const value = 1\n' })
  const bigCommit = await world.commit({
    'src/a.js': Array.from({ length: 20 }, (_, index) => `export const value${index} = ${index}`).join('\n') + '\n'
  })
  const big = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: bigCommit,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo
  })
  assert.equal(big.scope, 'full')
  assert.match(big.reason, /超过首轮/)
})

test('review-render uses the injected lookup and keeps a small increment an increment', async (t) => {
  const world = await setupWorld(t)
  await writeFileIn(world.repo, 'src/internal.js', 'function helper(value) {\n  return value\n}\n')
  const { confirmed } = await startAndConfirm(world, 'S01')
  await claimTask(world.teams, confirmed.implTaskId)
  // The first round changes the helper and another file, so the increment below is well under a third.
  await writeFileIn(
    world.repo,
    'src/internal.js',
    ['function helper(value, extra) {', ...Array.from({ length: 12 }, (_, index) => `  const line${index} = value + ${index}`), '  return value', '}'].join('\n') + '\n'
  )
  await writeFileIn(world.repo, 'src/shared.js', 'export const value = 2\n')
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), { filesTouched: ['src/internal.js', 'src/shared.js'] })
  await completeTask(world.teams, confirmed.implTaskId)
  const checked = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(checked.ok, true, checked.text ?? checked.reason)
  // The review round below is an old-protocol one: it states its own verdicts and opens the fix round
  // from them, so the Slice has to carry the stored shape of a Slice that started before this protocol.
  await makeLegacySlice(world, 'S01')

  const contextOf = (collectCallers) => ({
    exec: EXEC,
    config: CONFIG,
    teams: world.teams,
    tools: world.tools,
    pluginRoot: PLUGIN_ROOT,
    now: () => '2026-02-03T04:05:06.000Z',
    collectCallers
  })

  const firstLookups = []
  const first = await reviewRender({ moduleDir: world.moduleDir, sliceId: 'S01' }, contextOf(async (symbols) => {
    firstLookups.push([...symbols])
    return {
      results: symbols.map((symbol) => ({
        symbol,
        ok: true,
        callers: [{ name: 'main', file: 'src/main.js', line: 9 }],
        reason: null,
        errorKind: null
      })),
      skipped: [],
      timedOut: false,
      budgetMs: 25000
    }
  }))
  assert.equal(first.ok, true, first.text ?? first.reason)
  assert.equal(first.scope, 'full')
  const firstPackage = await readFile(first.packagePath, 'utf8')
  assert.ok(firstPackage.includes('src/main.js:9'), firstPackage)
  assert.ok(firstLookups.length >= 1)

  // A blocker is reproduced, fixed with one line, and the second round only looks at the increment.
  await writeReview(first.resultPath, reviewResult({
    checklistSize: first.checklistSize,
    findings: [reviewFinding({
      severity: 'red',
      category: 'bug',
      failureCondition: { when: '读出空值时调用结算', actual: '抛出 TypeError', expected: '返回 0' },
      continues: null,
      issue: '空值结算会崩'
    })]
  }))
  const ingested = await world.tool.execute({
    action: 'review-ingest', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: first.resultPath
  }, EXEC)
  assert.equal(ingested.ok, true, ingested.text ?? ingested.reason)
  const verified = await world.tool.execute({
    action: 'review-verify',
    moduleDir: world.moduleDir,
    sliceId: 'S01',
    verdicts: [{ id: 'S01-R1-1', result: 'confirmed', evidence: 'node -e "settle(null)" 抛出 TypeError' }]
  }, EXEC)
  assert.equal(verified.ok, true, verified.text ?? verified.reason)
  const fixedHelper = [
    'function helper(value, extra, third) {',
    ...Array.from({ length: 12 }, (_, index) => `  const line${index} = value + ${index}`),
    '  return value',
    '}'
  ].join('\n') + '\n'
  await writeFileIn(world.repo, 'src/internal.js', fixedHelper)
  await writeDelivery(resultPathOf(world.moduleDir, 'S01'), {
    filesTouched: ['src/internal.js'],
    replies: [{ id: 'S01-R1-1', result: 'fixed', how: '空值按 0 处理', evidence: 'src/internal.js:1' }]
  })
  const fixedCheck = await world.tool.execute({
    action: 'check', moduleDir: world.moduleDir, sliceId: 'S01', resultPath: resultPathOf(world.moduleDir, 'S01')
  }, EXEC)
  assert.equal(fixedCheck.ok, true, fixedCheck.text ?? fixedCheck.reason)

  const incrementLookups = []
  const second = await reviewRender({ moduleDir: world.moduleDir, sliceId: 'S01' }, contextOf(async (symbols) => {
    incrementLookups.push([...symbols])
    return {
      results: [],
      skipped: [...symbols],
      timedOut: true,
      budgetMs: 25000
    }
  }))
  assert.equal(second.ok, true, second.text ?? second.reason)
  assert.equal(second.scope, 'increment', `${second.reason} | ${JSON.stringify(incrementLookups)}`)
  assert.ok(incrementLookups.length >= 1)
  assert.deepEqual(incrementLookups[0], ['helper'])
  const secondPackage = await readFile(second.packagePath, 'utf8')
  assert.ok(secondPackage.includes('预查总超时（25 秒）已到'), secondPackage)
})

test('the real "not initialized" message counts as an unavailable repository', async (t) => {
  await withFakeCodegraph(t, {
    Save: { stdout: '', stderr: '✗ CodeGraph not initialized in /private/tmp', code: 1 }
  })
  const answer = await callersOf('Save', { root: '/tmp', timeoutMs: 4000 })
  assert.equal(answer.ok, false)
  assert.equal(answer.errorKind, 'unavailable')
})

test('a caller name that contains an error word is still a normal caller list', async (t) => {
  await withFakeCodegraph(t, {
    Save: {
      stdout: JSON.stringify({ callers: [{ name: 'handleENOENT', filePath: 'lib/enoent.js', startLine: 10 }] }),
      code: 0
    }
  })
  const answer = await callersOf('Save', { root: '/tmp', timeoutMs: 4000 })
  assert.equal(answer.ok, true)
  assert.equal(answer.errorKind, null)
  assert.deepEqual(answer.callers, [{ name: 'handleENOENT', file: 'lib/enoent.js', line: 10 }])
})

test('a member of an exported TypeScript interface is a layout change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/types.ts',
    lines: [
      hunkLine(' ', 'export interface Config {'),
      hunkLine(' ', '  timeoutMs: number'),
      hunkLine('+', '  strict: boolean'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
  assert.deepEqual(result.interfaceSymbols, [])
})

test('a member of a CommonJS module export object is a layout change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/index.cjs',
    lines: [
      hunkLine(' ', 'module.exports = {'),
      hunkLine(' ', '  read,'),
      hunkLine('+', '  save,'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
})

test('a member of an ESM re-export list is a layout change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/index.js',
    lines: [
      hunkLine(' ', 'export {'),
      hunkLine(' ', '  read,'),
      hunkLine('+', '  save,'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
})

test('a method signature inside an exported class is an interface symbol', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/model.ts',
    lines: [
      hunkLine(' ', 'export class Model {'),
      hunkLine('-', '  save(value: number): void {'),
      hunkLine('+', '  save(value: number, force: boolean): void {'),
      hunkLine(' ', '  }'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(result.changed, true)
  assert.deepEqual(result.interfaceSymbols, ['save'])
  assert.equal(result.untrackedLayoutChange, false)
})

test('a struct member outside the visible hunk context is still a layout change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/Packet.cs',
    header: 'public struct Packet {',
    lines: [hunkLine(' ', '    public float depth;'), hunkLine('+', '    float extra;'), hunkLine(' ', '}')]
  }]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
})

test('an interface method outside the visible hunk context is an interface symbol', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/IService.cs',
    header: 'public interface IService {',
    lines: [hunkLine(' ', '    float Read(int a);'), hunkLine('+', '    void Write(int a, int b);'), hunkLine(' ', '}')]
  }]))
  assert.equal(result.changed, true)
  assert.deepEqual(result.interfaceSymbols, ['Write'])
})

test('a call inside a header function body is not an interface declaration', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    header: 'inline void Process(Ctx* ctx)',
    lines: [hunkLine(' ', '    helper(ctx);'), hunkLine('+', '    helper(ctx, 1);'), hunkLine(' ', '}')]
  }]))
  assert.equal(result.changed, true)
  assert.deepEqual(result.interfaceSymbols, [])
  // The change sits in a function body and names no key symbol, so it counts as a surface on its own.
  assert.equal(result.untrackedLayoutChange, true)
})

test('C++ layout specifiers and field macros in a header are layout changes', () => {
  const aligned = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    lines: [hunkLine(' ', 'struct Aligned {'), hunkLine('+', '    alignas(16) float x;'), hunkLine(' ', '};')]
  }]))
  assert.equal(aligned.changed, true)
  assert.equal(aligned.untrackedLayoutChange, true)
  assert.deepEqual(aligned.interfaceSymbols, [])
  const macro = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    lines: [hunkLine(' ', 'struct Fields {'), hunkLine('+', '    DECLARE_FIELD(int, x);'), hunkLine(' ', '};')]
  }]))
  assert.equal(macro.changed, true)
  assert.equal(macro.untrackedLayoutChange, true)
  assert.deepEqual(macro.interfaceSymbols, [])
})

test('an export marker in front of a function is not taken for its name', () => {
  for (const line of [
    '__declspec(dllexport) void PublicApi(int value);',
    '__attribute__((visibility("default"))) void PublicApi(int value);',
    'UNITY_INTERFACE_EXPORT void PublicApi(int value);',
    'extern "C" void PublicApi(int value);'
  ]) {
    const result = detectInterfaceChange(makePatch([{ path: 'src/api.cpp', lines: [hunkLine('+', line)] }]))
    assert.equal(result.changed, true)
    assert.deepEqual(result.interfaceSymbols, ['PublicApi'], line)
  }
})

test('an exported function type alias is a layout change, not an exported function', () => {
  const result = detectInterfaceChange(makePatch([
    { path: 'src/api.ts', lines: [
      hunkLine('-', 'export type Callback = (x: number) => void;'),
      hunkLine('+', 'export type Callback = (x: number, y: boolean) => void;')
    ] },
    { path: 'src/api.ts', lines: [
      hunkLine('-', 'export function save(x: number) {'),
      hunkLine('+', 'export function save(x: number, y?: number) {')
    ] }
  ]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
  assert.deepEqual(result.interfaceSymbols, ['save'])
})

test('an anonymous default export is a layout change', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'src/api.ts',
    lines: [hunkLine('-', 'export default (x) => x;'), hunkLine('+', 'export default (x, y) => x;')]
  }]))
  assert.equal(result.changed, true)
  assert.equal(result.untrackedLayoutChange, true)
  assert.deepEqual(result.interfaceSymbols, [])
})

test('a test-file helper never reaches the bounded lookup', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({
    ...firstRoundFiles(),
    'test/foo.test.js': 'function helperA(value) {\n  return value\n}\n',
    'src/internal.js': 'function inner(value) {\n  return value\n}\n'
  })
  const increment = await world.commit({
    'test/foo.test.js': 'function helperA(value, twice) {\n  return value\n}\n',
    'src/internal.js': 'function inner(value, twice) {\n  return value\n}\n'
  })
  const asked = []
  const decided = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: increment,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo,
    collectCallersFn: async (symbols) => {
      asked.push([...symbols])
      return {
        results: symbols.map((symbol) => ({ symbol, ok: true, callers: [], reason: null, errorKind: null })),
        skipped: []
      }
    }
  })
  assert.equal(decided.scope, 'increment', decided.reason)
  assert.deepEqual(asked, [['inner']])
})

test('a test-only change asks for no lookup at all', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({
    ...firstRoundFiles(),
    'test/foo.test.js': 'function helperA(value) {\n  return value\n}\n'
  })
  const increment = await world.commit({
    'test/foo.test.js': 'function helperA(value, twice) {\n  return value\n}\n'
  })
  const asked = []
  const decided = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: increment,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo,
    collectCallersFn: async (symbols) => {
      asked.push([...symbols])
      return { results: [], skipped: [] }
    }
  })
  assert.equal(decided.scope, 'increment', decided.reason)
  assert.equal(decided.interfaceChange.changed, false)
  assert.deepEqual(asked, [[]])
})

test('an unindexed symbol whose name contains index or ENOENT is a missing symbol', async (t) => {
  await withFakeCodegraph(t, {
    buildIndexNotHereXYZ: { stdout: 'ℹ Symbol "buildIndexNotHereXYZ" not found', code: 0 },
    partIndexOf: { stdout: 'ℹ Symbol "partIndexOf" not found', code: 0 },
    handleENOENT: { stdout: 'ℹ Symbol "handleENOENT" not found', code: 0 }
  })
  for (const symbol of ['buildIndexNotHereXYZ', 'partIndexOf', 'handleENOENT']) {
    const answer = await callersOf(symbol, { root: '/tmp', timeoutMs: 4000 })
    assert.equal(answer.ok, false, symbol)
    assert.equal(answer.errorKind, 'not-found', symbol)
  }
})

test('a missing symbol does not stop the other lookups', async (t) => {
  await withFakeCodegraph(t, {
    buildIndexNotHereXYZ: { stdout: 'ℹ Symbol "buildIndexNotHereXYZ" not found', code: 0 },
    handleENOENT: { stdout: 'ℹ Symbol "handleENOENT" not found', code: 0 },
    callersOf: {
      stdout: JSON.stringify({ callers: [{ name: 'main', filePath: 'src/main.js', startLine: 2 }] }),
      code: 0
    }
  })
  const answer = await collectCallers(['buildIndexNotHereXYZ', 'callersOf', 'handleENOENT'], {
    totalMs: 4000,
    concurrency: 1
  })
  assert.deepEqual(answer.results.map((entry) => entry.errorKind), ['not-found', null, 'not-found'])
  assert.equal(answer.results[1].ok, true)
  assert.deepEqual(answer.skipped, [])
})

test('a C# type header without a trailing brace is not a function body', () => {
  const struct = detectInterfaceChange(makePatch([{
    path: 'src/Packet.cs',
    header: 'public struct Packet',
    lines: [hunkLine(' ', '    public float depth;'), hunkLine('+', '    float extra;'), hunkLine(' ', '}')]
  }]))
  assert.equal(struct.changed, true)
  assert.equal(struct.untrackedLayoutChange, true)
  const readonly = detectInterfaceChange(makePatch([{
    path: 'src/Packet.cs',
    header: 'public readonly struct Packet',
    lines: [hunkLine(' ', '    public float depth;'), hunkLine('+', '    float extra;'), hunkLine(' ', '}')]
  }]))
  assert.equal(readonly.untrackedLayoutChange, true)
  const partial = detectInterfaceChange(makePatch([{
    path: 'src/Data.cs',
    header: 'internal partial struct Data',
    lines: [hunkLine(' ', '    int id;'), hunkLine('+', '    int extra;'), hunkLine(' ', '}')]
  }]))
  assert.equal(partial.untrackedLayoutChange, true)
  const service = detectInterfaceChange(makePatch([{
    path: 'src/IService.cs',
    header: 'public interface IService',
    lines: [hunkLine(' ', '    float Read(int a);'), hunkLine('+', '    void Write(int a, int b);'), hunkLine(' ', '}')]
  }]))
  assert.equal(service.changed, true)
  assert.deepEqual(service.interfaceSymbols, ['Write'])
})

test('C and C++ type headers are not read as function bodies', () => {
  const typedef = detectInterfaceChange(makePatch([{
    path: 'include/widget.h',
    header: 'typedef struct Widget',
    lines: [hunkLine(' ', '    int width;'), hunkLine('+', '    int height;'), hunkLine(' ', '};')]
  }]))
  assert.equal(typedef.untrackedLayoutChange, true)
  const template = detectInterfaceChange(makePatch([{
    path: 'include/box.h',
    header: 'template <typename T> struct Box',
    lines: [hunkLine(' ', '    T value;'), hunkLine('+', '    T extra;'), hunkLine(' ', '};')]
  }]))
  assert.equal(template.untrackedLayoutChange, true)
})

test('a direct-initialized local variable in a header body is not an interface symbol', () => {
  const hunkHeaderOnly = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    header: 'inline void Process(Ctx* ctx)',
    lines: [hunkLine(' ', '    helper(ctx);'), hunkLine('+', '    ScopedLock guard(ctx);'), hunkLine(' ', '}')]
  }]))
  assert.equal(hunkHeaderOnly.changed, true)
  assert.deepEqual(hunkHeaderOnly.interfaceSymbols, [])
  const visible = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    lines: [
      hunkLine(' ', 'inline void Process(Ctx* ctx) {'),
      hunkLine(' ', '    helper(ctx);'),
      hunkLine('+', '    std::lock_guard<std::mutex> guard(mu);'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.deepEqual(visible.interfaceSymbols, [])
  const vector = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    lines: [
      hunkLine(' ', 'inline void Process(Ctx* ctx) {'),
      hunkLine(' ', '    helper(ctx);'),
      hunkLine('+', '    Vec3 delta(a, b);'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.deepEqual(vector.interfaceSymbols, [])
})

test('an exported function body change is not a module surface change', () => {
  const defaultFn = detectInterfaceChange(makePatch([{
    path: 'src/save.js',
    header: 'export default function save(x)',
    lines: [hunkLine(' ', '    return x + 1;'), hunkLine('+', '    const y = x + 2;'), hunkLine(' ', '}')]
  }]))
  assert.equal(defaultFn.changed, false)
  const arrow = detectInterfaceChange(makePatch([{
    path: 'src/render.js',
    header: 'export const render = (x) =>',
    lines: [hunkLine(' ', '    return x + 1;'), hunkLine('+', '    const y = x + 2;'), hunkLine(' ', '}')]
  }]))
  assert.equal(arrow.changed, false)
  const commonjs = detectInterfaceChange(makePatch([{
    path: 'src/save.cjs',
    header: 'module.exports = function save(x)',
    lines: [hunkLine(' ', '    return x + 1;'), hunkLine('+', '    const y = x + 2;'), hunkLine(' ', '}')]
  }]))
  assert.equal(commonjs.changed, false)
})

test('an exported class method body change is not a module surface change', () => {
  const hunkOnly = detectInterfaceChange(makePatch([{
    path: 'src/model.js',
    header: 'export class Model {',
    lines: [hunkLine(' ', '    return x + 1;'), hunkLine('+', '    const y = x + 2;'), hunkLine(' ', '}')]
  }]))
  assert.equal(hunkOnly.changed, false)
  const visible = detectInterfaceChange(makePatch([{
    path: 'src/model.js',
    lines: [
      hunkLine(' ', 'export class Model {'),
      hunkLine(' ', '  save(x) {'),
      hunkLine(' ', '    return x + 1;'),
      hunkLine('+', '    const y = x + 2;'),
      hunkLine(' ', '  }'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(visible.changed, false)
})

test('a changed surface without a name is not masked by a named symbol', () => {
  const mixed = detectInterfaceChange(makePatch([
    {
      path: 'include/math.h',
      lines: [
        hunkLine(' ', 'inline int Add(int a) {'),
        hunkLine(' ', '    return a + 1;'),
        hunkLine('+', '    return a + 2;'),
        hunkLine(' ', '}')
      ]
    },
    { path: 'include/api.h', lines: [hunkLine('-', 'void Save(int value);'), hunkLine('+', 'void Save(int value, int flags);')] }
  ]))
  assert.equal(mixed.changed, true)
  assert.deepEqual(mixed.interfaceSymbols, ['Save'])
  assert.equal(mixed.untrackedLayoutChange, true)
  const marker = detectInterfaceChange(makePatch([
    { path: 'src/api.cpp', lines: [hunkLine('+', 'extern "C" {')] },
    { path: 'include/api.h', lines: [hunkLine('-', 'void Save(int value);'), hunkLine('+', 'void Save(int value, int flags);')] }
  ]))
  assert.equal(marker.untrackedLayoutChange, true)
  const anonymous = detectInterfaceChange(makePatch([
    {
      path: 'src/api.js',
      lines: [hunkLine(' ', 'export default ('), hunkLine(' ', '  x'), hunkLine('+', '  y'), hunkLine(' ', ') => x')]
    },
    { path: 'src/api.js', lines: [hunkLine('-', 'export function save(value) {'), hunkLine('+', 'export function save(value, extra) {')] }
  ]))
  assert.equal(anonymous.untrackedLayoutChange, true)
  const generic = detectInterfaceChange(makePatch([
    {
      path: 'src/Data.cs',
      lines: [
        hunkLine(' ', 'public void Apply<T>('),
        hunkLine(' ', '    int a,'),
        hunkLine('+', '    int b'),
        hunkLine(' ', ') {')
      ]
    },
    { path: 'src/Data.cs', lines: [hunkLine('-', 'public void Save(int value) {'), hunkLine('+', 'public void Save(int value, int flags) {')] }
  ]))
  assert.equal(generic.untrackedLayoutChange, true)
})

test('an exported object property whose value is a call is a layout change', () => {
  const commonjs = detectInterfaceChange(makePatch([{
    path: 'src/index.cjs',
    lines: [
      hunkLine(' ', 'module.exports = {'),
      hunkLine(' ', '  read,'),
      hunkLine('+', '  limit: computeLimit(10),'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(commonjs.changed, true)
  assert.deepEqual(commonjs.interfaceSymbols, [])
  assert.equal(commonjs.untrackedLayoutChange, true)
  const esm = detectInterfaceChange(makePatch([{
    path: 'src/config.js',
    lines: [
      hunkLine(' ', 'export const CONFIG = {'),
      hunkLine(' ', '  read,'),
      hunkLine('+', '  timeout: parseTimeout(25),'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(esm.changed, true)
  assert.deepEqual(esm.interfaceSymbols, [])
  assert.equal(esm.untrackedLayoutChange, true)
})

test('a surface without a name upgrades the round even beside a low-caller symbol', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const firstCommit = await world.commit({
    ...firstRoundFiles(),
    'include/math.h': 'inline int Add(int a) {\n  return a + 1;\n}\n',
    'include/api.h': 'void Save(int value);\n'
  })
  const increment = await world.commit({
    'include/math.h': 'inline int Add(int a) {\n  return a + 2;\n}\n',
    'include/api.h': 'void Save(int value, int flags);\n'
  })
  let lookupCalls = 0
  const decided = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: increment,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo,
    collectCallersFn: async (symbols) => {
      lookupCalls += 1
      return {
        results: symbols.map((symbol) => ({
          symbol, ok: true, callers: [{ name: 'main', file: 'src/main.js', line: 1 }], reason: null, errorKind: null
        })),
        skipped: []
      }
    }
  })
  assert.equal(decided.scope, 'full')
  assert.equal(lookupCalls, 0)
})

test('a C# type opened in the hunk is read even when the hunk header names an earlier declaration', () => {
  const struct = detectInterfaceChange(makePatch([{
    path: 'src/Packet.cs',
    header: 'public delegate void OnReady(int id);',
    lines: [hunkLine(' ', 'public struct Packet'), hunkLine(' ', '{'), hunkLine(' ', '    int a;'), hunkLine('+', '    int b;'), hunkLine(' ', '}')]
  }]))
  assert.equal(struct.changed, true)
  assert.equal(struct.untrackedLayoutChange, true)
  const service = detectInterfaceChange(makePatch([{
    path: 'src/IService.cs',
    header: 'public void Setup(int value);',
    lines: [
      hunkLine(' ', 'public interface IService'),
      hunkLine(' ', '{'),
      hunkLine(' ', '    float Read(int a);'),
      hunkLine('+', '    void Write(int a, int b);'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(service.changed, true)
  assert.deepEqual(service.interfaceSymbols, ['Write'])
})

test('a standard JS or TS export surface header is recognized', () => {
  for (const header of [
    'export default {',
    'export const CONFIG: Config = {',
    'export const enum Mode {',
    'exports.CONFIG = {',
    'export declare interface Config'
  ]) {
    const result = detectInterfaceChange(makePatch([{
      path: 'src/config.ts',
      header,
      lines: [hunkLine(' ', '    read,'), hunkLine('+', '    strict: true,'), hunkLine(' ', '}')]
    }]))
    assert.equal(result.changed, true, header)
    assert.equal(result.untrackedLayoutChange, true, header)
    assert.deepEqual(result.interfaceSymbols, [], header)
  }
  for (const header of ['export default class Model', 'export abstract class Model']) {
    const result = detectInterfaceChange(makePatch([{
      path: 'src/model.ts',
      header,
      lines: [hunkLine(' ', '    read,'), hunkLine('+', '    load(x): void {'), hunkLine(' ', '}')]
    }]))
    assert.equal(result.changed, true, header)
    assert.deepEqual(result.interfaceSymbols, ['load'], header)
  }
})

test('a method body inside a C# struct is not a layout change', () => {
  const methodOutside = detectInterfaceChange(makePatch([{
    path: 'src/Packet.cs',
    header: 'public struct Packet',
    lines: [
      hunkLine(' ', '    private float Compute(float scale)'),
      hunkLine(' ', '    {'),
      hunkLine('-', '        return value;'),
      hunkLine('+', '        return value + 1.0f;'),
      hunkLine(' ', '    }')
    ]
  }]))
  assert.equal(methodOutside.changed, false)
  const nestedBlock = detectInterfaceChange(makePatch([{
    path: 'src/Packet.cs',
    lines: [
      hunkLine(' ', 'public struct Packet {'),
      hunkLine(' ', '    public void Reset() {'),
      hunkLine(' ', '        try {'),
      hunkLine('-', '            value = 0;'),
      hunkLine('+', '            value = 1;'),
      hunkLine(' ', '        } catch {}'),
      hunkLine(' ', '    }'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.equal(nestedBlock.changed, false)
})

test('a bare scope block inside a header inline function yields no interface symbol', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    lines: [
      hunkLine(' ', 'inline void Process(Ctx* ctx) {'),
      hunkLine(' ', '    if (ctx) {'),
      hunkLine('+', '        ScopedLock guard(ctx);'),
      hunkLine(' ', '    }'),
      hunkLine(' ', '}')
    ]
  }]))
  assert.deepEqual(result.interfaceSymbols, [])
})

test('a forward declaration in the hunk header does not hide the changed declaration', () => {
  const result = detectInterfaceChange(makePatch([{
    path: 'include/api.h',
    header: 'void Load(int a);',
    lines: [hunkLine('-', 'void Save(int value);'), hunkLine('+', 'void Save(int value, int flags);'), hunkLine(' ', '')]
  }]))
  assert.equal(result.changed, true)
  assert.deepEqual(result.interfaceSymbols, ['Save'])
  assert.equal(result.untrackedLayoutChange, false)
})

test('a declaration change after five earlier declarations stays an increment', async (t) => {
  const world = await commitWorld(t)
  const base = await world.commit({ 'README.md': '# demo\n' })
  const declarations = [
    'void Init(int a);', 'void Load(int a);', 'void Run(int a);',
    'void Flush(int a);', 'void Close(int a);', 'void Save(int value);'
  ].join('\n') + '\n'
  const firstCommit = await world.commit({
    ...firstRoundFiles(),
    'include/api.h': declarations
  })
  const increment = await world.commit({
    'include/api.h': declarations.replace('void Save(int value);', 'void Save(int value, int flags);')
  })
  const decided = await decideReviewScope({
    params: {},
    gitDir: world.gitDir,
    partBase: base,
    commit: increment,
    priorReviews: [{ commit: firstCommit }],
    root: world.repo,
    collectCallersFn: async (symbols) => ({
      results: symbols.map((symbol) => ({
        symbol, ok: true, callers: [{ name: 'main', file: 'src/main.js', line: 1 }], reason: null, errorKind: null
      })),
      skipped: []
    })
  })
  assert.equal(decided.interfaceChange.changed, true)
  assert.deepEqual(decided.interfaceChange.interfaceSymbols, ['Save'])
  assert.equal(decided.interfaceChange.untrackedLayoutChange, false)
  assert.equal(decided.scope, 'increment', decided.reason)
})

test('a parenless exported arrow function body change is not a module surface change', () => {
  const named = detectInterfaceChange(makePatch([{
    path: 'src/render.js',
    lines: [hunkLine(' ', 'export const render = x => {'), hunkLine(' ', '  const y = x + 1'), hunkLine('-', '  return y'), hunkLine('+', '  return y + 1'), hunkLine(' ', '}')]
  }]))
  assert.equal(named.changed, false)
  const defaultExport = detectInterfaceChange(makePatch([{
    path: 'src/render.js',
    lines: [hunkLine(' ', 'export default x => {'), hunkLine(' ', '  const y = x + 1'), hunkLine('-', '  return y'), hunkLine('+', '  return y + 1'), hunkLine(' ', '}')]
  }]))
  assert.equal(defaultExport.changed, false)
  const commonjs = detectInterfaceChange(makePatch([{
    path: 'src/render.cjs',
    lines: [hunkLine(' ', 'module.exports = x => {'), hunkLine(' ', '  const y = x + 1'), hunkLine('-', '  return y'), hunkLine('+', '  return y + 1'), hunkLine(' ', '}')]
  }]))
  assert.equal(commonjs.changed, false)
})
