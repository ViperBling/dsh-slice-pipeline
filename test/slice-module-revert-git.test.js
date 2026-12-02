import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { spawn } from 'node:child_process'
import { once } from 'node:events'
import { mkdir, readFile, readdir, rename, rm, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { applyReverse, diffNames, readWorkTreeFile, restorePaths } from '../lib/slice-module/revert-git.js'
import {
  applyCheckReverse, currentTree, diffCommits, ensureSnapshotRepo, literalPath, snapshotCommit, snapshotDir
} from '../lib/slice-module/snapshot-git.js'
import { commitAll, gitOutput, initRepo, tempDir, writeFileIn } from './helpers/slice-module.js'

const BASE = [
  'const alpha = 1',
  'const beta = 2',
  'const gamma = 3',
  'const delta = 4',
  'const epsilon = 5',
  'const zeta = 6',
  ''
].join('\n')

// The change the slice made: two edited lines in one file, plus one new file.
const SLICE = BASE
  .replace('const beta = 2', 'const beta = 20 // slice edit')
  .replace('const zeta = 6', 'const zeta = 60 // slice edit')

const ADDED_FILE = 'src/b.js'

async function git(repo, args) {
  return gitOutput(repo, args)
}

async function sha256Of(file) {
  return createHash('sha256').update(await readFile(file)).digest('hex')
}

/**
 * A real repository with a committed baseline, the slice change present in the work tree, and the
 * patch that describes exactly that change (as the check action would have stored it).
 */
async function fixture(t) {
  const root = await tempDir(t, 'slice-module-revert-git-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await git(repo, ['config', 'core.autocrlf', 'false'])
  await writeFileIn(repo, 'src/a.js', BASE)
  await writeFileIn(repo, 'src/keep.txt', 'keep\n')
  await commitAll(repo, 'base')

  await writeFileIn(repo, 'src/a.js', SLICE)
  await writeFileIn(repo, ADDED_FILE, 'export const added = true\n')
  // Intent-to-add so `git diff` also shows the new file without committing anything.
  await git(repo, ['add', '-N', ADDED_FILE])
  const patch = await git(repo, ['diff', '--no-color', '--binary', '--src-prefix=a/', '--dst-prefix=b/'])
  const patchPath = join(root, 'slice.patch')
  await writeFile(patchPath, patch, 'latin1')
  return { root, repo, patchPath }
}

test('reverse-applying the checked patch puts the work tree back', async (t) => {
  const { repo, patchPath } = await fixture(t)

  // The plugin checks first: only a passing check may be reversed.
  const checked = await applyCheckReverse(repo, patchPath)
  assert.equal(checked.ok, true, checked.output)

  await applyReverse(repo, patchPath)
  assert.equal(await readFile(join(repo, 'src/a.js'), 'utf8'), BASE)
  await assert.rejects(() => readFile(join(repo, ADDED_FILE)), { code: 'ENOENT' })
  assert.equal(await readFile(join(repo, 'src/keep.txt'), 'utf8'), 'keep\n')
})

test('a conflicting reverse apply changes no file', async (t) => {
  const { repo, patchPath } = await fixture(t)
  // The user edited the same lines after the check, so the patch no longer matches the work tree.
  await writeFileIn(repo, 'src/a.js', BASE.replace('const beta = 2', 'const beta = 999 // user edit'))
  const before = {
    a: await sha256Of(join(repo, 'src/a.js')),
    b: await sha256Of(join(repo, ADDED_FILE))
  }

  const checked = await applyCheckReverse(repo, patchPath)
  assert.equal(checked.ok, false)
  await assert.rejects(() => applyReverse(repo, patchPath), (error) => {
    assert.match(error.message, /工作区没有动/)
    assert.match(error.message, /src\/a\.js/)
    return true
  })

  assert.equal(await sha256Of(join(repo, 'src/a.js')), before.a)
  assert.equal(await sha256Of(join(repo, ADDED_FILE)), before.b)
  assert.deepEqual((await readdir(join(repo, 'src'))).sort(), ['a.js', 'b.js', 'keep.txt'])
})

test('missing arguments are refused', async (t) => {
  const { repo, patchPath } = await fixture(t)
  await assert.rejects(() => applyReverse('', patchPath), /缺少参数 workTree/)
  await assert.rejects(() => applyReverse(repo, '   '), /缺少参数 patchPath/)
  await assert.rejects(() => diffNames('', 'aaa', 'bbb'), /缺少参数 gitDir/)
  await assert.rejects(() => diffNames(join(repo, '.git'), '', 'bbb'), /缺少参数 from/)
  await assert.rejects(() => diffNames(join(repo, '.git'), 'aaa', '  '), /缺少参数 to/)
})

test('diffNames lists the paths that differ between two revisions', async (t) => {
  const root = await tempDir(t, 'slice-module-diff-names-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await git(repo, ['config', 'core.autocrlf', 'false'])
  await writeFileIn(repo, 'src/a.js', 'const a = 1\n')
  await writeFileIn(repo, 'src/keep.txt', 'keep\n')
  await commitAll(repo, 'base')
  const base = (await git(repo, ['rev-parse', 'HEAD'])).trim()

  await writeFileIn(repo, 'src/a.js', 'const a = 2\n')
  await writeFileIn(repo, ADDED_FILE, 'const b = 1\n')
  await rm(join(repo, 'src/keep.txt'))
  await commitAll(repo, 'second')
  const second = (await git(repo, ['rev-parse', 'HEAD'])).trim()

  const gitDir = join(repo, '.git')
  assert.deepEqual(await diffNames(gitDir, base, second), ['src/a.js', 'src/b.js', 'src/keep.txt'])
  assert.deepEqual(await diffNames(gitDir, base, base), [])

  // Tree ids work too: the caller compares trees when it does not have a commit at hand.
  const baseTree = (await git(repo, ['rev-parse', base + '^{tree}'])).trim()
  const secondTree = (await git(repo, ['rev-parse', second + '^{tree}'])).trim()
  assert.deepEqual(await diffNames(gitDir, baseTree, secondTree), ['src/a.js', 'src/b.js', 'src/keep.txt'])
})

test('diffNames lists both sides of a rename', async (t) => {
  const root = await tempDir(t, 'slice-module-diff-renames-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await git(repo, ['config', 'core.autocrlf', 'false'])
  await writeFileIn(repo, 'old.txt', 'same content on both sides, long enough to be a rename\n')
  await commitAll(repo, 'first')
  const first = (await git(repo, ['rev-parse', 'HEAD'])).trim()

  await rename(join(repo, 'old.txt'), join(repo, 'new.txt'))
  await commitAll(repo, 'rename')
  const second = (await git(repo, ['rev-parse', 'HEAD'])).trim()

  const names = await diffNames(join(repo, '.git'), first, second)
  assert.deepEqual([...names].sort(), ['new.txt', 'old.txt'])
})

test('restorePaths puts a half-applied work tree back', async (t) => {
  const root = await tempDir(t, 'slice-module-restore-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await git(repo, ['config', 'core.autocrlf', 'false'])
  await writeFileIn(repo, 'a.txt', 'base a\n')
  await writeFileIn(repo, 'b.txt', 'base b\n')
  await writeFileIn(repo, 'gone.txt', 'base gone\n')
  await commitAll(repo, 'base')
  const gitDir = snapshotDir(join(root, 'module'), 'main')
  await ensureSnapshotRepo(gitDir)
  const paths = ['a.txt', 'b.txt', 'gone.txt', 'added.txt']
  const baseline = await snapshotCommit({
    gitDir, workTree: repo, sliceId: 'A1', paths: ['a.txt', 'b.txt', 'gone.txt'], message: 'baseline'
  })
  // The slice edits two files, deletes one and adds one.
  await writeFileIn(repo, 'a.txt', 'slice a\n')
  await writeFileIn(repo, 'b.txt', 'slice b\n')
  await rm(join(repo, 'gone.txt'))
  await writeFileIn(repo, 'added.txt', 'slice added\n')
  const check = await snapshotCommit({
    gitDir, workTree: repo, sliceId: 'A1', paths, parent: baseline.commit, base: baseline.commit, message: 'check'
  })
  const patch = await diffCommits(gitDir, baseline.commit, check.commit)
  const patchPath = join(root, 'slice.patch')
  await writeFile(patchPath, Buffer.from(patch, 'latin1'))

  // The tree of these paths right before the reverse apply: two files with the slice content, one
  // deleted file and one added file.
  const tree = await currentTree({ gitDir, workTree: repo, sliceId: 'A1', paths, base: baseline.commit })

  // A reverse apply that failed halfway: some old files are deleted, one is already reversed, the
  // added file is gone and the deleted file was recreated.
  await rm(join(repo, 'a.txt'))
  await writeFileIn(repo, 'b.txt', 'base b\n')
  await writeFileIn(repo, 'gone.txt', 'base gone\n')
  await rm(join(repo, 'added.txt'))

  const result = await restorePaths({ gitDir, workTree: repo, tree, baseline: baseline.commit, paths })
  assert.deepEqual(result.failed, [])
  assert.deepEqual(result.changed, [])
  assert.deepEqual([...result.restored].sort(), ['a.txt', 'added.txt', 'b.txt', 'gone.txt'])
  assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'slice a\n')
  assert.equal(await readFile(join(repo, 'b.txt'), 'utf8'), 'slice b\n')
  assert.equal(await readFile(join(repo, 'added.txt'), 'utf8'), 'slice added\n')
  await assert.rejects(() => readFile(join(repo, 'gone.txt')), { code: 'ENOENT' })
})

/** Hold one file with a read-only share mode, the way an editor or a compiler does on Windows. */
function holdFileForTest(filePath, readyPath) {
  const script = [
    `$stream = [System.IO.File]::Open('${filePath}', [System.IO.FileMode]::Open, [System.IO.FileAccess]::Read, [System.IO.FileShare]::Read)`,
    `[System.IO.File]::WriteAllText('${readyPath}', 'ready')`,
    'Start-Sleep -Seconds 120',
    '$stream.Close()'
  ].join('; ')
  return spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', script], {
    windowsHide: true,
    stdio: 'ignore'
  })
}

async function waitForFile(filePath, timeoutMs = 20000) {
  const started = Date.now()
  while (Date.now() - started < timeoutMs) {
    try {
      await readFile(filePath)
      return true
    } catch {
      await new Promise((resolve) => setTimeout(resolve, 50))
    }
  }
  return false
}

async function stopChild(child) {
  if (child.exitCode !== null) return
  child.kill()
  await Promise.race([once(child, 'exit'), new Promise((resolve) => setTimeout(resolve, 3000))])
}

test('a write that fails halfway is undone from the snapshot tree', { skip: process.platform !== 'win32' }, async (t) => {
  const root = await tempDir(t, 'slice-module-write-failure-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await git(repo, ['config', 'core.autocrlf', 'false'])
  for (const name of ['a.txt', 'b.txt', 'c.txt']) await writeFileIn(repo, name, `base ${name}\n`)
  await commitAll(repo, 'base')
  const gitDir = snapshotDir(join(root, 'module'), 'main')
  await ensureSnapshotRepo(gitDir)
  const paths = ['a.txt', 'b.txt', 'c.txt']
  const baseline = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'A1', paths, message: 'baseline' })
  for (const name of paths) await writeFileIn(repo, name, `slice ${name}\n`)
  const check = await snapshotCommit({
    gitDir, workTree: repo, sliceId: 'A1', paths, parent: baseline.commit, base: baseline.commit, message: 'check'
  })
  const patch = await diffCommits(gitDir, baseline.commit, check.commit)
  const patchPath = join(root, 'slice.patch')
  await writeFile(patchPath, Buffer.from(patch, 'latin1'))
  const tree = await currentTree({ gitDir, workTree: repo, sliceId: 'A1', paths, base: baseline.commit })
  const before = await Promise.all(paths.map((path) => readFile(join(repo, path))))

  const ready = join(root, 'lock-ready.txt')
  const child = holdFileForTest(join(repo, 'b.txt'), ready)
  try {
    assert.equal(await waitForFile(ready), true, 'the helper process did not lock the file')
    await assert.rejects(
      () => applyReverse(repo, patchPath, { gitDir, tree, baseline: baseline.commit, paths }),
      (error) => {
        assert.match(error.message, /已恢复到退回前的内容/)
        return true
      }
    )
    const after = await Promise.all(paths.map((path) => readFile(join(repo, path))))
    assert.deepEqual(after, before)
  } finally {
    await stopChild(child)
  }
})

test('a global core.autocrlf=true does not rewrite line endings', async (t) => {
  const root = await tempDir(t, 'slice-module-autocrlf-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  const globalConfig = join(root, 'gitconfig')
  await writeFile(globalConfig, '[core]\n\tautocrlf = true\n', 'utf8')
  const savedGlobal = process.env.GIT_CONFIG_GLOBAL
  process.env.GIT_CONFIG_GLOBAL = globalConfig
  t.after(() => {
    if (savedGlobal === undefined) delete process.env.GIT_CONFIG_GLOBAL
    else process.env.GIT_CONFIG_GLOBAL = savedGlobal
  })

  const LF = 'one\ntwo\nthree\n'
  const CRLF = 'one\r\ntwo\r\nthree\r\n'
  await writeFileIn(repo, 'lf.txt', LF)
  await writeFileIn(repo, 'crlf.txt', CRLF)
  const gitDir = snapshotDir(join(root, 'module'), 'main')
  await ensureSnapshotRepo(gitDir)
  const paths = ['lf.txt', 'crlf.txt']
  const baseline = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'A1', paths, message: 'baseline' })
  await writeFileIn(repo, 'lf.txt', 'one\ntwo changed\nthree\n')
  await writeFileIn(repo, 'crlf.txt', 'one\r\ntwo changed\r\nthree\r\n')
  const check = await snapshotCommit({
    gitDir, workTree: repo, sliceId: 'A1', paths, parent: baseline.commit, base: baseline.commit, message: 'check'
  })
  const patch = await diffCommits(gitDir, baseline.commit, check.commit)
  const patchPath = join(root, 'slice.patch')
  await writeFile(patchPath, Buffer.from(patch, 'latin1'))
  const tree = await currentTree({ gitDir, workTree: repo, sliceId: 'A1', paths, base: baseline.commit })

  await applyReverse(repo, patchPath, { gitDir, tree, baseline: baseline.commit, paths })
  assert.deepEqual(await readFile(join(repo, 'lf.txt')), Buffer.from(LF))
  assert.deepEqual(await readFile(join(repo, 'crlf.txt')), Buffer.from(CRLF))
})

/** A repository, a snapshot store, one committed base file set, a slice change and its patch. */
async function patchFixture(t, { base, slice, paths }) {
  const root = await tempDir(t, 'slice-module-apply-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await git(repo, ['config', 'core.autocrlf', 'false'])
  for (const [path, text] of Object.entries(base)) await writeFileIn(repo, path, text)
  await commitAll(repo, 'base')
  const gitDir = snapshotDir(join(root, 'module'), 'main')
  await ensureSnapshotRepo(gitDir)
  const baseline = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'A1', paths, message: 'baseline' })
  for (const [path, text] of Object.entries(slice)) await writeFileIn(repo, path, text)
  const check = await snapshotCommit({
    gitDir, workTree: repo, sliceId: 'A1', paths, parent: baseline.commit, base: baseline.commit, message: 'check'
  })
  const patch = await diffCommits(gitDir, baseline.commit, check.commit)
  const patchPath = join(root, 'slice.patch')
  await writeFile(patchPath, Buffer.from(patch, 'latin1'))
  const tree = await currentTree({ gitDir, workTree: repo, sliceId: 'A1', paths, base: baseline.commit })
  return { root, repo, gitDir, baseline, patchPath, tree }
}

test('restorePaths leaves a file alone that changed after the tree was taken', async (t) => {
  const { repo, gitDir, baseline, tree } = await patchFixture(t, {
    base: { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
    slice: { 'a.txt': 'slice a\n', 'b.txt': 'slice b\n' },
    paths: ['a.txt', 'b.txt']
  })
  const paths = ['a.txt', 'b.txt']

  // One file lost its slice content (the failed apply deleted it), the other one was saved by the
  // user after the tree was taken: that one must not be put back.
  await rm(join(repo, 'b.txt'))
  await writeFileIn(repo, 'a.txt', 'user saved this\n')
  const result = await restorePaths({ gitDir, workTree: repo, tree, baseline: baseline.commit, paths })
  assert.deepEqual(result.restored, ['b.txt'])
  assert.deepEqual(result.changed, ['a.txt'])
  assert.deepEqual(result.failed, [])
  assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'user saved this\n')
  assert.equal(await readFile(join(repo, 'b.txt'), 'utf8'), 'slice b\n')
})

test('a patch that does not apply leaves the work tree alone', async (t) => {
  const fixture = await patchFixture(t, {
    base: { 'a.txt': 'base a\n', 'b.txt': 'base b\n' },
    slice: { 'a.txt': 'slice a\n', 'b.txt': 'slice b\n' },
    paths: ['a.txt', 'b.txt']
  })
  const { repo, gitDir, baseline, patchPath, tree } = fixture
  const paths = ['a.txt', 'b.txt']

  // The user saves a.txt after the tree was taken but before the apply runs.
  await writeFileIn(repo, 'a.txt', 'user save\n')
  await assert.rejects(
    () => applyReverse(repo, patchPath, { gitDir, tree, baseline: baseline.commit, paths }),
    (error) => {
      assert.match(error.message, /工作区没有动/)
      assert.equal(/已恢复到退回前的内容/.test(error.message), false)
      return true
    }
  )
  assert.equal(await readFile(join(repo, 'a.txt'), 'utf8'), 'user save\n')
  assert.equal(await readFile(join(repo, 'b.txt'), 'utf8'), 'slice b\n')
})

test('a failed apply restores the old path of a rename', async (t) => {
  const root = await tempDir(t, 'slice-module-rename-restore-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await git(repo, ['config', 'core.autocrlf', 'false'])
  await writeFileIn(repo, 'src/old.txt', 'same content for a rename\n')
  await commitAll(repo, 'base')
  const gitDir = snapshotDir(join(root, 'module'), 'main')
  await ensureSnapshotRepo(gitDir)
  const baseline = await snapshotCommit({
    gitDir, workTree: repo, sliceId: 'A1', paths: ['src/old.txt'], message: 'baseline'
  })
  // The slice renames the file; only its new path exists afterwards.
  await rename(join(repo, 'src/old.txt'), join(repo, 'src/new.txt'))
  const check = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId: 'A1',
    paths: ['src/old.txt', 'src/new.txt'],
    parent: baseline.commit,
    base: baseline.commit,
    message: 'check'
  })
  const patch = await diffCommits(gitDir, baseline.commit, check.commit)
  assert.ok(patch.includes('rename from src/old.txt'), patch)
  const patchPath = join(root, 'rename.patch')
  await writeFile(patchPath, Buffer.from(patch, 'latin1'))
  const paths = ['src/old.txt', 'src/new.txt']
  const tree = await currentTree({ gitDir, workTree: repo, sliceId: 'A1', paths, base: baseline.commit })

  // A reverse apply that failed halfway: the new path was deleted and the old one recreated.
  await rm(join(repo, 'src/new.txt'))
  await writeFileIn(repo, 'src/old.txt', 'same content for a rename\n')
  const result = await restorePaths({ gitDir, workTree: repo, tree, baseline: baseline.commit, paths })
  assert.deepEqual(result.failed, [])
  assert.deepEqual(result.changed, [])
  assert.deepEqual([...result.restored].sort(), ['src/new.txt', 'src/old.txt'])
  assert.equal(await readFile(join(repo, 'src/new.txt'), 'utf8'), 'same content for a rename\n')
  await assert.rejects(() => readFile(join(repo, 'src/old.txt')), { code: 'ENOENT' })
})

test('a recovery error names the files, the tree and one fetch command', async (t) => {
  const fixture = await patchFixture(t, {
    base: { 'src/a.js': 'const a = 1\n' },
    slice: { 'src/a.js': 'const a = 2\n' },
    paths: ['src/a.js']
  })
  const { root, repo, gitDir, baseline } = fixture
  const garbage = join(root, 'garbage.patch')
  await writeFile(garbage, 'this is not a patch\n', 'utf8')

  await assert.rejects(
    () => applyReverse(repo, garbage, { gitDir, tree: baseline.tree, baseline: baseline.commit, paths: ['src/a.js'] }),
    (error) => {
      assert.match(error.message, /恢复清单：src\/a\.js/)
      assert.ok(error.message.includes(baseline.tree), error.message)
      assert.match(error.message, /git --git-dir=/)
      assert.match(error.message, /git status/)
      return true
    }
  )

  // A P4 work tree is not a git repository, so its hint must not point at `git status`.
  await assert.rejects(
    () => applyReverse(repo, garbage, {
      gitDir, tree: baseline.tree, baseline: baseline.commit, paths: ['src/a.js'], p4: true
    }),
    (error) => {
      assert.match(error.message, /逐个核对这些文件/)
      assert.equal(/git status/.test(error.message), false)
      return true
    }
  )

  // When the restore itself fails, the same hint is still part of the error.
  const emptyDir = snapshotDir(join(root, 'empty-module'), 'main')
  await ensureSnapshotRepo(emptyDir)
  await assert.rejects(
    () => applyReverse(repo, garbage, {
      gitDir: emptyDir, tree: baseline.tree, baseline: baseline.commit, paths: ['src/a.js']
    }),
    (error) => {
      assert.match(error.message, /想恢复工作区也没成功/)
      assert.match(error.message, /恢复清单：src\/a\.js/)
      assert.ok(error.message.includes(baseline.tree), error.message)
      return true
    }
  )
})

test('readWorkTreeFile tells a missing file from an unreadable one', async (t) => {
  const dir = await tempDir(t, 'slice-module-read-')
  await writeFileIn(dir, 'a.txt', 'bytes\n')
  const file = await readWorkTreeFile(join(dir, 'a.txt'))
  assert.equal(file.exists, true)
  assert.equal(file.error, null)
  assert.deepEqual(file.bytes, Buffer.from('bytes\n'))

  const missing = await readWorkTreeFile(join(dir, 'missing.txt'))
  assert.deepEqual(missing, { exists: false, bytes: null, error: null })

  const folder = join(dir, 'folder')
  await mkdir(folder)
  const unreadable = await readWorkTreeFile(folder)
  assert.equal(unreadable.exists, true)
  assert.notEqual(unreadable.error, null)
})
test('a path that came from git keeps its trailing space instead of being trimmed', async (t) => {
  const root = await tempDir(t, 'slice-module-literal-path-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await git(repo, ['config', 'core.autocrlf', 'false'])
  await writeFileIn(repo, 'src/a.js', 'const a = 1\n')
  await commitAll(repo, 'base')
  const gitDir = snapshotDir(join(root, 'module'), 'main')
  await ensureSnapshotRepo(gitDir)
  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'A1', paths: ['src/'], message: 'baseline' })
  // The work tree moves on, so a tree that holds the real file differs from one that holds nothing.
  await writeFileIn(repo, 'src/a.js', 'const a = 2\n')
  const treeOfReal = await currentTree({ gitDir, workTree: repo, sliceId: 'A1', paths: ['src/a.js'], base: base.commit })

  // User input is still trimmed: a scope typed with a stray space addresses the real file.
  assert.equal(literalPath('src/a b/x.js '), 'src/a b/x.js ')
  assert.equal(literalPath('./src/x.js'), 'src/x.js')
  assert.throws(() => literalPath('../x.js'), /相对路径/)
  assert.equal(
    await currentTree({ gitDir, workTree: repo, sliceId: 'A1', paths: ['src/a.js '], base: base.commit }),
    treeOfReal
  )
  // A path git produced is passed on as it is: `src/a.js ` is a different file that does not exist,
  // so nothing is staged and the tree stays the baseline one.
  const treeOfLiteral = await currentTree({
    gitDir, workTree: repo, sliceId: 'A1', paths: ['src/a.js '], base: base.commit, literalPaths: true
  })
  assert.notEqual(treeOfLiteral, treeOfReal)
})

test('the recovery answer names the restored paths exactly as they were requested', async (t) => {
  const root = await tempDir(t, 'slice-module-restore-names-')
  const repo = join(root, 'repo')
  await initRepo(repo)
  await git(repo, ['config', 'core.autocrlf', 'false'])
  await writeFileIn(repo, 'src/a.js', 'const a = 1\n')
  await commitAll(repo, 'base')
  const gitDir = snapshotDir(join(root, 'module'), 'main')
  await ensureSnapshotRepo(gitDir)
  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'A1', paths: ['src/'], message: 'baseline' })
  const tree = await currentTree({ gitDir, workTree: repo, sliceId: 'A1', paths: ['src/'], base: base.commit })
  // A patch that is not there fails before git writes anything, so the recovery runs with the list
  // as given. `src/a.js ` is not a name this work tree holds - and that is the point: the answer has
  // to repeat it unchanged instead of quietly addressing `src/a.js`.
  const error = await applyReverse(repo, join(root, 'no-such.patch'), {
    gitDir, tree, baseline: base.commit, paths: ['src/a.js ', 'src/locked.txt']
  }).then(() => null, (thrown) => thrown)
  assert.notEqual(error, null)
  assert.equal(String(error.message).includes('恢复清单：src/a.js 、src/locked.txt'), true, String(error.message))
})
