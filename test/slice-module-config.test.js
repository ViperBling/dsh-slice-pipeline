import test from 'node:test'
import assert from 'node:assert/strict'
import { homedir, tmpdir } from 'node:os'
import { join } from 'node:path'
import { DEFAULT_AI_OUT_ROOT } from '../lib/config.js'
import {
  MODULE_NAME, WINDOWS_RESERVED_NAME, modulesRootOf, resolveModuleDir
} from '../lib/slice-module/module-root.js'

function slash(value) {
  return String(value).replaceAll('\\', '/')
}

const HOME_MODULES = slash(join(homedir(), 'Documents/AIOut/modules'))
const SANDBOX = join(tmpdir(), 'slice-module-module-root')
const CUSTOM_ROOT = slash(join(SANDBOX, 'custom-modules'))

test('an explicit moduleDir wins and keeps working as before', () => {
  const moduleDir = join(SANDBOX, 'modules', 'alpha')
  assert.equal(resolveModuleDir({ moduleDir }, {}), slash(moduleDir))
  assert.equal(resolveModuleDir({ moduleDir, module: 'alpha' }, { aiOutRoot: CUSTOM_ROOT }), slash(moduleDir))
})

test('an explicit moduleDir must be absolute and must name the same module', () => {
  assert.throws(() => resolveModuleDir({ moduleDir: 'modules/alpha' }, {}), /参数 moduleDir 必须是绝对路径/)
  assert.throws(
    () => resolveModuleDir({ moduleDir: join(SANDBOX, 'alpha'), module: 'beta' }, {}),
    /moduleDir 和 module 指的不是同一个模块/
  )
  assert.throws(() => resolveModuleDir({}, {}), /需要 module（模块名）或 moduleDir（模块目录的绝对路径）/)
})

test('a module name resolves below the configured root', () => {
  assert.equal(resolveModuleDir({ module: 'alpha' }, { aiOutRoot: DEFAULT_AI_OUT_ROOT }), `${HOME_MODULES}/alpha`)
  // A caller that passes no aiOutRoot at all gets the shipped default, not an error.
  assert.equal(resolveModuleDir({ module: 'alpha' }, {}), `${HOME_MODULES}/alpha`)
  assert.equal(resolveModuleDir({ module: 'alpha' }, { aiOutRoot: CUSTOM_ROOT }), `${CUSTOM_ROOT}/alpha`)
})

test('an unusable configured root is refused', () => {
  assert.throws(() => resolveModuleDir({ module: 'alpha' }, { aiOutRoot: '' }), /没有模块根目录（aiOutRoot）/)
  assert.throws(() => resolveModuleDir({ module: 'alpha' }, { aiOutRoot: 'modules/relative' }), /插件设置里的模块根目录有误/)
})

test('only a plain module name is accepted', () => {
  for (const good of ['alpha', 'Module-2', 'a.b_c-1', 'a', 'alpha.1']) {
    assert.equal(MODULE_NAME.test(good), true, good)
    // The name passes both checks and only the missing root stops it.
    assert.throws(() => resolveModuleDir({ module: good }, { aiOutRoot: '' }), /没有模块根目录/)
  }
  // A trailing dot is dropped by Windows, so `alpha.` and `alpha` would be two keys for one
  // directory and the conflict scan would report the module against itself.
  for (const bad of ['.', '..', 'a/b', '.hidden', 'with space', '-leading', 'alpha.', 'x'.repeat(65)]) {
    assert.equal(MODULE_NAME.test(bad), false, bad)
    assert.throws(() => resolveModuleDir({ module: bad }, {}), /参数 module 不是合法的模块名/)
  }
})

test('Windows device names are refused as module names', () => {
  for (const name of ['con', 'PRN', 'aux', 'nul', 'com1', 'LPT9', 'nul.txt', 'Con.backup']) {
    assert.equal(MODULE_NAME.test(name), true, name)
    assert.equal(WINDOWS_RESERVED_NAME.test(name), true, name)
    assert.throws(() => resolveModuleDir({ module: name }, {}), /保留设备名/)
  }
  for (const name of ['console', 'nul1', 'com0', 'com10', 'alpha', 'printer']) {
    assert.equal(WINDOWS_RESERVED_NAME.test(name), false, name)
  }
})

test('the modules root comes from the setting, else from the module directory', () => {
  const moduleDir = join(SANDBOX, 'elsewhere', 'alpha')
  assert.equal(modulesRootOf({ aiOutRoot: CUSTOM_ROOT }, moduleDir), CUSTOM_ROOT)
  assert.equal(modulesRootOf({}, moduleDir), HOME_MODULES)
  assert.equal(modulesRootOf({ aiOutRoot: '' }, moduleDir), slash(join(SANDBOX, 'elsewhere')))
  assert.equal(modulesRootOf({ aiOutRoot: '' }, ''), '')
  assert.equal(modulesRootOf({ aiOutRoot: 'not/absolute' }, moduleDir), slash(join(SANDBOX, 'elsewhere')))
})

test('every error names the tool', () => {
  const runs = [
    () => resolveModuleDir({}, {}),
    () => resolveModuleDir({ moduleDir: 'relative/dir' }, {}),
    () => resolveModuleDir({ module: '..' }, {}),
    () => resolveModuleDir({ module: 'alpha' }, { aiOutRoot: '' })
  ]
  for (const run of runs) {
    assert.throws(run, (error) => String(error.message).startsWith('slice_module：'))
  }
})
