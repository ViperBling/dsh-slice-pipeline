import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { join, dirname } from 'node:path'
import { gitEnv, runGit } from '../lib/slice-module/git.js'
import { runFixture, SNAPSHOT_FIXTURE, twoProcessGate } from './helpers/dual-process.js'
import {
  applyCheckReverse,
  currentTree,
  diffCheck,
  diffCommits,
  ensureSnapshotRepo,
  extendBase,
  readSnapshotFile,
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
    execFile('git', args, { cwd, encoding: 'utf8', windowsHide: true, maxBuffer: 64 * 1024 * 1024 }, (error, stdout, stderr) => {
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

test('records the deletion of an ignored directory the user tracks files in', async (t) => {
  const { repo, gitDir } = await fixture(t)
  await writeFile(join(repo, '.gitignore'), '*.log\nBuild/\n', 'utf8')
  await trackIgnored(repo, 'Build/config.json', '{ "first": true }\n')

  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['Build/'], message: 'baseline' })
  assert.deepEqual(await treeFiles(repo, gitDir, base.tree), ['Build/config.json'])

  await rm(join(repo, 'Build'), { recursive: true })
  const check = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId: 'S01',
    paths: ['Build/'],
    parent: base.commit,
    base: base.commit,
    message: 'check'
  })
  assert.deepEqual(check.ignored, [])
  const patch = await diffCommits(gitDir, base.commit, check.commit)
  assert.ok(patch.includes('diff --git a/Build/config.json b/Build/config.json'), 'the deletion is missing from the patch')
  assert.ok(patch.includes('deleted file mode'))
})

test('updates an explicit file that became ignored after the baseline', async (t) => {
  const { repo, gitDir } = await fixture(t)
  await writeFile(join(repo, 'src', 'tracked.txt'), 'first line\n', 'utf8')

  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/tracked.txt'], message: 'baseline' })
  assert.deepEqual(await treeFiles(repo, gitDir, base.tree), ['src/tracked.txt'])

  await writeFile(join(repo, '.gitignore'), '*.log\n*.txt\n', 'utf8')
  await writeFile(join(repo, 'src', 'tracked.txt'), 'second line\n', 'utf8')
  const check = await snapshotCommit({
    gitDir,
    workTree: repo,
    sliceId: 'S01',
    paths: ['src/tracked.txt'],
    parent: base.commit,
    base: base.commit,
    message: 'check'
  })
  assert.deepEqual(check.ignored, [])
  const patch = await diffCommits(gitDir, base.commit, check.commit)
  assert.ok(patch.includes('src/tracked.txt'), 'the update is missing from the patch')
  assert.ok(patch.includes('+second line'))
})

test('a repository variable in the environment does not redirect the snapshot', async (t) => {
  const { repo, gitDir } = await fixture(t)
  const before = await userState(repo)
  const saved = process.env.GIT_DIR
  let snapshot
  try {
    process.env.GIT_DIR = join(repo, '.git')
    snapshot = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'baseline' })
  } finally {
    if (saved === undefined) delete process.env.GIT_DIR
    else process.env.GIT_DIR = saved
  }
  assert.match(snapshot.commit, /^[0-9a-f]{40}$/)
  const kind = await gitAt(repo, ['--git-dir=' + toSlash(gitDir), 'cat-file', '-t', snapshot.commit])
  assert.equal(kind.trim(), 'commit')
  assert.deepEqual(await userState(repo), before)
})

test('drops repository redirection variables from the child environment', () => {
  const saved = process.env.GIT_INDEX_FILE
  process.env.GIT_INDEX_FILE = '/should/not/leak'
  try {
    const env = gitEnv()
    assert.equal(env.GIT_INDEX_FILE, undefined)
    assert.equal(env.GIT_LITERAL_PATHSPECS, '1')
    assert.equal(env.GIT_OPTIONAL_LOCKS, '0')
    assert.equal(env.GIT_AUTHOR_NAME, 'slice-module')
    assert.equal(env.GIT_COMMITTER_EMAIL, 'slice-module@localhost')
    assert.equal(gitEnv({ GIT_INDEX_FILE: '/tmp/index' }).GIT_INDEX_FILE, '/tmp/index')
  } finally {
    if (saved === undefined) delete process.env.GIT_INDEX_FILE
    else process.env.GIT_INDEX_FILE = saved
  }
})

test('runGit reports the failing command', async (t) => {
  const { repo } = await fixture(t)
  await assert.rejects(
    () => runGit(['definitely-not-a-git-command'], { cwd: repo }),
    (error) => error.message.includes('definitely-not-a-git-command') && error.message.includes('失败')
  )
  const kept = await runGit(['rev-parse', '--is-inside-work-tree'], { cwd: repo })
  assert.equal(String(kept.stdout).trim(), 'true')
})
test('two real processes can create the same snapshot store at once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'slice-module-snapshot-init-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const gitDir = join(root, 'module', '.snapshots', 'main.git')
  // The store does not exist yet: both processes find a missing directory and have to end up with one
  // working repository, without fighting over git's own config files.
  const gate = await twoProcessGate(root)
  const first = runFixture(SNAPSHOT_FIXTURE, ['ensure', gitDir, gate.gateFile])
  const second = runFixture(SNAPSHOT_FIXTURE, ['ensure', gitDir, gate.gateFile])
  await gate.open()
  const outcomes = (await Promise.all([first, second])).map((item) => item.value)
  assert.ok(outcomes.every((item) => item?.ok === true), JSON.stringify(outcomes))

  const bare = await gitAt(root, ['--git-dir=' + toSlash(gitDir), 'rev-parse', '--is-bare-repository'])
  assert.equal(bare.trim(), 'true')
  const autocrlf = await gitAt(root, ['--git-dir=' + toSlash(gitDir), 'config', 'core.autocrlf'])
  assert.equal(autocrlf.trim(), 'false')
  assert.ok((await readFile(join(gitDir, 'info', 'attributes'), 'utf8')).includes('*.cpp diff=cpp'))
  // The lock is gone again: only the repository is left behind.
  assert.equal((await readdir(gitDir)).includes('.module.lock'), false)
})

test('two real processes can snapshot and read the same Slice at once', async (t) => {
  const root = await mkdtemp(join(tmpdir(), 'slice-module-snapshot-race-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const repo = join(root, 'repo')
  await mkdir(join(repo, 'src'), { recursive: true })
  await writeFile(join(repo, 'src', 'a.txt'), 'first version\n', 'utf8')
  await gitAt(repo, ['init', '-q', '-b', 'main'])
  await gitAt(repo, ['config', 'core.autocrlf', 'false'])
  await gitAt(repo, ['add', '-A'])
  await gitAt(repo, ['-c', 'user.name=snapshot', '-c', 'user.email=snapshot@localhost', 'commit', '-q', '-m', 'init'])
  const moduleDir = join(root, 'module')
  const gitDir = snapshotDir(moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'base' })

  // One process commits a snapshot of the Slice while the other rebuilds the same Slice's tree: both
  // use the same index file, so only the store lock keeps them from overwriting it at the same time.
  const gate = await twoProcessGate(root)
  const paths = JSON.stringify(['src/'])
  const writer = runFixture(SNAPSHOT_FIXTURE, ['commit', gitDir, repo, 'S01', paths, gate.gateFile])
  const reader = runFixture(SNAPSHOT_FIXTURE, ['current', gitDir, repo, 'S01', paths, base.commit, gate.gateFile])
  await gate.open()
  const [written, read] = (await Promise.all([writer, reader])).map((item) => item.value)
  assert.equal(written?.ok, true, JSON.stringify(written))
  assert.equal(read?.ok, true, JSON.stringify(read))
  // The tree of the work tree is the same however the two processes took turns, and both results are
  // readable afterwards.
  assert.equal(written.tree, read.tree)
  assert.equal(await treeOf(gitDir, written.commit), written.tree)
  assert.equal(await readSnapshotFile(gitDir, written.commit, 'src/a.txt'), 'first version\n')
  assert.equal((await readdir(gitDir)).includes('.module.lock'), false)
})

test('a store whose first build was cut short is completed instead of being taken as ready', async (t) => {
  const { repo } = await fixture(t)
  const root = await mkdtemp(join(tmpdir(), 'slice-module-snapshot-half-'))
  t.after(async () => { await rm(root, { recursive: true, force: true }) })
  const gitDir = join(root, 'module', '.snapshots', 'main.git')
  // `git init` finished, so HEAD exists and the old "is it there" test would call the store ready.
  // The settings and the attributes were never written, and a store without them cannot hold a
  // snapshot that matches the work tree byte for byte.
  await mkdir(dirname(gitDir), { recursive: true })
  await gitAt(root, ['init', '--bare', '-q', toSlash(gitDir)])
  assert.equal(await gitAt(root, ['--git-dir=' + toSlash(gitDir), 'config', '--local', '--get', 'core.autocrlf'])
    .then((value) => value.trim(), () => ''), '')

  await ensureSnapshotRepo(gitDir)
  assert.equal((await gitAt(root, ['--git-dir=' + toSlash(gitDir), 'config', '--local', '--get', 'core.autocrlf'])).trim(), 'false')
  assert.equal((await gitAt(root, ['--git-dir=' + toSlash(gitDir), 'config', '--local', '--get', 'core.safecrlf'])).trim(), 'false')
  assert.equal((await gitAt(root, ['--git-dir=' + toSlash(gitDir), 'config', '--local', '--get', 'gc.auto'])).trim(), '0')
  assert.ok((await readFile(join(gitDir, 'info', 'attributes'), 'utf8')).includes('*.cs diff=csharp'))
  // And the completed store can really take a snapshot.
  const snapshot = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'after repair' })
  assert.equal(typeof snapshot.commit, 'string')
})

test('an index lock left by a killed git does not block the next snapshot', async (t) => {
  const { repo, gitDir } = await fixture(t)
  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'base' })
  // A git child process that was killed while staging leaves exactly this behind. Every snapshot uses
  // a scratch index of its own, so a leftover lock of one call cannot stop a later one.
  await writeFile(join(gitDir, 'index-S01.lock'), '', 'utf8')
  await writeFile(join(gitDir, 'index-S01-1234-1.lock'), '', 'utf8')
  const before = (await readdir(gitDir)).filter((name) => name.startsWith('index-')).sort()
  await writeFile(join(repo, 'src', 'a.js'), A_CHANGED, 'utf8')

  const next = await snapshotCommit({
    gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], parent: base.commit, base: base.commit, message: 'next'
  })
  assert.notEqual(next.tree, base.tree)
  assert.equal(await treeOf(gitDir, next.commit), next.tree)
  // The snapshot left no index or lock of its own behind, and it did not delete anything it did not
  // create: the leftovers of the killed git process are still exactly where they were.
  const after = (await readdir(gitDir)).filter((name) => name.startsWith('index-')).sort()
  assert.deepEqual(after, before)
})

test('a ref lock left by a killed git is reported with its private path instead of being deleted', async (t) => {
  const { repo, gitDir } = await fixture(t)
  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'base' })
  const ref = 'refs/slices/S01/base'
  const lockPath = join(gitDir, 'refs', 'slices', 'S01', 'base.lock')
  await mkdir(join(gitDir, 'refs', 'slices', 'S01'), { recursive: true })
  await writeFile(lockPath, '', 'utf8')

  // The plugin cannot tell a leftover lock from one a living git process is holding, so it never
  // deletes it: it waits a bounded time, then says exactly which private file to look at.
  const error = await setRef(gitDir, ref, base.commit).then(() => null, (thrown) => thrown)
  assert.ok(error !== null, '锁还在时不能假装写成功')
  assert.ok(String(error.message).includes(lockPath), String(error.message))
  assert.match(String(error.message), /人工删掉/)
  // The lock is still there, and the ref was not written behind git's back.
  assert.equal((await readdir(join(gitDir, 'refs', 'slices', 'S01'))).includes('base.lock'), true)

  // Once a person confirms nothing is running and removes it, the same call goes through cleanly.
  await rm(lockPath, { force: true })
  const done = await setRef(gitDir, ref, base.commit)
  assert.equal(done.warning, null)
  assert.equal((await gitAt(repo, ['--git-dir=' + toSlash(gitDir), 'rev-parse', ref])).trim(), base.commit)

  // A lock that disappears again while the call is waiting is a different outcome: git got there on its
  // own, so the ref is written and the caller gets a sentence saying it had to wait - never a failure.
  // The blocker here is an empty directory at the lock name: git refuses to lock the ref exactly as it
  // does for a real leftover file, and an empty directory can be removed without fighting a handle.
  const moved = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'moved' })
  await rm(lockPath, { force: true })
  await mkdir(lockPath)
  const remover = (async () => {
    // Late enough that the first attempt always meets the blocker even on a loaded machine, and early
    // enough that one of the bounded retries still gets there.
    await new Promise((resolve) => { setTimeout(resolve, 1200) })
    await rm(lockPath, { recursive: true, force: true }).catch(() => {})
  })()
  const waited = await setRef(gitDir, ref, moved.commit)
  await remover
  assert.equal(typeof waited.warning, 'string')
  assert.match(String(waited.warning), /等了一下/)
  assert.equal((await gitAt(repo, ['--git-dir=' + toSlash(gitDir), 'rev-parse', ref])).trim(), moved.commit)
})

test('a ref write that fails for another reason is not retried as if it were a lock', async (t) => {
  const { repo, gitDir } = await fixture(t)
  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'base' })
  // A ref name git rejects outright. Its message talks about the name, not about a lock, so waiting and
  // retrying would only delay the same answer.
  const started = Date.now()
  const error = await setRef(gitDir, 'refs/slices/S01/bad name', base.commit).then(() => null, (thrown) => thrown)
  const elapsed = Date.now() - started
  assert.ok(error !== null, '不合法的 ref 必须直接失败')
  assert.match(String(error.message), /没能写进去/)
  // git's own words are kept: the caller sees what git actually said.
  assert.match(String(error.message), /git 退出码|fatal|error/i)
  assert.ok(elapsed < 1500, `不该为不是锁的原因等待重试：${elapsed}ms`)
})

test('a ref name that collides with an existing ref is not a lock and is not waited for', async (t) => {
  const { repo, gitDir } = await fixture(t)
  const base = await snapshotCommit({ gitDir, workTree: repo, sliceId: 'S01', paths: ['src/'], message: 'base' })
  // A real prefix conflict: git cannot create `.../base/nested` because `.../base` is already a ref. Its
  // message says "cannot lock ref", which a naive match would treat as a lock somebody is holding.
  await setRef(gitDir, 'refs/slices/S01/base', base.commit)
  const started = Date.now()
  const error = await setRef(gitDir, 'refs/slices/S01/base/nested', base.commit).then(() => null, (thrown) => thrown)
  const elapsed = Date.now() - started
  assert.ok(error !== null, '前缀冲突必须直接失败')
  assert.match(String(error.message), /cannot lock ref|exists/)
  // No lock advice: there is no lock file to remove, and telling somebody to delete one would send them
  // looking for a file that was never there.
  assert.doesNotMatch(String(error.message), /人工删掉/)
  assert.ok(elapsed < 1500, `不该为结构冲突等待：${elapsed}ms`)
  // The ref that was there is untouched.
  const listed = await runGit(
    ['--git-dir', gitDir, 'for-each-ref', '--format=%(refname)'], { env: gitEnv({}) }
  )
  assert.ok(String(listed.stdout ?? '').includes('refs/slices/S01/base'))
})
