import test from 'node:test'
import assert from 'node:assert/strict'
import { spawnSync } from 'node:child_process'
import { mkdirSync, renameSync, rmSync } from 'node:fs'
import { mkdir, readFile, readdir, rm, stat, utimes, writeFile } from 'node:fs/promises'
import { hostname } from 'node:os'
import { join } from 'node:path'
import {
  createModule, MODULE_DOC, MODULE_FILE, MODULE_LOCK, readModule, updateModule, withDirectoryLock
} from '../lib/slice-module/store.js'
import {
  holdModuleLock, INIT_FIXTURE, runFixture, SNAPSHOT_FIXTURE, twoProcessGate, UPDATE_FIXTURE, waitForFiles
} from './helpers/dual-process.js'
import { tempDir } from './helpers/slice-module.js'

/** A minimal but valid module document (revision is added by createModule). */
function sampleModule(overrides = {}) {
  return {
    schemaVersion: 1,
    module: 'demo',
    title: '演示模块',
    createdAt: '2026-01-01T00:00:00.000Z',
    updatedAt: '2026-01-01T00:00:00.000Z',
    contract: {
      goal: '把流程做出来',
      nonGoals: [],
      acceptance: ['能跑通'],
      asOf: null,
      decisions: []
    },
    workspaces: {
      main: { name: 'main', vcs: 'git', root: 'C:/repo', build: [], tests: [] }
    },
    outline: { status: 'none', approvedAt: null, approvalQuote: null },
    slices: [],
    backlog: [],
    ...overrides
  }
}

/** Create a module directory holding the sample document. */
async function withModule(t) {
  const root = await tempDir(t)
  const moduleDir = join(root, 'demo')
  await createModule(moduleDir, sampleModule())
  return moduleDir
}

test('createModule writes revision 1 and readModule reads it back', async (t) => {
  const moduleDir = await withModule(t)
  const module = await readModule(moduleDir)

  assert.equal(module.revision, 1)
  assert.equal(module.title, '演示模块')
  assert.equal(module.contract.goal, '把流程做出来')
  const raw = await readFile(join(moduleDir, MODULE_FILE), 'utf8')
  assert.ok(raw.endsWith('\n'))
  assert.match(raw, /\n {2}"revision": 1/)
  const names = await readdir(moduleDir)
  assert.deepEqual(names.filter((name) => name.endsWith('.tmp')), [])
  const doc = await readFile(join(moduleDir, MODULE_DOC), 'utf8')
  assert.ok(doc.startsWith('# 演示模块'))
  assert.ok(doc.includes('由 slice_module 按 module.json 生成'))
  assert.ok(doc.includes('还没有决定'))
})

test('readModule says what to do when the module was never created', async (t) => {
  const root = await tempDir(t)
  await assert.rejects(() => readModule(join(root, 'missing')), /还没有 module\.json，请先调用 init/)
})

test('createModule refuses to overwrite an existing module.json', async (t) => {
  const moduleDir = await withModule(t)
  await assert.rejects(() => createModule(moduleDir, sampleModule({ title: '另一个' })), /已经有 module\.json/)
  const module = await readModule(moduleDir)
  assert.equal(module.title, '演示模块')
})

test('updateModule raises the revision and rewrites module.md', async (t) => {
  const moduleDir = await withModule(t)
  const before = await readFile(join(moduleDir, MODULE_DOC), 'utf8')

  const updated = await updateModule(moduleDir, 1, (draft) => {
    draft.title = '改过的标题'
    return 'result value'
  })

  assert.equal(updated.module.revision, 2)
  assert.equal(updated.result, 'result value')
  const after = await readFile(join(moduleDir, MODULE_DOC), 'utf8')
  assert.notEqual(after, before)
  assert.ok(after.startsWith('# 改过的标题'))
  const module = await readModule(moduleDir)
  assert.equal(module.revision, 2)
  assert.equal(module.title, '改过的标题')
  const names = await readdir(moduleDir)
  assert.deepEqual(names.filter((name) => name.endsWith('.tmp')), [])
})

test('updateModule rejects a revision written by someone else', async (t) => {
  const moduleDir = await withModule(t)
  await updateModule(moduleDir, 1, (draft) => {
    draft.title = '第一次改动'
  })

  await assert.rejects(
    () => updateModule(moduleDir, 1, (draft) => { draft.title = '第二次改动' }),
    /别的会话刚改过这个模块（版本 1 → 2）/
  )
  const module = await readModule(moduleDir)
  assert.equal(module.revision, 2)
  assert.equal(module.title, '第一次改动')
})

test('a throwing mutate leaves module.json untouched and writes no temp file', async (t) => {
  const moduleDir = await withModule(t)
  const before = await readFile(join(moduleDir, MODULE_FILE), 'utf8')

  await assert.rejects(() => updateModule(moduleDir, 1, () => {
    throw new Error('boom')
  }), /boom/)

  assert.equal(await readFile(join(moduleDir, MODULE_FILE), 'utf8'), before)
  const names = await readdir(moduleDir)
  assert.deepEqual(names.filter((name) => name.endsWith('.tmp')), [])
  const updated = await updateModule(moduleDir, 1, (draft) => {
    draft.title = '失败之后的改动'
  })
  assert.equal(updated.module.revision, 2)
})

test('a failing module.md write still saves the new revision and reports a warning', async (t) => {
  const moduleDir = await withModule(t)
  await rm(join(moduleDir, MODULE_DOC), { force: true })
  await mkdir(join(moduleDir, MODULE_DOC))

  const updated = await updateModule(moduleDir, 1, (draft) => {
    draft.title = '改过的标题'
  })

  assert.equal(updated.module.revision, 2)
  assert.match(String(updated.docWarning), /状态已经保存/)
  assert.match(String(updated.docWarning), /module\.md 没更新/)
  assert.equal((await readModule(moduleDir)).title, '改过的标题')
  const names = await readdir(moduleDir)
  assert.deepEqual(names.filter((name) => name.endsWith('.tmp')), [])
})

test('createModule still writes module.json when module.md cannot be written', async (t) => {
  const root = await tempDir(t)
  const ok = await createModule(join(root, 'ok'), sampleModule())
  assert.equal(ok.module.revision, 1)
  assert.equal(ok.docWarning, null)

  const moduleDir = join(root, 'bad')
  await mkdir(join(moduleDir, MODULE_DOC), { recursive: true })
  const created = await createModule(moduleDir, sampleModule())
  assert.equal(created.module.revision, 1)
  assert.match(String(created.docWarning), /状态已经保存/)
  assert.match(String(created.docWarning), /module\.md 没更新/)
  assert.equal((await readModule(moduleDir)).title, '演示模块')
})

test('concurrent updates through differently cased paths serialize on Windows', { skip: process.platform !== 'win32' }, async (t) => {
  const moduleDir = await withModule(t)

  const results = await Promise.allSettled([
    updateModule(moduleDir, 1, (draft) => { draft.title = '甲' }),
    updateModule(moduleDir.toUpperCase(), 1, (draft) => { draft.title = '乙' })
  ])

  assert.equal(results.filter((entry) => entry.status === 'fulfilled').length, 1)
  assert.equal(results.filter((entry) => entry.status === 'rejected').length, 1)
  assert.match(String(results.find((entry) => entry.status === 'rejected').reason.message), /别的会话刚改过这个模块/)
  assert.equal((await readModule(moduleDir)).revision, 2)
})

test('two concurrent updates: one wins and the other reports the stale revision', async (t) => {
  const moduleDir = await withModule(t)

  const results = await Promise.allSettled([
    updateModule(moduleDir, 1, (draft) => { draft.title = '甲' }),
    updateModule(moduleDir, 1, (draft) => { draft.title = '乙' })
  ])

  const fulfilled = results.filter((entry) => entry.status === 'fulfilled')
  const rejected = results.filter((entry) => entry.status === 'rejected')
  assert.equal(fulfilled.length, 1)
  assert.equal(rejected.length, 1)
  assert.match(String(rejected[0].reason.message), /别的会话刚改过这个模块/)
  const module = await readModule(moduleDir)
  assert.equal(module.revision, 2)
  assert.ok(['甲', '乙'].includes(module.title))
})
/** Whether a path exists at all. */
async function pathExists(target) {
  try {
    await stat(target)
    return true
  } catch {
    return false
  }
}

/** A process id that surely belonged to a process which is already gone. */
function deadPid() {
  const child = spawnSync(process.execPath, ['-e', ''], { windowsHide: true })
  const pid = Number(child.pid)
  try {
    process.kill(pid, 0)
    return 999_999
  } catch {
    return pid
  }
}

/** Names of the files and directories a module directory holds right now. */
async function moduleEntries(moduleDir) {
  return (await readdir(moduleDir)).sort()
}

test('two real processes never both write back the same revision', async (t) => {
  const moduleDir = await withModule(t)
  const labels = ['甲', '乙']
  for (let round = 1; round <= 8; round += 1) {
    const gate = await twoProcessGate(moduleDir)
    const writers = labels.map((label) => runFixture(UPDATE_FIXTURE, [moduleDir, String(round), label, gate.gateFile]))
    // The gate opens only after both processes announced that they are loaded, so their critical
    // sections really do overlap instead of being separated by a delay that may be too short or long.
    await gate.open()
    const outcomes = await Promise.all(writers)
    const values = outcomes.map((item) => item.value)
    assert.ok(values.every((item) => item !== null), outcomes.map((item) => `${item.stdout}${item.stderr}`).join('\n'))
    const winners = values.filter((item) => item.ok === true)
    const losers = values.filter((item) => item.ok === false)
    assert.equal(winners.length, 1, `第 ${round} 轮不该两边都写成功：${JSON.stringify(values)}`)
    assert.equal(losers.length, 1)
    assert.match(String(losers[0].reason), /别的会话刚改过这个模块/)
    const stored = await readModule(moduleDir)
    assert.equal(stored.revision, round + 1)
    // Exactly one writer got in: the revision went up by one and the loser left no mark behind.
    assert.equal(stored.writers.length, round)
    assert.equal(stored.writers.at(-1), labels.find((label) => stored.title === `by-${label}`))
  }
  assert.equal((await moduleEntries(moduleDir)).includes(MODULE_LOCK), false)
})

test('a lock left behind by a dead process is taken over instead of blocking the write', async (t) => {
  const moduleDir = await withModule(t)
  const lockPath = join(moduleDir, MODULE_LOCK)
  // A process that is gone cannot release its lock: the next writer has to take it over, and it may
  // only do that when the record really belongs to a process that no longer exists.
  await writeFile(lockPath, `${JSON.stringify({
    token: 'crashed-session',
    pid: deadPid(),
    host: hostname(),
    time: new Date(Date.now() - 3_600_000).toISOString()
  }, null, 2)}
`, 'utf8')

  const updated = await updateModule(moduleDir, 1, (draft) => {
    draft.title = '接管之后'
    return null
  })
  assert.equal(updated.module.revision, 2)
  assert.equal((await readModule(moduleDir)).title, '接管之后')
  assert.equal((await moduleEntries(moduleDir)).includes(MODULE_LOCK), false)
})

test('a fresh lock of a living session is waited for, never taken over', async (t) => {
  const moduleDir = await withModule(t)
  const held = await holdModuleLock(moduleDir, { token: 'other-session' })
  process.env.SLICE_MODULE_LOCK_WAIT_MS = '150'
  t.after(() => { delete process.env.SLICE_MODULE_LOCK_WAIT_MS })

  await assert.rejects(
    () => updateModule(moduleDir, 1, (draft) => { draft.title = '不该写进去' }),
    /写入锁被占着/
  )
  // The lock of the other session is still exactly where it was: a waiting writer never removes it.
  const owner = JSON.parse(await readFile(held.lockPath, 'utf8'))
  assert.equal(owner.token, 'other-session')
  assert.equal((await readModule(moduleDir)).revision, 1)

  // Once the other session lets go, the same write goes through unchanged.
  await held.release()
  const updated = await updateModule(moduleDir, 1, (draft) => { draft.title = '轮到自己了' })
  assert.equal(updated.module.revision, 2)
  assert.equal((await moduleEntries(moduleDir)).includes(MODULE_LOCK), false)
})

test('a lock of a process that is still alive is never taken over just because it is old', async (t) => {
  const moduleDir = await withModule(t)
  const lockPath = join(moduleDir, MODULE_LOCK)
  // The holder is this very process: it is certainly alive, it simply did not renew the lease for an
  // hour (paused, swapped out, blocked in a synchronous call). Age alone says nothing about that.
  const old = new Date(Date.now() - 3_600_000)
  await writeFile(lockPath, `${JSON.stringify({
    token: 'paused-session', pid: process.pid, host: hostname(), time: old.toISOString()
  }, null, 2)}
`, 'utf8')
  await utimes(lockPath, old, old)
  process.env.SLICE_MODULE_LOCK_WAIT_MS = '150'
  t.after(() => { delete process.env.SLICE_MODULE_LOCK_WAIT_MS })

  await assert.rejects(
    () => updateModule(moduleDir, 1, (draft) => { draft.title = '抢来的写入' }),
    /写入锁被占着/
  )
  const owner = JSON.parse(await readFile(lockPath, 'utf8'))
  assert.equal(owner.token, 'paused-session')
  assert.equal((await readModule(moduleDir)).revision, 1)
})

test('a lock nobody can be judged to own is never taken over, and says how to recover by hand', async (t) => {
  const moduleDir = await withModule(t)
  const lockPath = join(moduleDir, MODULE_LOCK)
  // A directory with no readable owner record: this is not proof that nobody is writing.
  await mkdir(lockPath)
  process.env.SLICE_MODULE_LOCK_WAIT_MS = '120'
  t.after(() => { delete process.env.SLICE_MODULE_LOCK_WAIT_MS })

  await assert.rejects(
    () => updateModule(moduleDir, 1, (draft) => { draft.title = '没有持有者的锁' }),
    (error) => {
      assert.match(String(error.message), /写入锁被占着/)
      assert.match(String(error.message), /看不出来/)
      // The message has to name the thing a person can act on.
      assert.ok(String(error.message).includes(lockPath), String(error.message))
      assert.match(String(error.message), /删掉/)
      return true
    }
  )
  assert.equal((await readModule(moduleDir)).revision, 1)
  assert.ok(await pathExists(lockPath), '拿不准归属的锁必须原样留着')
})

test('a dead lock of the published shape is recovered, and a directory at that name is left to a person', async (t) => {
  const moduleDir = await withModule(t)
  const lockPath = join(moduleDir, MODULE_LOCK)
  await writeFile(lockPath, `${JSON.stringify({
    token: 'crashed-session', pid: deadPid(), host: hostname(), time: new Date().toISOString()
  }, null, 2)}
`, 'utf8')

  const updated = await updateModule(moduleDir, 1, (draft) => { draft.title = '接管之后' })
  assert.equal(updated.module.revision, 2)
  assert.equal((await moduleEntries(moduleDir)).includes(MODULE_LOCK), false)

  // Something older or hand-made left a directory at the lock name. The plugin cannot remove it in one
  // atomic step, so it says so and leaves it instead of guessing at what is inside.
  const second = await withModule(t)
  const secondLock = join(second, MODULE_LOCK)
  await mkdir(secondLock)
  await writeFile(join(secondLock, 'owner.json'), `${JSON.stringify({
    token: 'crashed-session', pid: deadPid(), host: hostname(), time: new Date().toISOString()
  }, null, 2)}
`, 'utf8')
  process.env.SLICE_MODULE_LOCK_WAIT_MS = '150'
  t.after(() => { delete process.env.SLICE_MODULE_LOCK_WAIT_MS })
  await assert.rejects(
    () => updateModule(second, 1, (draft) => { draft.title = '不该写进去' }),
    (error) => {
      assert.match(String(error.message), /写入锁被占着/)
      assert.match(String(error.message), /目录/)
      assert.ok(String(error.message).includes(secondLock), String(error.message))
      return true
    }
  )
  assert.equal((await readModule(second)).revision, 1)
})

test('a living holder that works longer than the stale window keeps its lock', async (t) => {
  const moduleDir = await withModule(t)
  const heldFile = join(moduleDir, 'holder-started.txt')
  // The stale window is shorter than the work, so only the heartbeat of the holder can keep the lock
  // from looking abandoned. The holder runs in its own process with the same window.
  process.env.SLICE_MODULE_LOCK_STALE_MS = '300'
  process.env.SLICE_MODULE_LOCK_WAIT_MS = '1000'
  t.after(() => {
    delete process.env.SLICE_MODULE_LOCK_STALE_MS
    delete process.env.SLICE_MODULE_LOCK_WAIT_MS
  })
  // The holder works for much longer than the stale window and the waiter gives up long before the
  // holder is done, so a takeover would show up as a successful write.
  const holder = runFixture(SNAPSHOT_FIXTURE, ['hold', moduleDir, '2600', heldFile], {
    env: { SLICE_MODULE_LOCK_STALE_MS: '300' }
  })
  await waitForFiles(moduleDir, /^holder-started\.txt$/, 1)
  const holderPid = Number((await readFile(heldFile, 'utf8')).trim())

  await assert.rejects(
    () => updateModule(moduleDir, 1, (draft) => { draft.title = '不该写进去' }),
    /写入锁被占着/
  )
  // The lock is still the holder's, and the state was not touched.
  const lockPath = join(moduleDir, MODULE_LOCK)
  const owner = JSON.parse(await readFile(lockPath, 'utf8'))
  assert.equal(Number(owner.pid), holderPid)
  assert.equal((await readModule(moduleDir)).revision, 1)
  assert.equal((await holder).value.ok, true)

  // Once the holder is done the same write goes through, with nothing left behind.
  const updated = await updateModule(moduleDir, 1, (draft) => { draft.title = '轮到自己了' })
  assert.equal(updated.module.revision, 2)
  assert.equal((await moduleEntries(moduleDir)).includes(MODULE_LOCK), false)
})

test('a holder that is alive but paused keeps the lock, and nobody writes next to it', async (t) => {
  const moduleDir = await withModule(t)
  const heldFile = join(moduleDir, 'paused-holder.txt')
  process.env.SLICE_MODULE_LOCK_STALE_MS = '120'
  process.env.SLICE_MODULE_LOCK_WAIT_MS = '600'
  t.after(() => {
    delete process.env.SLICE_MODULE_LOCK_STALE_MS
    delete process.env.SLICE_MODULE_LOCK_WAIT_MS
  })
  // The holder keeps the lock for far longer than the lease and cannot renew it: its event loop is
  // blocked the whole time, exactly like a process the OS swapped out. The process is alive, so the
  // only safe answer for the waiter is to give up with an actionable error.
  const holder = runFixture(SNAPSHOT_FIXTURE, ['paused', moduleDir, '1200', heldFile], {
    env: { SLICE_MODULE_LOCK_STALE_MS: '120' }
  })
  await waitForFiles(moduleDir, /^paused-holder\.txt$/, 1)

  await assert.rejects(
    () => updateModule(moduleDir, 1, (draft) => { draft.title = '暂停期间抢来的写入' }),
    /写入锁被占着/
  )
  assert.equal((await readModule(moduleDir)).revision, 1)
  // The lock is still the paused holder's: nothing renewed it, and nothing removed it either.
  const lockPath = join(moduleDir, MODULE_LOCK)
  const owner = JSON.parse(await readFile(lockPath, 'utf8'))
  assert.equal(Number(owner.pid), Number((await readFile(heldFile, 'utf8')).trim()))

  // When it wakes up it finishes its own work with the state it read before it was paused.
  assert.equal((await holder).value.ok, true)
  assert.equal((await moduleEntries(moduleDir)).includes(MODULE_LOCK), false)
})

test('two recoverers and a normal writer recover one dead lock without two writers at once', async (t) => {
  const moduleDir = await withModule(t)
  const lockPath = join(moduleDir, MODULE_LOCK)
  await writeFile(lockPath, `${JSON.stringify({
    token: 'crashed-session', pid: deadPid(), host: hostname(), time: new Date().toISOString()
  }, null, 2)}\n`, 'utf8')
  // Two sessions judge the same dead lock at the same time and a third one simply wants to write.
  const gate = await twoProcessGate(moduleDir, 3)
  const labels = ['甲', '乙', '丙']
  const writers = labels.map((label) => runFixture(UPDATE_FIXTURE, [moduleDir, '1', label, gate.gateFile]))
  await gate.open()
  const outcomes = await Promise.all(writers)
  const values = outcomes.map((item) => item.value)
  assert.ok(values.every((item) => item !== null), outcomes.map((item) => `${item.stdout}${item.stderr}`).join('\n'))
  const winners = values.filter((item) => item.ok === true)
  assert.equal(winners.length, 1, `死锁恢复时不该有两边都写成功：${JSON.stringify(values)}`)
  const stored = await readModule(moduleDir)
  assert.equal(stored.revision, 2)
  assert.equal(stored.writers.length, 1)
  assert.equal(stored.title, `by-${labels[values.indexOf(winners[0])]}`)
  // No generation was left behind: not the dead one, not a reclaim gate, not a moved lock.
  const entries = await moduleEntries(moduleDir)
  assert.equal(entries.includes(MODULE_LOCK), false, entries.join('、'))
  assert.deepEqual(entries.filter((name) => name.startsWith(`${MODULE_LOCK}.`)), [])
})

test('two real processes starting the same module: only one creates it', async (t) => {
  const root = await tempDir(t)
  const moduleDir = join(root, 'demo')
  await mkdir(moduleDir, { recursive: true })
  const gate = await twoProcessGate(root)
  const labels = ['甲', '乙']
  const creators = labels.map((label) => runFixture(INIT_FIXTURE, [moduleDir, label, gate.gateFile]))
  await gate.open()
  const outcomes = await Promise.all(creators)
  const values = outcomes.map((item) => item.value)
  assert.ok(values.every((item) => item !== null), outcomes.map((item) => `${item.stdout}${item.stderr}`).join('\n'))
  const winners = values.filter((item) => item.ok === true)
  assert.equal(winners.length, 1, `两个 init 不该都成功：${JSON.stringify(values)}`)
  assert.match(String(values.find((item) => item.ok !== true).reason), /已经有 module\.json/)
  // The winner's document is the one on disk, and it was not overwritten by the loser.
  const stored = await readModule(moduleDir)
  assert.equal(stored.revision, 1)
  assert.equal(stored.title, `by-${labels[values.indexOf(winners[0])]}`)
})

test('a release never deletes a lock of another generation, and never fails the work', async (t) => {
  const moduleDir = await withModule(t)
  const lockPath = join(moduleDir, MODULE_LOCK)
  const warnings = []
  const value = await withDirectoryLock(moduleDir, async () => {
    // Another session recovered this lock while the work was running and took a new generation.
    await rm(lockPath, { force: true })
    await writeFile(lockPath, `${JSON.stringify({
      token: 'third-session', pid: process.pid, host: hostname(), time: new Date().toISOString()
    }, null, 2)}\n`, 'utf8')
    return { written: true }
  }, { onLockWarning: (warning) => warnings.push(warning) })

  // The value the critical section produced survives; a cleanup problem is only a warning.
  assert.deepEqual(value, { written: true })
  assert.equal(warnings.length, 1, warnings.join('\n'))
  assert.match(warnings[0], /不是这次会话持有的那一把/)
  // And the generation that is really there was not deleted.
  assert.equal(JSON.parse(await readFile(lockPath, 'utf8')).token, 'third-session')
})

test('an update whose state write cannot be verified says so instead of reporting a plain failure', async (t) => {
  const moduleDir = await withModule(t)
  const file = join(moduleDir, MODULE_FILE)
  await assert.rejects(
    () => updateModule(moduleDir, 1, (draft) => { draft.title = '写不进去' }, {
      // The rename cannot land over a non-empty directory, and the read-back cannot be parsed either:
      // the caller has to be told that "did it happen" is unknown, not that nothing happened.
      beforeCommit: async () => {
        await rm(file, { force: true })
        await mkdir(file)
        await writeFile(join(file, 'blocker.txt'), 'x', 'utf8')
      }
    }),
    (error) => {
      assert.equal(error.commitState, 'unknown')
      assert.equal(error.committed, false)
      return true
    }
  )
  // The lock is not left behind by the failed attempt.
  assert.equal((await moduleEntries(moduleDir)).includes(MODULE_LOCK), false)
})

test('the generated page never falls behind the state it is generated from', async (t) => {
  const moduleDir = await withModule(t)
  const lockPath = join(moduleDir, MODULE_LOCK)
  const docPath = join(moduleDir, MODULE_DOC)
  let mismatches = 0
  let watching = true
  const watcher = (async () => {
    while (watching) {
      // A reader that finds no lock may read the state at once: whatever it reads then has to agree
      // with the page, because the page of one revision is published before that revision's lock
      // goes away. A page written after the lock is released can be observed as the older one.
      if (!(await pathExists(lockPath))) {
        let state = null
        try {
          state = await readModule(moduleDir)
        } catch {
          state = null
        }
        if (state !== null) {
          const page = await readFile(docPath, 'utf8').catch(() => '')
          if (!page.includes(String(state.title))) mismatches += 1
        }
      }
      await new Promise((resolve) => { setImmediate(resolve) })
    }
  })()
  for (let round = 1; round <= 12; round += 1) {
    await updateModule(moduleDir, round, (draft) => { draft.title = `第${round}次的标题` })
  }
  watching = false
  await watcher
  assert.equal(mismatches, 0, `有空窗期读到的页面落后于状态 ${mismatches} 次`)
})

test('a renewal that is in flight when the work ends cannot bring the lock back', async (t) => {
  const moduleDir = await withModule(t)
  const lockPath = join(moduleDir, MODULE_LOCK)
  // A lease this short makes the heartbeat run several times inside the critical section; the last
  // renewal is therefore still able to be in flight when the work returns.
  process.env.SLICE_MODULE_LOCK_STALE_MS = '80'
  t.after(() => { delete process.env.SLICE_MODULE_LOCK_STALE_MS })
  const value = await withDirectoryLock(moduleDir, async () => {
    await new Promise((resolve) => { setTimeout(resolve, 400) })
    return { done: true }
  })
  assert.deepEqual(value, { done: true })
  // The lock is gone, and no renewal of the holder lands after the release and makes it look held.
  for (let round = 0; round < 20; round += 1) {
    assert.equal(await pathExists(lockPath), false, '收尾之后不该再出现这把锁')
    await new Promise((resolve) => { setTimeout(resolve, 10) })
  }
  const next = await updateModule(moduleDir, 1, (draft) => { draft.title = '轮到下一次写入' })
  assert.equal(next.module.revision, 2)
})

test('a leftover reclaim gate stops every writer until a person clears it, and then only one wins', async (t) => {
  const moduleDir = await withModule(t)
  const lockPath = join(moduleDir, MODULE_LOCK)
  const gatePath = `${lockPath}.reclaim`
  // Exactly the state an interrupted recovery leaves: the dead main lock, and the gate the session that
  // died was holding. Two sessions will try to recover it and two will simply try to write.
  await writeFile(lockPath, `${JSON.stringify({
    token: 'crashed-session', pid: deadPid(), host: hostname(), time: new Date().toISOString()
  }, null, 2)}\n`, 'utf8')
  await mkdir(gatePath)
  await writeFile(join(gatePath, 'holder-left-behind.json'), '{"token":"gone"}\n', 'utf8')

  const waitEnv = { SLICE_MODULE_LOCK_WAIT_MS: '400' }
  const round = async (labels) => {
    const gate = await twoProcessGate(moduleDir, labels.length)
    const writers = labels.map((label) => runFixture(
      UPDATE_FIXTURE, [moduleDir, '1', label, gate.gateFile], { env: waitEnv }
    ))
    await gate.open()
    return (await Promise.all(writers)).map((item) => item.value)
  }

  // Phase one: nobody may repair the gate by guessing. Every writer fails closed and names the gate, and
  // nothing about the lock or the module changes — in particular there is no pair that both wrote.
  const blocked = await round(['甲', '乙', '丙', '丁'])
  assert.ok(blocked.every((item) => item !== null), JSON.stringify(blocked))
  assert.equal(blocked.filter((item) => item.ok === true).length, 0, JSON.stringify(blocked))
  for (const item of blocked) {
    assert.match(String(item.reason), /回收死锁/, String(item.reason))
    assert.ok(String(item.reason).includes(gatePath), String(item.reason))
  }
  assert.equal((await readModule(moduleDir)).revision, 1)
  assert.ok(await pathExists(gatePath), '归属不明的回收门必须原样留着')
  assert.ok(await pathExists(lockPath), '死锁本身也要留着，等人工确认之后再处理')

  // Phase two: a person confirms every writer is quiet and clears the gate. The dead main lock is then
  // recovered automatically again, and the four writers still produce exactly one write.
  await rm(gatePath, { recursive: true, force: true })
  const outcomes = await round(['甲', '乙', '丙', '丁'])
  assert.ok(outcomes.every((item) => item !== null), JSON.stringify(outcomes))
  assert.equal(outcomes.filter((item) => item.ok === true).length, 1, JSON.stringify(outcomes))
  const stored = await readModule(moduleDir)
  assert.equal(stored.revision, 2)
  assert.equal(stored.writers.length, 1)
  const entries = await moduleEntries(moduleDir)
  assert.equal(entries.includes(MODULE_LOCK), false, entries.join('、'))
  assert.equal(entries.includes(`${MODULE_LOCK}.reclaim`), false, entries.join('、'))
})

test('the last gate decides what is published, after the preparation step and before the write', async (t) => {
  const moduleDir = await withModule(t)
  const seen = []
  let prepared = false
  const updated = await updateModule(moduleDir, 1, () => null, {
    beforeCommit: async () => { prepared = true },
    select: () => {
      // The gate is asked once the preparation finished: that is the only order in which switching to
      // an already-prepared outcome can be safe.
      seen.push(prepared)
      return null
    }
  })
  assert.deepEqual(seen, [true])
  assert.equal(updated.module.revision, 2)
})

test('a retry re-asks the last gate and publishes the document it switches to', async (t) => {
  const moduleDir = await withModule(t)
  const plain = structuredClone(await readModule(moduleDir))
  const first = { ...structuredClone(plain), revision: 2, title: '第一次选中的草稿' }
  const second = { ...structuredClone(plain), revision: 2, title: '重试时改选的草稿' }
  let calls = 0
  let renames = 0
  const updated = await updateModule(moduleDir, 1, () => null, {
    candidates: () => [first, second],
    // The first replacement only pretends to fail: the target is left exactly as it was, which is the
    // only case in which trying again is allowed.
    renameImpl: (from, to) => {
      renames += 1
      if (renames === 1) {
        const error = new Error('the file is busy for a moment')
        error.code = 'EPERM'
        throw error
      }
      renameSync(from, to)
    },
    select: () => {
      calls += 1
      return calls === 1 ? 0 : 1
    }
  }).catch((error) => error)
  assert.ok(!(updated instanceof Error), String(updated?.message))
  assert.equal(calls, 2, '重试前应当再问一次最后关口')
  assert.equal(updated.module.title, '重试时改选的草稿')
  assert.equal((await readModule(moduleDir)).title, '重试时改选的草稿')
})

test('a replacement that happened but reported an error is reported as the published one, not retried', async (t) => {
  const moduleDir = await withModule(t)
  const plain = structuredClone(await readModule(moduleDir))
  const passing = { ...structuredClone(plain), revision: 2, title: '已经发布的那一份' }
  const stopped = { ...structuredClone(plain), revision: 2, title: '后来想换成的那一份' }
  let calls = 0
  let renames = 0
  const updated = await updateModule(moduleDir, 1, () => null, {
    candidates: () => [passing, stopped],
    // The real worst case: the replacement really happened and the call still reports an error, exactly
    // like a fault injected between the rename and its return.
    renameImpl: (from, to) => {
      renames += 1
      renameSync(from, to)
      const error = new Error('reported after the fact')
      error.code = 'EPERM'
      throw error
    },
    select: () => { calls += 1; return calls === 1 ? 0 : 1 }
  }).catch((error) => error)
  assert.ok(!(updated instanceof Error), String(updated?.message))
  // The read-back under the lock shows the first document really landed, so it is reported as published
  // and the second candidate is never tried: no reselect, no second replacement.
  assert.equal(updated.module.title, '已经发布的那一份')
  assert.equal(calls, 1, '已经发布之后不得再问一次并改写裁决')
  assert.equal(renames, 1)
  assert.equal((await readModule(moduleDir)).title, '已经发布的那一份')
  assert.match(String(updated.docWarning), /以磁盘上的状态为准/)
})

test('a lock that stays behind shows up in the warning channel every action already displays', async (t) => {
  const moduleDir = await withModule(t)
  const lockPath = join(moduleDir, MODULE_LOCK)
  // The cleanup cannot finish, so the sentence has to reach a person through the same field every action
  // already passes to its text, and it must appear once - not twice because two code paths noticed it.
  const updated = await updateModule(moduleDir, 1, (draft) => { draft.title = '写进去了' }, {
    // The lock this session published is replaced by something else after the last ownership check and
    // right before the write, which is exactly the case its cleanup cannot handle: it must say so and
    // leave the newcomer alone. This runs synchronously, which is what lets it land in that window.
    select: () => {
      rmSync(lockPath, { force: true })
      mkdirSync(lockPath)
      return null
    }
  }).catch((error) => error)
  assert.ok(!(updated instanceof Error), String(updated?.message))
  assert.equal(updated.module.title, '写进去了')
  // Either the cleanup worked (no warning at all) or it did not, and then it is reported through the
  // public channel exactly once.
  if (updated.docWarning !== null) {
    assert.equal(typeof updated.docWarning, 'string')
    const count = String(updated.docWarning).split('收尾时').length - 1
    assert.equal(count, 1, String(updated.docWarning))
    assert.match(String(updated.docWarning), /这一步已经完成/)
    assert.equal(updated.lockWarning, updated.docWarning)
  }
  assert.equal(await pathExists(lockPath), updated.docWarning !== null)
  await rm(lockPath, { recursive: true, force: true }).catch(() => {})
})

test('a work failure keeps its own error and gets the cleanup fact attached', async (t) => {
  const moduleDir = await withModule(t)
  const lockPath = join(moduleDir, MODULE_LOCK)
  const error = await withDirectoryLock(moduleDir, async () => {
    // The lock is replaced while the work runs, then the work fails: the thrown error must stay the
    // reason, with the cleanup sentence attached as its own field.
    await rm(lockPath, { force: true })
    await writeFile(lockPath, `${JSON.stringify({ token: 'other', pid: process.pid, host: hostname(), time: new Date().toISOString() })}\n`, 'utf8')
    throw new Error('工作本身失败了')
  }).then(() => null, (thrown) => thrown)
  assert.ok(error !== null)
  assert.equal(error.message, '工作本身失败了')
  assert.equal(typeof error.lockWarning, 'string')
  assert.match(error.lockWarning, /这一步没有成功/)
})

test('a module that reads as some other object is unknown, and the candidates are left alone', async (t) => {
  const moduleDir = await withModule(t)
  const plain = structuredClone(await readModule(moduleDir))
  const first = { ...structuredClone(plain), revision: 2, title: '候选一' }
  const second = { ...structuredClone(plain), revision: 2, title: '候选二' }
  const error = await updateModule(moduleDir, 1, () => null, {
    candidates: () => [first, second],
    // The replacement fails, and by the time the state is read back it is neither the state this call
    // started from nor any candidate - somebody else's document, or a half-written one.
    renameImpl: () => {
      const failure = new Error('the file is busy')
      failure.code = 'EPERM'
      throw failure
    },
    select: () => 0,
    // Only used by this test: the third-party write happens where the real failure would have happened.
    beforeCommit: async () => {
      const stored = JSON.parse(await readFile(join(moduleDir, 'module.json'), 'utf8'))
      await writeFile(join(moduleDir, 'module.json'), `${JSON.stringify({ ...stored, revision: 99, title: '别人写的' }, null, 2)}\n`, 'utf8')
    }
  }).then(() => null, (thrown) => thrown)
  assert.ok(error !== null)
  // Unknown, not rejected: nothing can be said about which document the module really holds.
  assert.equal(error.commitState, 'unknown')
  assert.equal((await readModule(moduleDir)).title, '别人写的')
})
