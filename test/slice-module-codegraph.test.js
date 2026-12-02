import test from 'node:test'
import assert from 'node:assert/strict'
import { callersOf, collectCallers, symbolsFromPatch } from '../lib/slice-module/codegraph.js'
import { tempDir, withFakeCodegraph } from './helpers/slice-module.js'

/** One patch section with the given added lines. */
function patchOf(path, addedLines) {
  return [
    `diff --git a/${path} b/${path}`,
    'index 1111111..2222222 100644',
    `--- a/${path}`,
    `+++ b/${path}`,
    '@@ -1,0 +2,' + addedLines.length + ' @@',
    ...addedLines.map((line) => `+${line}`),
    ''
  ].join('\n')
}

test('the functions of a patch come from hunk headers and definition lines', () => {
  const patch = [
    'diff --git a/src/a.cpp b/src/a.cpp',
    '--- a/src/a.cpp',
    '+++ b/src/a.cpp',
    '@@ -10,6 +10,8 @@ void RenderPass::Submit(FrameData& data)',
    '+    if (data.empty) return',
    '-    SubmitQueued()',
    '+    SubmitQueued(data)',
    '@@ -40,3 +42,4 @@ static bool LoadFile(const char* path)',
    '+    return true',
    'diff --git a/src/b.js b/src/b.js',
    '--- a/src/b.js',
    '+++ b/src/b.js',
    '@@ -1,3 +1,4 @@',
    '+export function loadThing(name) {',
    '+  return name',
    '+}',
    ''
  ].join('\n')
  const names = symbolsFromPatch(patch)
  assert.equal(names[0], 'Submit')
  assert.ok(names.includes('LoadFile'))
  assert.ok(names.includes('loadThing'))
  // Keywords are not symbols.
  assert.ok(!names.includes('if'))
  assert.ok(!names.includes('return'))
})

test('the symbol list is capped and unique', () => {
  const lines = Array.from({ length: 40 }, (_, index) => `@@ -${index + 1},1 +${index + 1},1 @@ void Fn${index}()`)
  const names = symbolsFromPatch(lines.join('\n'))
  assert.equal(names.length, 20)
  assert.equal(new Set(names).size, names.length)
  assert.deepEqual(symbolsFromPatch(''), [])
  assert.deepEqual(symbolsFromPatch(undefined), [])
})

test('call statements are not taken for function definitions', () => {
  // A language written without semicolons makes every call look like a signature to a loose pattern.
  const patch = patchOf('lib/a.js', [
    '  await writeTaskBook(path, prompt)',
    '  lines.push(value)',
    '  assert.equal(left, right)',
    '  return fail(message)',
    '  console.log(value)',
    '  promise.then((item) => item)'
  ])
  assert.deepEqual(symbolsFromPatch(patch), [])
})

test('definitions are read by their shape, not by looking like a call', () => {
  const patch = [
    'diff --git a/lib/a.js b/lib/a.js',
    '--- a/lib/a.js',
    '+++ b/lib/a.js',
    '@@ -1,1 +1,7 @@',
    '+function plain(a) {',
    '+async function later(a) {',
    '+const arrow = (a) => {',
    '+  handle(a) {',
    '+Foo::Foo(int a) : value(a) {',
    '+class Thing {',
    '+  if (a) {',
    '+  } else if (b) {',
    ''
  ].join('\n')
  assert.deepEqual(symbolsFromPatch(patch), ['plain', 'later', 'arrow', 'handle', 'Foo'])
})

test('hunk headers get the symbol slots before definition lines', () => {
  const patch = [
    patchOf('lib/a.js', ['export function addedLater(a) {', '  return a', '}']),
    [
      'diff --git a/lib/b.js b/lib/b.js',
      '--- a/lib/b.js',
      '+++ b/lib/b.js',
      '@@ -3,1 +3,1 @@ void Changed(int a)',
      '-  old()',
      '+  newer(a)',
      ''
    ].join('\n')
  ].join('\n')
  // The header is in the patch after the new definition, but the functions that were changed first.
  assert.deepEqual(symbolsFromPatch(patch), ['Changed', 'addedLater'])
})

test('callers are read from the codegraph JSON output', async (t) => {
  const repo = await tempDir(t)
  await withFakeCodegraph(t, {
    check: {
      stdout: JSON.stringify({
        symbol: 'check',
        callers: [
          { name: 'report', kind: 'function', filePath: 'lib/a.js', startLine: 12 },
          { name: 'main', kind: 'function', filePath: 'lib/b.js', startLine: 4 }
        ]
      })
    }
  })
  const result = await callersOf('check', { root: repo, timeoutMs: 15000 })
  assert.equal(result.ok, true)
  assert.deepEqual(result.callers, [
    { name: 'report', file: 'lib/a.js', line: 12 },
    { name: 'main', file: 'lib/b.js', line: 4 }
  ])
})

test('an output shape without a callers array is a failure, not an empty list', async (t) => {
  const repo = await tempDir(t)
  await withFakeCodegraph(t, {
    shaped: { stdout: JSON.stringify({ symbol: 'shaped', results: [] }), code: 0 }
  })
  const result = await callersOf('shaped', { root: repo })
  assert.equal(result.ok, false)
  assert.match(result.reason, /没有 callers 数组/)
})

test('a symbol that is not in the index and a missing index both become reasons', async (t) => {
  const repo = await tempDir(t)
  await withFakeCodegraph(t, {
    unknown: { stdout: '[i] Symbol "unknown" not found\n', code: 0 },
    broken: { stdout: 'not json', code: 0 },
    '*': { stderr: 'CodeGraph not initialized\n', code: 1 }
  })
  const notFound = await callersOf('unknown', { root: repo })
  assert.equal(notFound.ok, false)
  assert.match(notFound.reason, /索引里没有这个符号/)

  const noIndex = await callersOf('anything', { root: repo })
  assert.equal(noIndex.ok, false)
  assert.match(noIndex.reason, /CodeGraph not initialized/)

  const broken = await callersOf('broken', { root: repo })
  assert.equal(broken.ok, false)
  assert.match(broken.reason, /不是合法 JSON/)
})

test('a symbol with shell characters is refused before any command runs', async (t) => {
  const repo = await tempDir(t)
  await withFakeCodegraph(t, { '*': { stdout: '{"callers":[]}', code: 0 } })
  for (const symbol of ['a; rm -rf /', 'a b', '$(x)', 'a|b', '']) {
    const result = await callersOf(symbol, { root: repo })
    assert.equal(result.ok, false)
    assert.match(result.reason, /不允许的字符/)
  }
})

test('the whole list is collected and a used-up time budget is reported', async (t) => {
  const repo = await tempDir(t)
  await withFakeCodegraph(t, {
    one: { stdout: JSON.stringify({ symbol: 'one', callers: [] }), code: 0 },
    two: { stdout: JSON.stringify({ symbol: 'two', callers: [{ name: 'x', filePath: 'lib/x.js', startLine: 1 }] }), code: 0 }
  })
  const collected = await collectCallers(['one', 'two'], { root: repo, totalMs: 60000 })
  assert.equal(collected.results.length, 2)
  assert.equal(collected.results[0].ok, true)
  assert.deepEqual(collected.results[1].callers, [{ name: 'x', file: 'lib/x.js', line: 1 }])
  assert.deepEqual(collected.skipped, [])

  const skipped = await collectCallers(['one', 'two', 'three'], { root: repo, totalMs: -1 })
  assert.deepEqual(skipped.results, [])
  assert.deepEqual(skipped.skipped, ['one', 'two', 'three'])
})