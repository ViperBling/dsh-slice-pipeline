import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { fileURLToPath } from 'node:url'
import {
  DEFAULT_FOCUS_RULES, FOCUS_KEYS, checksForFiles, focusForPath, globToRegExp, loadFocus, parseFocusRule
} from '../lib/slice-module/focus.js'
import { tempDir } from './helpers/slice-module.js'

const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

test('every shipped focus file parses and has at least three checks', async () => {
  for (const key of FOCUS_KEYS) {
    const focus = await loadFocus(key, { pluginRoot: PLUGIN_ROOT })
    assert.equal(focus.key, key)
    assert.ok(focus.title !== '')
    assert.ok(['high', 'standard', 'light'].includes(focus.tier))
    assert.ok(focus.checks.length >= 3, `${key} 的检查项太少`)
    for (const check of focus.checks) {
      assert.ok(check.glob !== '')
      assert.ok(check.question !== '')
    }
    assert.ok(focus.path.endsWith(`${key}.md`))
  }
})

test('a focus file in the module directory wins over the shipped one', async (t) => {
  const moduleDir = await tempDir(t)
  await mkdir(join(moduleDir, 'focus'), { recursive: true })
  await writeFile(join(moduleDir, 'focus', 'plugin-dev.md'), [
    '# 自己写的插件开发',
    'key: plugin-dev',
    '默认档位: high',
    '## 最看重',
    '- 只有这一条',
    '## 明确不追求',
    '- 没有',
    '## 分级示例',
    '- 也就那样',
    '## 需要的证据',
    '- 不用',
    '## 检查项',
    '- [*] 自己写的检查项？',
    ''
  ].join('\n'), 'utf8')
  const focus = await loadFocus('plugin-dev', { pluginRoot: PLUGIN_ROOT, moduleDir })
  assert.equal(focus.title, '自己写的插件开发')
  assert.equal(focus.tier, 'high')
  assert.deepEqual(focus.checks, [{ glob: '*', question: '自己写的检查项？' }])
})

test('the configured focus directory is used when the module has no copy', async (t) => {
  const moduleDir = await tempDir(t)
  const focusDir = await tempDir(t)
  await writeFile(join(focusDir, 'shader.md'), [
    '# 配置目录里的 Shader',
    'key: shader',
    '默认档位: standard',
    '## 最看重', '- a', '## 明确不追求', '- b', '## 分级示例', '- c', '## 需要的证据', '- d',
    '## 检查项', '- [*] 自定检查？', ''
  ].join('\n'), 'utf8')
  const focus = await loadFocus('shader', { pluginRoot: PLUGIN_ROOT, moduleDir, config: { focusDir } })
  assert.ok(focus.path.startsWith(focusDir))
  assert.equal(focus.title, '配置目录里的 Shader')
})

test('a focus file that breaks the format is refused', async (t) => {
  const moduleDir = await tempDir(t)
  const writeFocus = async (text) => writeFile(join(moduleDir, 'focus', 'shader.md'), text, 'utf8')
  await mkdir(join(moduleDir, 'focus'), { recursive: true })

  await writeFocus('# Shader\nkey: shader\n默认档位: standard\n## 最看重\n## 明确不追求\n## 分级示例\n## 需要的证据\n')
  await assert.rejects(() => loadFocus('shader', { pluginRoot: PLUGIN_ROOT, moduleDir }), /缺少二级标题「## 检查项」/)

  await writeFocus('# Shader\n默认档位: standard\n## 最看重\n## 明确不追求\n## 分级示例\n## 需要的证据\n## 检查项\n')
  await assert.rejects(() => loadFocus('shader', { pluginRoot: PLUGIN_ROOT, moduleDir }), /缺少 key 行/)

  await writeFocus('# Shader\nkey: shader\n默认档位: strict\n## 最看重\n## 明确不追求\n## 分级示例\n## 需要的证据\n## 检查项\n')
  await assert.rejects(() => loadFocus('shader', { pluginRoot: PLUGIN_ROOT, moduleDir }), /默认档位必须是 high、standard 或 light/)

  await writeFile(join(moduleDir, 'focus', 'shader.md'), '没有标题的正文\n', 'utf8')
  await assert.rejects(() => loadFocus('shader', { pluginRoot: PLUGIN_ROOT, moduleDir }), /缺少一级标题/)
})

test('a focus file whose key does not match its name is refused', async (t) => {
  const moduleDir = await tempDir(t)
  await mkdir(join(moduleDir, 'focus'), { recursive: true })
  await writeFile(join(moduleDir, 'focus', 'plugin-dev.md'), [
    '# Shader',
    'key: shader',
    '默认档位: standard',
    '## 最看重', '- a',
    '## 明确不追求', '- b',
    '## 分级示例', '- c',
    '## 需要的证据', '- d',
    '## 检查项', '- [*] 有没有测试？',
    ''
  ].join('\n'), 'utf8')
  await assert.rejects(
    () => loadFocus('plugin-dev', { pluginRoot: PLUGIN_ROOT, moduleDir }),
    /key 是 shader，和文件名对不上/
  )
})

test('a check line without a glob is refused and named by its line number', async (t) => {
  const moduleDir = await tempDir(t)
  await mkdir(join(moduleDir, 'focus'), { recursive: true })
  await writeFile(join(moduleDir, 'focus', 'plugin-dev.md'), [
    '# 插件开发',
    'key: plugin-dev',
    '默认档位: standard',
    '## 最看重', '- a',
    '## 明确不追求', '- b',
    '## 分级示例', '- c',
    '## 需要的证据', '- d',
    '## 检查项',
    '- [*] 有没有测试？',
    '- 写状态文件时会不会留下半个文件？',
    ''
  ].join('\n'), 'utf8')
  await assert.rejects(
    () => loadFocus('plugin-dev', { pluginRoot: PLUGIN_ROOT, moduleDir }),
    /第 14 行的检查项格式不对/
  )
})

test('a byte order mark in front of the title is ignored', async (t) => {
  const moduleDir = await tempDir(t)
  await mkdir(join(moduleDir, 'focus'), { recursive: true })
  await writeFile(join(moduleDir, 'focus', 'plugin-dev.md'), '\uFEFF' + [
    '# 插件开发',
    'key: plugin-dev',
    '默认档位: standard',
    '## 最看重', '- a',
    '## 明确不追求', '- b',
    '## 分级示例', '- c',
    '## 需要的证据', '- d',
    '## 检查项', '- [*] 有没有测试？',
    ''
  ].join('\n'), 'utf8')
  const focus = await loadFocus('plugin-dev', { pluginRoot: PLUGIN_ROOT, moduleDir })
  assert.equal(focus.title, '插件开发')
  assert.equal(focus.checks.length, 1)
})

test('the editor tool is reviewed at the standard tier and shader checks cover every shader file', async () => {
  const editor = await loadFocus('editor-tool', { pluginRoot: PLUGIN_ROOT })
  assert.equal(editor.tier, 'standard')
  const shader = await loadFocus('shader', { pluginRoot: PLUGIN_ROOT })
  // A change to a shared include file has to bring the core GPU checks, not only the compute one.
  const hits = checksForFiles(shader, ['Assets/Shaders/Lit.hlsl'])
  assert.ok(hits.length >= 6, `只命中 ${hits.length} 条检查项`)
  assert.ok(hits.some((check) => check.question.includes('低精度')))
  assert.ok(hits.some((check) => check.question.includes('cbuffer')))
})

test('a missing focus file lists the paths it looked at', async (t) => {
  const moduleDir = await tempDir(t)
  await assert.rejects(
    () => loadFocus('nope', { pluginRoot: PLUGIN_ROOT, moduleDir }),
    /找不到侧重文件 nope，查过这些路径/
  )
})

test('the rule parser accepts only the documented shape', () => {
  assert.deepEqual(parseFocusRule('**/*.shader => shader'), { glob: '**/*.shader', focus: 'shader' })
  assert.deepEqual(parseFocusRule('  Editor/**  =>  editor-tool  '), { glob: 'Editor/**', focus: 'editor-tool' })
  assert.equal(parseFocusRule('**/*.shader'), null)
  assert.equal(parseFocusRule('=> shader'), null)
  assert.equal(parseFocusRule('Editor/** => Editor Tool'), null)
  assert.deepEqual(DEFAULT_FOCUS_RULES.map(parseFocusRule).filter(Boolean).length, DEFAULT_FOCUS_RULES.length)
})

test('glob matching keeps ** across directories and * inside one', () => {
  assert.ok(globToRegExp('**/*.shader').test('x.shader'))
  assert.ok(globToRegExp('**/*.shader').test('a/b/x.shader'))
  assert.ok(!globToRegExp('**/*.shader').test('a/b/x.hlsl'))
  assert.ok(globToRegExp('src/*.js').test('src/a.js'))
  assert.ok(!globToRegExp('src/*.js').test('src/deep/a.js'))
  assert.ok(globToRegExp('Editor/**').test('Editor/nested/a.cs'))
  assert.ok(globToRegExp('a.b[c].js').test('a.b[c].js'))
  assert.ok(globToRegExp('Assets/**/Editor/**').test('Assets/X/Editor/Y/a.cs'))
  assert.ok(!globToRegExp('Assets/**/Editor/**').test('Assets/X/Runtime/a.cs'))
})

test('the first matching rule decides the focus of a path', () => {
  const rules = DEFAULT_FOCUS_RULES.map(parseFocusRule)
  assert.equal(focusForPath('lib/slice-module/tool.js', rules, 'plugin-dev'), 'plugin-dev')
  assert.equal(focusForPath('Runtime/core/Render.cpp', rules, 'plugin-dev'), 'engine-runtime')
  assert.equal(focusForPath('Editor/Import/ImportTool.cs', rules, 'plugin-dev'), 'editor-tool')
  assert.equal(focusForPath('Assets/Shaders/Lit.shader', rules, 'plugin-dev'), 'shader')
  assert.equal(focusForPath('Assets/A/Editor/Tool.cs', rules, 'plugin-dev'), 'editor-tool')
  assert.equal(focusForPath('misc/notes.txt', rules, 'verify-tool'), 'verify-tool')
})

test('checks are picked by the changed files and de-duplicated', async () => {
  const focus = await loadFocus('shader', { pluginRoot: PLUGIN_ROOT })
  const hits = checksForFiles(focus, ['Assets/Shaders/Lit.shader', 'Assets/Shaders/Lit.hlsl'])
  assert.ok(hits.length >= 2)
  const questions = hits.map((check) => check.question)
  assert.equal(new Set(questions).size, questions.length)
  // A question whose glob matches no changed file is left out, but `*` questions always come back.
  const none = checksForFiles(focus, ['docs/readme.md'])
  assert.ok(none.every((check) => check.glob === '*'))
  assert.ok(checksForFiles(focus, []).every((check) => check.glob === '*'))
})
