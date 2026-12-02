import test from 'node:test'
import assert from 'node:assert/strict'
import { createHash } from 'node:crypto'
import { mkdir, symlink, writeFile } from 'node:fs/promises'
import { join } from 'node:path'
import { LIVE_STATUSES, checkFilesOf, findOverlaps, otherModuleFiles } from '../lib/slice-module/conflicts.js'
import { tempDir, writeFileIn, writeJson } from './helpers/slice-module.js'

function slash(value) {
  return String(value).replaceAll('\\', '/')
}

/** A module document with one git workspace. */
function moduleDoc({ name, title = '', workspaceRoot, slices = [] }) {
  return {
    schemaVersion: 1,
    module: name,
    title,
    revision: 1,
    workspaces: { main: { name: 'main', vcs: 'git', root: workspaceRoot, build: [], tests: [] } },
    slices
  }
}

/** A minimal patch whose file headers parse back to the given paths. */
function patchText(files) {
  return files.map((file) => [
    `diff --git a/${file} b/${file}`,
    `--- a/${file}`,
    `+++ b/${file}`,
    '@@ -1 +1 @@',
    '-old line',
    '+new line'
  ].join('\n')).join('\n') + '\n'
}

/**
 * One check record plus the run-private patch it points at, written the way the check action writes
 * them: the `checks` entry names the record, the record names the patch.
 * @returns the `checks` entry to store in the module document
 */
async function writeCheck(moduleDir, sliceId, { n = 1, runId = 'run-1', files = [], patch = null } = {}) {
  const text = patch === null ? patchText(files) : patch
  await writeFileIn(moduleDir, `${sliceId}/patch-${n}.${runId}.patch`, text)
  const patchPath = join(moduleDir, sliceId, `patch-${n}.${runId}.patch`)
  const patchSha256 = createHash('sha256').update(Buffer.from(text, 'utf8')).digest('hex')
  const commit = 'f'.repeat(40)
  const at = '2026-01-01T00:00:00.000Z'
  const checkFile = join(moduleDir, sliceId, `check-${n}.${runId}.json`)
  await writeJson(checkFile, { n, runId, at, snapshot: commit, patchPath, patchSha256, passed: true })
  return { n, runId, at, commit, filesTouched: [...files], passed: true, patchSha256, checkFile }
}

async function fixture(t) {
  const root = await tempDir(t, 'slice-module-conflicts-')
  const modulesRoot = join(root, 'modules')
  const workspaceRoot = join(root, 'repo')
  const otherRoot = join(root, 'other-repo')
  await mkdir(modulesRoot, { recursive: true })
  await mkdir(workspaceRoot, { recursive: true })
  await mkdir(otherRoot, { recursive: true })
  const selfDir = join(modulesRoot, 'alpha')
  await mkdir(selfDir, { recursive: true })
  return { root, modulesRoot, workspaceRoot, otherRoot, selfDir }
}

test('a live slice of another module in the same work tree is listed', async (t) => {
  const { modulesRoot, workspaceRoot, selfDir } = await fixture(t)
  const beta = join(modulesRoot, 'beta')
  await mkdir(beta, { recursive: true })
  // The check recorded one file; the patch it points at names two, and the patch is what counts.
  const check = await writeCheck(beta, 'first', { files: ['src/ignored.js'], patch: patchText(['src/a.js', 'src/b.js']) })
  await writeJson(join(beta, 'module.json'), moduleDoc({
    name: 'beta',
    title: '乙模块',
    workspaceRoot,
    slices: [{ id: 'first', status: 'delivered', checks: [check] }]
  }))

  const found = await otherModuleFiles({ modulesRoot, selfDir, workspaceRoot })
  assert.deepEqual(found, {
    entries: [{ module: 'beta', title: '乙模块', sliceId: 'first', status: 'delivered', files: ['src/a.js', 'src/b.js'] }],
    skipped: []
  })
})

test('slices that cannot collide are left out', async (t) => {
  const { modulesRoot, workspaceRoot, otherRoot, selfDir } = await fixture(t)
  const beta = join(modulesRoot, 'beta')
  await mkdir(beta, { recursive: true })
  await writeJson(join(beta, 'module.json'), moduleDoc({
    name: 'beta',
    title: '乙模块',
    workspaceRoot,
    slices: [
      { id: 'planned', status: 'planned', checks: [{ n: 1, filesTouched: ['src/planned.js'] }] },
      { id: 'submitted', status: 'submitted', checks: [{ n: 1, filesTouched: ['src/submitted.js'] }] },
      { id: 'nothing', status: 'implementing', checks: [] },
      { id: 'unchecked', status: 'designing' }
    ]
  }))
  // Another work tree never mixes with the one being checked.
  const gamma = join(modulesRoot, 'gamma')
  await mkdir(gamma, { recursive: true })
  await writeJson(join(gamma, 'module.json'), moduleDoc({
    name: 'gamma',
    title: '丙模块',
    workspaceRoot: otherRoot,
    slices: [{ id: 'live', status: 'checked', checks: [{ n: 1, filesTouched: ['src/g.js'] }] }]
  }))
  const found = await otherModuleFiles({ modulesRoot, selfDir, workspaceRoot })
  assert.deepEqual(found, { entries: [], skipped: [] })
})

test('a missing or unreadable patch falls back to the last check', async (t) => {
  const { modulesRoot, workspaceRoot, selfDir } = await fixture(t)
  const beta = join(modulesRoot, 'beta')
  await mkdir(beta, { recursive: true })
  await writeJson(join(beta, 'module.json'), moduleDoc({
    name: 'beta',
    title: '乙模块',
    workspaceRoot,
    slices: [{
      id: 'first',
      status: 'accepted',
      checks: [{ n: 1, filesTouched: ['src/old.js'] }, { n: 2, filesTouched: ['src/new.js'] }]
    }]
  }))

  const missing = await otherModuleFiles({ modulesRoot, selfDir, workspaceRoot })
  assert.deepEqual(missing.entries, [
    { module: 'beta', title: '乙模块', sliceId: 'first', status: 'accepted', files: ['src/new.js'] }
  ])

  // A published record whose patch carries no file header at all: the files of the last check win.
  const broken = join(modulesRoot, 'broken')
  await mkdir(broken, { recursive: true })
  const brokenCheck = await writeCheck(broken, 'first', { files: ['src/new.js'], patch: 'not a patch at all\n' })
  await writeJson(join(broken, 'module.json'), moduleDoc({
    name: 'broken',
    title: '丁模块',
    workspaceRoot,
    slices: [{ id: 'first', status: 'accepted', checks: [brokenCheck] }]
  }))
  const unreadable = await otherModuleFiles({ modulesRoot, selfDir, workspaceRoot })
  assert.deepEqual(unreadable.entries, [
    { module: 'beta', title: '乙模块', sliceId: 'first', status: 'accepted', files: ['src/new.js'] },
    { module: 'broken', title: '丁模块', sliceId: 'first', status: 'accepted', files: ['src/new.js'] }
  ])
})

test('a broken module file is skipped instead of failing the scan', async (t) => {
  const { modulesRoot, workspaceRoot, selfDir } = await fixture(t)
  const beta = join(modulesRoot, 'beta')
  await mkdir(beta, { recursive: true })
  await writeFile(join(beta, 'module.json'), '{ this is not json\n', 'utf8')
  const gamma = join(modulesRoot, 'gamma')
  await mkdir(gamma, { recursive: true })
  await writeJson(join(gamma, 'module.json'), moduleDoc({
    name: 'gamma',
    title: '丙模块',
    workspaceRoot,
    slices: [{ id: 'first', status: 'reviewing', checks: [{ n: 1, filesTouched: ['src/g.js'] }] }]
  }))

  const found = await otherModuleFiles({ modulesRoot, selfDir, workspaceRoot })
  assert.deepEqual(found.entries, [
    { module: 'gamma', title: '丙模块', sliceId: 'first', status: 'reviewing', files: ['src/g.js'] }
  ])
  assert.equal(found.skipped.length, 1)
  assert.equal(found.skipped[0].dir, slash(beta))
  assert.match(found.skipped[0].reason, /不是合法 JSON/)
})

test('a missing modules root is reported, not thrown', async (t) => {
  const { root, modulesRoot, selfDir, workspaceRoot } = await fixture(t)
  const missing = join(root, 'no-such-root')
  const found = await otherModuleFiles({ modulesRoot: missing, selfDir, workspaceRoot })
  assert.deepEqual(found.entries, [])
  assert.equal(found.skipped.length, 1)
  assert.equal(found.skipped[0].dir, slash(missing))

  // Without a root or a work tree there is nothing to scan, and that is not an error either.
  assert.deepEqual(await otherModuleFiles({ modulesRoot: '', selfDir, workspaceRoot }), { entries: [], skipped: [] })
  assert.deepEqual(await otherModuleFiles({ modulesRoot, selfDir, workspaceRoot: '' }), { entries: [], skipped: [] })
  assert.deepEqual(await otherModuleFiles({}), { entries: [], skipped: [] })
})

test('overlaps are compared with the same scope rules as the module', () => {
  const entries = [
    { module: 'beta', title: '乙', sliceId: 'first', status: 'delivered', files: ['src/a.js', 'src/deep/b.js'] },
    { module: 'gamma', title: '丙', sliceId: 'second', status: 'blocked', files: ['lib/c.js'] }
  ]
  assert.deepEqual(findOverlaps(['src/'], entries), [
    { path: 'src/a.js', module: 'beta', sliceId: 'first', status: 'delivered' },
    { path: 'src/deep/b.js', module: 'beta', sliceId: 'first', status: 'delivered' }
  ])
  assert.deepEqual(findOverlaps(['src/a.js', 'lib/c.js'], entries), [
    { path: 'src/a.js', module: 'beta', sliceId: 'first', status: 'delivered' },
    { path: 'lib/c.js', module: 'gamma', sliceId: 'second', status: 'blocked' }
  ])
  // A bare directory name covers its files, and nothing outside the given paths matches.
  assert.deepEqual(findOverlaps(['src'], entries).map((item) => item.path), ['src/a.js', 'src/deep/b.js'])
  assert.deepEqual(findOverlaps(['docs/'], entries), [])
  assert.deepEqual(findOverlaps([], entries), [])
  assert.deepEqual(findOverlaps(['src/'], []), [])
})

test('the live states are exactly the ones the design warns about', () => {
  assert.deepEqual(LIVE_STATUSES, [
    'implementing', 'checked', 'reviewing', 'fixing', 'reviewed', 'delivered', 'accepted', 'blocked'
  ])
})

test('a truncated scan says which part was not looked at', async (t) => {
  const { modulesRoot, workspaceRoot, selfDir } = await fixture(t)
  // 201 unreadable directories plus the module's own directory: the scan only looks at 200.
  for (let index = 0; index < 201; index += 1) {
    await mkdir(join(modulesRoot, `m${String(index).padStart(3, '0')}`), { recursive: true })
  }
  const found = await otherModuleFiles({ modulesRoot, selfDir, workspaceRoot })
  assert.deepEqual(found.entries, [])
  const truncated = found.skipped.filter((item) => /只看了前 200 个目录/.test(item.reason))
  assert.equal(truncated.length, 1)
  assert.equal(truncated[0].dir, slash(modulesRoot))
  // 200 directories were read (199 of them besides the module's own), all failed; one entry says why.
  assert.equal(found.skipped.length, 200)
})

test('a linked module directory is scanned too', async (t) => {
  const { root, modulesRoot, workspaceRoot, selfDir } = await fixture(t)
  const target = join(root, 'linked-module')
  await mkdir(target, { recursive: true })
  const check = await writeCheck(target, 'first', { files: ['src/linked.js'] })
  await writeJson(join(target, 'module.json'), moduleDoc({
    name: 'linked',
    title: '链接模块',
    workspaceRoot,
    slices: [{ id: 'first', status: 'delivered', checks: [check] }]
  }))
  try {
    await symlink(target, join(modulesRoot, 'linked'), process.platform === 'win32' ? 'junction' : 'dir')
  } catch {
    t.skip('this system cannot create a directory link')
    return
  }
  const found = await otherModuleFiles({ modulesRoot, selfDir, workspaceRoot })
  assert.deepEqual(found.entries, [{
    module: 'linked', title: '链接模块', sliceId: 'first', status: 'delivered', files: ['src/linked.js']
  }])
  assert.deepEqual(found.skipped, [])
})

test('a renamed file also contributes its old path', async (t) => {
  const { modulesRoot, workspaceRoot, selfDir } = await fixture(t)
  const beta = join(modulesRoot, 'beta')
  await mkdir(beta, { recursive: true })
  const check = await writeCheck(beta, 'first', {
    files: ['src/new.js'],
    patch: [
      'diff --git a/src/old.js b/src/new.js',
      'similarity index 100%',
      'rename from src/old.js',
      'rename to src/new.js',
      ''
    ].join('\n')
  })
  await writeJson(join(beta, 'module.json'), moduleDoc({
    name: 'beta',
    title: '乙模块',
    workspaceRoot,
    slices: [{ id: 'first', status: 'checked', checks: [check] }]
  }))

  const found = await otherModuleFiles({ modulesRoot, selfDir, workspaceRoot })
  assert.deepEqual([...found.entries[0].files].sort(), ['src/new.js', 'src/old.js'])
  assert.deepEqual(findOverlaps(['src/old.js'], found.entries), [
    { path: 'src/old.js', module: 'beta', sliceId: 'first', status: 'checked' }
  ])
})