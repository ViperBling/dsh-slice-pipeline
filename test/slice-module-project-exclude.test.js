import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { runGit } from '../lib/slice-module/git.js'
import { toSlash } from '../lib/slice-module/fs-utils.js'
import { productIsolationProblem } from '../lib/slice-module/module-layout.js'
import { ensureProjectModuleExcluded } from '../lib/slice-module/project-exclude.js'
import { initRepo, tempDir, writeFileIn } from './helpers/slice-module.js'

/** The rule lines of an ignore file, without comments and blank lines. */
async function rulesOf(filePath) {
  const text = await readFile(filePath, 'utf8').catch(() => '')
  return text.split('\n').map((line) => line.replace(/\s+$/, ''))
    .filter((line) => line !== '' && !line.startsWith('#'))
}

/**
 * Whether the product repository calls a path ignored, asked with the same command and the same
 * environment switch the layout check uses. The answer is a boolean, so "git refused to answer" does not
 * look like "not ignored".
 */
async function isIgnored(root, relativePath) {
  const outcome = await runGit(['check-ignore', '--no-index', '--', relativePath], {
    cwd: root, env: { GIT_LITERAL_PATHSPECS: '0' }, allowExitCodes: [0, 1]
  })
  return outcome.code === 0
}

/** Whether a path exists at all. */
async function exists(target) {
  try {
    await readFile(target)
    return true
  } catch (error) {
    return error?.code === 'EISDIR'
  }
}

/**
 * A fresh product repository holding one module directory, one product file and nothing else.
 * @param t - node:test context
 * @param options - `{ name }` module directory name
 * @returns `{ root, excludePath }`; `excludePath` is the file the writer is expected to fill in
 */
async function productRepo(t, { name = 'mod-a' } = {}) {
  const base = await tempDir(t, 'project-exclude-')
  const root = await initRepo(join(base, 'product'))
  await writeFileIn(root, 'src/app.js', 'export const value = 1\n')
  await writeFileIn(root, `AIOut/${name}/src/own.js`, 'export const own = 1\n')
  await writeFileIn(root, `AIOut/${name}/notes.md`, 'module notes\n')
  await writeFileIn(root, 'AIOut/product-notes.md', 'product notes\n')
  return { root, excludePath: join(root, '.git', 'info', 'exclude') }
}

test('第一次就把规则写进仓库自己的排除文件，产品仓库随即按目录忽略它', async (t) => {
  const { root, excludePath } = await productRepo(t)
  const outcome = await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a' })
  assert.equal(outcome.problem, null, outcome.problem)
  assert.equal(outcome.changed, true)
  assert.equal(outcome.path, toSlash(excludePath))
  assert.deepEqual(await rulesOf(excludePath), ['/AIOut/mod-a/'])
  // The two questions the layout check asks: the directory itself, and a file below it.
  assert.equal(await isIgnored(root, 'AIOut/mod-a/'), true)
  assert.equal(await isIgnored(root, 'AIOut/mod-a/notes.md'), true)
  // A product file beside the module folder is not covered by the rule.
  assert.equal(await isIgnored(root, 'AIOut/product-notes.md'), false)
  // And the whole isolation check agrees once the directory is known to be a module.
  const isolation = await productIsolationProblem({
    workspace: { vcs: 'git', root }, excludes: ['AIOut/mod-a']
  })
  assert.equal(isolation.problem, null, isolation.problem)
})

test('规则已经在了就不再写，文件里只有那一行', async (t) => {
  const { root, excludePath } = await productRepo(t)
  const first = await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a' })
  assert.equal(first.changed, true)
  const written = await readFile(excludePath, 'utf8')
  for (let round = 0; round < 2; round += 1) {
    const outcome = await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a' })
    assert.equal(outcome.problem, null, outcome.problem)
    assert.equal(outcome.changed, false)
    assert.equal(outcome.path, toSlash(excludePath))
  }
  // Not one byte more: an unchanged file is what makes this call safe to repeat.
  assert.equal(await readFile(excludePath, 'utf8'), written)
  assert.deepEqual(await rulesOf(excludePath), ['/AIOut/mod-a/'])
})

test('别的等价写法也算写过，不被改成另一种写法', async (t) => {
  // Every spelling here ignores the directory for git, so none of them needs the rule again.
  const spellings = [
    'AIOut/mod-a/\n',
    '/AIOut/mod-a\n',
    'AIOut/mod-a\n',
    '/AIOut/mod-a/   \n',
    '/AIOut/mod-a/\r\n'
  ]
  for (const spelling of spellings) {
    const { root, excludePath } = await productRepo(t)
    await writeFile(excludePath, spelling, 'utf8')
    const outcome = await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a' })
    assert.equal(outcome.problem, null, outcome.problem)
    assert.equal(outcome.changed, false, `这份写法应当算等价：${JSON.stringify(spelling)}`)
    assert.equal(await readFile(excludePath, 'utf8'), spelling, '等价规则不该被改写')
    assert.equal(await isIgnored(root, 'AIOut/mod-a/'), true)
  }
})

test('看着像、其实不生效的写法不算写过，规则照样补上', async (t) => {
  // A leading blank is a literal name for git, so this line ignores nothing and the rule is still needed.
  const { root, excludePath } = await productRepo(t)
  await writeFile(excludePath, '  /AIOut/mod-a/\n', 'utf8')
  const outcome = await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a' })
  assert.equal(outcome.problem, null, outcome.problem)
  assert.equal(outcome.changed, true)
  assert.deepEqual(await rulesOf(excludePath), ['  /AIOut/mod-a/', '/AIOut/mod-a/'])
  assert.equal(await isIgnored(root, 'AIOut/mod-a/'), true)
})

test('排除文件不在时把 info 目录和文件一起建出来', async (t) => {
  const { root, excludePath } = await productRepo(t)
  assert.equal(await exists(join(root, '.git')), true, '仓库本身在，缺的只是 exclude 文件')
  await rm(join(root, '.git', 'info'), { recursive: true, force: true })
  assert.equal(await exists(excludePath), false)
  const outcome = await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a' })
  assert.equal(outcome.problem, null, outcome.problem)
  assert.equal(outcome.changed, true)
  assert.equal(await readFile(excludePath, 'utf8'), '/AIOut/mod-a/\n')
  assert.equal(await isIgnored(root, 'AIOut/mod-a/notes.md'), true)
})

test('从仓库里的子目录调用，规则还是写到仓库的那份排除文件', async (t) => {
  const { root, excludePath } = await productRepo(t)
  const outcome = await ensureProjectModuleExcluded({ workspaceRoot: join(root, 'src'), moduleName: 'mod-a' })
  assert.equal(outcome.problem, null, outcome.problem)
  assert.equal(outcome.changed, true)
  assert.equal(outcome.path, toSlash(excludePath))
  assert.deepEqual(await rulesOf(excludePath), ['/AIOut/mod-a/'])
  assert.equal(await isIgnored(root, 'AIOut/mod-a/'), true)
})

test('不是 git 仓库时给一句能照做的中文提示，不抛错也不建文件', async (t) => {
  const base = await tempDir(t, 'project-exclude-plain-')
  const root = join(base, 'not-a-repo')
  await mkdir(root, { recursive: true })
  const outcome = await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a' })
  assert.notEqual(outcome.problem, null)
  assert.match(outcome.problem, /不是一个可用的 git 工作区/)
  assert.match(outcome.problem, /git init/)
  assert.equal(outcome.changed, false)
  assert.equal(outcome.path, '')
  assert.equal(await exists(join(root, '.git')), false)
})

test('求不出 git 公共目录时只返回提示，排除文件一个字节都不动', async (t) => {
  const { root, excludePath } = await productRepo(t)
  const before = await readFile(excludePath, 'utf8')
  const asked = []
  const probe = async (args, options) => {
    asked.push(args.join(' '))
    if (args.includes('--git-common-dir')) {
      // Shaped like the failure `runGit` reports for a non-zero exit code.
      const failure = new Error('fatal: 读不出公共目录')
      failure.code = 128
      throw failure
    }
    return runGit(args, options)
  }
  const outcome = await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a', probe })
  assert.notEqual(outcome.problem, null)
  assert.match(outcome.problem, /公共目录/)
  assert.equal(outcome.changed, false)
  assert.equal(await readFile(excludePath, 'utf8'), before)
  assert.ok(asked.some((line) => line.includes('--git-common-dir')), asked.join(' / '))
})

test('排除文件写不进去时只返回提示，原来那一层还在', async (t) => {
  const { root } = await productRepo(t)
  const infoPath = join(root, '.git', 'info')
  await rm(infoPath, { recursive: true, force: true })
  // The place the exclude file belongs to is taken by a plain file: nothing can be created below it.
  await writeFile(infoPath, 'a plain file where the directory should be\n', 'utf8')
  const outcome = await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a' })
  assert.notEqual(outcome.problem, null)
  assert.match(outcome.problem, /没有写/)
  assert.equal(outcome.changed, false)
  assert.equal(await readFile(infoPath, 'utf8'), 'a plain file where the directory should be\n')
  assert.equal(await exists(join(infoPath, 'exclude')), false)
})

test('排除文件最后一行没有换行时，新规则自成一行', async (t) => {
  const { root, excludePath } = await productRepo(t)
  // A file whose last line has no newline would join the new rule onto that line without the break.
  await writeFile(excludePath, '*.local', 'utf8')
  const outcome = await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a' })
  assert.equal(outcome.problem, null, outcome.problem)
  assert.equal(outcome.changed, true)
  assert.equal(await readFile(excludePath, 'utf8'), '*.local\n/AIOut/mod-a/\n')
  assert.deepEqual(await rulesOf(excludePath), ['*.local', '/AIOut/mod-a/'])
  assert.equal(await isIgnored(root, 'AIOut/mod-a/'), true)
})

test('模块名不能直接写进规则时什么都不写', async (t) => {
  const { root, excludePath } = await productRepo(t)
  const outcome = await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: '../mod-a' })
  assert.notEqual(outcome.problem, null)
  assert.match(outcome.problem, /模块名/)
  assert.equal(outcome.changed, false)
  assert.deepEqual(await rulesOf(excludePath), [])
})

test('写入不碰仓库自己的 .gitignore', async (t) => {
  const { root, excludePath } = await productRepo(t)
  const ignorePath = join(root, '.gitignore')
  await writeFile(ignorePath, '*.log\n', 'utf8')
  assert.equal((await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a' })).changed, true)
  // The second call is the one that finds the rule already there; neither of them may touch the file.
  assert.equal((await ensureProjectModuleExcluded({ workspaceRoot: root, moduleName: 'mod-a' })).changed, false)
  assert.equal(await readFile(ignorePath, 'utf8'), '*.log\n')
  assert.deepEqual(await rulesOf(excludePath), ['/AIOut/mod-a/'])
})
