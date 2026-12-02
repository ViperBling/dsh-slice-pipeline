import test from 'node:test'
import assert from 'node:assert/strict'
import { findIdLeaks } from '../lib/slice-module/leak.js'

function patchOf(path, addedLines) {
  return [
    'diff --git a/' + path + ' b/' + path,
    'index 1111111..2222222 100644',
    '--- a/' + path,
    '+++ b/' + path,
    '@@ -1,0 +2,' + addedLines.length + ' @@',
    ...addedLines.map((line) => '+' + line),
    ''
  ].join('\n')
}

test('does not match a number that is part of a longer name', () => {
  assert.deepEqual(findIdLeaks(patchOf('src/x.cs', ['const format = D3D12;']), ['D12']), [])
  assert.deepEqual(findIdLeaks(patchOf('src/x.hlsl', ['// R8G8B8A8_UNORM stays']), ['R8', 'D8', 'S1']), [])
  assert.deepEqual(findIdLeaks(patchOf('src/x.js', ['const S010 = 1']), ['S01']), [])
})

test('matches on an identifier boundary', () => {
  const hits = findIdLeaks(patchOf('src/x.js', ['const S01_foo = 1']), ['S01'])
  assert.equal(hits.length, 1)
  assert.equal(hits[0].needle, 'S01')
  assert.equal(hits[0].file, 'src/x.js')
  assert.equal(hits[0].line, 6)
  assert.equal(findIdLeaks(patchOf('src/x.js', ['// see D12: closed']), ['D12']).length, 1)
})

test('matches a Chinese title', () => {
  const hits = findIdLeaks(patchOf('src/x.js', ['// 属于画布渲染流程的收尾']), ['画布渲染流程'])
  assert.equal(hits.length, 1)
})

test('exempts only string literals of test files', () => {
  const fixture = patchOf('test/foo.test.js', ["const id = 'S01'", 'const list = ["D12", "S02"]'])
  assert.deepEqual(findIdLeaks(fixture, ['S01', 'D12', 'S02']), [])
  const testName = patchOf('test/foo.test.js', ["test('S01 works', () => {})"])
  assert.equal(findIdLeaks(testName, ['S01']).length, 1)
  const comment = patchOf('test/foo.test.js', ['// S01 is the first one'])
  assert.equal(findIdLeaks(comment, ['S01']).length, 1)
})

test('checks string literals of production files', () => {
  assert.equal(findIdLeaks(patchOf('src/x.js', ["const id = 'S01'"]), ['S01']).length, 1)
})

test('scans production code when the file header cannot be parsed', () => {
  const patch = [
    'diff --git vague-header',
    '--- vague-header',
    '+++ vague-header',
    '@@ -1,0 +2,1 @@',
    "+const id = 'S01'",
    ''
  ].join('\n')
  const hits = findIdLeaks(patch, ['S01'])
  assert.equal(hits.length, 1)
  assert.equal(hits[0].file, '')
})

test('stops at fifty hits', () => {
  const lines = Array.from({ length: 60 }, (_, index) => '// S01 note ' + index)
  assert.equal(findIdLeaks(patchOf('src/x.js', lines), ['S01']).length, 50)
})

test('returns nothing without needles', () => {
  const patch = patchOf('src/x.js', ['// S01'])
  assert.deepEqual(findIdLeaks(patch, []), [])
  assert.deepEqual(findIdLeaks(patch, ['', '  ']), [])
})

test('a confirmed exception covers the longer name but not another number on the same line', () => {
  const patch = patchOf('src/format.hlsl', [
    'Texture2D<float> depth : register(t0);  // DXGI_FORMAT_D24_UNORM_S8_UINT',
    'const int unused = D24;'
  ])
  assert.equal(findIdLeaks(patch, ['D24'], ['D24_UNORM']).length, 1)
  const hit = findIdLeaks(patch, ['D24'], ['D24_UNORM'])[0]
  assert.equal(hit.line, 7)
  assert.equal(findIdLeaks(patch, ['D24']).length, 2)
  // Matching is a plain substring match, so the exception only has to cover the longer spelling.
  assert.equal(findIdLeaks(patchOf('src/x.cs', ['// DXGI_FORMAT_D24_UNORM_S8_UINT']), ['D24'], ['D24_UNORM']).length, 0)
  // It is case-sensitive: a lowercase exception does not hide the uppercase spelling.
  assert.equal(findIdLeaks(patchOf('src/x.cs', ['// DXGI_FORMAT_D24_UNORM_S8_UINT']), ['D24'], ['d24_unorm']).length, 1)
})

test('several exceptions are applied longest first', () => {
  const patch = patchOf('src/x.cs', ['// D24_UNORM and D24_FLOAT and D24'])
  assert.equal(findIdLeaks(patch, ['D24'], ['D24', 'D24_UNORM', 'D24_FLOAT']).length, 0)
  assert.equal(findIdLeaks(patch, ['D24'], ['D24_UNORM']).length, 1)
})