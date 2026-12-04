/**
 * A module may be placed inside its own project: `init` is given `module` plus `projectRoot` (or only
 * the workspaces) and the module directory becomes `<repository>/AIOut/<module>`.
 *
 * The repository here is a real temporary git repository, because every answer this file checks comes
 * from git itself: the top level the folder hangs under, the exclude file git really reads, and the
 * status a person would see afterwards. Every git call goes through a helper that builds its
 * environment with `gitEnv()`, so a `GIT_DIR` exported by the calling shell cannot redirect a test
 * command to the user's own repository.
 */

import { mkdir, readFile, rm, stat, symlink, writeFile } from 'node:fs/promises'
import { dirname, join } from 'node:path'
import { fileURLToPath } from 'node:url'
import assert from 'node:assert/strict'
import test from 'node:test'
import { pathKey, toSlash } from '../lib/slice-module/fs-utils.js'
import { createSliceModuleTool } from '../lib/slice-module/tool.js'
import { toCanonicalDefinition } from '../lib/tool-schema.js'
import {
  commitAll, fakeAgentTeams, fakeTools, gitOutput, initRepo, tempDir, writeFileIn
} from './helpers/slice-module.js'

const EXEC = { agent: { id: 'lead-1' } }
const PLUGIN_ROOT = fileURLToPath(new URL('..', import.meta.url))

/** Settings an action reads; the fallback module root is empty, as it ships. */
const CONFIG = {
  roles: { designer: 'deepseek/deepseek-v4.1', task: 'deepseek/deepseek-v4.1', reviewer: '' },
  reasoningEfforts: { designer: 'max', task: 'high', reviewer: '' },
  externalAgents: { designer: { enabled: false }, reviewer: { enabled: false } },
  aiOutRoot: ''
}

/** The tool wired to fake host services and a fixed clock. */
function makeTool({ config = CONFIG } = {}) {
  return toCanonicalDefinition(createSliceModuleTool({
    pluginRoot: PLUGIN_ROOT,
    getConfig: () => config,
    getTeams: () => fakeAgentTeams().teams,
    getTools: () => fakeTools(),
    now: () => '2026-02-03T04:05:06.000Z'
  }).definition)
}

/** Whether a path exists at all. */
async function exists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/** One git workspace record pointing at a real repository. */
function gitWorkspace(root, name = 'main') {
  return { name, vcs: 'git', root, build: [], tests: [] }
}

/**
 * A product repository with one source file and one commit.
 * @param t - node:test context
 * @returns `{ root, tool }`; `root` is the repository top level
 */
async function productRepo(t) {
  const base = await tempDir(t, 'project-local-init-')
  const root = await initRepo(join(base, 'product'))
  await writeFileIn(root, 'src/app.js', 'export const value = 1\n')
  await commitAll(root, '初始提交')
  return { root, tool: makeTool() }
}

/** The parameters of one project-local `init`. */
function initParams(overrides = {}) {
  return { action: 'init', title: '演示模块', goal: '把流程做出来', ...overrides }
}

test('init with a module name and a project root builds the module inside the repository', async (t) => {
  const { root, tool } = await productRepo(t)
  const created = await tool.execute(initParams({
    module: 'mod-a', projectRoot: root, workspaces: [gitWorkspace(root)]
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  const moduleDir = toSlash(join(root, 'AIOut', 'mod-a'))
  assert.equal(toSlash(created.moduleDir), moduleDir, '模块目录应当是 <仓库>/AIOut/<模块名>')
  assert.equal(created.primaryWorkspace, 'main')

  // The ignore rule is this clone's own, in the exclude file git really reads; the product's
  // `.gitignore` is not created and not touched.
  assert.equal(created.exclude.changed, true, JSON.stringify(created.exclude))
  assert.equal(created.exclude.rule, '/AIOut/mod-a/')
  assert.equal(pathKey(created.exclude.path), pathKey(join(root, '.git', 'info', 'exclude')))
  assert.match(await readFile(join(root, '.git', 'info', 'exclude'), 'utf8'), /^\/AIOut\/mod-a\/$/m)
  assert.equal(await exists(join(root, '.gitignore')), false, '没有忽略规则的仓库不该因此多出一个 .gitignore')

  // The module never shows up as an untracked product file, not even for one status call.
  assert.equal((await gitOutput(root, ['status', '--porcelain'])).trim(), '')

  // What the state file records is what a later action reads back.
  const doc = JSON.parse(await readFile(join(moduleDir, 'module.json'), 'utf8'))
  assert.equal(doc.module, 'mod-a')
  assert.equal(doc.primaryWorkspace, 'main')
  assert.equal(pathKey(doc.workspaces.main.root), pathKey(root))
  assert.deepEqual(doc.workspaces.main, {
    name: 'main', vcs: 'git', root: toSlash(root), build: [], tests: []
  })
  assert.equal((await stat(join(moduleDir, 'module.md'))).isFile(), true)
})

test('init with only the workspaces puts the module in the first one', async (t) => {
  const { root, tool } = await productRepo(t)
  const created = await tool.execute(initParams({
    module: 'mod-a', workspaces: [gitWorkspace(root)]
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  assert.equal(toSlash(created.moduleDir), toSlash(join(root, 'AIOut', 'mod-a')))
  const doc = JSON.parse(await readFile(join(root, 'AIOut', 'mod-a', 'module.json'), 'utf8'))
  assert.equal(doc.primaryWorkspace, 'main')
})

test('init can name the main workspace instead of taking the first one', async (t) => {
  const base = await tempDir(t, 'project-local-primary-')
  const first = await initRepo(join(base, 'first'))
  const second = await initRepo(join(base, 'second'))
  await writeFileIn(first, 'src/one.js', 'export const one = 1\n')
  await writeFileIn(second, 'src/two.js', 'export const two = 2\n')
  await commitAll(first, '第一个仓库')
  await commitAll(second, '第二个仓库')
  const created = await makeTool().execute(initParams({
    module: 'mod-a',
    primaryWorkspace: 'second',
    workspaces: [gitWorkspace(first, 'first'), gitWorkspace(second, 'second')]
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  assert.equal(toSlash(created.moduleDir), toSlash(join(second, 'AIOut', 'mod-a')))
  assert.equal(created.primaryWorkspace, 'second')
  // The other workspace stays untouched: not one file of it is created.
  assert.equal(await exists(join(first, 'AIOut')), false)
})

test('a project-local module directory deeper than AIOut/<module> is refused and nothing is created', async (t) => {
  const { root, tool } = await productRepo(t)
  const shapes = [
    { label: 'AIOut 下面多一层', path: join(root, 'AIOut', 'mod-a', 'sub') },
    { label: 'AIOut 下面多一层 modules', path: join(root, 'AIOut', 'modules', 'mod-a') },
    { label: '不在 AIOut 下面', path: join(root, 'inner') },
    { label: 'AIOut 目录自己', path: join(root, 'AIOut') }
  ]
  for (const shape of shapes) {
    await assert.rejects(
      () => tool.execute(initParams({
        moduleDir: shape.path, workspaces: [gitWorkspace(root)]
      }), EXEC),
      /不能和工作区放在一起/,
      `这个形态应当被拒绝：${shape.label}`
    )
    assert.equal(await exists(join(shape.path, 'module.json')), false, `被拒绝后不该留下模块状态：${shape.label}`)
  }
  // Not one of the refused shapes left a half made folder behind.
  assert.equal(await exists(join(root, 'AIOut')), false, '被拒绝的 init 不该在仓库里留下 AIOut 目录')
  assert.equal((await gitOutput(root, ['status', '--porcelain'])).trim(), '')
})

test('a project-local module directory reached through a link is refused', async (t) => {
  const { root, tool } = await productRepo(t)
  const base = await tempDir(t, 'project-local-link-')
  const outside = join(base, 'outside')
  await mkdir(outside, { recursive: true })
  await mkdir(join(root, 'AIOut'), { recursive: true })
  const linkPath = join(root, 'AIOut', 'mod-a')
  try {
    await symlink(outside, linkPath, 'junction')
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'EEXIST'].includes(error?.code)) throw error
    t.skip(`这个环境不允许创建目录链接（${error.code}），无法验证链接边界`)
    return
  }
  await assert.rejects(
    () => tool.execute(initParams({ moduleDir: linkPath, workspaces: [gitWorkspace(root)] }), EXEC),
    /不能和工作区放在一起/
  )
  // The link itself is still the user's, and no module was written through it.
  assert.equal(await exists(join(outside, 'module.json')), false, '拒绝时不该透过链接写进模块状态')
  assert.equal(await exists(join(outside, 'module.md')), false, '拒绝时不该透过链接写进模块文档')
})

test('a module directory named through a link to the repository is refused and nothing is written', async (t) => {
  const { root, tool } = await productRepo(t)
  const base = await tempDir(t, 'project-local-alias-')
  const alias = join(base, 'product-link')
  try {
    // A junction needs no administrator rights on Windows, and it is the alias a Windows person really
    // has: the spelling below is outside the repository, the place it names is inside it.
    await symlink(root, alias, 'junction')
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'EEXIST'].includes(error?.code)) throw error
    t.skip(`这个环境不允许创建目录链接（${error.code}），无法验证链接别名`)
    return
  }
  const excludeBefore = await readFile(join(root, '.git', 'info', 'exclude'), 'utf8')
  const shapes = [
    { label: '经联接的 AIOut/<模块名>', path: join(alias, 'AIOut', 'mod-a') },
    { label: '经联接的仓库子目录', path: join(alias, 'src', 'deep') }
  ]
  for (const shape of shapes) {
    // The spelling is neither inside the workspace root nor above it, so only the place behind it can
    // show that this path belongs to the product repository at all.
    await assert.rejects(
      () => tool.execute(initParams({ moduleDir: shape.path, workspaces: [gitWorkspace(root)] }), EXEC),
      (error) => /不能和工作区放在一起/.test(error.message)
        && /符号链接或目录联接/.test(error.message),
      `经联接的路径应当被拒绝：${shape.label}`
    )
    assert.equal(await exists(join(shape.path, 'module.json')), false, `拒绝时不该透过联接写进模块状态：${shape.label}`)
    assert.equal(await exists(join(shape.path, 'module.md')), false, `拒绝时不该透过联接写进模块文档：${shape.label}`)
  }
  // The product repository itself is untouched: no AIOut folder, no module inside src, and not one
  // ignore rule written for a module that was never built.
  assert.equal(await exists(join(root, 'AIOut')), false, '被拒绝的 init 不该在仓库里留下 AIOut 目录')
  assert.equal(await exists(join(root, 'src', 'deep')), false, '被拒绝的 init 不该在仓库源码目录里留下模块目录')
  assert.equal(await readFile(join(root, '.git', 'info', 'exclude'), 'utf8'), excludeBefore, '被拒绝的 init 不该写排除规则')
  assert.equal((await gitOutput(root, ['status', '--porcelain'])).trim(), '')
})

test('a repository that already ignores the folder needs no second rule', async (t) => {
  const { root, tool } = await productRepo(t)
  // An equivalent rule in the same file, written the way a previous call would have written it.
  await writeFile(join(root, '.git', 'info', 'exclude'), 'AIOut/mod-a/\n', 'utf8')
  const before = await readFile(join(root, '.git', 'info', 'exclude'), 'utf8')
  const created = await tool.execute(initParams({
    module: 'mod-a', projectRoot: root, workspaces: [gitWorkspace(root)]
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  assert.equal(created.exclude.changed, false, JSON.stringify(created.exclude))
  // Not one byte more: the equivalent rule is recognised instead of being written twice.
  assert.equal(await readFile(join(root, '.git', 'info', 'exclude'), 'utf8'), before)
  assert.equal((await gitOutput(root, ['status', '--porcelain'])).trim(), '')
})

test('a repository whose own .gitignore already ignores the folder still gets a module', async (t) => {
  const { root, tool } = await productRepo(t)
  // The place the exclude file belongs to is taken by a plain file, so the plugin cannot write its
  // rule. The repository ignores the folder anyway, which is the one case where init may go on.
  await rm(join(root, '.git', 'info'), { recursive: true, force: true })
  await writeFile(join(root, '.git', 'info'), 'a plain file where the directory should be\n', 'utf8')
  await writeFile(join(root, '.gitignore'), 'AIOut/mod-a/\n', 'utf8')
  await commitAll(root, '在 .gitignore 里忽略模块目录')
  const created = await tool.execute(initParams({
    module: 'mod-a', projectRoot: root, workspaces: [gitWorkspace(root)]
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  // A warning, not a refusal: the module is built and the answer says why the rule could not be written.
  assert.equal(created.exclude.changed, false, JSON.stringify(created.exclude))
  assert.equal(created.exclude.fallbackIgnored, true, JSON.stringify(created.exclude))
  assert.notEqual(created.exclude.problem, null)
  assert.match(created.text, /未能写入排除文件/)
  assert.match(created.text, /已通过 .gitignore 或全局 excludesFile 按目录忽略了 AIOut\/mod-a/)
  assert.equal(await exists(join(root, 'AIOut', 'mod-a', 'module.json')), true, '警告放行时模块应当已经建好')
  // The product `.gitignore` really protects the folder, so the repository is as clean as it was.
  assert.equal((await gitOutput(root, ['status', '--porcelain'])).trim(), '')
  // The occupied place is left exactly as the user had it.
  assert.equal(await readFile(join(root, '.git', 'info'), 'utf8'), 'a plain file where the directory should be\n')
})

test('a repository that neither ignores the folder nor accepts a rule refuses to build the module', async (t) => {
  const { root, tool } = await productRepo(t)
  await rm(join(root, '.git', 'info'), { recursive: true, force: true })
  await writeFile(join(root, '.git', 'info'), 'a plain file where the directory should be\n', 'utf8')
  await assert.rejects(
    () => tool.execute(initParams({
      module: 'mod-a', projectRoot: root, workspaces: [gitWorkspace(root)]
    }), EXEC),
    /无法保证项目内模块目录被仓库忽略/
  )
  assert.equal(await exists(join(root, 'AIOut')), false, '拒绝时不该留下半个模块目录')
})

test('a .gitignore reverse rule keeps the folder out of the ignore list and init refuses', async (t) => {
  const { root, tool } = await productRepo(t)
  // `AIOut/*` ignores every folder below it, and the negation takes this one folder back out. A
  // `.gitignore` rule wins over the exclude file, so writing the rule is not enough.
  await writeFile(join(root, '.gitignore'), 'AIOut/*\n!AIOut/mod-a/\n', 'utf8')
  await commitAll(root, '反向规则')
  await assert.rejects(
    () => tool.execute(initParams({
      module: 'mod-a', projectRoot: root, workspaces: [gitWorkspace(root)]
    }), EXEC),
    /没有把项目内模块目录隔离干净/
  )
  assert.equal(await exists(join(root, 'AIOut', 'mod-a')), false, '拒绝时不该建出模块目录')
  assert.equal((await gitOutput(root, ['status', '--porcelain'])).trim(), '')
})

test('a project root outside every declared workspace is refused with the way out', async (t) => {
  const base = await tempDir(t, 'project-root-stray-')
  const declared = await initRepo(join(base, 'declared'))
  const stray = await initRepo(join(base, 'stray'))
  await writeFileIn(declared, 'src/app.js', 'export const value = 1\n')
  await commitAll(declared, '声明的工作区')
  await assert.rejects(
    () => makeTool().execute(initParams({
      module: 'mod-a', projectRoot: stray, workspaces: [gitWorkspace(declared)]
    }), EXEC),
    (error) => /不属于 workspaces 里的任何一个工作区/.test(error.message)
      && /projectRoot 指向对应工作区根目录/.test(error.message)
      && /直接传 moduleDir 绝对路径/.test(error.message)
  )
  assert.equal(await exists(join(stray, 'AIOut')), false, '被拒绝时不该在错的仓库里建目录')
})

test('a project root that disagrees with the named main workspace is refused', async (t) => {
  const base = await tempDir(t, 'project-root-clash-')
  const first = await initRepo(join(base, 'first'))
  const second = await initRepo(join(base, 'second'))
  await writeFileIn(first, 'src/one.js', 'export const one = 1\n')
  await writeFileIn(second, 'src/two.js', 'export const two = 2\n')
  await commitAll(first, '第一个仓库')
  await commitAll(second, '第二个仓库')
  await assert.rejects(
    () => makeTool().execute(initParams({
      module: 'mod-a',
      projectRoot: second,
      primaryWorkspace: 'first',
      workspaces: [gitWorkspace(first, 'first'), gitWorkspace(second, 'second')]
    }), EXEC),
    (error) => /primaryWorkspace（first）的根目录不一致/.test(error.message)
      && /只传其中一个/.test(error.message)
  )
  assert.equal(await exists(join(second, 'AIOut')), false, '被拒绝时不该在任何一边建目录')
})

test('a module directory that holds its workspace is refused', async (t) => {
  const { root } = await productRepo(t)
  // The parent folder of the repository: it contains the workspace, so no module of it could ever be
  // kept out of the product.
  await assert.rejects(
    () => makeTool().execute(initParams({ moduleDir: dirname(root), workspaces: [gitWorkspace(root)] }), EXEC),
    (error) => /不能把工作区包含在模块目录里面/.test(error.message)
      && /<仓库顶层>\/AIOut\/<模块名>/.test(error.message)
  )
  assert.equal(await exists(join(root, 'AIOut')), false, '被拒绝时不该在仓库里建目录')
})

test('a module directory inside a workspace other than primaryWorkspace is refused', async (t) => {
  const base = await tempDir(t, 'module-dir-primary-')
  const first = await initRepo(join(base, 'first'))
  const second = await initRepo(join(base, 'second'))
  await writeFileIn(first, 'src/one.js', 'export const one = 1\n')
  await writeFileIn(second, 'src/two.js', 'export const two = 2\n')
  await commitAll(first, '第一个仓库')
  await commitAll(second, '第二个仓库')
  // The module directory names its workspace by itself, so a different primary workspace is a
  // contradiction instead of something to pick a winner for.
  await assert.rejects(
    () => makeTool().execute(initParams({
      moduleDir: join(second, 'AIOut', 'mod-a'),
      primaryWorkspace: 'first',
      workspaces: [gitWorkspace(first, 'first'), gitWorkspace(second, 'second')]
    }), EXEC),
    (error) => /moduleDir 位于工作区 second 内，但 primaryWorkspace 指定了 first/.test(error.message)
      && /请把 primaryWorkspace 改成 second/.test(error.message)
  )
  for (const repo of [first, second]) {
    assert.equal(await exists(join(repo, 'AIOut')), false, '被拒绝时不该在任何一边建目录')
  }
})

test('a module path already staged in the product index is refused and nothing is created', async (t) => {
  const { root, tool } = await productRepo(t)
  // A module folder that exists and is real, but one of its files was already added to the product
  // index. A written ignore rule would keep new files out, yet this one would still be committed.
  await writeFileIn(root, 'AIOut/mod-a/notes.md', '模块自己的说明\n')
  await gitOutput(root, ['add', '-f', 'AIOut/mod-a/notes.md'])
  await assert.rejects(
    () => tool.execute(initParams({ module: 'mod-a', projectRoot: root, workspaces: [gitWorkspace(root)] }), EXEC),
    (error) => /没有把项目内模块目录隔离干净/.test(error.message)
      && /产品索引里还记着 AIOut\/mod-a\/notes\.md/.test(error.message)
  )
  assert.equal(await exists(join(root, 'AIOut', 'mod-a', 'module.json')), false, '被拒绝时不该留下模块状态')
  assert.equal(await exists(join(root, 'AIOut', 'mod-a', 'module.md')), false, '被拒绝时不该留下模块文档')
  // The staged product file is left exactly as the user had it.
  assert.equal(await readFile(join(root, 'AIOut', 'mod-a', 'notes.md'), 'utf8'), '模块自己的说明\n')
})

test('a project root below the repository top level still names the same AIOut folder', async (t) => {
  const { root, tool } = await productRepo(t)
  const created = await tool.execute(initParams({
    module: 'mod-a', projectRoot: join(root, 'src'), workspaces: [gitWorkspace(root)]
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  // git answers the real top level, so a directory of the repository is enough.
  assert.equal(toSlash(created.moduleDir), toSlash(join(root, 'AIOut', 'mod-a')))
})

test('a link that names a repository as the project root still builds the module inside it', async (t) => {
  const { root, tool } = await productRepo(t)
  const base = await tempDir(t, 'project-local-root-link-')
  const alias = join(base, 'product-link')
  try {
    await symlink(root, alias, 'junction')
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'EEXIST'].includes(error?.code)) throw error
    t.skip(`这个环境不允许创建目录链接（${error.code}），无法验证联接形式的 projectRoot`)
    return
  }
  // The project root is only asked where it is, never repaired: git answers the real top level, so a
  // link that leads into this repository still names the workspace that is already declared.
  const created = await tool.execute(initParams({
    module: 'mod-a', projectRoot: alias, workspaces: [gitWorkspace(root)]
  }), EXEC)
  assert.equal(created.ok, true, created.text ?? created.reason)
  assert.equal(toSlash(created.moduleDir), toSlash(join(root, 'AIOut', 'mod-a')))
  assert.equal(created.exclude.changed, true, JSON.stringify(created.exclude))
  assert.equal(await exists(join(root, 'AIOut', 'mod-a', 'module.json')), true)
})

test('a project root that is a link to a plain file is refused as not a directory', async (t) => {
  const { root, tool } = await productRepo(t)
  const base = await tempDir(t, 'project-local-file-link-')
  const file = join(base, 'notes.txt')
  await writeFile(file, '产品说明\n', 'utf8')
  const link = join(base, 'product-link')
  try {
    // Only a real file link shows this shape: a junction names a directory by construction.
    await symlink(file, link, 'file')
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'EEXIST'].includes(error?.code)) throw error
    t.skip(`这个环境不允许创建文件链接（${error.code}），无法验证 projectRoot 指向普通文件的链接`)
    return
  }
  // A link to a file leaves no directory to ask git about, so asking anyway would report a missing git
  // executable instead of what is wrong with the parameter.
  await assert.rejects(
    () => tool.execute(initParams({
      module: 'mod-a', projectRoot: link, workspaces: [gitWorkspace(root)]
    }), EXEC),
    (error) => /不是目录/.test(error.message) && !/找不到 git 命令/.test(error.message)
  )
  assert.equal(await exists(join(root, 'AIOut')), false, '被拒绝时不该建出模块目录')
})

test('two workspaces that name one repository through a link are refused as nested', async (t) => {
  const { root } = await productRepo(t)
  const base = await tempDir(t, 'project-local-workspace-alias-')
  const alias = join(base, 'product-link')
  try {
    await symlink(root, alias, 'junction')
  } catch (error) {
    if (!['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL', 'EEXIST'].includes(error?.code)) throw error
    t.skip(`这个环境不允许创建目录链接（${error.code}），无法验证两个工作区指向同一仓库`)
    return
  }
  // The two roots are different spellings of one folder, so the text alone would read them as two
  // separate workspaces and let the module be built into a repository it is not kept out of.
  await assert.rejects(
    () => makeTool().execute(initParams({
      module: 'mod-a',
      workspaces: [gitWorkspace(root, 'main'), gitWorkspace(alias, 'alias')]
    }), EXEC),
    (error) => /互相包含/.test(error.message) && /两个工作区必须是分开的目录/.test(error.message)
  )
  assert.equal(await exists(join(root, 'AIOut')), false, '被拒绝时不该建出模块目录')
})

test('a directory whose git file is broken is reported instead of being read as outside git', async (t) => {
  const base = await tempDir(t, 'project-local-broken-git-')
  const broken = join(base, 'broken')
  await mkdir(broken, { recursive: true })
  // git exits 128 here without saying "not a git repository", so this is a real failure and not the
  // answer "there is no repository". Reading it as that answer would fall through to the P4 branch and
  // pick a module location nobody asked for.
  await writeFile(join(broken, '.git'), 'garbage\n', 'utf8')
  await assert.rejects(
    () => makeTool().execute(initParams({
      module: 'mod-a', projectRoot: broken, workspaces: [gitWorkspace(broken)]
    }), EXEC),
    (error) => /问不出/.test(error.message)
      && /git 仓库顶层/.test(error.message)
      && /没法判断项目目录在不在 git 仓库里/.test(error.message)
  )
  assert.equal(await exists(join(broken, 'AIOut')), false, '被拒绝时不该建出模块目录')
})
