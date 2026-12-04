import test from 'node:test'
import assert from 'node:assert/strict'
import { execFile } from 'node:child_process'
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises'
import { tmpdir } from 'node:os'
import { basename, dirname, join } from 'node:path'
import { promisify } from 'node:util'
import { evidenceOfCheck } from '../lib/slice-module/check-record.js'
import { evidenceAdd, missingExternalEvidence } from '../lib/slice-module/evidence-actions.js'
import { ensureSnapshotRepo, snapshotCommit, snapshotDir } from '../lib/slice-module/snapshot-git.js'
import { gitEnv } from './helpers/git-env.js'

const execFileAsync = promisify(execFile)

const SLICE = 'S01'

/** Temp directory removed after the test. */
async function tempDir(t, prefix = 'slice-evidence-') {
  const dir = await mkdtemp(join(tmpdir(), prefix))
  t.after(() => rm(dir, { recursive: true, force: true }))
  return dir
}

/** Write JSON the way the store does. */
async function writeJson(filePath, value) {
  await writeFile(filePath, `${JSON.stringify(value, null, 2)}\n`, 'utf8')
}

/** A workspace directory that is a real git repository. */
async function initRepo(dir) {
  await mkdir(dir, { recursive: true })
  await execFileAsync('git', ['init', '-q'], { cwd: dir, env: gitEnv(), windowsHide: true })
  return dir
}

/** Teams stub: one completed task that can be reopened. */
function fakeTeams() {
  const calls = []
  return {
    calls,
    async getTask(agent, id) {
      return { id, status: 'completed', revision: 2 }
    },
    async updateTask(agent, payload) {
      calls.push(payload)
      return { ...payload }
    }
  }
}

/**
 * Build a module whose Slice passed one check: base snapshot, changed file, check snapshot, the
 * matching check-<n>.json, and one external build item plus one plugin-run test item.
 */
async function setup(t, { status = 'checked', fromStatus = 'implementing', taskId = 'task-9' } = {}) {
  const dir = await tempDir(t)
  const root = await initRepo(join(dir, 'workspace'))
  await mkdir(join(root, 'src'), { recursive: true })
  await writeFile(join(root, 'src/a.cs'), 'first version\n')
  const moduleDir = join(dir, 'module')
  const sliceId = SLICE
  const gitDir = snapshotDir(moduleDir, 'main')
  await ensureSnapshotRepo(gitDir)
  const base = await snapshotCommit({
    gitDir, workTree: root, sliceId, paths: ['src/'], message: 'base'
  })
  await writeFile(join(root, 'src/a.cs'), 'second version\n')
  const check = await snapshotCommit({
    gitDir, workTree: root, sliceId, paths: ['src/'], parent: base.commit, base: base.commit, message: 'check 1'
  })
  await mkdir(join(moduleDir, sliceId), { recursive: true })
  const module = {
    revision: 1,
    title: '演示模块',
    workspaces: {
      main: {
        name: 'main',
        vcs: 'git',
        root,
        build: [{ name: 'Unity 编译', external: true }],
        tests: [{ name: '单元测试', command: 'node --test', cwd: '.' }]
      }
    },
    slices: [{
      id: sliceId,
      workspace: 'main',
      status,
      scope: ['src/'],
      snapshots: { base: base.commit },
      board: { tasks: { impl: { id: taskId } } },
      checks: [{
        n: 1,
        commit: check.commit,
        filesTouched: ['src/a.cs'],
        passed: true,
        patchSha256: 'a'.repeat(64),
        fromStatus
      }],
      verifications: []
    }]
  }
  await writeJson(join(moduleDir, 'module.json'), module)
  const checkFile = join(moduleDir, sliceId, 'check-1.json')
  await writeJson(checkFile, {
    n: 1,
    snapshot: check.commit,
    patchSha256: 'a'.repeat(64),
    passed: true,
    failures: [],
    verifications: []
  })
  const context = { now: () => '2026-01-02T03:04:05.000Z', exec: { agent: { id: 'agent-1' } }, config: {} }
  return { dir, root, moduleDir, checkFile, module, context }
}

/** Read the saved module document. */
async function readModuleFile(moduleDir) {
  return JSON.parse(await readFile(join(moduleDir, 'module.json'), 'utf8'))
}

test('registers Lead build output, writes the log and leaves the check record untouched', async (t) => {
  const { moduleDir, checkFile, context } = await setup(t)
  const result = await evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'build',
    by: 'lead',
    name: 'Unity 编译',
    passed: true,
    output: 'Build finished with no errors.\n',
    source: 'Unity MCP 控制台'
  }, context)
  assert.equal(result.ok, true)
  assert.equal(result.action, 'evidence-add')
  assert.match(result.text, /已经登记/)
  const module = await readModuleFile(moduleDir)
  const slice = module.slices[0]
  assert.equal(slice.verifications.length, 1)
  const record = slice.verifications[0]
  assert.equal(record.kind, 'build')
  assert.equal(record.name, 'Unity 编译')
  assert.equal(record.by, 'lead')
  assert.equal(record.passed, true)
  assert.equal(record.check, 1)
  assert.equal(record.snapshot, slice.checks[0].commit)
  assert.equal(record.command, null)
  assert.equal(record.exitCode, null)
  assert.equal(record.stale, false)
  assert.equal(record.source, 'Unity MCP 控制台')
  assert.equal(record.startedAt, '2026-01-02T03:04:05.000Z')
  assert.equal(typeof record.logPath, 'string')
  assert.match(await readFile(record.logPath, 'utf8'), /Build finished/)
  // The evidence lives in the module only. The record the check wrote stays exactly as the check left
  // it, so two sessions adding evidence can never overwrite each other's view of one record.
  const before = JSON.parse(await readFile(checkFile, 'utf8'))
  assert.equal(Array.isArray(before.verifications) ? before.verifications.length : 0, 0)
  assert.equal(before.passed, true)
  assert.equal(evidenceOfCheck(slice, 1).length, 1)
})

test('rejects a passing external build whose output contains compiler errors', async (t) => {
  const { moduleDir, context } = await setup(t)
  await assert.rejects(() => evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'build',
    by: 'lead',
    name: 'Unity 编译',
    passed: true,
    output: 'Assets/Foo.cs(12,3): error CS0103: the name does not exist\n'
  }, context), /输出里有编译错误/)
})

test('rejects user evidence without the user quote', async (t) => {
  const { moduleDir, context } = await setup(t)
  await assert.rejects(() => evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'build',
    by: 'user',
    name: 'Unity 编译',
    passed: true
  }, context), /userQuote/)
})

test('only accepts names of external=true workspace items', async (t) => {
  const { moduleDir, context } = await setup(t)
  const base = { moduleDir, sliceId: SLICE, evidenceKind: 'test', by: 'lead', passed: true, output: 'ok\n' }
  await assert.rejects(() => evidenceAdd({ ...base, name: '单元测试' }, context), /没有标 external: true/)
  await assert.rejects(() => evidenceAdd({ ...base, name: '不存在的命令' }, context), /不在工作区的测试项里/)
})

test('copies screenshots into evidence/ and records them', async (t) => {
  const { dir, moduleDir, context } = await setup(t)
  const shot = join(dir, 'shot.png')
  await writeFile(shot, 'fakepng')
  const result = await evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'screenshot',
    by: 'user',
    files: [shot],
    caption: '改后的主界面'
  }, context)
  assert.equal(result.ok, true)
  const module = await readModuleFile(moduleDir)
  const record = module.slices[0].verifications[0]
  assert.equal(record.kind, 'screenshot')
  assert.equal(record.passed, true)
  assert.equal(record.caption, '改后的主界面')
  assert.equal(record.files.length, 1)
  // The copied picture is this registration's own file: the name carries an id that is never handed
  // out again, so a second registration of the same check cannot overwrite this one's original.
  assert.match(basename(record.files[0]), /^c1-[0-9a-f-]{36}-1-shot\.png$/)
  assert.equal(basename(dirname(record.files[0])), 'evidence')
  assert.equal((await stat(record.files[0])).isFile(), true)
  assert.equal(await readFile(record.files[0], 'utf8'), 'fakepng')
})

test('rejects evidence after the work tree changed', async (t) => {
  const { root, moduleDir, context } = await setup(t)
  await writeFile(join(root, 'src/a.cs'), 'changed after the check\n')
  await assert.rejects(() => evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'manual',
    by: 'lead',
    caption: '手动编译通过'
  }, context), /检查之后工作区又变了/)
})

test('a failing external build sends the Slice back and re-judges the check', async (t) => {
  const { moduleDir, checkFile, context } = await setup(t, { taskId: 'task-42' })
  const teams = fakeTeams()
  const result = await evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'build',
    by: 'user',
    name: 'Unity 编译',
    passed: false,
    userQuote: '我手动编译了，报了链接错误',
    output: 'LNK1104: cannot open file\n'
  }, { ...context, teams })
  assert.equal(result.ok, false)
  assert.equal(result.sendBack, true)
  assert.match(result.text, /退回 Tasker/)
  const module = await readModuleFile(moduleDir)
  const slice = module.slices[0]
  assert.equal(slice.status, 'implementing')
  assert.equal(slice.checks[0].passed, false)
  assert.equal(slice.usage[SLICE].dispatches, 1)
  const record = slice.verifications[0]
  assert.equal(record.passed, false)
  assert.equal(record.by, 'user')
  assert.equal(record.userQuote, '我手动编译了，报了链接错误')
  // The turnaround is recorded where every reader takes the verdict from: the module. The record the
  // check wrote is not edited afterwards, so its bytes still describe what the check itself decided.
  assert.equal(slice.checks[0].evidenceFailures.some((line) => line.includes('编译没通过')), true)
  const checkData = JSON.parse(await readFile(checkFile, 'utf8'))
  assert.equal(checkData.passed, true)
  assert.equal(teams.calls.length, 1)
  assert.equal(teams.calls[0].action, 'reopen')
  assert.equal(teams.calls[0].taskId, 'task-42')
})

test('manual evidence needs a caption and keeps the user quote', async (t) => {
  const { moduleDir, context } = await setup(t)
  await assert.rejects(() => evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'manual', by: 'lead'
  }, context), /caption/)
  const result = await evidenceAdd({
    moduleDir,
    sliceId: SLICE,
    evidenceKind: 'manual',
    by: 'user',
    caption: '用户手动在编辑器里编译过',
    userQuote: '我在 Unity 里编译过，没报错'
  }, context)
  assert.equal(result.ok, true)
  const module = await readModuleFile(moduleDir)
  const record = module.slices[0].verifications[0]
  assert.equal(record.kind, 'manual')
  assert.equal(record.caption, '用户手动在编辑器里编译过')
  assert.equal(record.userQuote, '我在 Unity 里编译过，没报错')
})

test('rejects evidence for a Slice that is not past its check', async (t) => {
  const { moduleDir, context } = await setup(t, { status: 'implementing' })
  await assert.rejects(() => evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'manual', by: 'lead', caption: '手动编译通过'
  }, context), /不能登记证据/)
})

test('registration is allowed while the Slice is under review', async (t) => {
  const { moduleDir, context } = await setup(t, { status: 'reviewing' })
  const result = await evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'manual', by: 'lead', caption: '补充的编译说明'
  }, context)
  assert.equal(result.ok, true)
})

test('missingExternalEvidence lists external items and ignores stale evidence', () => {
  const workspace = {
    build: [{ name: 'Unity 编译', external: true }, { name: '引擎编译', external: true }],
    tests: [{ name: '单元测试', command: 'node --test' }]
  }
  const slice = {
    checks: [{ n: 2 }],
    verifications: [
      { kind: 'build', name: 'Unity 编译', check: 2, passed: true, stale: false },
      { kind: 'build', name: '引擎编译', check: 2, passed: true, stale: true }
    ]
  }
  assert.deepEqual(missingExternalEvidence(slice, workspace), ['引擎编译'])
  slice.verifications.push({ kind: 'build', name: '引擎编译', check: 1, passed: true, stale: false })
  assert.deepEqual(missingExternalEvidence(slice, workspace), ['引擎编译'])
  slice.verifications.push({ kind: 'build', name: '引擎编译', check: 2, passed: true, stale: false })
  assert.deepEqual(missingExternalEvidence(slice, workspace), [])
})

test('requires a check before registering evidence', async (t) => {
  const { moduleDir, context } = await setup(t)
  const module = await readModuleFile(moduleDir)
  module.slices[0].checks = []
  await writeJson(join(moduleDir, 'module.json'), module)
  await assert.rejects(() => evidenceAdd({
    moduleDir, sliceId: SLICE, evidenceKind: 'manual', by: 'lead', caption: '手动编译通过'
  }, context), /还没有检查记录/)
})
