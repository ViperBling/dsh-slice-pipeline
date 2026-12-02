import test from 'node:test'
import assert from 'node:assert/strict'
import {
  DEFAULT_PCH, SOURCE_FILE, addedLineNumbers, checkIncludeOrder, findIncludeIssues
} from '../lib/slice-module/include-order.js'

/** Build a one-file patch whose body lines are either context (` `) or added (`+`). */
function patchOf(file, lines, addedIndexes = []) {
  const header = [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    `@@ -1,1 +1,${lines.length} @@`
  ]
  const body = lines.map((line, index) => `${addedIndexes.includes(index + 1) ? '+' : ' '}${line}`)
  return [...header, ...body].join('\n')
}

/** Build a one-file patch whose body is given verbatim (for replacement and rename cases). */
function rawPatch(file, hunkLines, { oldPath = file, newPath = file, header = null } = {}) {
  return [
    `diff --git a/${oldPath} b/${newPath}`,
    `--- ${oldPath === '/dev/null' ? '/dev/null' : `a/${oldPath}`}`,
    `+++ b/${newPath}`,
    header ?? `@@ -1,1 +1,${hunkLines.length} @@`,
    ...hunkLines
  ].join('\n')
}

test('addedLineNumbers maps added lines of include-like files and skips deleted files', () => {
  const patch = [
    patchOf('src/Foo.cpp', ['a', 'b', 'c'], [2]),
    patchOf('lib/A.cs', ['x'], [1]),
    rawPatch('src/Old.cpp', ['-a', '-b'], { header: '@@ -1,2 +0,0 @@' })
  ].join('\n')
  const map = addedLineNumbers(patch)
  assert.deepEqual([...map.keys()], ['src/Foo.cpp'])
  assert.deepEqual([...map.get('src/Foo.cpp')], [2])
  assert.equal(SOURCE_FILE.test('src/Foo.cpp'), true)
  assert.equal(SOURCE_FILE.test('src/Foo.h'), false)
})

test('addedLineNumbers counts new-file lines across hunks', () => {
  const patch = [
    'diff --git a/src/Foo.cpp b/src/Foo.cpp',
    '--- a/src/Foo.cpp',
    '+++ b/src/Foo.cpp',
    '@@ -1,2 +1,3 @@',
    ' a',
    '+b',
    ' c',
    '@@ -10,1 +11,2 @@',
    ' d',
    '+e'
  ].join('\n')
  const map = addedLineNumbers(patch)
  assert.deepEqual([...map.get('src/Foo.cpp')].sort((left, right) => left - right), [2, 12])
})

test('a new file patch starts at line 1', () => {
  const patch = rawPatch('src/New.cpp', ['+first', '+second'], {
    oldPath: '/dev/null', newPath: 'src/New.cpp', header: '@@ -0,0 +1,2 @@'
  })
  const map = addedLineNumbers(patch)
  assert.deepEqual([...map.get('src/New.cpp')].sort((left, right) => left - right), [1, 2])
})

test('a rename patch keeps the new path and its added lines', () => {
  const patch = rawPatch('src/New.cpp', [' context', '+added'], {
    oldPath: 'src/Old.cpp', newPath: 'src/New.cpp', header: '@@ -1,1 +1,2 @@'
  })
  const map = addedLineNumbers(patch)
  assert.deepEqual([...map.keys()], ['src/New.cpp'])
  assert.deepEqual([...map.get('src/New.cpp')], [2])
})

test('deletion lines inside a hunk do not advance the new-file line counter', () => {
  const patch = rawPatch('src/Foo.cpp', [' a', '-b', '+c', ' d'], { header: '@@ -1,2 +1,3 @@' })
  assert.deepEqual([...addedLineNumbers(patch).get('src/Foo.cpp')], [2])
})

test('a no-newline marker inside a hunk is ignored', () => {
  const patch = rawPatch('src/Foo.cpp', ['+a', '\\ No newline at end of file', '+b'], {
    header: '@@ -1,0 +1,2 @@'
  })
  assert.deepEqual([...addedLineNumbers(patch).get('src/Foo.cpp')].sort((left, right) => left - right), [1, 2])
})

test('a CRLF patch body yields the same line numbers as an LF one', () => {
  const lines = [
    'diff --git a/src/Foo.cpp b/src/Foo.cpp',
    '--- a/src/Foo.cpp',
    '+++ b/src/Foo.cpp',
    '@@ -1,2 +1,3 @@',
    ' a',
    '+b',
    ' c'
  ]
  const crlf = addedLineNumbers(lines.join('\r\n'))
  assert.deepEqual([...crlf.get('src/Foo.cpp')], [2])
})

test('precompiled header first, class header second passes', () => {
  const content = ['#include "UnityPrefix.h"', '#include "Foo.h"', '#include "Bar.h"'].join('\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([2]), pch: DEFAULT_PCH })
  assert.deepEqual(result.issues, [])
  assert.deepEqual(result.hints, [])
})

test('a new include placed before the class header fails', () => {
  const content = ['#include "UnityPrefix.h"', '#include "Other.h"', '#include "Foo.h"'].join('\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([2]), pch: DEFAULT_PCH })
  assert.equal(result.issues.length, 1)
  assert.equal(result.issues[0].line, 2)
  assert.match(result.issues[0].message, /要排在第一个 include/)
})

test('the class-header failure points at the added line, not the old one before it', () => {
  const content = [
    '#include "UnityPrefix.h"',
    '#include "A.h"',
    '#include "B.h"',
    '#include "Foo.h"'
  ].join('\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([3]), pch: DEFAULT_PCH })
  assert.equal(result.issues.length, 1)
  assert.equal(result.issues[0].line, 3)
})

test('an unsorted existing block with sorted added includes passes', () => {
  const content = ['#include "Zeta.h"', '#include "Alpha.h"', '#include "Delta.h"', '#include "Echo.h"'].join('\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([3, 4]), pch: DEFAULT_PCH })
  assert.deepEqual(result.issues, [])
})

test('a new .cpp with the precompiled header, class header and sorted includes passes', () => {
  const content = [
    '#include "UnityPrefix.h"',
    '#include "Runtime/Camera/Camera.h"',
    '#include "Runtime/BaseClasses/A.h"',
    '#include "Runtime/Graphics/X.h"'
  ].join('\n')
  const result = checkIncludeOrder({
    path: 'Runtime/Camera/Camera.cpp', content, added: new Set([1, 2, 3, 4]), pch: DEFAULT_PCH
  })
  assert.deepEqual(result.issues, [])
})

test('includes added after the class header are not compared with it', () => {
  const content = [
    '#include "UnityPrefix.h"',
    '#include "Runtime/Camera/Camera.h"',
    '#include "Runtime/BaseClasses/A.h"',
    '#include "Runtime/Graphics/X.h"'
  ].join('\n')
  const result = checkIncludeOrder({
    path: 'Runtime/Camera/Camera.cpp', content, added: new Set([3, 4]), pch: DEFAULT_PCH
  })
  assert.deepEqual(result.issues, [])
})

test('a rewritten include before the class header does not trigger the class-header rule', async () => {
  const content = [
    '#include "UnityPrefix.h"',
    '#include "New/A.h"',
    '#include "Runtime/Camera/Camera.h"'
  ].join('\n')
  const patch = rawPatch('Runtime/Camera/Camera.cpp', [
    ' #include "UnityPrefix.h"',
    '-#include "Old/A.h"',
    '+#include "New/A.h"',
    ' #include "Runtime/Camera/Camera.h"'
  ], { header: '@@ -1,3 +1,3 @@' })
  const reported = await findIncludeIssues({
    patchText: patch,
    readFile: async () => content,
    pch: DEFAULT_PCH
  })
  assert.deepEqual(reported.issues, [])
})

test('two reversed added includes fail at the second one with the right direction', () => {
  const content = ['#include "Zeta.h"', '#include "Alpha.h"', '#include "Echo.h"', '#include "Delta.h"'].join('\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([3, 4]), pch: DEFAULT_PCH })
  assert.equal(result.issues.length, 1)
  assert.equal(result.issues[0].line, 4)
  assert.match(result.issues[0].message, /Delta\.h 应该排在 Echo\.h 前面/)
})

test('one added include appended in the wrong place fails against its neighbour', () => {
  const content = ['#include "A.h"', '#include "C.h"', '#include "B.h"'].join('\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([3]), pch: DEFAULT_PCH })
  assert.equal(result.issues.length, 1)
  assert.equal(result.issues[0].line, 3)
  assert.match(result.issues[0].message, /B\.h 应该排在 C\.h 前面/)
})

test('one added include at the front in the wrong place fails', () => {
  const content = ['#include "B.h"', '#include "A.h"', '#include "C.h"'].join('\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([1]), pch: DEFAULT_PCH })
  assert.equal(result.issues.length, 1)
  assert.equal(result.issues[0].line, 1)
  assert.match(result.issues[0].message, /A\.h 应该排在 B\.h 前面/)
})

test('one added include in the right place passes', () => {
  const content = ['#include "A.h"', '#include "B.h"', '#include "C.h"'].join('\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([2]), pch: DEFAULT_PCH })
  assert.deepEqual(result.issues, [])
})

test('a single added include inside an already unsorted block is not blamed', () => {
  const appended = ['#include "C.h"', '#include "A.h"', '#include "B.h"'].join('\n')
  assert.deepEqual(
    checkIncludeOrder({ path: 'src/Foo.cpp', content: appended, added: new Set([3]), pch: DEFAULT_PCH }).issues,
    []
  )
  const between = ['#include "C.h"', '#include "B.h"', '#include "A.h"'].join('\n')
  assert.deepEqual(
    checkIncludeOrder({ path: 'src/Foo.cpp', content: between, added: new Set([2]), pch: DEFAULT_PCH }).issues,
    []
  )
})

test('a header that includes itself fails', () => {
  const content = '#include "Foo.h"'
  const result = checkIncludeOrder({ path: 'include/Foo.h', content, added: new Set([1]), pch: DEFAULT_PCH })
  assert.equal(result.issues.length, 1)
  assert.match(result.issues[0].message, /include 了自己/)
})

test('a same-name header from another directory is not a self-include', () => {
  const content = '#include "Other/Foo.h"'
  const result = checkIncludeOrder({ path: 'Runtime/Foo/Foo.h', content, added: new Set([1]), pch: DEFAULT_PCH })
  assert.deepEqual(result.issues, [])
})

test('a self-include written with its directory path still fails', () => {
  const content = '#include "Runtime/Foo/Foo.h"'
  const result = checkIncludeOrder({ path: 'Runtime/Foo/Foo.h', content, added: new Set([1]), pch: DEFAULT_PCH })
  assert.equal(result.issues.length, 1)
  assert.match(result.issues[0].message, /include 了自己/)
})

test('a different include style is only a hint', () => {
  const content = ['#include "Foo.h"', '#include <vector>'].join('\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([2]), pch: DEFAULT_PCH })
  assert.deepEqual(result.issues, [])
  assert.equal(result.hints.length, 1)
  assert.match(result.hints[0].message, /写法不同/)
})

test('an #if line splits the block so the two sides are not compared', () => {
  const content = ['#include "C.h"', '#if FOO', '#include "A.h"', '#endif'].join('\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([1, 3]), pch: DEFAULT_PCH })
  assert.deepEqual(result.issues, [])
})

test('a trailing comment after the include does not hide the name', () => {
  const content = ['#include "C.h" // keep', '#include "A.h" // keep'].join('\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([1, 2]), pch: DEFAULT_PCH })
  assert.equal(result.issues.length, 1)
  assert.match(result.issues[0].message, /A\.h 应该排在 C\.h 前面/)
})

test('CRLF content keeps the correct line number', () => {
  const content = ['#include "UnityPrefix.h"', '#include "Other.h"', '#include "Foo.h"'].join('\r\n')
  const result = checkIncludeOrder({ path: 'src/Foo.cpp', content, added: new Set([2]), pch: DEFAULT_PCH })
  assert.equal(result.issues[0].line, 2)
})

test('findIncludeIssues reports issues, hints and the declared exceptions', async () => {
  const content = ['#include "UnityPrefix.h"', '#include "Other.h"', '#include "Foo.h"'].join('\n')
  const patch = patchOf('src/Foo.cpp', content.split('\n'), [2])
  const readFile = async (path) => (path === 'src/Foo.cpp' ? content : null)
  const reported = await findIncludeIssues({ patchText: patch, readFile, pch: DEFAULT_PCH })
  assert.equal(reported.issues.length, 1)
  assert.equal(reported.excepted.length, 0)
  const excepted = await findIncludeIssues({
    patchText: patch,
    readFile,
    pch: DEFAULT_PCH,
    exceptions: [{ file: 'src/Foo.cpp', reason: '旧文件保持原样' }]
  })
  assert.deepEqual(excepted.issues, [])
  assert.equal(excepted.excepted.length, 1)
  assert.equal(excepted.excepted[0].reason, '旧文件保持原样')
})

test('include lines whose path was rewritten are not compared for order', async () => {
  const content = ['#include "Runtime/Zeta.h"', '#include "Runtime/Alpha.h"'].join('\n')
  const patch = rawPatch('src/Foo.cpp', [
    '-#include "Old/Zeta.h"',
    '-#include "Old/Alpha.h"',
    '+#include "Runtime/Zeta.h"',
    '+#include "Runtime/Alpha.h"'
  ], { header: '@@ -1,2 +1,2 @@' })
  const reported = await findIncludeIssues({
    patchText: patch,
    readFile: async (path) => (path === 'src/Foo.cpp' ? content : null),
    pch: DEFAULT_PCH
  })
  assert.deepEqual(reported.issues, [])
})

test('a different header swapped in place of an old one is not a rewrite', async () => {
  const content = ['#include "B.h"', '#include "Z.h"', '#include "C.h"'].join('\n')
  const patch = rawPatch('src/Foo.cpp', [
    ' #include "B.h"',
    '-#include "A.h"',
    '+#include "Z.h"',
    ' #include "C.h"'
  ], { header: '@@ -1,3 +1,3 @@' })
  const reported = await findIncludeIssues({
    patchText: patch,
    readFile: async (path) => (path === 'src/Foo.cpp' ? content : null),
    pch: DEFAULT_PCH
  })
  assert.equal(reported.issues.length, 1)
  assert.match(reported.issues[0].message, /C\.h 应该排在 Z\.h 前面/)
})

test('the same two lines added without a rewrite pair are compared', async () => {
  const content = ['#include "Zeta2.h"', '#include "Alpha2.h"'].join('\n')
  const patch = rawPatch('src/Foo.cpp', [
    '+#include "Zeta2.h"',
    '+#include "Alpha2.h"'
  ], { header: '@@ -1,0 +1,2 @@' })
  const reported = await findIncludeIssues({
    patchText: patch,
    readFile: async (path) => (path === 'src/Foo.cpp' ? content : null),
    pch: DEFAULT_PCH
  })
  assert.equal(reported.issues.length, 1)
  assert.match(reported.issues[0].message, /Alpha2\.h 应该排在 Zeta2\.h 前面/)
})

test('non include-like files and missing content are skipped', async () => {
  const patch = patchOf('lib/A.cs', ['using System;'], [1])
  assert.equal(addedLineNumbers(patch).size, 0)
  const reported = await findIncludeIssues({ patchText: patch, readFile: async () => 'x', pch: DEFAULT_PCH })
  assert.deepEqual(reported.issues, [])
  const missing = await findIncludeIssues({
    patchText: patchOf('src/Foo.cpp', ['#include "Foo.h"'], [1]),
    readFile: async () => null,
    pch: DEFAULT_PCH
  })
  assert.deepEqual(missing.issues, [])
})
