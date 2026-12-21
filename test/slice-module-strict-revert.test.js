/**
 * Strict per-item revert and interruption preservation (strict P4 revert scenario).
 *
 * These are the counterexamples the strict path exists for, run entirely offline: a temp Git snapshot
 * store, the fake P4 program and in-memory trusted host seams only. No real P4 server, no real project.
 *
 * - a delivery Slice on a P4/mixed module must refuse the revert when the trusted per-item port is
 *   missing, and an entrance denial must stop before any file or command (the old path ignored the port,
 *   sent all three `p4 revert -k -c` commands and recorded the Slice as reverted);
 * - after item 1 succeeds, an ownership change of item 2 on the server must stop the run before item 2's
 *   command; item 3 must never execute, the Slice stays `checked`, and processed/pending facts are kept;
 * - a restarted revert resumes from the journal: item 1 is re-proven and not replayed, items 2 and 3
 *   finish, and only then does the Slice become `reverted`;
 * - a separate run whose item 2 command hangs past its command budget records item 2 as `unknown` (it was
 *   sent, its outcome cannot be proven), leaves item 3 unexecuted, and never falls back to the ordinary
 *   revert or writes `reverted`.
 */

import test, { mock } from 'node:test'
import assert from 'node:assert/strict'
import childProcess from 'node:child_process'
import { createHash } from 'node:crypto'
import { EventEmitter } from 'node:events'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import { syncBuiltinESMExports } from 'node:module'
import { tmpdir } from 'node:os'
import { join, resolve, sep } from 'node:path'
import {
  changedFiles, diffCommits, ensureSnapshotRepo, snapshotDir
} from '../lib/slice-module/snapshot-git.js'
import { gitEnv } from './helpers/git-env.js'
import { orderPatch } from '../lib/slice-module/patch-order.js'
import { readP4Attribution } from '../lib/slice-module/delivery-p4.js'
import { p4Settings, parseZtag } from '../lib/slice-module/p4.js'
import { revert } from '../lib/slice-module/revert-actions.js'
import { readModule } from '../lib/slice-module/store.js'
import { unresolvedRevertPartialOf } from '../lib/slice-module/delivery-contract.js'
import { isReadOnlyFakeP4Args, runFakeP4 } from './helpers/fake-p4.js'
import { FAKE_P4_SCRIPT, fakeP4State, writeFileIn } from './helpers/slice-module.js'

const P4_ANCHORS = { client: 'v21sim-client', port: 'ssl:v21sim:1666', user: 'v21sim-user', charset: 'utf8' }
const realSpawn = childProcess.spawn

/** Trusted parsers for the fake P4 answers: every identity field comes from the fake server's own output. */
function fakeP4Trusted() {
  return {
    identity({ stdout }) {
      const record = parseZtag(stdout)[0] ?? {}
      const rawCase = String(record.clientCase ?? '').trim().toLowerCase()
      const caseRule = rawCase === '0' || rawCase === 'sensitive'
        ? 'sensitive'
        : (rawCase === '1' || rawCase === 'insensitive' ? 'insensitive' : '')
      return {
        server: record.serverAddress,
        user: record.user,
        client: record.clientName,
        clientRoot: record.clientRoot,
        unicode: record.unicode,
        charset: record.charset,
        caseRule
      }
    },
    openedOwners({ stdout }) {
      return parseZtag(stdout)
        .filter((record) => typeof record.depotFile === 'string' && record.depotFile !== '')
        .map((record) => ({
          depotFile: record.depotFile,
          clientFile: record.clientFile,
          change: record.change,
          user: record.user,
          client: record.client
        }))
    },
    emptyOpened({ stdout, stderr }) {
      return String(stdout ?? '').trim() === '' && String(stderr ?? '').trim() === ''
    },
    noHave({ code, stderr }) {
      return Number(code) === 1 && /no #have|no such file|not in depot/i.test(String(stderr ?? ''))
    }
  }
}

/**
 * A child-process stand-in for one read-only fake P4 answer produced in-process: the same stdout
 * bytes, stderr, exit code and state writes the command line makes, emitted asynchronously like a
 * real child so `runP4` attaches its listeners and clears its timer exactly as usual.
 * @param result - `{ code, stdout, stderr }` returned by `runFakeP4`
 * @returns an EventEmitter shaped like the ChildProcess `runP4` reads from
 */
function inProcessP4Child(result) {
  const child = new EventEmitter()
  child.stdout = new EventEmitter()
  child.stderr = new EventEmitter()
  child.stdin = new EventEmitter()
  child.stdin.write = () => true
  child.stdin.end = () => {}
  child.kill = () => true
  setImmediate(() => {
    if (result.stdout.length > 0) child.stdout.emit('data', result.stdout)
    if (result.stderr.length > 0) child.stderr.emit('data', result.stderr)
    child.emit('close', result.code)
  })
  return child
}

/**
 * Answer this world's read-only fake P4 commands in-process instead of spawning `node fake-p4.js`.
 *
 * Only the exact executable, script and temp state path of this world match, and only `info`,
 * `opened`, `change -o`, `client -o` and `print` are answered here. Git, `change -i`, another fake
 * state and every `revert -k` command still go to the real `child_process.spawn`. The returned
 * restore function is called from the world's `cleanup` in `finally`.
 * @param p4 - the fake server record from `fakeP4State`
 * @returns restore function for the mocked spawn binding
 */
function installInProcessFakeP4Reads(p4) {
  const originalSpawn = childProcess.spawn
  let restored = false
  const mocked = mock.method(childProcess, 'spawn', function inProcessFakeP4Reads(command, args, options) {
    const env = options?.env ?? {}
    if (command === p4.override.bin
      && Array.isArray(args) && args.length >= 2 && args[0] === p4.override.prefixArgs[0]
      && env.FAKE_P4_STATE === p4.statePath
      && isReadOnlyFakeP4Args(args.slice(1))) {
      const answer = runFakeP4({ argv: args.slice(1), statePath: p4.statePath, inProcessReadOnly: true })
      // A read whose fixture configures a wait runs as a real child instead: blocking this process
      // would stop the parent-side timeout timer, and the timeout has to come from the parent.
      if (answer?.fallbackToCli !== true) return inProcessP4Child(answer)
    }
    return originalSpawn(command, args, options)
  })
  syncBuiltinESMExports()
  return () => {
    if (restored) return
    restored = true
    mocked.mock.restore()
    syncBuiltinESMExports()
  }
}

/**
 * Validate one positive safe integer mark.
 * @param value - candidate mark
 * @param label - what the mark belongs to, for the error text
 * @returns the validated mark
 */
function positiveMarkOf(value, label) {
  if (!Number.isSafeInteger(value) || value <= 0) {
    throw new Error(`invalid ${label}: ${String(value)}`)
  }
  return value
}

/**
 * Project one side's blob mark table to the plain `Map<path, mark>` a commit command interpolates.
 * The baseline table keeps `{ mark, text }` objects for unchanged-file deduplication; a missing or
 * non-positive/non-safe mark is rejected here, before any git process starts.
 * @param files - `{ rel, text }` entries of this commit
 * @param table - `Map<rel, { mark, text } | number>`
 * @param label - `'baseline'` or `'check'`
 * @returns Map<rel, positive safe integer mark>
 */
function projectBlobMarks(files, table, label) {
  const marks = new Map()
  for (const file of files) {
    const entry = table instanceof Map ? table.get(file.rel) : undefined
    const mark = typeof entry === 'object' && entry !== null ? entry.mark : entry
    marks.set(file.rel, positiveMarkOf(mark, `${label} blob mark for ${file.rel}`))
  }
  return marks
}

/**
 * Assign blob and commit marks: the unchanged file reuses :1 in both trees, and every target file
 * gets a new mark for each changed text.
 * @param options - `{ baselineFiles, checkFiles }`
 * @returns `{ blobMarks, checkMarks, baseCommitMark, checkCommitMark }`
 */
function planSnapshotMarks({ baselineFiles, checkFiles }) {
  let nextMark = 1
  const blobMarks = new Map()
  for (const file of baselineFiles) {
    blobMarks.set(file.rel, {
      mark: positiveMarkOf(nextMark++, `baseline blob mark for ${file.rel}`), text: file.text
    })
  }
  const checkMarks = new Map()
  for (const file of checkFiles) {
    const baseline = blobMarks.get(file.rel)
    if (baseline !== undefined && baseline.text === file.text) {
      checkMarks.set(file.rel, baseline.mark)
      continue
    }
    checkMarks.set(file.rel, positiveMarkOf(nextMark++, `check blob mark for ${file.rel}`))
  }
  return {
    blobMarks,
    checkMarks,
    baseCommitMark: positiveMarkOf(nextMark++, 'baseline commit mark'),
    checkCommitMark: positiveMarkOf(nextMark++, 'check commit mark')
  }
}

/**
 * Build the fixed fast-import stream for the baseline and check snapshot commits.
 *
 * Isolation: the caller only hands this stream to `runSnapshotImport`, which accepts this test's own
 * temp private snapshot store; the stream itself contains no repository path.
 * @param options - `{ sliceId, baselineFiles, checkFiles, plan }`
 * @returns the stream bytes
 */
function buildSnapshotImportStream({ sliceId, baselineFiles, checkFiles, plan }) {
  const baseMarks = projectBlobMarks(baselineFiles, plan.blobMarks, 'baseline')
  const checkMarks = projectBlobMarks(checkFiles, plan.checkMarks, 'check')
  const baseCommitMark = positiveMarkOf(plan.baseCommitMark, 'baseline commit mark')
  const checkCommitMark = positiveMarkOf(plan.checkCommitMark, 'check commit mark')
  const env = gitEnv()
  const stamp = `${Math.floor(Date.now() / 1000)} +0000`
  const chunks = []
  const push = (text) => chunks.push(Buffer.from(text, 'utf8'))
  const pushData = (text) => {
    const bytes = Buffer.from(text, 'utf8')
    push(`data ${bytes.length}\n`)
    chunks.push(bytes, Buffer.from('\n', 'utf8'))
  }
  push('feature done\n')
  for (const file of baselineFiles) {
    const mark = baseMarks.get(file.rel)
    push(`blob\nmark :${mark}\n`)
    pushData(file.text)
  }
  for (const file of checkFiles) {
    if (baseMarks.get(file.rel) === checkMarks.get(file.rel)) continue
    const mark = checkMarks.get(file.rel)
    push(`blob\nmark :${mark}\n`)
    pushData(file.text)
  }
  const baseRef = `refs/slices/${sliceId}/base`
  const tempRef = `refs/slices/${sliceId}/check-import`
  const pushCommit = (refName, mark, message, fromMark, files, marks) => {
    push(`commit ${refName}\nmark :${mark}\n`)
    push(`author ${env.GIT_AUTHOR_NAME} <${env.GIT_AUTHOR_EMAIL}> ${stamp}\n`)
    push(`committer ${env.GIT_COMMITTER_NAME} <${env.GIT_COMMITTER_EMAIL}> ${stamp}\n`)
    pushData(message)
    if (fromMark !== null) push(`from :${fromMark}\n`)
    for (const file of files) {
      const blobMark = positiveMarkOf(marks.get(file.rel), `commit ${refName} blob mark for ${file.rel}`)
      push(`M 100644 :${blobMark} ${file.rel}\n`)
    }
  }
  pushCommit(baseRef, baseCommitMark, 'baseline\n', null, baselineFiles, baseMarks)
  pushCommit(tempRef, checkCommitMark, 'check\n', baseCommitMark, checkFiles, checkMarks)
  // The check commit stays only as an unreferenced object, as it did under snapshotCommit: drop its
  // temporary ref in the same stream (a stream `reset` without `from`, not the git reset command) so
  // the baseline ref is the only active ref left behind.
  push(`reset ${tempRef}\n`)
  push('done\n')
  return Buffer.concat(chunks)
}

/**
 * Run one already-built import stream against this world's own temp private bare snapshot store.
 *
 * Only the validated absolute target/worldRoot are used for `--git-dir`, marks, cwd and the per-process
 * `core.hooksPath` (an empty directory inside the world); git runs through the no-shell `realSpawn`
 * with `gitEnv()`, no `--work-tree`, no `--force` and no checkpoint. The stream ends with `done`.
 * @param options - `{ gitDir, root, stream }`
 * @returns `{ marksPath }` where fast-import exported the marks
 */
async function runSnapshotImport({ gitDir, root, stream }) {
  const worldRoot = resolve(root)
  const target = resolve(gitDir)
  const expected = resolve(snapshotDir(join(worldRoot, 'module'), 'main'))
  if (target !== expected || !target.toLowerCase().startsWith(worldRoot.toLowerCase() + sep)) {
    throw new Error(`refuse to run git fast-import outside this test's temp snapshot store: ${gitDir}`)
  }
  const slash = (value) => String(value).replaceAll('\\', '/')
  const marksPath = join(worldRoot, 'fast-import.marks')
  const hooksDir = join(worldRoot, 'empty-hooks')
  await mkdir(hooksDir, { recursive: true })
  const args = [
    '-c', `core.hooksPath=${slash(hooksDir)}`,
    `--git-dir=${slash(target)}`, 'fast-import', '--quiet', '--done', `--export-marks=${slash(marksPath)}`
  ]
  const outcome = await new Promise((resolvePromise, reject) => {
    let child
    try {
      child = realSpawn('git', args, {
        cwd: worldRoot, env: gitEnv(), windowsHide: true, stdio: ['pipe', 'pipe', 'pipe']
      })
    } catch (error) {
      reject(error)
      return
    }
    const out = []
    const err = []
    let settled = false
    const settle = (value) => {
      if (settled) return
      settled = true
      resolvePromise(value)
    }
    child.stdout?.on('data', (chunk) => out.push(Buffer.from(chunk)))
    child.stderr?.on('data', (chunk) => err.push(Buffer.from(chunk)))
    child.on('error', (error) => {
      if (settled) return
      settled = true
      reject(error)
    })
    child.on('close', (code, signal) => settle({ code, signal, stdout: Buffer.concat(out), stderr: Buffer.concat(err) }))
    child.stdin?.on('error', () => {})
    child.stdin?.end(stream)
  })
  const stderr = outcome.stderr.toString('utf8').trim()
  if (outcome.signal !== null && outcome.signal !== undefined && outcome.signal !== '') {
    throw new Error(`git fast-import was killed by ${outcome.signal}: ${stderr}`)
  }
  if (outcome.code !== 0) throw new Error(`git fast-import failed with exit ${outcome.code}: ${stderr}`)
  return { marksPath }
}

/**
 * Write the baseline and check snapshot commits into this test world's own bare snapshot store with
 * one real `git fast-import` run, from the fixture bytes already in memory.
 *
 * Isolation: only this test's temp private snapshot store (`snapshotDir` below its own mkdtemp root)
 * is accepted as the target; git runs with `gitEnv()` (redirect variables stripped), an explicit
 * absolute `--git-dir`, no `--work-tree`, a per-process `core.hooksPath` pointing at an empty
 * directory inside the world, and a cwd inside the temp world. No user repository, main checkout or
 * other existing repository is named or discovered.
 * @param options - `{ gitDir, root, sliceId, baselineFiles, checkFiles }`; files are `{ rel, text }`
 * @returns `{ base, check }` the two real commit ids
 */
async function importSnapshotCommits({ gitDir, root, sliceId, baselineFiles, checkFiles }) {
  const plan = planSnapshotMarks({ baselineFiles, checkFiles })
  const stream = buildSnapshotImportStream({ sliceId, baselineFiles, checkFiles, plan })
  const { marksPath } = await runSnapshotImport({ gitDir, root, stream })
  const marksText = await readFile(marksPath, 'utf8')
  await rm(marksPath, { force: true }).catch(() => {})
  const marks = new Map()
  for (const line of marksText.split('\n')) {
    const match = /^:(\d+) ([0-9a-f]{40,64})\s*$/.exec(line.trim())
    if (match !== null) marks.set(Number(match[1]), match[2])
  }
  const base = marks.get(plan.baseCommitMark)
  const check = marks.get(plan.checkCommitMark)
  if (typeof base !== 'string' || typeof check !== 'string') {
    throw new Error(`git fast-import did not export both commit marks: ${marksText.trim()}`)
  }
  return { base, check }
}

/**
 * A P4-area team-delivery revert world: 3 modified files opened in the pre-registered pending CL 4242,
 * real snapshot commits in a temp snapshot store and the fake P4 server. No real repository or P4.
 * @param options - `{ items?, reverts? }`
 */
async function p4RevertWorld(options = {}) {
  const { items = ['src/a.txt', 'src/b.txt', 'src/c.txt'], reverts = {} } = options
  const root = await mkdtemp(join(tmpdir(), 'slice-module-strict-revert-'))
  let restoreTransport = null
  try {
    const repo = join(root, 'repo-p4')
    await mkdir(repo, { recursive: true })
    const baseline = new Map()
    const changed = new Map()
    for (const rel of items) {
      baseline.set(rel, `${rel} baseline\n`)
      changed.set(rel, `${rel} changed\n`)
    }
    await writeFileIn(repo, 'src/unchanged.txt', 'unchanged baseline\n')
    for (const [rel, text] of baseline) await writeFileIn(repo, rel, text)

    const state = {
      info: { clientName: P4_ANCHORS.client, clientRoot: repo, unicode: 'enabled', clientCase: '0' },
      identity: { ...P4_ANCHORS, clientRoot: repo, unicode: 'enabled', clientCase: '0', strict: true, requireAll: true },
      opened: items.map((rel) => ({
        depotFile: `//depot/${rel}`,
        clientFile: `//${P4_ANCHORS.client}/${rel}`,
        action: 'edit',
        change: '4242',
        user: P4_ANCHORS.user,
        client: P4_ANCHORS.client,
        have: { text: baseline.get(rel) }
      })),
      changes: {
        4242: {
          status: 'pending', client: P4_ANCHORS.client, user: P4_ANCHORS.user,
          description: ['offline strict revert fixture'], files: items.map((rel) => `//depot/${rel}`)
        }
      },
      reverts
    }
    const p4 = await fakeP4State(root, state)
    restoreTransport = installInProcessFakeP4Reads(p4)
    const moduleDir = join(root, 'module')
    const sliceId = 'S01'
    const sliceDir = join(moduleDir, sliceId)
    await mkdir(sliceDir, { recursive: true })
    const gitDir = snapshotDir(moduleDir, 'main')
    await ensureSnapshotRepo(gitDir)
    const workspace = {
      name: 'main', vcs: 'p4', root: repo,
      p4: { ...P4_ANCHORS, clientRoot: repo }, build: [], tests: []
    }
    const scope = ['src/']
    const unchangedFiles = [['src/unchanged.txt', 'unchanged baseline\n']]
    const baselineFiles = [...unchangedFiles, ...baseline.entries()].map(([rel, text]) => ({ rel, text }))
    const checkFiles = [...unchangedFiles, ...changed.entries()].map(([rel, text]) => ({ rel, text }))
    for (const [rel, text] of changed) await writeFileIn(repo, rel, text)
    const imported = await importSnapshotCommits({ gitDir, root, sliceId, baselineFiles, checkFiles })
    const base = { commit: imported.base }
    const snap = { commit: imported.check }
    const patchText = orderPatch(await diffCommits(gitDir, base.commit, snap.commit)).text
    const patchPath = join(sliceDir, `${sliceId}-check-1.patch`)
    await writeFile(patchPath, Buffer.from(patchText, 'latin1'))
    const patchSha256 = createHash('sha256').update(Buffer.from(patchText, 'latin1')).digest('hex')

    const moduleCl = 4242
    const trusted = fakeP4Trusted()
    const settings = p4Settings(workspace, p4.override)
    const attribution = await readP4Attribution({
      workspace, settings, changes: await changedFiles(gitDir, base.commit, snap.commit), moduleCl, trusted
    })
    assert.equal(attribution.ok, true, JSON.stringify(attribution.problems))
    // The exact shape `verifyP4PendingCl` returns for this fake server (anchors, the full mapped identity
    // including mapping/mappingDigest, the same number and verifiedAt). No extra p4 round-trips needed.
    const registration = {
      number: moduleCl,
      anchors: { ...attribution.anchors },
      identity: attribution.identity,
      mappingDigest: attribution.identity.mappingDigest,
      verifiedAt: '2026-12-21T15:00:00.000Z'
    }
    const checkFile = join(sliceDir, 'check-1.run-1.json')
    await writeFile(checkFile, `${JSON.stringify({
      n: 1, runId: 'run-1', at: '2026-12-21T15:00:00.000Z', snapshot: snap.commit, patchPath, patchSha256,
      passed: true,
      p4: {
        moduleCl,
        attribution: {
          anchors: attribution.anchors, identity: attribution.identity, items: attribution.items,
          cls: attribution.cls, emptyProof: attribution.emptyProof
        }
      }
    }, null, 2)}\n`, 'utf8')
    const module = {
      schemaVersion: 1, module: 'v21-strict-revert', title: 'V21 strict revert fixture', revision: 1,
      createdAt: '2026-12-21T15:00:00.000Z', updatedAt: '2026-12-21T15:00:00.000Z',
      contract: { goal: 'g', nonGoals: [], acceptance: [], asOf: null, decisions: [] },
      workspaces: { main: workspace },
      outline: { status: 'approved', approvedAt: '2026-12-21T15:00:00.000Z', approvalQuote: 'ok' },
      cls: {
        main: {
          number: moduleCl,
          preRegistered: registration,
          files: Object.fromEntries(items.map((rel) => [rel, [sliceId]])),
          p4Baseline: {
            slices: {
              [sliceId]: {
                at: '2026-12-21T15:00:00.000Z', baseCommit: base.commit, anchors: { ...P4_ANCHORS },
                emptyProof: 'explicit', opened: []
              }
            }
          }
        }
      },
      slices: [{
        id: sliceId, title: 'strict revert', delivers: 'strict revert', status: 'checked', workspace: 'main',
        dependsOn: [], scope, snapshots: { base: base.commit },
        checks: [{
          n: 1, runId: 'run-1', at: '2026-12-21T15:00:00.000Z', commit: snap.commit, filesTouched: [...items],
          passed: true, patchSha256, checkFile
        }],
        deliveryV2: {
          schema: 1,
          policy: { policyId: 'policy-1', requirements: { checks: [], rules: [], evidence: [] } },
          candidate: { candidateId: 'candidate-1', snapshotId: snap.commit, policyId: 'policy-1' },
          // A P4 workspace has no Git commit boundary; the delivery record still has to exist.
          baseline: { headState: 'none', head: '' },
          tasks: [], attempts: [], evidence: [], decisions: []
        }
      }],
      backlog: []
    }
    await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify(module, null, 2)}\n`, 'utf8')
    return {
      root, repo, moduleDir, sliceDir, sliceId, p4, statePath: p4.statePath, trusted, items, baseline, changed,
      cleanup: async () => {
        restoreTransport?.()
        await rm(root, { recursive: true, force: true }).catch(() => {})
      }
    }
  } catch (error) {
    restoreTransport?.()
    await rm(root, { recursive: true, force: true }).catch(() => {})
    throw error
  }
}

/** The action context a trusted host would hand to revert, with a fake rollback authorization. */
function revertContext(world, overrides = {}) {
  const context = {
    exec: { agent: { id: 'lead-1' } },
    now: () => '2026-12-21T15:05:00.000Z',
    p4: world.p4.override,
    p4Trusted: world.trusted,
    subagents: { rootOf: async (agent) => agent },
    deliveryPilot: true,
    deliveryRollbackAuthorization: () => 'authorized',
    ...overrides
  }
  return context
}

function makePort(handler = () => undefined, timeoutMs = 120000) {
  const calls = []
  const port = {
    timeoutMs,
    async authorizeItem(request) {
      calls.push({ phase: request.phase, rel: request.item?.rel ?? null, state: request.item?.state ?? null })
      return (await handler(request, calls)) ?? {
        ok: true, authorization: request.authorization ?? `grant:${request.item?.rel ?? 'all'}`
      }
    }
  }
  return { port, calls }
}

async function revertsOf(world) {
  try {
    const lines = (await readFile(`${world.statePath}.reverts.jsonl`, 'utf8')).trim().split('\n').filter(Boolean)
    return lines.map((line) => JSON.parse(line))
  } catch {
    return []
  }
}

test('strict per-item revert refuses without the trusted port and honours an entrance denial before any write', async () => {
  const world = await p4RevertWorld()
  try {
    // 1. Default entry: a P4 delivery Slice with no `deliveryRevert` port must refuse and never fall back
    // to the ordinary P4 revert path.
    let missing = null
    try {
      await revert({ moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '退回这一片' }, revertContext(world))
    } catch (error) {
      missing = error
    }
    assert.ok(missing !== null, 'the missing trusted port must refuse the revert')
    assert.match(String(missing.message), /deliveryRevert/)
    let server = await world.p4.read()
    assert.equal(server.opened.length, 3, 'no open state may change when the port is missing')
    assert.equal(await readFile(join(world.repo, 'src/a.txt'), 'utf8'), 'src/a.txt changed\n')
    assert.deepEqual((await revertsOf(world)).filter((entry) => entry.file), [], 'no revert command may be sent')

    // 2. A port that denies the entrance must be consulted and stop before any local write or command.
    const { port, calls } = makePort(() => ({ ok: false, reason: '受信宿主在入口撤回了逐件授权', kind: 'revoked' }))
    const outcome = await revert(
      { moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '退回这一片' },
      revertContext(world, { deliveryRevert: port })
    )
    server = await world.p4.read()
    const module = await readModule(world.moduleDir)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.needsUser, true)
    assert.equal(calls.length, 1, 'the entrance is asked once and stops immediately')
    assert.equal(calls[0].phase, 'entrance')
    assert.equal(server.opened.length, 3)
    assert.equal(await readFile(join(world.repo, 'src/a.txt'), 'utf8'), 'src/a.txt changed\n')
    assert.deepEqual((await revertsOf(world)).filter((entry) => entry.file), [])
    assert.equal(module.slices[0].status, 'checked')
    assert.equal(unresolvedRevertPartialOf(module.slices[0]), false, 'a refusal before any write records no partial incident')
  } finally {
    await world.cleanup()
  }
})

test('an ownership drift stops the second item before its command, item 3 never runs, and a restart resumes only the pending items', async () => {
  const world = await p4RevertWorld()
  try {
    // First attempt: item 1 reverts; right after, the server-side owner of item 2 drifts to another user.
    let mutated = false
    const first = makePort(async (request) => {
      if (request.phase === 'after-command' && request.item?.rel === 'src/a.txt' && !mutated) {
        mutated = true
        const state = await world.p4.read()
        const target = state.opened.find((entry) => entry.depotFile === '//depot/src/b.txt')
        target.user = 'drifted-user'
        target.client = 'drifted-client'
        await world.p4.write(state)
      }
      return { ok: true, authorization: request.authorization ?? `grant:${request.item?.rel ?? 'all'}` }
    })
    const outcome = await revert(
      { moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '退回这一片' },
      revertContext(world, { deliveryRevert: first.port })
    )
    let server = await world.p4.read()
    let module = await readModule(world.moduleDir)
    let slice = module.slices[0]
    let reverts = await revertsOf(world)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.needsUser, true)
    assert.equal(outcome.stop.kind, 'changed')
    assert.equal(slice.status, 'checked', 'an interrupted revert must not be written as reverted')
    assert.equal(unresolvedRevertPartialOf(slice), true)
    assert.equal(slice.revertPartial.mode, 'strict')
    assert.deepEqual(
      Object.fromEntries(slice.revertPartial.items.map((item) => [item.rel, item.state])),
      { 'src/a.txt': 'processed', 'src/b.txt': 'pending', 'src/c.txt': 'pending' }
    )
    const itemOf = (rel) => slice.revertPartial.items.find((item) => item.rel === rel)
    assert.equal(itemOf('src/a.txt').outcome, 'full')
    assert.equal(itemOf('src/a.txt').commandSent, true)
    assert.equal(itemOf('src/b.txt').commandSent, false, 'item 2 stopped before its command')
    assert.equal(itemOf('src/c.txt').reason, '前面停止后没有执行')
    assert.deepEqual(reverts.map((entry) => entry.file), ['src/a.txt'], 'only item 1 may send a revert command')
    assert.equal(server.opened.length, 2, 'items 2 and 3 must stay open on the server')
    assert.equal(server.opened.some((entry) => entry.depotFile === '//depot/src/b.txt' && entry.user === 'drifted-user'), true)
    assert.equal(first.calls.some((call) => call.phase === 'before-command' && call.rel === 'src/c.txt'), false, 'item 3 never authorized or executed')
    for (const rel of world.items) assert.equal(await readFile(join(world.repo, rel), 'utf8'), `${rel} baseline\n`)

    // Restart: repair the ownership drift, build a fresh context/port (a new process in effect), and call
    // revert again. The journal is the only pointer to the earlier attempt.
    const state = await world.p4.read()
    const target = state.opened.find((entry) => entry.depotFile === '//depot/src/b.txt')
    target.user = P4_ANCHORS.user
    target.client = P4_ANCHORS.client
    await world.p4.write(state)
    const second = makePort()
    const resumed = await revert(
      { moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '再试一次续办' },
      revertContext(world, { deliveryRevert: second.port })
    )
    server = await world.p4.read()
    module = await readModule(world.moduleDir)
    slice = module.slices[0]
    reverts = await revertsOf(world)
    assert.equal(resumed.ok, true, resumed.text ?? resumed.reason)
    assert.equal(slice.status, 'reverted')
    assert.equal(slice.revertPartial, undefined, 'a completed resume clears the partial incident record')
    assert.equal(slice.revert.fromCheck, 1)
    assert.equal(unresolvedRevertPartialOf(slice), false)
    assert.equal(server.opened.length, 0)
    assert.deepEqual([...new Set(reverts.map((entry) => entry.file))].sort(), ['src/a.txt', 'src/b.txt', 'src/c.txt'])
    assert.equal(reverts.filter((entry) => entry.file === 'src/a.txt').length, 1, 'a processed item must not be replayed on resume')
    assert.equal(second.calls.some((call) => call.rel === 'src/a.txt' && ['before-write', 'before-command', 'after-command'].includes(call.phase)), false,
      'a processed item is re-proven, not re-authorized for a command')
    const journal = JSON.parse(await readFile(join(world.sliceDir, 'S01-revert-journal.json'), 'utf8'))
    assert.equal(journal.phase, 'completed')
    for (const rel of world.items) assert.equal(await readFile(join(world.repo, rel), 'utf8'), `${rel} baseline\n`)
  } finally {
    await world.cleanup()
  }
})

test('a timed-out second P4 command is recorded as unknown, item 3 never runs and the ordinary fallback is never used', async () => {
  // `outcome:'timeout'` tells fake-p4 not to change the server state before it hangs, so the timeout
  // really leaves the command outcome unknown (the file is still open on re-read).
  const world = await p4RevertWorld({
    reverts: { 'src/b.txt': { outcome: 'timeout', hang: true, hangMs: 10000 } }
  })
  try {
    const { port } = makePort()
    // A per-command budget: only the hanging second revert reaches it; ordinary reads finish well inside.
    const context = revertContext(world, { deliveryRevert: port })
    context.p4 = { ...world.p4.override, timeoutMs: 2500 }
    const outcome = await revert({ moduleDir: world.moduleDir, sliceId: 'S01', userQuote: '退回这一片' }, context)
    const server = await world.p4.read()
    const module = await readModule(world.moduleDir)
    const slice = module.slices[0]
    const reverts = await revertsOf(world)
    assert.equal(outcome.ok, false)
    assert.equal(outcome.needsUser, true)
    assert.equal(outcome.stop.kind, 'unknown')
    assert.equal(slice.status, 'checked', 'a timed-out command must not be written as reverted')
    assert.equal(unresolvedRevertPartialOf(slice), true)
    const byRel = Object.fromEntries(slice.revertPartial.items.map((item) => [item.rel, item]))
    assert.equal(byRel['src/a.txt'].state, 'processed')
    assert.equal(byRel['src/a.txt'].outcome, 'full')
    assert.equal(byRel['src/b.txt'].state, 'unknown', 'a sent command without a provable outcome is unknown, not processed')
    assert.equal(byRel['src/b.txt'].commandSent, true)
    assert.match(byRel['src/b.txt'].reason, /p4 命令超时（可能连不上服务器）/,
      'b reason must name the parent-side p4 command timeout')
    assert.match(byRel['src/b.txt'].reason, /revert -k -c 4242 src\/b\.txt/,
      'b reason must name the revert -k command of this item')
    assert.equal(byRel['src/c.txt'].state, 'pending')
    assert.equal(byRel['src/c.txt'].reason, '前面停止后没有执行')
    assert.deepEqual(reverts.map((entry) => entry.file), ['src/a.txt', 'src/b.txt'], 'item 3 must not execute after the stop')
    assert.equal(server.opened.some((entry) => entry.depotFile === '//depot/src/b.txt'), true, 'the timed-out item is still open')
    assert.equal(server.opened.some((entry) => entry.depotFile === '//depot/src/c.txt'), true, 'item 3 stays opened')
    // The fake server records the shape it answered: item 2 really timed out; item 3 was never asked to revert.
    const commandLog = (await readFile(`${world.statePath}.reverts.jsonl`, 'utf8')).trim().split('\n').filter(Boolean)
      .map((line) => JSON.parse(line))
    assert.equal(commandLog.find((entry) => entry.file === 'src/b.txt')?.outcome, 'timeout')
    assert.equal(commandLog.some((entry) => entry.file === 'src/c.txt'), false)
    // The old strict path marked the Slice reverted; the ordinary p4AfterRevert path would have sent all
    // three commands with no trusted port at all. Neither happened: the journal keeps the facts.
    const journal = JSON.parse(await readFile(join(world.sliceDir, 'S01-revert-journal.json'), 'utf8'))
    assert.equal(journal.mode, 'strict')
    assert.equal(journal.stop.kind, 'unknown')
  } finally {
    await world.cleanup()
  }
})
