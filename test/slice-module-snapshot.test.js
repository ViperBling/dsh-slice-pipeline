import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { gitEnv } from '../lib/slice-module/git.js'
import {
  applyCheckReverse,
  currentTree,
  diffCheck,
  diffCommits,
  ensureSnapshotRepo,
  extendBase,
  setRef,
  snapshotCommit,
  snapshotDir,
  treeOf,
  workspaceStatus
} from '../lib/slice-module/snapshot-git.js'

const A_COMMITTED = [
  'const alpha = 1',
  "const beta = 'committed'",
  'const gamma = 3',
  'const delta = 4',
  'const epsilon = 5',
  'const zeta = 6',
  'const eta = 7',
  'const theta = 8',
  'const iota = 9',
  'const kappa = 10',
  'const lambda = 11',
  'const mu = 12',
  ''
].join('\n')

// The change the user already had in the work tree before this scope was snapshotted.
const A_UNCOMMITTED = A_COMMITTED.replace("'committed'", "'original-uncommitted'")
// A later change in the same file, far enough from the first one to form its own hunk.
const A_CHANGED = A_UNCOMMITTED.replace('const mu = 12', "const mu = 120 // second-change")

const B_COMMITTED = 'alpha\r\nbeta\r\ngamma\r\n'
const B_CHANGED = 'alpha\r\nbeta changed\r\ngamma\r\n'

function toSlash(value) {
  return String(value ?? '').replace(/\\/g, '/')
}

function gitAt(cwd, args) {
  return new Promise((resolve, reject) => {
    execFile('git', args, { cwd, env: gitEnv(), encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
      if (error) {
        reject(new Error('git ' + args.join(' ') + ' 失败：' + String(stderr ?? error.message)))
        return
      }
      resolve(stdout)
    })
  })
}

async function treeFiles(repo, gitDir, tree) {
  const output = await gitAt(repo, ['--git-dir=' + toSlash(gitDir), 'ls-tree', '-r', '--name-only', tree])
  return output.split('\n').filter((line) => line !== '')
}

/** Enough of the user repository's state to prove that a snapshot touched nothing. */
async function userState(repo) {
  const refs = await gitAt(repo, ['for-each-ref'])
  const objects = await gitAt(repo, ['count-objects', '-v'])
  const index = createHash('sha256').update(await readFile(join(repo, '.git', 'index'))).digest('hex')
  return { refs, objects, index }
}

/** Write a file the user keeps on purpose even though `.gitignore` matches it, and commit it. */
async function trackIgnored(repo, relativePath, content) {
  const target = join(repo, relativePath)
  await mkdir(dirname(target), { recursive: true })
  await writeFile(target, content, 'utf8')
  await gitAt(repo, ['add', '-f', relativePath])
  await gitAt(repo, ['-c', 'user.name=snapshot', '-c', 'user.email=snapshot@localhost', 'commit', '-q', '-m', 'track an ignored file'])
}

/** A committed user repository with one uncommitted change and one untracked file. */
async function fixture(t) {
  const root = await mkdtemp(join(tmpdir(), 'slice-module-snapshot-'))
  t.after(async () => {
    await rm(root, { recursive: true, force: true })
  })
  const repo = join(root, 'repo')
  const moduleDir = join(root, 'module')
  await mkdir(join(repo, 'src'), { recursive: true })
  await mkdir(join(repo, 'other'), { recursive: true })
  await writeFile(join(repo, 'src', 'a.js'), A_COMMITTED, 'utf8')
  await writeFile(join(repo, 'src', 'b.txt'), B_COMMITTED, 'utf8')
  await writeFile(join(repo, 'other', 'c.js'), 'export const c = 1\n', 'utf8')
  await writeFile(join(repo, '.gitignore'), '*.log\n', 'utf8')
  await gitAt(repo, ['init', '-q', '-b', 'main'])
  await gitAt(repo, ['config', 'core.autocrlf', 'false'])
  await gitAt(repo, ['add', '-A'])
  await gitAt(repo, ['-c', 'user.name=snapshot', '-c', 'user.email=snapshot@localhost', 'commit', '-q', '-m', 'init'])
  await writeFile(join(repo, 'src', 'a.js'), A_UNCOMMITTED, 'utf8')
  await writeFile(join(repo, 'other', 'new.txt'), 'untracked\n', 'utf8')
  const gitDir = snapshotDir(moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  return { root, repo, moduleDir, gitDir }
}

test('snapshots one scope and leaves the user repository untouched', async (t) => {
  const { root, repo, gitDir } = await fixture(t)
  const before = await userState(repo)

  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'baseline' })
  assert.match(base.commit, /^[0-9a-f]{40}$/)
  assert.deepEqual(base.ignored, [])
  assert.equal(await treeOf(gitDir, base.commit), base.tree)
  assert.deepEqual(await treeFiles(repo, gitDir, base.tree), ['src/a.js', 'src/b.txt'])

  await writeFile(join(repo, 'src', 'a.js'), A_CHANGED, 'utf8')
  await writeFile(join(repo, 'src', 'b.txt'), B_CHANGED, 'utf8')
  await writeFile(join(repo, 'src', 'd.js'), 'export const d = 4\n', 'utf8')

  const check = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId: 'S01',
    paths: ['src/'],
    parent: base.commit,
    base: base.commit,
    message: 'check 1'
  })
  const patch = await diffCommits(gitDir, base.commit, check.commit)

  assert.ok(patch.includes('second-change'), 'the new change is missing from the patch')
  assert.equal(patch.includes('original-uncommitted'), false, 'an earlier uncommitted change leaked into the patch')
  const added = patch.split('\n').filter((line) => line.startsWith('+') && !line.startsWith('+++'))
  const crlfLine = added.find((line) => line.includes('beta changed'))
  assert.ok(crlfLine !== undefined, 'the changed CRLF line is missing from the patch')
  assert.ok(crlfLine.endsWith('\r'), 'CRLF was not kept byte for byte')
  assert.ok(added.some((line) => line.includes('export const d')))
  assert.equal(patch.includes('other/'), false)
  assert.deepEqual(await treeFiles(repo, gitDir, check.tree), ['src/a.js', 'src/b.txt', 'src/d.js'])

  const patchPath = join(root, 'check-1.patch')
  await writeFile(patchPath, Buffer.from(patch, 'latin1'))
  const reversed = await applyCheckReverse(repo, patchPath)
  assert.equal(reversed.ok, true, reversed.output)

  const whitespace = await diffCheck(gitDir, base.commit, check.commit)
  assert.equal(whitespace.ok, true, whitespace.output)

  // Same paths, same baseline: this is how a later report notices that the work tree moved on.
  const sameTree = await currentTree({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], base: base.commit })
  assert.equal(sameTree, check.tree)

  const changed = await workspaceStatus(repo)
  ;['src/a.js', 'src/b.txt', 'src/d.js', 'other/new.txt'].forEach((path) => {
    assert.ok(changed.includes(path), 'workspaceStatus is missing ' + path)
  })

  await setRef(gitDir, 'refs/slices/S01/base', base.commit)
  const snapshotRefs = await gitAt(repo, ['--git-dir=' + toSlash(gitDir), 'for-each-ref', '--format=%(refname)'])
  assert.ok(snapshotRefs.includes('refs/slices/S01/base'))
  assert.equal(await treeOf(gitDir, 'refs/slices/S01/base'), base.tree)

  assert.deepEqual(await userState(repo), before)
  const userRefs = await gitAt(repo, ['for-each-ref', '--format=%(refname)'])
  assert.equal(userRefs.includes('refs/slices'), false)
})

test('extending the base keeps untouched files out of later patches', async (t) => {
  const { repo, gitDir } = await fixture(t)
  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'baseline' })
  await writeFile(join(repo, 'src', 'a.js'), A_CHANGED, 'utf8')

  const extended = await extendBase({
    gitDir,
    workTree: repo,
    sliceId: 'S01',
    base: base.commit,
    paths: ['other/'],
    message: 'extend base'
  })
  assert.deepEqual(extended.ignored, [])
  // Same rules as a snapshot: everything currently under the added path, tracked or not.
  assert.deepEqual(await treeFiles(repo, gitDir, extended.tree), ['other/c.js', 'other/new.txt', 'src/a.js', 'src/b.txt'])

  const check = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId: 'S01',
    paths: ['src/', 'other/'],
    parent: extended.commit,
    base: extended.commit,
    message: 'check'
  })
  const patch = await diffCommits(gitDir, extended.commit, check.commit)
  assert.equal(patch.includes('other/c.js'), false, 'an untouched extended file was reported as changed')
  assert.equal(patch.includes('other/new.txt'), false, 'an untouched file under the added path was reported as changed')
  assert.equal(patch.includes('original-uncommitted'), false)
  assert.ok(patch.includes('second-change'))

  const leftovers = (await readdir(gitDir)).filter((name) => name.endsWith('-extend'))
  assert.deepEqual(leftovers, [])
})

test('stages every slice in its own index and leaves no index behind', async (t) => {
  const { repo, gitDir } = await fixture(t)
  const first = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'first' })
  const second = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S02', paths: ['other/'], message: 'second' })
  assert.deepEqual(await treeFiles(repo, gitDir, first.tree), ['src/a.js', 'src/b.txt'])
  assert.deepEqual(await treeFiles(repo, gitDir, second.tree), ['other/c.js', 'other/new.txt'])
  // Every snapshot uses a scratch index of its own, so a stale `index-<slice>.lock` left by a killed
  // git can never block the next one. Those indexes are removed again before the call returns.
  const names = (await readdir(gitDir)).filter((name) => name.startsWith('index-'))
  assert.deepEqual(names, [], names.join('、'))
})

test('currentTree follows the work tree without making a commit', async (t) => {
  const { repo, gitDir } = await fixture(t)
  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'baseline' })
  const unchanged = await currentTree({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], base: base.commit })
  assert.equal(unchanged, base.tree)

  await writeFile(join(repo, 'src', 'a.js'), A_CHANGED, 'utf8')
  const changed = await currentTree({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], base: base.commit })
  assert.notEqual(changed, base.tree)

  const refs = await gitAt(repo, ['--git-dir=' + toSlash(gitDir), 'for-each-ref', '--format=%(refname)'])
  assert.equal(refs.trim(), '')
})

test('a later check drops files that only an earlier check listed', async (t) => {
  const { repo, gitDir } = await fixture(t)
  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'baseline' })
  await writeFile(join(repo, 'src', 'a.js'), A_CHANGED, 'utf8')
  await writeFile(join(repo, 'other', 'temp.js'), 'export const temp = 1\n', 'utf8')

  const first = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId: 'S01',
    paths: ['src/', 'other/temp.js'],
    parent: base.commit,
    base: base.commit,
    message: 'check 1'
  })
  assert.ok((await treeFiles(repo, gitDir, first.tree)).includes('other/temp.js'))

  await rm(join(repo, 'other', 'temp.js'))
  const second = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId: 'S01',
    paths: ['src/'],
    parent: first.commit,
    base: base.commit,
    message: 'check 2'
  })
  assert.equal((await treeFiles(repo, gitDir, second.tree)).includes('other/temp.js'), false)
  const patch = await diffCommits(gitDir, base.commit, second.commit)
  assert.equal(patch.includes('other/temp.js'), false, 'a file from the previous paths stayed in the snapshot')
  assert.ok(patch.includes('second-change'))
})

test('reports an explicitly listed ignored file instead of failing', async (t) => {
  const { repo, gitDir } = await fixture(t)
  await writeFile(join(repo, 'src', 'debug.log'), 'ignored output\n', 'utf8')

  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'baseline' })
  assert.deepEqual(base.ignored, [])
  assert.equal((await treeFiles(repo, gitDir, base.tree)).includes('src/debug.log'), false)

  const explicit = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId: 'S01',
    paths: ['src/debug.log', 'src/a.js'],
    parent: base.commit,
    base: base.commit,
    message: 'explicit path'
  })
  assert.deepEqual(explicit.ignored, ['src/debug.log'])
  assert.equal((await treeFiles(repo, gitDir, explicit.tree)).includes('src/debug.log'), false)
})

test('reports an ignored directory in the scope instead of failing', async (t) => {
  const { repo, gitDir } = await fixture(t)
  await writeFile(join(repo, '.gitignore'), '*.log\nbuild/\n', 'utf8')
  await mkdir(join(repo, 'build'), { recursive: true })
  await writeFile(join(repo, 'build', 'out.bin'), 'binary\n', 'utf8')

  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['build/'], message: 'baseline' })
  assert.deepEqual(base.ignored, ['build/'])
  assert.deepEqual(await treeFiles(repo, gitDir, base.tree), [])
})

test('includes ignored files the user tracks on purpose', async (t) => {
  const { repo, gitDir } = await fixture(t)
  await writeFile(join(repo, 'src', 'keep.log'), 'first line\n', 'utf8')
  await gitAt(repo, ['add', '-f', 'src/keep.log'])
  await gitAt(repo, ['-c', 'user.name=snapshot', '-c', 'user.email=snapshot@localhost', 'commit', '-q', '-m', 'track a log'])

  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'baseline' })
  assert.deepEqual(base.ignored, [])
  assert.deepEqual(await treeFiles(repo, gitDir, base.tree), ['src/a.js', 'src/b.txt', 'src/keep.log'])

  await writeFile(join(repo, 'src', 'keep.log'), 'second line\n', 'utf8')
  const check = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId: 'S01',
    paths: ['src/'],
    parent: base.commit,
    base: base.commit,
    message: 'check'
  })
  const patch = await diffCommits(gitDir, base.commit, check.commit)
  assert.ok(patch.includes('src/keep.log'), 'the tracked ignored file is missing from the patch')
  assert.ok(patch.includes('+second line'))
})

test('records the deletion of an ignored file the user tracks', async (t) => {
  const { repo, gitDir } = await fixture(t)
  await trackIgnored(repo, 'src/keep.log', 'first line\n')

  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'baseline' })
  assert.ok((await treeFiles(repo, gitDir, base.tree)).includes('src/keep.log'))

  await rm(join(repo, 'src', 'keep.log'))
  const check = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId: 'S01',
    paths: ['src/'],
    parent: base.commit,
    base: base.commit,
    message: 'check'
  })
  const patch = await diffCommits(gitDir, base.commit, check.commit)
  assert.ok(patch.includes('diff --git a/src/keep.log b/src/keep.log'), 'the deletion is missing from the patch')
  assert.ok(patch.includes('deleted file mode'))
})

test('snapshots a baseline when a tracked ignored file is already gone', async (t) => {
  const { repo, gitDir } = await fixture(t)
  await trackIgnored(repo, 'src/keep.log', 'first line\n')
  await rm(join(repo, 'src', 'keep.log'))

  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'baseline' })
  assert.deepEqual(base.ignored, [])
  assert.equal((await treeFiles(repo, gitDir, base.tree)).includes('src/keep.log'), false)
})

test('updates a tracked ignored file below an ignored directory', async (t) => {
  const { repo, gitDir } = await fixture(t)
  await writeFile(join(repo, '.gitignore'), '*.log\nBuild/\n', 'utf8')
  await trackIgnored(repo, 'Build/config.json', '{ "first": true }\n')

  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['Build/'], message: 'baseline' })
  assert.deepEqual(base.ignored, [])
  assert.deepEqual(await treeFiles(repo, gitDir, base.tree), ['Build/config.json'])

  await writeFile(join(repo, 'Build', 'config.json'), '{ "second": true }\n', 'utf8')
  const check = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId: 'S01',
    paths: ['Build/'],
    parent: base.commit,
    base: base.commit,
    message: 'check'
  })
  const patch = await diffCommits(gitDir, base.commit, check.commit)
  assert.ok(patch.includes('Build/config.json'), 'the update is missing from the patch')
  assert.ok(patch.includes('+{ "second": true }'))
})

test('includes a tracked ignored file named explicitly', async (t) => {
  const { repo, gitDir } = await fixture(t)
  await trackIgnored(repo, 'src/keep.log', 'first line\n')

  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/keep.log'], message: 'baseline' })
  assert.deepEqual(base.ignored, [])
  assert.deepEqual(await treeFiles(repo, gitDir, base.tree), ['src/keep.log'])
})
