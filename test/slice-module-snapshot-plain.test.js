import test from 'node:test'
import assert from 'node:assert/strict'
import { mkdir, readFile, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import {
  applyCheckReverse, changedFiles, ensureSnapshotRepo, readSnapshotFile, snapshotCommit, snapshotDir, treeOf
} from '../lib/slice-module/snapshot-git.js'
import { withMetaCompanions } from '../lib/slice-module/p4-rules.js'
import { tempDir, writeFileIn } from './helpers/slice-module.js'

const SLICE = 'S01'

/**
 * A snapshot store plus a work tree that is not a git repository, i.e. the P4 shape.
 * @param t - node:test context
 * @returns `{ dir, root, moduleDir, gitDir }`
 */
async function setupPlain(t) {
  const dir = await tempDir(t, 'slice-plain-')
  const root = join(dir, 'workspace')
  const moduleDir = join(dir, 'module')
  await mkdir(root, { recursive: true })
  const gitDir = snapshotDir(moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  return { dir, root, moduleDir, gitDir }
}

test('a snapshot without ignore rules keeps files the local .gitignore matches', async (t) => {
  const { root, gitDir } = await setupPlain(t)
  await writeFileIn(root, '.gitignore', '*.cs\n')
  await writeFileIn(root, 'src/a.cs', 'public class A {}\n')
  await writeFileIn(root, 'src/a.cs.meta', 'guid: a\n')
  const snapshot = await snapshotCommit({
    gitDir, workTree: root, sliceId: SLICE, paths: withMetaCompanions(['src/']), ignoreRules: 'none', message: 'plain'
  })
  // The work tree is not a repository at all, so the range alone decides what enters the snapshot.
  assert.deepEqual(snapshot.ignored, [])
  assert.equal(await readSnapshotFile(gitDir, snapshot.commit, 'src/a.cs'), 'public class A {}\n')
  assert.equal(await readSnapshotFile(gitDir, snapshot.commit, 'src/a.cs.meta'), 'guid: a\n')
  assert.equal(await readSnapshotFile(gitDir, snapshot.commit, '.gitignore'), null)
})

test('a snapshot without ignore rules keeps CRLF content byte for byte', async (t) => {
  const { root, gitDir } = await setupPlain(t)
  const content = 'line one\r\nline two\r\n'
  await writeFileIn(root, 'src/crlf.cs', content)
  const snapshot = await snapshotCommit({
    gitDir, workTree: root, sliceId: SLICE, paths: ['src/crlf.cs'], ignoreRules: 'none', message: 'crlf'
  })
  const stored = await readSnapshotFile(gitDir, snapshot.commit, 'src/crlf.cs')
  assert.equal(stored, content)
  assert.ok(stored.includes('\r\n'))
})

test('a user global exclude file does not leak into a snapshot without ignore rules', async (t) => {
  const { dir, root, gitDir } = await setupPlain(t)
  await writeFileIn(root, 'src/a.cs', 'public class A {}\n')
  const excludes = join(dir, 'global-excludes')
  await writeFile(excludes, '*.cs\n', 'utf8')
  const globalConfig = join(dir, 'gitconfig')
  await writeFile(globalConfig, `[core]\n\texcludesFile = ${excludes.replace(/\\/g, '/')}\n`, 'utf8')
  const previous = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  t.after(() => {
    if (previous === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = previous
  })
  const snapshot = await snapshotCommit({
    gitDir, workTree: root, sliceId: SLICE, paths: ['src/a.cs'], ignoreRules: 'none', message: 'global excludes'
  })
  assert.equal(await readSnapshotFile(gitDir, snapshot.commit, 'src/a.cs'), 'public class A {}\n')
})

test('the .meta of a new folder enters a snapshot through the companion paths', async (t) => {
  const { root, gitDir } = await setupPlain(t)
  await writeFileIn(root, 'Plugins/NewThing/NewThing.cs', 'public class NewThing {}\n')
  await writeFileIn(root, 'Plugins/NewThing/NewThing.cs.meta', 'guid: new\n')
  // The metadata of a folder sits next to it, not inside it, so the folder path alone cannot bring it.
  await writeFileIn(root, 'Plugins/NewThing.meta', 'folderDefaultImporter\n')
  const scope = ['Plugins/NewThing/']
  assert.deepEqual(withMetaCompanions(scope), ['Plugins/NewThing/', 'Plugins/NewThing.meta'])
  const snapshot = await snapshotCommit({
    gitDir, workTree: root, sliceId: SLICE, paths: withMetaCompanions(scope), ignoreRules: 'none', message: 'folder meta'
  })
  assert.equal(await readSnapshotFile(gitDir, snapshot.commit, 'Plugins/NewThing.meta'), 'folderDefaultImporter\n')
  assert.equal(
    await readSnapshotFile(gitDir, snapshot.commit, 'Plugins/NewThing/NewThing.cs.meta'),
    'guid: new\n'
  )
})

test('reversing a patch works on a work tree that is not a git repository', async (t) => {
  const { dir, root } = await setupPlain(t)
  await writeFileIn(root, 'src/a.cs', 'second version\n')
  await writeFileIn(root, 'src/new.cs', 'brand new\n')
  const patchPath = join(dir, 'change.patch')
  await writeFile(patchPath, [
    'diff --git a/src/a.cs b/src/a.cs',
    '--- a/src/a.cs',
    '+++ b/src/a.cs',
    '@@ -1 +1 @@',
    '-first version',
    '+second version',
    'diff --git a/src/new.cs b/src/new.cs',
    '--- /dev/null',
    '+++ b/src/new.cs',
    '@@ -0,0 +1 @@',
    '+brand new',
    ''
  ].join('\n'), 'utf8')
  const outcome = await applyCheckReverse(root, patchPath)
  assert.equal(outcome.ok, true, outcome.output)
})

test('changedFiles reports the added, modified and deleted paths of two snapshots', async (t) => {
  const { root, gitDir } = await setupPlain(t)
  await writeFileIn(root, 'src/keep.cs', 'keep\n')
  await writeFileIn(root, 'src/change.cs', 'one\n')
  await writeFileIn(root, 'src/drop.cs', 'drop\n')
  const base = await snapshotCommit({
    gitDir, workTree: root, sliceId: SLICE, paths: ['src/'], ignoreRules: 'none', message: 'base'
  })
  await writeFileIn(root, 'src/change.cs', 'two\n')
  await writeFileIn(root, 'src/added.cs', 'added\n')
  await writeFileIn(root, 'src/drop.cs', '')
  await rm(join(root, 'src/drop.cs'))
  const check = await snapshotCommit({
    gitDir, workTree: root, sliceId: SLICE, paths: ['src/'], ignoreRules: 'none', parent: base.commit,
    base: base.commit, message: 'check'
  })
  const changes = await changedFiles(gitDir, base.commit, check.commit)
  const byPath = new Map(changes.map((item) => [item.path, item.status]))
  assert.equal(byPath.get('src/added.cs'), 'A')
  assert.equal(byPath.get('src/change.cs'), 'M')
  assert.equal(byPath.get('src/drop.cs'), 'D')
  assert.equal(byPath.has('src/keep.cs'), false)
  // The tree ids are only used to prove the two commits really differ.
  assert.notEqual(await treeOf(gitDir, base.commit), await treeOf(gitDir, check.commit))
  assert.equal(await readFile(join(root, 'src/change.cs'), 'utf8'), 'two\n')
})