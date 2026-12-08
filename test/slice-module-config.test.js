import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  MODULE_NAME, WINDOWS_RESERVED_NAME, modulesRootOf, resolveModuleDir
} from '../lib/slice-module/module-root.js'
import { initRepo, tempDir } from './helpers/slice-module.js'

function slash(value) {
  return String(value).replaceAll('\\', '/')
}

/** A sandbox path under the OS temp dir, spelled with forward slashes. */
async function sandbox(t) {
  return slash(await tempDir(t, 'slice-module-module-root-'))
}

/** A workspace entry as `resolveModuleDir` reads it; only `name` and `root` are used here. */
function workspace(name, root) {
  return { name, vcs: 'git', root }
}

test('an explicit moduleDir wins and keeps working as before', async (t) => {
  const base = await sandbox(t)
  const moduleDir = join(base, 'modules', 'alpha')
  assert.equal(await resolveModuleDir({ moduleDir }, {}), slash(moduleDir))
  assert.equal(
    await resolveModuleDir({ moduleDir, module: 'alpha' }, { aiOutRoot: join(base, 'custom') }),
    slash(moduleDir)
  )
})

test('an explicit moduleDir must be absolute and must name the same module', async (t) => {
  const base = await sandbox(t)
  await assert.rejects(
    () => resolveModuleDir({ moduleDir: 'modules/alpha' }, {}),
    /参数 moduleDir 必须是绝对路径/
  )
  await assert.rejects(
    () => resolveModuleDir({ moduleDir: join(base, 'alpha'), module: 'beta' }, {}),
    /moduleDir 和 module 指的不是同一个模块/
  )
  await assert.rejects(() => resolveModuleDir({}, {}), /需要 module（模块名）或 moduleDir/)
})

test('a Windows drive module directory keeps its spelling instead of gaining the current directory', async () => {
  assert.equal(await resolveModuleDir({ moduleDir: 'D:/repo/AIOut/alpha' }, {}), 'D:/repo/AIOut/alpha')
  assert.equal(await resolveModuleDir({ moduleDir: 'C:/repo/AIOut/alpha', module: 'alpha' }, {}), 'C:/repo/AIOut/alpha')
  // A drive-relative path names no place, so it is refused like any other relative path.
  await assert.rejects(
    () => resolveModuleDir({ moduleDir: 'C:alpha' }, {}),
    /参数 moduleDir 必须是绝对路径/
  )
})

test('a module name resolves below the configured fallback root', async (t) => {
  const base = await sandbox(t)
  const custom = slash(join(base, 'custom-modules'))
  assert.equal(await resolveModuleDir({ module: 'alpha' }, { aiOutRoot: custom }), `${custom}/alpha`)
})

test('an empty or unusable configured root is refused with a fixable sentence', async (t) => {
  const base = await sandbox(t)
  // Empty is a real setting ("modules live in their projects"), so a bare module name cannot be placed.
  await assert.rejects(
    () => resolveModuleDir({ module: 'alpha' }, { aiOutRoot: '' }),
    /没传 projectRoot，插件设置里也没有模块根目录（aiOutRoot）.*moduleDir 绝对路径/s
  )
  await assert.rejects(
    () => resolveModuleDir({ module: 'alpha' }, { aiOutRoot: 'modules/relative' }),
    /插件设置里的备用模块根目录（aiOutRoot）有误/
  )
  assert.equal(await resolveModuleDir({ module: 'alpha' }, { aiOutRoot: join(base, 'root') }), slash(join(base, 'root', 'alpha')))
})

test('only a plain module name is accepted', async () => {
  for (const good of ['alpha', 'Module-2', 'a.b_c-1', 'a', 'alpha.1']) {
    assert.equal(MODULE_NAME.test(good), true, good)
  }
  // A trailing dot is dropped by Windows, so `alpha.` and `alpha` would be two keys for one
  // directory and the conflict scan would report the module against itself.
  for (const bad of ['.', '..', 'a/b', '.hidden', 'with space', '-leading', 'alpha.', 'x'.repeat(65)]) {
    assert.equal(MODULE_NAME.test(bad), false, bad)
    await assert.rejects(() => resolveModuleDir({ module: bad }, {}), /参数 module 不是合法的模块名/)
  }
})

test('Windows device names are refused as module names', async () => {
  for (const name of ['con', 'PRN', 'aux', 'nul', 'com1', 'LPT9', 'nul.txt', 'Con.backup']) {
    assert.equal(MODULE_NAME.test(name), true, name)
    assert.equal(WINDOWS_RESERVED_NAME.test(name), true, name)
    await assert.rejects(() => resolveModuleDir({ module: name }, {}), /保留设备名/)
  }
  for (const name of ['console', 'nul1', 'com0', 'com10', 'alpha', 'printer']) {
    assert.equal(WINDOWS_RESERVED_NAME.test(name), false, name)
  }
})

test('the modules root comes from the setting, else from the module directory', async (t) => {
  const base = await sandbox(t)
  const moduleDir = join(base, 'elsewhere', 'alpha')
  const custom = slash(join(base, 'custom-modules'))
  assert.equal(modulesRootOf({ aiOutRoot: custom }, moduleDir), custom)
  // Without a setting the module directory's own parent is the root it belongs to.
  assert.equal(modulesRootOf({}, moduleDir), slash(join(base, 'elsewhere')))
  assert.equal(modulesRootOf({ aiOutRoot: '' }, moduleDir), slash(join(base, 'elsewhere')))
  assert.equal(modulesRootOf({ aiOutRoot: '' }, ''), '')
  assert.equal(modulesRootOf({ aiOutRoot: 'not/absolute' }, moduleDir), slash(join(base, 'elsewhere')))
})

test('module plus projectRoot lands in the AIOut folder of the real git top level', async (t) => {
  const base = await sandbox(t)
  const repo = await initRepo(join(base, 'repo'))
  const nested = join(repo, 'src', 'deep')
  await mkdir(nested, { recursive: true })
  const fromTop = await resolveModuleDir({ module: 'alpha', projectRoot: repo }, {})
  const fromNested = await resolveModuleDir({ module: 'alpha', projectRoot: nested }, {})
  assert.equal(fromTop, slash(join(repo, 'AIOut', 'alpha')))
  // A subdirectory of the repository names the same folder: git answers the real top level.
  assert.equal(fromNested, fromTop)
})

test('projectRoot beats a configured fallback root', async (t) => {
  const base = await sandbox(t)
  const repo = await initRepo(join(base, 'repo'))
  const custom = join(base, 'custom-modules')
  assert.equal(
    await resolveModuleDir({ module: 'alpha', projectRoot: repo }, { aiOutRoot: custom }),
    slash(join(repo, 'AIOut', 'alpha'))
  )
})

test('init derives the project folder from its main workspace', async (t) => {
  const base = await sandbox(t)
  const first = await initRepo(join(base, 'first'))
  const second = await initRepo(join(base, 'second'))
  const workspaces = [workspace('main', first), workspace('extra', second)]
  assert.equal(
    await resolveModuleDir({ action: 'init', module: 'alpha', workspaces }, {}),
    slash(join(first, 'AIOut', 'alpha'))
  )
  assert.equal(
    await resolveModuleDir({ action: 'init', module: 'alpha', workspaces, primaryWorkspace: 'extra' }, {}),
    slash(join(second, 'AIOut', 'alpha'))
  )
  await assert.rejects(
    () => resolveModuleDir({ action: 'init', module: 'alpha', workspaces, primaryWorkspace: 'missing' }, {}),
    /primaryWorkspace 指定的「missing」不在 workspaces 列表里（可选：main、extra）/
  )
})

test('a non-init projectRoot outside git needs the module state file', async (t) => {
  const base = await sandbox(t)
  const p4Root = join(base, 'p4-root')
  const moduleDir = join(p4Root, 'AIOut', 'alpha')
  await writeFile(join(base, 'placeholder'), '', 'utf8')
  await mkdir(moduleDir, { recursive: true })
  await writeFile(join(moduleDir, 'module.json'), '{}\n', 'utf8')
  assert.equal(
    await resolveModuleDir({ module: 'alpha', projectRoot: p4Root }, {}),
    slash(moduleDir)
  )
  await assert.rejects(
    () => resolveModuleDir({ module: 'beta', projectRoot: p4Root }, {}),
    /不是 git 仓库，其下也找不到 AIOut\/beta\/module\.json.*moduleDir 绝对路径/s
  )
})

test('init accepts a non-git projectRoot and leaves the validation to the workspace check', async (t) => {
  const base = await sandbox(t)
  const p4Root = join(base, 'p4-root')
  await mkdir(p4Root, { recursive: true })
  assert.equal(
    await resolveModuleDir({ action: 'init', module: 'alpha', projectRoot: p4Root }, {}),
    slash(join(p4Root, 'AIOut', 'alpha'))
  )
})

test('a projectRoot that is a link is refused outside git', async (t) => {
  const base = await sandbox(t)
  const real = join(base, 'real')
  await mkdir(real, { recursive: true })
  const link = join(base, 'linked')
  try {
    await symlink(real, link, process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error?.code)) {
      t.skip(`这个环境不允许创建目录链接（${error.code}），无法验证链接的 projectRoot`)
      return
    }
    throw error
  }
  await assert.rejects(
    () => resolveModuleDir({ module: 'alpha', projectRoot: link }, {}),
    /projectRoot 不能是符号链接或目录联接/
  )
})

test('every error names the tool', async (t) => {
  const base = await sandbox(t)
  const runs = [
    () => resolveModuleDir({}, {}),
    () => resolveModuleDir({ moduleDir: 'relative/dir' }, {}),
    () => resolveModuleDir({ module: '..' }, {}),
    () => resolveModuleDir({ module: 'alpha' }, { aiOutRoot: '' }),
    () => resolveModuleDir({ module: 'alpha', projectRoot: join(base, 'not-there') }, {})
  ]
  for (const run of runs) {
    await assert.rejects(run, (error) => String(error.message).startsWith('slice_module：'))
  }
})
