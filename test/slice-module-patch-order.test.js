import test from 'node:test'
import assert from 'node:assert/strict'
import { orderPatch, splitPatchSections, TEST_PATH } from '../lib/slice-module/patch-order.js'

function section(path, body = ['@@ -1,1 +1,2 @@', ' keep', '+added']) {
  return [
    'diff --git a/' + path + ' b/' + path,
    'index 1111111..2222222 100644',
    '--- a/' + path,
    '+++ b/' + path,
    ...body,
    ''
  ].join('\n')
}

const RENAME = [
  'diff --git a/src/old.cpp b/src/new.cpp',
  'similarity index 100%',
  'rename from src/old.cpp',
  'rename to src/new.cpp',
  ''
].join('\n')

const CRLF_SECTION = [
  'diff --git a/src/crlf.txt b/src/crlf.txt',
  'index 3333333..4444444 100644',
  '--- a/src/crlf.txt',
  '+++ b/src/crlf.txt',
  '@@ -1,2 +1,2 @@',
  ' alpha\r',
  '-beta\r',
  '+beta changed\r',
  ''
].join('\n')

const PATCH = [
  section('test/x.test.js'),
  section('src/b.cpp'),
  section('src/b.h'),
  section('CMakeLists.txt'),
  RENAME,
  section('src/a.cpp')
].join('')

test('sorts sections as renames, headers, sources, build scripts, tests', () => {
  const ordered = orderPatch(PATCH)
  assert.deepEqual(ordered.order, [
    'src/new.cpp',
    'src/b.h',
    'src/a.cpp',
    'src/b.cpp',
    'CMakeLists.txt',
    'test/x.test.js'
  ])
  const before = splitPatchSections(PATCH).sections.map((item) => item.text)
  const after = splitPatchSections(ordered.text).sections.map((item) => item.text)
  assert.deepEqual([...before].sort(), [...after].sort())
  assert.equal(ordered.text.length, PATCH.length)
})

test('keeps every section byte for byte and only moves it', () => {
  const patch = section('src/b.cpp') + CRLF_SECTION + section('src/a.cpp')
  const ordered = orderPatch(patch)
  assert.ok(ordered.text.includes(CRLF_SECTION))
  assert.deepEqual(ordered.order, ['src/a.cpp', 'src/b.cpp', 'src/crlf.txt'])
  assert.ok(ordered.text.startsWith('diff --git a/src/a.cpp b/src/a.cpp'))
})

test('is stable when applied twice', () => {
  const once = orderPatch(PATCH).text
  assert.equal(orderPatch(once).text, once)
})

test('keeps the text before the first section', () => {
  const preamble = 'From 0123456 Mon Sep 17 00:00:00 2001\nSubject: [PATCH] demo\n\n'
  const ordered = orderPatch(preamble + section('src/b.cpp') + section('src/a.cpp'))
  assert.ok(ordered.text.startsWith(preamble))
  assert.deepEqual(ordered.order, ['src/a.cpp', 'src/b.cpp'])
})

test('returns a single section and an empty patch unchanged', () => {
  const single = section('src/a.cpp')
  assert.equal(orderPatch(single).text, single)
  assert.deepEqual(orderPatch('').order, [])
  assert.equal(orderPatch('').text, '')
})

test('recognises test paths', () => {
  assert.equal(TEST_PATH.test('test/x.test.js'), true)
  assert.equal(TEST_PATH.test('lib/__tests__/x.js'), true)
  assert.equal(TEST_PATH.test('tests/x.js'), true)
  assert.equal(TEST_PATH.test('src/x_test.go'), true)
  assert.equal(TEST_PATH.test('src/x.cpp'), false)
  assert.equal(TEST_PATH.test('lib/contest/x.js'), false)
})