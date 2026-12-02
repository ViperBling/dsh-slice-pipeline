import test from 'node:test'
import assert from 'node:assert/strict'
import { diffHeaderPath, parsePatchStats } from '../lib/review-package.js'

const PATCH = [
  'diff --git a/lib/x.js b/lib/x.js',
  'index 111..222 100644',
  '--- a/lib/x.js',
  '+++ b/lib/x.js',
  '@@ -1,3 +1,4 @@',
  ' const a = 1',
  '-const b = 2',
  '+const b = 3',
  '+const c = 4',
  ' module.exports = {}',
  'diff --git a/lib/y.js b/lib/y.js',
  '--- a/lib/y.js',
  '+++ b/lib/y.js',
  '@@ -10,2 +10,2 @@',
  '-old',
  '+new',
  ''
].join('\n')

// ---------------------------------------------------------------------------
// 纯函数：解析
// ---------------------------------------------------------------------------
test('parsePatchStats counts files, hunks and changed lines', () => {
  const stats = parsePatchStats(PATCH)
  assert.equal(stats.files.length, 2)
  assert.deepEqual(stats.files[0], { path: 'lib/x.js', hunks: 1, added: 2, removed: 1 })
  assert.deepEqual(stats.files[1], { path: 'lib/y.js', hunks: 1, added: 1, removed: 1 })
  assert.equal(stats.hunks, 2)
  assert.equal(stats.added, 3)
  assert.equal(stats.removed, 2)
})

test('parsePatchStats tolerates an empty or non-diff body', () => {
  assert.deepEqual(parsePatchStats(''), { files: [], hunks: 0, added: 0, removed: 0 })
  assert.deepEqual(parsePatchStats(undefined), { files: [], hunks: 0, added: 0, removed: 0 })
})

test('diffHeaderPath reads quoted paths and drops CRLF line endings', () => {
  assert.equal(diffHeaderPath('diff --git a/lib/x.js b/lib/x.js'), 'lib/x.js')
  // core.quotePath=true（默认）给非 ASCII 路径加引号：两条路径都要认出来。
  assert.equal(diffHeaderPath('diff --git "a/lib/项目.js" "b/lib/项目.js"'), 'lib/项目.js')
  // Windows 上 `git diff > x.patch` 写出 CRLF：路径里不能留下行尾 CR。
  assert.equal(diffHeaderPath('diff --git a/lib/x.js b/lib/x.js\r'), 'lib/x.js')
  assert.equal(diffHeaderPath('diff --git x x'), null)
  assert.equal(diffHeaderPath('+++ b/lib/x.js'), null)
  assert.deepEqual(
    parsePatchStats('diff --git a/lib/x.js b/lib/x.js\r\n@@ -1 +1,2 @@\r\n+const v = 1\r\n').files.map((file) => file.path),
    ['lib/x.js'])
})
