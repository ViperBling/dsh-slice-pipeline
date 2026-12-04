/**
 * A module may live inside the repository it works on. Its own directory then sits below `AIOut/` of
 * that repository, next to real product files, and every snapshot has to keep it out - without asking
 * `.gitignore` which directories are modules.
 *
 * These tests use real temporary git repositories: the protection is a git pathspec question, so a
 * stand-in would not prove anything.
 */

import { mkdir, readFile, rm, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import assert from 'node:assert/strict'
import test from 'node:test'
import { runGit } from '../lib/slice-module/git.js'
import { coversProtected, productModuleDirs, probePath } from '../lib/slice-module/module-layout.js'
import {
  assertTreeWithoutProtected, ensureSnapshotRepo, listTreeFiles, snapshotCommit, snapshotDir,
  snapshotOptions
} from '../lib/slice-module/snapshot-git.js'
import {
  commitAll, gitOutput, initRepo, tempDir, writeFileIn, writeJson
} from './helpers/slice-module.js'

/**
 * A module document shaped the way `init` writes one: the format version, a written revision, the
 * contract and the Slice list all belong to a real module state.
 */
function moduleDocument(name, root) {
  return {
    schemaVersion: 1,
    module: name,
    title: '一个模块',
    revision: 1,
    contract: { goal: '把流程做出来', nonGoals: [], acceptance: [], asOf: null, decisions: [] },
    workspaces: { main: { name: 'main', vcs: 'git', root, build: [], tests: [] } },
    outline: { status: 'none', approvedAt: null, approvalQuote: null },
    slices: [],
    backlog: []
  }
}

/** A JSON file that only looks like a module state: two matching fields and nothing else. */
function lookalikeState(name, root) {
  return { module: name, workspaces: { main: { name: 'main', vcs: 'git', root, build: [], tests: [] } } }
}

/** Write one module document, creating its directory first. */
async function writeModuleState(moduleDir, value) {
  await mkdir(moduleDir, { recursive: true })
  await writeJson(join(moduleDir, 'module.json'), value)
}

/**
 * A product repository that holds one module directory and some real product files.
 * @param t - node:test context
 * @param options - `{ ignoreWith: 'gitignore' | 'info-exclude', name }`
 * @returns `{ root, moduleDir, gitDir }`
 */
async function productRepo(t, { ignoreWith = 'gitignore', name = 'mod-a' } = {}) {
  const base = await tempDir(t, 'project-local-')
  const root = await initRepo(join(base, 'product'))
  await writeFileIn(root, 'README.md', 'product readme\n')
  await writeFileIn(root, 'src/app.js', 'export const value = 1\n')
  const moduleDir = join(root, 'AIOut', name)
  await writeModuleState(moduleDir, moduleDocument(name, root))
  await writeFileIn(moduleDir, 'src/own.js', 'export const own = 1\n')
  await writeFileIn(moduleDir, 'notes.md', 'module notes\n')
  await writeFileIn(root, 'AIOut/product-notes.md', 'product notes\n')
  const rule = `AIOut/${name}/\n`
  if (ignoreWith === 'info-exclude') {
    await mkdir(join(root, '.git', 'info'), { recursive: true })
    await writeFile(join(root, '.git', 'info', 'exclude'), rule, 'utf8')
  } else {
    await writeFile(join(root, '.gitignore'), rule, 'utf8')
  }
  await commitAll(root, 'first')
  const gitDir = join(base, 'store')
  await ensureSnapshotRepo(gitDir)
  return { root, moduleDir, gitDir }
}

test('a parent range is snapshotted with only the product files when a module lives below it', async (t) => {
  const { root, gitDir } = await productRepo(t)
  const rule = await productModuleDirs({ workspaceRoot: root })
  assert.deepEqual(rule.excludes, ['AIOut/mod-a'])
  assert.deepEqual(rule.skipped, [])
  const options = snapshotOptions({ vcs: 'git' }, ['AIOut/'], { excludes: rule.excludes })
  const snapshot = await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: options.paths, ignoreRules: options.ignoreRules,
    excludes: options.excludes, message: 'baseline'
  })
  assert.deepEqual(await listTreeFiles(gitDir, snapshot.commit), ['AIOut/product-notes.md'])
  // The product file is really there and the module directory is untouched on disk.
  assert.equal(await readFile(join(root, 'AIOut', 'product-notes.md'), 'utf8'), 'product notes\n')
  assert.equal(await readFile(join(root, 'AIOut', 'mod-a', 'src', 'own.js'), 'utf8'), 'export const own = 1\n')
})

test('the exclusion does not come from the ignore rule that happens to be in place', async (t) => {
  // `.git/info/exclude` lives in the user's repository, outside anything the snapshot store can read,
  // so the same result here shows the exclusion list is the one built from the directory itself.
  const { root, gitDir } = await productRepo(t, { ignoreWith: 'info-exclude' })
  const rule = await productModuleDirs({ workspaceRoot: root })
  assert.deepEqual(rule.excludes, ['AIOut/mod-a'])
  const options = snapshotOptions({ vcs: 'git' }, ['AIOut'], { excludes: rule.excludes })
  const snapshot = await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: options.paths, ignoreRules: options.ignoreRules,
    excludes: options.excludes, message: 'baseline'
  })
  assert.deepEqual(await listTreeFiles(gitDir, snapshot.commit), ['AIOut/product-notes.md'])
})

test('without -f git refuses the whole parent range, so the force flag is part of the contract', async (t) => {
  // The negative control: this is the command shape the snapshot would use without `-f`. It has to fail
  // here, otherwise the test above would pass for the wrong reason. A private index keeps the user's own
  // index out of the experiment.
  const { root } = await productRepo(t)
  const indexFile = join(root, '.git', 'probe-index')
  const env = { GIT_INDEX_FILE: indexFile, GIT_LITERAL_PATHSPECS: '0' }
  const outcome = await runGit(
    ['add', '-A', '--', ':(top,literal)AIOut', ':(top,exclude,literal)AIOut/mod-a'],
    { cwd: root, env, allowExitCodes: [0, 1] }
  )
  assert.equal(outcome.code, 1)
  assert.match(String(outcome.stderr), /ignored/i)
  const forced = await runGit(
    ['add', '-A', '-f', '--', ':(top,literal)AIOut', ':(top,exclude,literal)AIOut/mod-a'],
    { cwd: root, env }
  )
  assert.equal(forced.code, 0)
  const listed = await runGit(['ls-files', '-z', '--cached'], { cwd: root, env })
  assert.deepEqual(String(listed.stdout).split('\0').filter((item) => item !== ''), ['AIOut/product-notes.md'])
})

test('a product directory whose name only starts like a module still enters the snapshot', async (t) => {
  const { root, gitDir } = await productRepo(t)
  await writeFileIn(root, 'AIOut/mod-ab/product.js', 'export const other = 1\n')
  const rule = await productModuleDirs({ workspaceRoot: root })
  assert.deepEqual(rule.excludes, ['AIOut/mod-a'])
  const options = snapshotOptions({ vcs: 'git' }, ['AIOut'], { excludes: rule.excludes })
  const snapshot = await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: options.paths, ignoreRules: options.ignoreRules,
    excludes: options.excludes, message: 'baseline'
  })
  assert.deepEqual(
    await listTreeFiles(gitDir, snapshot.commit),
    ['AIOut/mod-ab/product.js', 'AIOut/product-notes.md']
  )
})

test('a baseline that already holds module content is refused instead of being carried forward', async (t) => {
  const { root, gitDir } = await productRepo(t)
  // A base taken before the module directory was ignored: git recorded the module files as product files.
  await rm(join(root, '.gitignore'))
  const dirtyBase = await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: ['AIOut'], message: 'base taken too early'
  })
  assert.ok((await listTreeFiles(gitDir, dirtyBase.commit)).includes('AIOut/mod-a/module.json'))
  await writeFile(join(root, '.gitignore'), 'AIOut/mod-a/\n', 'utf8')
  const rule = await productModuleDirs({ workspaceRoot: root })
  const before = String((await runGit(['rev-list', '--all', '--count'], { cwd: gitDir })).stdout).trim()
  await assert.rejects(
    () => snapshotCommit({
      gitDir, workTree: root, sliceId: 'A1', paths: ['AIOut'], base: dirtyBase.commit, parent: dirtyBase.commit,
      excludes: rule.excludes, message: 'next'
    }),
    /已经混进了仓库内模块自己的路径.*AIOut\/mod-a/s
  )
  // Nothing was written: the store still holds exactly the commits it had.
  assert.equal(String((await runGit(['rev-list', '--all', '--count'], { cwd: gitDir })).stdout).trim(), before)
})

test('a file the user tracks on purpose inside a module directory stops the snapshot', async (t) => {
  const { root, gitDir } = await productRepo(t)
  // The user forced one module file into the product index: it is now both tracked and ignored, which is
  // exactly the list the snapshot would otherwise force in.
  await runGit(['add', '-f', '--', 'AIOut/mod-a/notes.md'], { cwd: root })
  const rule = await productModuleDirs({ workspaceRoot: root })
  await assert.rejects(
    () => snapshotCommit({
      gitDir, workTree: root, sliceId: 'A1', paths: ['AIOut'], excludes: rule.excludes, message: 'baseline'
    }),
    /AIOut\/mod-a\/notes\.md/
  )
})

test('a range that names a module path itself is refused, while its parent stays legal', async (t) => {
  const { root, gitDir } = await productRepo(t)
  const rule = await productModuleDirs({ workspaceRoot: root })
  await assert.rejects(
    () => snapshotCommit({
      gitDir, workTree: root, sliceId: 'A1', paths: ['AIOut/mod-a/src/own.js'], excludes: rule.excludes, message: 'x'
    }),
    /范围里点名了仓库内模块自己的路径/
  )
  assert.equal(coversProtected('AIOut', rule.excludes), null)
  assert.equal(coversProtected('AIOut/mod-a', rule.excludes), 'AIOut/mod-a')
  assert.equal(coversProtected('AIOut/mod-a/src/own.js', rule.excludes), 'AIOut/mod-a')
})

test('only real module directories below AIOut are recognised', async (t) => {
  const { root, moduleDir } = await productRepo(t)
  // A directory with a lookalike name that holds no module state.
  await writeFileIn(root, 'AIOut/empty-dir/readme.txt', 'not a module\n')
  // A module document that records another name.
  await writeModuleState(join(root, 'AIOut', 'wrong-name'), moduleDocument('something-else', root))
  // A module of another repository.
  await writeModuleState(join(root, 'AIOut', 'other-repo'), moduleDocument('other-repo', join(root, '..')))
  // A plain file next to the module directories.
  await writeFileIn(root, 'AIOut/notes.txt', 'a product file\n')
  const rule = await productModuleDirs({ workspaceRoot: root })
  assert.deepEqual(rule.excludes, ['AIOut/mod-a'])
  const skipped = rule.skipped.map((item) => item.dir.replaceAll('\\', '/')).sort()
  assert.deepEqual(skipped, ['AIOut/other-repo', 'AIOut/wrong-name'].map((item) => join(root, item).replaceAll('\\', '/')))
  assert.equal(rule.modules.length, 1)
  assert.equal(rule.modules[0].name, 'mod-a')
  // The module probed here is the one the layout module hands to a caller: the same place, no link.
  const probe = await probePath(moduleDir)
  assert.equal(probe.exists, true)
  assert.equal(probe.kind, 'directory')
  assert.equal(probe.input, probe.real)
})

test('the module this call works for counts as a module even when its recorded name differs', async (t) => {
  const { root } = await productRepo(t)
  const renamed = join(root, 'AIOut', 'renamed-dir')
  await writeModuleState(renamed, moduleDocument('an-older-name', root))
  const without = await productModuleDirs({ workspaceRoot: root })
  assert.deepEqual(without.excludes, ['AIOut/mod-a'])
  const withCurrent = await productModuleDirs({ workspaceRoot: root, currentModuleDir: renamed })
  assert.deepEqual([...withCurrent.excludes].sort(), ['AIOut/mod-a', 'AIOut/renamed-dir'])
})

test('a module of this repository whose own state cannot be read is refused, not left out', async (t) => {
  const { root, moduleDir } = await productRepo(t)
  await writeFile(join(moduleDir, 'module.json'), '{ 这不是 JSON', 'utf8')
  await assert.rejects(
    () => productModuleDirs({ workspaceRoot: root, currentModuleDir: moduleDir }),
    /模块状态读不出来/
  )
})

test('a linked module directory is not treated as a module and is reported instead', async (t) => {
  const { root } = await productRepo(t)
  const elsewhere = join(root, '..', 'linked-module')
  await writeModuleState(elsewhere, moduleDocument('linked-mod', root))
  try {
    await symlink(elsewhere, join(root, 'AIOut', 'linked-mod'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error?.code)) {
      t.skip(`这个环境不允许创建目录链接（${error.code}），无法验证链接边界`)
      return
    }
    throw error
  }
  const rule = await productModuleDirs({ workspaceRoot: root })
  assert.deepEqual(rule.excludes, ['AIOut/mod-a'])
  assert.ok(rule.skipped.some((item) => item.dir.replaceAll('\\', '/').endsWith('AIOut/linked-mod')))
})

test('a tree that holds module content is refused before any material is built from it', async (t) => {
  const { root, gitDir } = await productRepo(t)
  await rm(join(root, '.gitignore'))
  const dirty = await snapshotCommit({ gitDir, workTree: root, sliceId: 'A1', paths: ['AIOut'], message: 'dirty' })
  await writeFile(join(root, '.gitignore'), 'AIOut/mod-a/\n', 'utf8')
  const rule = await productModuleDirs({ workspaceRoot: root })
  await assert.rejects(
    () => assertTreeWithoutProtected({ gitDir, commit: dirty.commit, excludes: rule.excludes, where: '基线' }),
    /混进了仓库内模块自己的路径/
  )
  // A clean tree passes the same check without touching anything.
  const clean = await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: ['AIOut'], excludes: rule.excludes, message: 'clean'
  })
  await assertTreeWithoutProtected({ gitDir, commit: clean.commit, excludes: rule.excludes, where: '基线' })
})

test('the product rule reads the real top level rather than the spelling it was given', async (t) => {
  const { root } = await productRepo(t)
  const nested = join(root, 'src')
  const fromNested = await productModuleDirs({ workspaceRoot: nested })
  const fromTop = await productModuleDirs({ workspaceRoot: root })
  assert.deepEqual(fromNested.excludes, fromTop.excludes)
  assert.equal(fromNested.top.replaceAll('\\', '/').toLowerCase(), fromTop.top.replaceAll('\\', '/').toLowerCase())
  assert.equal(await gitOutput(root, ['rev-parse', '--show-toplevel']).then((text) => text.trim().replaceAll('\\', '/')), fromTop.top)
})

test('the store never touches the product index or the ignore rules it works next to', async (t) => {
  const { root, gitDir, moduleDir } = await productRepo(t)
  const before = await gitOutput(root, ['ls-files', '-z', '--cached'])
  const beforeHead = await gitOutput(root, ['rev-parse', 'HEAD'])
  const ignoreText = await readFile(join(root, '.gitignore'), 'utf8')
  const rule = await productModuleDirs({ workspaceRoot: root })
  const options = snapshotOptions({ vcs: 'git' }, ['AIOut'], { excludes: rule.excludes })
  await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: options.paths, ignoreRules: options.ignoreRules,
    excludes: options.excludes, message: 'baseline'
  })
  assert.equal(await gitOutput(root, ['ls-files', '-z', '--cached']), before)
  assert.equal(await gitOutput(root, ['rev-parse', 'HEAD']), beforeHead)
  assert.equal(await readFile(join(root, '.gitignore'), 'utf8'), ignoreText)
  // The snapshot store of a module in the repository is still the module's own private directory, and the
  // product repository is only ever read.
  assert.deepEqual(snapshotDir(moduleDir, 'main'), join(moduleDir, '.snapshots', 'main.git'))
})

test('a JSON file that only looks like a module state does not make a product directory a module', async (t) => {
  const { root } = await productRepo(t)
  // A real product directory that happens to hold data with the same two fields a module has.
  await writeModuleState(join(root, 'AIOut', 'manual'), lookalikeState('manual', root))
  await writeFileIn(root, 'AIOut/manual/index.md', '产品手册\n')
  const rule = await productModuleDirs({ workspaceRoot: root })
  assert.deepEqual(rule.excludes, ['AIOut/mod-a'])
  assert.ok(rule.skipped.some((item) => item.dir.replaceAll('\\', '/').endsWith('AIOut/manual')))
})

test('a module state file that is a link is not followed', async (t) => {
  const { root } = await productRepo(t)
  const outside = join(root, '..', 'outside-state.json')
  await writeFile(outside, JSON.stringify(moduleDocument('linked-state', root), null, 2), 'utf8')
  const dir = join(root, 'AIOut', 'linked-state')
  await mkdir(dir, { recursive: true })
  await writeFileIn(root, 'AIOut/linked-state/manual.md', '产品手册\n')
  try {
    await symlink(outside, join(dir, 'module.json'))
  } catch (error) {
    if (['EPERM', 'EACCES', 'ENOTSUP', 'EINVAL'].includes(error?.code)) {
      t.skip(`这个环境不允许创建文件链接（${error.code}），无法验证链接边界`)
      return
    }
    throw error
  }
  const rule = await productModuleDirs({ workspaceRoot: root })
  assert.deepEqual(rule.excludes, ['AIOut/mod-a'])
  assert.ok(rule.skipped.some((item) => item.dir.replaceAll('\\', '/').endsWith('AIOut/linked-state')))
})

test('an unrelated ignored product file stays out of a guarded snapshot', async (t) => {
  const { root, gitDir } = await productRepo(t)
  await writeFile(join(root, '.gitignore'), 'AIOut/mod-a/\n/src/local.env\n', 'utf8')
  await writeFileIn(root, 'src/local.env', 'SECRET=1\n')
  const rule = await productModuleDirs({ workspaceRoot: root })
  const options = snapshotOptions({ vcs: 'git' }, ['src/'], { excludes: rule.excludes })
  const snapshot = await snapshotCommit({
    gitDir, workTree: root, sliceId: 'A1', paths: options.paths, ignoreRules: options.ignoreRules,
    excludes: options.excludes, message: 'baseline'
  })
  const files = await listTreeFiles(gitDir, snapshot.commit)
  assert.deepEqual(files, ['src/app.js'])
  // The negative control: the plain forced add this snapshot used to run does pull that file in, so the
  // assertion above is about the fix and not about a file that never existed.
  const indexFile = join(root, '.git', 'probe-index-2')
  const env = { GIT_INDEX_FILE: indexFile, GIT_LITERAL_PATHSPECS: '0' }
  await runGit(['add', '-A', '-f', '--', 'src'], { cwd: root, env })
  const forced = await runGit(['ls-files', '-z', '--cached'], { cwd: root, env })
  assert.deepEqual(String(forced.stdout).split('\0').filter((item) => item !== ''), ['src/app.js', 'src/local.env'])
})

test('a backslash inside a product file name is not a directory separator', () => {
  // Git reports names verbatim, so the only separator in them is `/`. A file called `mod-a\manual.txt`
  // sits in AIOut, not in the module directory AIOut/mod-a.
  assert.equal(coversProtected(String.raw`AIOut/mod-a\manual.txt`, ['AIOut/mod-a']), null)
  assert.equal(coversProtected('AIOut/mod-a/manual.txt', ['AIOut/mod-a']), 'AIOut/mod-a')
  assert.equal(coversProtected('AIOut/mod-a', ['AIOut/mod-a']), 'AIOut/mod-a')
})
