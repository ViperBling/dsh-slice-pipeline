/**
 * One place that decides where the evidence of a check lives and whether the record found there is
 * the record the module points at.
 *
 * A check writes its record under a name only that run knows (`check-<n>.<runId>.json`) and points
 * `checks[n — 1].checkFile` at it, so the module never names a shared file another run may rewrite.
 * Records written before any run mark existed kept the shared `check-<n>.json`; those are still read,
 * but only for an entry that carries neither a run mark nor a record path. Every reader goes through
 * this module, so one wrong entry — a number that does not belong to its place in `checks`, a path
 * outside the Slice, a record of another run — is refused at every entry instead of only where
 * somebody remembered to look.
 */

import { createHash } from 'node:crypto'
import { lstat, readFile, readlink, realpath, stat } from 'node:fs/promises'
import { basename, dirname, join, relative, resolve } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { parsePatchStats } from '../review-package.js'
import { isInside, resolveAbsolute, writeJsonAtomic } from './fs-utils.js'

const PREFIX = 'slice_module：'

/** The name a record written by a run has: `check-<n>.<runId>.json`. */
const RUN_RECORD = /^check-(\d+)\.([A-Za-z0-9][A-Za-z0-9._-]*)\.json$/
/** The shared name every run used before records were addressed by run: `check-<n>.json`. */
const SHARED_RECORD = /^check-(\d+)\.json$/

/** Throw a user-facing error. */
function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

function reasonOf(error) {
  return String(error && error.message || error)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/**
 * The run mark of a module entry or of a check record, with the three states it really has. "Not there"
 * and "there but damaged" must not collapse into one value: a record whose mark is a number or blank is
 * not an old record that never had one, it is a reference nobody can trust.
 * @param value - a `checks` entry or a parsed record
 * @returns `{ state, value }` with state `'absent'`, `'valid'` or `'invalid'`
 */
function markOf(value) {
  const raw = value?.runId
  if (raw === undefined || raw === null) return { state: 'absent', value: '' }
  if (typeof raw !== 'string') return { state: 'invalid', value: '' }
  const text = raw.trim()
  if (text === '') return { state: 'invalid', value: '' }
  if (!/^[A-Za-z0-9][A-Za-z0-9._-]*$/.test(text)) return { state: 'invalid', value: text }
  return { state: 'valid', value: text }
}

/** Describe a mark for an error message. */
function markText(mark) {
  if (mark.state === 'absent') return '没有记运行标记'
  if (mark.state === 'invalid') return `运行标记是坏的值（${JSON.stringify(mark.value === '' ? '空或非字符串' : mark.value)}）`
  return `运行标记是 ${mark.value}`
}

/** The number of one `checks` entry, or null when it is not a usable check number. */
function checkNumberIn(check) {
  const n = check?.n
  return Number.isInteger(n) && n >= 1 ? n : null
}

/**
 * The status a Slice is in, as far as the recovery advice is concerned. Only `accepted` and
 * `submitted` are special: they cannot go back through `check`, so pointing at that action there
 * would be advice nobody can follow.
 * @param status - the Slice status, if the caller knows it
 * @returns true when a new check is not possible in that status
 */
function isClosedStatus(status) {
  return status === 'accepted' || status === 'submitted'
}

/**
 * The one sentence a message may use when it wants to offer `check` again. A Slice that is accepted or
 * submitted cannot run `check` at all, so naming that action there is advice nobody can follow: those
 * states get "decide with the user" instead, and nothing else in this module may decide that on its own.
 * @param status - the Slice status, if the caller knows it
 * @returns a Chinese clause to append to a message
 */
function recheckOffer(status) {
  if (isClosedStatus(status)) {
    return '；这个状态不能重新 check，核对不了就把这件事报给用户，由用户决定怎么处理'
  }
  return '（也可以在确认记录就是这次的之后重新 check 一次）'
}

/**
 * What a person can do about a piece of evidence that cannot be used, said in terms of the thing that is
 * actually missing.
 *
 * Three things can be missing and they are not interchangeable: the **pointer** in the module (the path in
 * `checks`), the **record** file it points at, and the **patch** bytes the record describes. Telling
 * somebody to copy a JSON record onto a patch path, or to re-run a check on a Slice that cannot be checked
 * any more, is worse than saying nothing. So the object is named, and the closed states say plainly that
 * this plugin has no action that can bring the Slice back to a checkable state.
 *
 * `'field'` is the fourth case: the record is there and readable, but a field inside it is missing, and the
 * only thing to do is compare it with a trusted copy. It deliberately does not name a destination path for
 * anything to be copied to, because there is no artifact to put back.
 * @param options - `{ sliceId, status, n, runId, path, object, field }`; `object` is `'record'` (default),
 *   `'pointer'`, `'patch'`, `'field'` or `'link'`
 * @returns a Chinese sentence with the concrete next step
 */
function recoveryAdvice({ sliceId, status, n, runId, path, object = 'record', field }) {
  const lines = []
  const where = path === undefined || path === null || String(path) === '' ? '（模块里没有记路径）' : String(path)
  const closed = isClosedStatus(status)
  const stateName = status === 'accepted' ? '已验收' : '已提交'
  // One place decides whether re-checking is even possible, so no branch can recommend it and deny it in the
  // same breath.
  const canRecheck = () => {
    lines.push(closed
      ? `${String(sliceId)} 现在是「${stateName}」，这个状态不能重新 check，也没有批准过能回到检查状态的动作；`
        + '把这里的情况报给用户，由用户决定怎么处理'
      : '确认找不回来，就重新 check 一次生成新记录')
  }
  if (object === 'pointer') {
    lines.push(`模块里这一条指向的记录路径不可用（${where}）`)
    lines.push('把 checks 里这一条改回可信的本地记录路径：它必须是这个 Slice 目录下的 check 文件，'
      + '而且要和这条记录里的编号、运行标记对得上')
    if (closed) {
      lines.push(`改回之前先确认 ${String(sliceId)} 还是「${stateName}」时的那一份记录，这个状态不能重新 check`)
    }
    canRecheck()
    return lines.join('；')
  }
  if (object === 'link') {
    lines.push(`这个 Slice 的检查记录是通过一个链接读到的，而链接指向 ${where}`)
    lines.push('插件不顺着链接去读写 Slice 外面的东西：把那个链接换成这个 Slice 目录里的普通文件，'
      + '或者把 checks 里这一条的路径改成可信的本地记录，再继续')
    canRecheck()
    return lines.join('；')
  }
  if (object === 'field') {
    const named = field === undefined ? '' : `「${String(field)}」`
    // A field that lives in the module document is fixed there, not in the record file: saying "inside the
    // record" for it would point the person at the wrong file.
    const inModule = typeof field === 'string' && field.startsWith('moduleAnchor.')
    lines.push(inModule
      ? `模块里第 ${String(n)} 次检查的这条记录，字段${named}写坏了；确认记录本身在 ${where}`
      : `第 ${String(n)} 次检查的记录在 ${where}，但里面${field === undefined ? '有一项写坏了' : `缺少或写坏了 ${named}`}`)
    lines.push(inModule
      ? '这一步不动任何文件：到可信的备份里找出这个模块文档（或者当初导出 patch 的那份清单），'
        + '按它的值把这一条补对；插件不会猜应该填什么'
      : '这一步不动任何文件：到可信的备份里找出这一条记录（或者当初导出 patch 的那份清单），'
        + '按它的值把这条记录补对；插件不会猜应该填什么，也不会把记录复制到别的地方')
    if (closed) {
      lines.push(`${String(sliceId)} 现在是「${stateName}」，这个状态不能重新 check`)
    }
    canRecheck()
    return lines.join('；')
  }
  if (object === 'patch') {
    lines.push(`第 ${String(n)} 次检查的 patch 不可用（${where}）`)
    lines.push(`把那次检查留下的 patch 文件放回 ${where}；这个文件是检查时从工作区导出的，重新生成的 patch 内容不会和它一样`)
    canRecheck()
    return lines.join('；')
  }
  lines.push(closed
    ? `${String(sliceId)} 现在是「${stateName}」，这个状态不能重新 check，所以先把第 ${String(n)} 次检查的原始记录放回 ${where}`
    : `先找回第 ${String(n)} 次检查的原始记录放回 ${where}`)
  if (runId !== undefined && runId !== null && runId !== '') {
    lines.push(`这次运行的记录名是 check-${String(n)}.${runId}.json，备份或别的目录里如果有同名文件，复制回 ${where} 就能接着用`)
  }
  if (closed) {
    lines.push('原始记录确实找不回来时，现在没有能把这个 Slice 带回检查状态的动作，需要用户决定怎么处理；先把这件事报给用户，不要反复重试 submitted')
  } else {
    lines.push('确认找不回来，就重新 check 一次生成新记录')
  }
  return lines.join('；')
}

/**
 * Check that one `checks` entry is a usable reference at all, without reading any file. Everything
 * that reads or writes evidence calls this first, so a hand-edited module cannot point an action at
 * a file of another Slice, another check number, or a record name no run ever used.
 * @param options - `{ sliceId, sliceDir, check, index, status }`
 * @returns `{ n, runId, path }` — the check number, its run mark (empty for an old entry) and the
 *   absolute path of the record
 * @throws when the entry cannot be trusted
 */
export function resolveCheckEntry({ sliceId, sliceDir, check, index, status } = {}) {
  if (!isPlainObject(check)) {
    fail(`${String(sliceId)} 的 checks 里有一项不是对象，没办法知道它指的是哪次检查的什么记录；`
      + '先人工看一眼这个模块的 checks')
  }
  const n = checkNumberIn(check)
  if (n === null) {
    fail(`${String(sliceId)} 有一条检查记录的编号是 ${JSON.stringify(check?.n)}，不是从 1 开始的整数；`
      + '编号坏了就分不清是哪一次检查，先人工把这个编号改对再继续')
  }
  if (Number.isInteger(index) && index >= 0 && n !== index + 1) {
    fail(`${String(sliceId)} 的第 ${index + 1} 条检查记录写的编号是 ${n}，和它在这个列表里的位置对不上；`
      + '编号和位置不一致时记录可能被挪过，先人工核对这个模块的 checks 再继续')
  }
  const mark = markOf(check)
  if (mark.state === 'invalid') {
    fail(`${String(sliceId)} 第 ${n} 次检查的${markText(mark)}；`
      + '坏的运行标记不能当成「没有标记」来读，先人工把它改对' + recheckOffer(status))
  }
  const runId = mark.value
  const rawPath = check?.checkFile
  if (rawPath !== undefined && rawPath !== null && (typeof rawPath !== 'string' || rawPath.trim() === '')) {
    fail(`${String(sliceId)} 第 ${n} 次检查的记录路径不是一段有效路径（${JSON.stringify(rawPath)}）；`
      + recoveryAdvice({ sliceId, status, n, runId, path: String(sliceDir), object: 'pointer' }))
  }
  const stored = typeof rawPath === 'string' ? rawPath.trim() : ''
  if (stored === '') {
    if (mark.state === 'valid') {
      const expected = join(String(sliceDir), `check-${n}.${runId}.json`)
      fail(`${String(sliceId)} 第 ${n} 次检查记了运行标记 ${runId}，却没有记下记录文件的位置；`
        + `这次运行的记录名应当是 ${expected}，把它补进 checks 的 checkFile；`
        + recoveryAdvice({ sliceId, status, n, runId, path: expected, object: 'pointer' }))
    }
    // Only an entry with neither a run mark nor a path may fall back to the shared name of its check
    // number: that is the shape written before records were addressed by run, and nothing else.
    return {
      n, runId: '', path: join(String(sliceDir), `check-${n}.json`), legacy: true, oldShape: true, migration: null
    }
  }
  if (!isAbsolutePath(stored)) {
    fail(`${String(sliceId)} 第 ${n} 次检查的记录路径不是绝对路径：${stored}；`
      + '记录只认这个 Slice 目录里的绝对路径；'
      + recoveryAdvice({ sliceId, status, n, runId, path: join(String(sliceDir), basename(stored)), object: 'pointer' }))
  }
  const path = resolveAbsolute(stored)
  if (!isInside(path, sliceDir)) {
    // A path that leaves the Slice - by hand-editing or by a link that points somewhere else - is a broken
    // pointer, not a missing file: nothing may be read or written through it, and the person is told to
    // replace the pointer with a trusted local file rather than to copy evidence onto that outside target.
    fail(`${String(sliceId)} 第 ${n} 次检查的记录路径指到了这个 Slice 目录之外：${path}；`
      + `记录只能是 ${String(sliceDir)} 里的普通文件，插件不会顺着指向外部的链接读写证据；`
      + recoveryAdvice({
        sliceId, status, n, runId, path: join(String(sliceDir), basename(path)), object: 'pointer'
      }))
  }
  const name = basename(path)
  const shared = SHARED_RECORD.exec(name)
  const owned = RUN_RECORD.exec(name)
  if (shared !== null) {
    if (Number(shared[1]) !== n) {
      fail(`${String(sliceId)} 第 ${n} 次检查的记录名是 ${name}，名字里的编号和条目对不上；先人工把这两处改一致`)
    }
    // The shape written before records were addressed by run: shared name, no run mark. It is history, and
    // the readers have to be able to say so even when they have not verified any artifact yet.
    if (mark.state === 'absent') return { n, runId: '', path, legacy: true, oldShape: true, migration: null }
    // A run-marked entry that explicitly names the shared file is the shape an earlier version wrote.
    // It is honoured only as a limited compatibility case, and only when the number and the run mark
    // can be checked against the file itself; the caller verifies the mark and the digest before it
    // trusts anything. A new entry is never allowed to fall back here implicitly.
    const privatePath = join(String(sliceDir), `check-${n}.${runId}.json`)
    return {
      n,
      runId,
      path,
      legacy: true,
      migration: `这条记录还是旧写法：运行标记是 ${runId}，记录却放在共用的 ${path}。`
        + `它的编号和运行标记已经和文件核对过，但要不要搬成私有名由你决定：`
        + `把 ${path} 原样复制成 ${privatePath}，再把 checks 里这一条的 checkFile 改成新路径（不会自动覆盖任何文件）；`
        + '不确认这是不是那一次，就重新 check 一份新的'
    }
  }
  if (owned === null) {
    fail(`${String(sliceId)} 第 ${n} 次检查的记录名 ${name} 不是插件写出来的形状（check-${n}.json 或 check-${n}.<运行标记>.json）；`
      + '插件只会读这种名字的记录，先人工核对这个路径')
  }
  if (Number(owned[1]) !== n) {
    fail(`${String(sliceId)} 第 ${n} 次检查的记录名是 ${name}，名字里的编号和条目对不上；先人工把这两处改一致`)
  }
  // A private name belongs to one run, so both sides have to name it - a private file with no marks on
  // either side is not an old record, it is an untraceable one.
  if (mark.state !== 'valid') {
    fail(`${String(sliceId)} 第 ${n} 次检查用的是私有记录名 ${name}，模块里却${markText(mark)}；`
      + '私有名的记录只能属于某一次具体的运行，这种组合说不清是谁的记录，先人工核对这一条' + recheckOffer(status))
  }
  if (owned[2] !== runId) {
    fail(`${String(sliceId)} 第 ${n} 次检查记的运行标记是 ${runId}，记录名里却是 ${owned[2]}；`
      + '这两处对不上，不是同一次运行，先人工核对再继续')
  }
  return { n, runId, path, legacy: false, migration: null }
}

/**
 * Path of the record one `checks` entry points at.
 * @param sliceDir - absolute directory of the Slice
 * @param check - one entry of `slice.checks`
 * @param index - position of the entry in `slice.checks`, 0-based (optional)
 * @returns absolute path of the record
 */
export function checkRecordPathOf(sliceDir, check, index) {
  return resolveCheckEntry({ sliceDir, check, index }).path
}

/**
 * Refuse a record that came from another run or describes another check. Only a pair without any run
 * mark on either side is accepted as an old record; one side missing the mark is already a mismatch,
 * because it cannot be shown that the two belong together.
 * @param check - the `checks` entry of the module
 * @param record - the parsed record file
 * @param options - `{ sliceId, path, n }` for the error text
 * @throws when the run marks or the check numbers disagree
 */
export function assertCheckRecordOwnership(check, record, { sliceId, path, n, status } = {}) {
  const moduleMark = markOf(check)
  const fileMark = markOf(record)
  const expectedNumber = Number.isInteger(n) ? n : checkNumberIn(check)
  if (!isPlainObject(record)) {
    fail(`${String(sliceId)} 第 ${String(expectedNumber)} 次检查的记录内容不是对象：${String(path)}`)
  }
  const number = record?.n
  if (!Number.isInteger(number) || number < 1) {
    fail(`${String(sliceId)} 第 ${String(expectedNumber)} 次检查的记录里写的编号是 ${JSON.stringify(number)}，不是有效编号：${String(path)}。`
      + recoveryAdvice({ sliceId, status, n: expectedNumber, runId: moduleMark.value, path })
      + '；先人工核对这份记录，不要把它当作这次检查的证据')
  }
  if (expectedNumber !== null && number !== expectedNumber) {
    fail(`${String(sliceId)} 第 ${String(expectedNumber)} 次检查的记录里写的是第 ${number} 次：${String(path)}。`
      + recoveryAdvice({ sliceId, status, n: expectedNumber, runId: moduleMark.value, path }))
  }
  if (fileMark.state === 'invalid') {
    fail(`${String(sliceId)} 第 ${String(expectedNumber)} 次检查的记录文件里${markText(fileMark)}：${String(path)}。`
      + recoveryAdvice({ sliceId, status, n: expectedNumber, runId: moduleMark.value, path }))
  }
  if (moduleMark.state === 'absent' && fileMark.state === 'absent') return
  if (moduleMark.state === 'valid' && fileMark.state === 'valid' && moduleMark.value === fileMark.value) return
  const where = typeof path === 'string' && path !== '' ? path : ''
  fail(`${sliceId} 第 ${String(expectedNumber)} 次检查的记录文件和模块记的不是同一次运行`
    + `（模块里${markText(moduleMark)}，文件里${markText(fileMark)}，${where}）。`
    + recoveryAdvice({ sliceId, status, n: expectedNumber, runId: moduleMark.value, path }))
}

/**
 * Walk the directory chain of a record path and report the first link that makes it unusable.
 *
 * A link in a parent directory takes the whole read somewhere else just as surely as a link in the last
 * segment does, so a missing record is only "missing" when the directories above it are ordinary local
 * ones. A parent that is a link whose target is gone, or whose target is outside the Slice, is a link
 * problem: no advice may then name that path as a place to put the record back.
 * @param options - `{ path, sliceDir, sliceReal }`
 * @returns `{ ok, reason, target }`; `ok:false` means a link above the record makes the path unusable
 */
async function parentChainOf({ path, sliceDir, sliceReal }) {
  const root = resolve(String(sliceDir))
  const full = resolve(String(path))
  const inner = relative(root, full)
  // `..` only means "one level up" when it is a whole segment: a directory really may be called
  // `..restore` or `..tmp`, and those have to be walked like any other directory instead of being
  // skipped as if the path already left the Slice.
  if (inner === '' || inner === '..' || inner.startsWith('../')
    || inner.startsWith('..' + String.fromCharCode(92))) {
    return { ok: true, reason: null, target: '' }
  }
  const parts = inner.split(/[\\/]/).filter((item) => item !== '')
  let current = root
  for (const part of parts.slice(0, -1)) {
    current = join(current, part)
    let info = null
    try {
      info = await lstat(current)
    } catch {
      // A directory that simply is not there is not a link problem: the record is missing and the usual
      // advice applies. Only links can redirect the read.
      return { ok: true, reason: null, target: '' }
    }
    if (!info.isSymbolicLink()) continue
    const target = await readlink(current).catch(() => '')
    const realParent = await realpath(current).catch(() => null)
    if (realParent === null) {
      return { ok: false, reason: `父目录 ${current} 是一个链接，链接的目标现在不在了`, target }
    }
    if (!isInside(realParent, sliceReal)) {
      return { ok: false, reason: `父目录 ${current} 是一个链接，链接指向这个 Slice 目录之外（${realParent}）`, target: realParent }
    }
  }
  return { ok: true, reason: null, target: '' }
}

/**
 * Read the record one `checks` entry points at and make sure it is that entry's own record.
 *
 * The real path is always established, whatever the last segment looks like: a link in the last segment
 * and a link in any parent directory both take the read somewhere else, so the record is only accepted
 * when its real path is inside the Slice and really is a regular file. What a person can do about a
 * record that is missing, unreadable or broken depends on the state the Slice is in, so the advice says
 * that and does not point at an action that state cannot run.
 * @param options - `{ sliceDir, check, index, sliceId, status }`
 * @returns `{ record, path, n, runId }`
 */
export async function readCheckRecord({ sliceDir, check, index, sliceId, status } = {}) {
  const entry = resolveCheckEntry({ sliceId, sliceDir, check, index, status })
  const { n, runId, path } = entry
  const sliceReal = await realpath(String(sliceDir)).catch(() => resolve(String(sliceDir)))
  let info = null
  try {
    // `lstat` and not `stat`: a link is answered about as a link. Following it first would report a link
    // whose target is gone as a missing record, and the reply would then send somebody to put the original
    // file back "at that path" - which, through a link, writes somewhere else entirely.
    info = await lstat(path)
  } catch (error) {
    if (error?.code === 'ENOENT') {
      // Before this is "the record is gone", the directories above it have to be a local chain: a parent
      // that is a link out of the Slice (or a link whose target is gone) makes the path unusable, and the
      // reply must talk about that link instead of asking for the record to be put back there.
      const chain = await parentChainOf({ path, sliceDir, sliceReal })
      if (!chain.ok) {
        fail(`${String(sliceId)} 第 ${n} 次检查的记录位置 ${path} 用不了：${chain.reason}。`
          + recoveryAdvice({ sliceId, status, n, runId, path: chain.target, object: 'link' }))
      }
      fail(`${String(sliceId)} 第 ${n} 次检查的记录文件不见了：${path}。`
        + recoveryAdvice({ sliceId, status, n, runId, path }))
    }
    fail(`${String(sliceId)} 第 ${n} 次检查的记录文件读不出来：${path}（${reasonOf(error)}）。`
      + `先确认这个文件的权限，别让别的程序占着它；${recoveryAdvice({ sliceId, status, n, runId, path })}`)
  }
  // Whatever the last segment is, the read has to land on a regular file inside this Slice.
  const real = await realpath(path).catch(() => null)
  if (real === null) {
    const target = await readlink(path).catch(() => '')
    fail(`${String(sliceId)} 第 ${n} 次检查的记录位置 ${path} 解析不到真实路径`
      + `${info.isSymbolicLink() ? `（它是指向 ${target === '' ? '未知位置' : target} 的链接，目标现在不在了）` : ''}。`
      + recoveryAdvice({ sliceId, status, n, runId, path: target, object: 'link' }))
  }
  if (!isInside(real, sliceReal)) {
    // A link that stays inside the Slice is read through - the record itself is still the Slice's own file.
    // One that leaves the Slice is refused, and the reply talks about the link, never about copying
    // evidence to the outside target it points at.
    const via = info.isSymbolicLink() ? `经由链接 ${path} ` : ''
    fail(`${String(sliceId)} 第 ${n} 次检查的记录${via}指到了这个 Slice 目录之外：${real}；`
      + '插件只读这个 Slice 目录里的证据，也不会顺着这种链接去读写；'
      + recoveryAdvice({ sliceId, status, n, runId, path: real, object: 'link' }))
  }
  const realInfo = await stat(real).catch(() => null)
  if (realInfo === null || !realInfo.isFile()) {
    fail(`${String(sliceId)} 第 ${n} 次检查的记录位置 ${path} 不是普通文件；`
      + `先把这个位置恢复成记录文件；${recoveryAdvice({ sliceId, status, n, runId, path })}`)
  }
  let text
  try {
    text = await readFile(real, 'utf8')
  } catch (error) {
    fail(`${String(sliceId)} 第 ${n} 次检查的记录读不出来：${path}（${reasonOf(error)}）。`
      + recoveryAdvice({ sliceId, status, n, runId, path }))
  }
  let record
  try {
    record = JSON.parse(text)
  } catch {
    fail(`${String(sliceId)} 第 ${n} 次检查的记录不是合法 JSON：${path}；`
      + `先确认这个文件没被写坏。${recoveryAdvice({ sliceId, status, n, runId, path })}`)
  }
  assertCheckRecordOwnership(check, record, { sliceId, path, n, status })
  return { record, path, n, runId, migration: entry.migration ?? null, oldShape: entry.oldShape === true }
}

/**
 * The evidence of one check, as every reader has to show it. There is exactly one source for it: the
 * module. The check record is written once, when the check publishes, and never edited afterwards, so
 * two sessions adding evidence can only ever append to the module under its lock and can never
 * overwrite each other's view of the record.
 * @param slice - the Slice record of the module
 * @param n - the check number
 * @returns the verifications registered for that check, in the order they were registered
 */
export function evidenceOfCheck(slice, n) {
  const verifications = Array.isArray(slice?.verifications) ? slice.verifications : []
  return verifications.filter((record) => record?.check === n)
}

/**
 * The check record of one check as the readers of reports and review packages need it: the verdict,
 * the failures and the evidence all come from the module, and only the machine findings reuse the
 * record written by the check itself.
 * @param slice - the Slice record of the module
 * @param check - the `checks` entry of that check
 * @param record - the record read from the file
 * @returns the record with the module's verdict and evidence on top
 */
export function checkViewOf(slice, check, record) {
  const n = Number.isInteger(check?.n) ? check.n : record?.n
  const extraFailures = Array.isArray(check?.evidenceFailures) ? check.evidenceFailures : []
  return {
    ...record,
    // The anchor of this check as the module published it, **unchanged**. Everything that reads the
    // evidence of this check compares it against these values, so a record (and a patch) restored from
    // somewhere else cannot pass by being consistent with itself. The raw value is kept on purpose: a
    // number or an object where text belongs is damage, and turning it into an empty string here would
    // make it look like a field that was never written. The readers that only need usable text normalise
    // it themselves, after the damage check had its say.
    moduleAnchor: {
      n,
      runId: check?.runId,
      commit: check?.commit,
      patchSha256: check?.patchSha256
    },
    passed: check?.passed === true,
    failures: [...(Array.isArray(record?.failures) ? record.failures : []), ...extraFailures],
    verifications: evidenceOfCheck(slice, n)
  }
}

/**
 * The sentence a caller should show when the record it read is the older shared-name shape. Reading it is
 * allowed, but the person has to be told that it is history and how to move it forward; generating the
 * note and then dropping it would leave a migration nobody ever sees.
 * @param read - value returned by `readCheckRecord`
 * @returns a Chinese sentence, or null when the record is not the older shape
 */
export function migrationNoticeOf(read) {
  if (typeof read?.migration !== 'string' || read.migration === '') return null
  return `这条检查记录是旧写法，但内容已经核验过：${read.migration}`
}

/**
 * Which anchor field of a check is present but unreadable. A value of the wrong type is not "missing": it
 * means somebody wrote something there, and everything that decides "this is old data with no patch" has to
 * know the difference.
 * @param options - `{ anchor, view }`
 * @returns `{ field, text }` for the damaged field, or null when every field is usable
 */
function damagedAnchorOf({ anchor, view }) {
  const fields = [
    ['moduleAnchor.patchSha256', anchor?.patchSha256],
    ['patchSha256', view?.patchSha256],
    ['moduleAnchor.commit', anchor?.commit],
    ['snapshot', view?.snapshot],
    ['moduleAnchor.runId', anchor?.runId],
    ['runId', view?.runId],
    ['patchPath', view?.patchPath]
  ]
  for (const [name, value] of fields) {
    if (value === undefined || value === null) continue
    if (typeof value !== 'string') {
      return { field: name, text: `${name} 不是文本（${JSON.stringify(value)}）` }
    }
    // A written field is not the same as a field that was never written. A blank path was put there on
    // purpose by whatever wrote it, and treating it as "nothing registered" is what let a broken record
    // pass as the oldest shape; it is damage, and the reader stops on it.
    if (name === 'patchPath' && value.trim() === '') {
      return { field: name, text: `${name} 是空白的文本（${JSON.stringify(value)}）` }
    }
    if (value.trim() === '' && name.endsWith('runId')) {
      // A blank run mark is already refused further up, by the entry and record identity checks; here it
      // carries no anchor value, so it is read as absent.
      continue
    }
  }
  return null
}

/**
 * Read the patch of one check, anchored on what the module published.
 *
 * What decides how strictly this reads is **what the record registers**, not whether it happens to carry a
 * run mark. There are three real shapes and one old one:
 *
 * - a run-marked record with a run-private name (the current shape);
 * - a run-marked record still under the shared name of its check number (the R2 shape, migratable);
 * - an early record under the shared name with **no** run mark at all, but with the commit, the snapshot and
 *   both digests that were published at the time. It is history, not damage, and it is read the same
 *   anchored way: the module's digest decides whether the bytes are the ones this check looked at;
 * - a record that registers nothing at all - no commit, no digest, no patch path. Only that one may mean
 *   "there is no patch to show".
 *
 * A record that registers a patch path is always held to it: if the file is gone or unreadable the reader
 * stops with a recovery step, even when no digest was ever written down. Half-registered records (a digest
 * on one side, a commit on one side) are refused rather than downgraded to the old shape.
 * @param options - `{ sliceId, status, view, checkFilePath }`; `view` is a `checkViewOf` result
 * @returns `{ path, latin1, decoded, patchStats, anchored, kind, migration }`
 * @throws when the anchors disagree, when a registered anchor is missing on one side, or when the bytes do
 *   not match the published digest
 */
export async function readVerifiedPatch({ sliceId, status, view, checkFilePath } = {}) {
  const anchor = isPlainObject(view?.moduleAnchor) ? view.moduleAnchor : null
  const n = Number.isInteger(anchor?.n) ? anchor.n : view?.n
  const moduleDigest = typeof anchor?.patchSha256 === 'string' ? anchor.patchSha256.trim() : ''
  const recordDigest = typeof view?.patchSha256 === 'string' ? view.patchSha256.trim() : ''
  const patchPath = typeof view?.patchPath === 'string' ? view.patchPath.trim() : ''
  const moduleCommit = typeof anchor?.commit === 'string' ? anchor.commit.trim() : ''
  const recordCommit = typeof view?.snapshot === 'string' ? view.snapshot.trim() : ''
  const moduleRun = typeof anchor?.runId === 'string' ? anchor.runId.trim() : ''
  const recordRun = typeof view?.runId === 'string' ? view.runId.trim() : ''
  // The record name says which generation wrote it, without trusting any field of the record itself.
  const recordPath = String(checkFilePath ?? '')
  const privateName = /check-\d+\.[A-Za-z0-9][A-Za-z0-9._-]*\.json$/.test(recordPath)
  // A field that is present but of the wrong shape is damage, never a way to become the old shape: a
  // `patchPath` that is a number or blank, or a digest that is not text, means somebody wrote something
  // there and it cannot be read, and that is a different thing from "nothing was ever registered".
  const damaged = damagedAnchorOf({ anchor, view })
  const rawPath = view?.patchPath
  const pathRegistered = typeof rawPath === 'string' && rawPath.trim() !== ''
  if (damaged !== null) {
    // A damaged field is neither "the record is missing" nor "the patch is missing": there is nothing to
    // put back anywhere, so the advice names the field and a trusted copy and nothing else.
    fail(`${String(sliceId)} 第 ${String(n)} 次检查的记录不能用：${damaged.text}。`
      + recoveryAdvice({
        sliceId,
        status,
        n,
        runId: moduleRun !== '' ? moduleRun : recordRun,
        path: recordPath,
        object: 'field',
        field: damaged.field
      }))
  }
  const runKnown = moduleRun !== '' || recordRun !== '' || privateName
  // Anything that registers an anchor has to be read as a real record. Only a record that registers nothing
  // at all, under the shared name every early release used, may mean "there is no patch to show".
  const registersAnything = moduleDigest !== '' || recordDigest !== ''
    || moduleCommit !== '' || recordCommit !== '' || pathRegistered
  const sharedName = /check-\d+\.json$/.test(recordPath)
  const kind = (runKnown || registersAnything)
    ? (privateName ? 'modern' : 'history')
    : (sharedName ? 'oldest' : 'unplaceable')
  const adviceFor = (extra, options = {}) => `${String(sliceId)} 第 ${String(n)} 次检查的 patch 不能用：${extra}。`
    + recoveryAdvice({
      sliceId,
      status,
      n,
      runId: moduleRun !== '' ? moduleRun : recordRun,
      // Only a confirmed patchPath is a destination for patch bytes. Without one, the advice is about the
      // record itself, and no path here may be mistaken for a place to put a patch.
      path: patchPath !== '' ? patchPath : recordPath,
      object: patchPath !== '' ? 'patch' : 'record',
      ...options
    })

  if (kind === 'oldest') {
    return { path: null, latin1: '', decoded: '', patchStats: null, anchored: false, kind, migration: null }
  }
  if (kind === 'unplaceable') {
    // No run mark, nothing registered, and not even the historical shared name: there is no way to say
    // which kind of record this is, so it is not allowed to pass as "old data with no patch".
    fail(adviceFor(`这份记录既没有运行标记也没有任何工件登记，名字也不是旧的共用形状（${recordPath}），`
      + '分不清它属于哪一代写法；先人工核对这条记录再继续'))
  }

  // From here on this record registers artifacts, so every anchor it registers has to be complete on both
  // sides. A field that is simply absent does not open the "old data has no patch" path.
  if (moduleCommit === '') {
    fail(adviceFor(`模块里没有记第 ${String(n)} 次检查的快照 commit，没法确认这份 patch 是从哪一次改动取的`))
  }
  if (recordCommit === '') {
    fail(adviceFor(`记录里没有记 snapshot（记录在 ${recordPath}），没法确认它对应模块记的那次检查`))
  }
  if (moduleCommit !== recordCommit) {
    fail(adviceFor(`记录写的是从 ${recordCommit} 取的改动，模块记的却是 ${moduleCommit}，两份不是同一次检查`))
  }
  if (moduleDigest === '' || recordDigest === '') {
    // An early record can legitimately have no digest only when it also registers no patch at all; that is
    // handled above. A registered patch without a digest on both sides cannot be verified.
    if (patchPath !== '' || moduleDigest !== '' || recordDigest !== '') {
      fail(adviceFor(moduleDigest === ''
        ? '模块里没有记这次检查的 patch 摘要，没法确认 patch 的字节'
        : '模块记着这次检查的 patch 摘要，记录里却没有，说明记录被换过'))
    }
  }
  if (moduleDigest !== '' && recordDigest !== '' && recordDigest !== moduleDigest) {
    fail(adviceFor('记录里的摘要和模块记的不一样，说明记录或 patch 被换过'))
  }
  if (patchPath === '') {
    // Nothing is put back here: the file that is missing is a field inside the record, so the advice talks
    // about the record and about a trusted copy - never about copying JSON onto a patch path.
    fail(adviceFor(`记录写明了这次检查有 patch，却没有记 patchPath 字段`, {
      object: 'field', field: 'patchPath'
    }))
  }
  let latin1
  try {
    latin1 = await readFile(patchPath, 'latin1')
  } catch (error) {
    fail(adviceFor(error?.code === 'ENOENT'
      // The path is the one the record itself named, so this really is the patch's own destination. What
      // may not be said here is a next step for a state that has none: `adviceFor` owns that decision.
      ? `记录写明这次检查的 patch 在 ${patchPath}，但这个文件不见了；不能当成「没有改动」，请把它找回来放回这个路径`
      : `记录写明的 patch 读不出来（${patchPath}：${error?.code ?? error?.message ?? '未知错误'}）；`
        + '先确认这个文件还在、权限没变，再继续'))
  }
  if (moduleDigest !== '') {
    const actual = createHash('sha256').update(Buffer.from(latin1, 'latin1')).digest('hex')
    if (actual !== moduleDigest) {
      fail(adviceFor(`patch 的字节和检查时记下的摘要对不上（${patchPath}）；这份 patch 不是那次检查留下的那一份`))
    }
  }
  const decoded = Buffer.from(latin1, 'latin1').toString('utf8')
  return {
    path: patchPath,
    latin1,
    decoded,
    patchStats: parsePatchStats(decoded),
    anchored: moduleDigest !== '',
    kind,
    // Only now, with the commit, the digest and the bytes all verified, is it honest to talk about moving
    // this record forward: the advice names the file that was just read and a target that was never written.
    migration: kind === 'history' ? describeMigration({ n, runId: moduleRun !== '' ? moduleRun : recordRun, recordPath }) : null
  }
}

/**
 * The steps for moving an older shared-name record to a run-private one. Only produced after the reader has
 * checked the number, the run mark, the published commit and digest and the real bytes.
 * @param options - `{ n, runId, recordPath }`
 * @returns a Chinese sentence with the old and the new absolute paths
 */
function describeMigration({ n, runId, recordPath }) {
  const directory = dirname(recordPath)
  if (runId === '') {
    return `这条记录是更早的写法：没有运行标记，记录放在共用的 ${recordPath}。它的编号、快照和 patch 摘要都和模块对得上`
      + '，可以继续用它；想让以后每次检查各自一份记录，就重新 check 一次生成新的'
  }
  const target = join(directory, `check-${String(n)}.${runId}.json`)
  return `这条记录是旧写法：运行标记是 ${runId}，记录却放在共用的 ${recordPath}。`
    + `确认它就是第 ${String(n)} 次检查的那一次之后，把 ${recordPath} 原样复制成 ${target}，`
    + '再把 checks 里这一条的 checkFile 改成新路径（不会自动覆盖任何文件）'
}

/**
 * The sentence an action should show when the record it just verified came from an older shared-name
 * shape. Reading such a record is allowed, but silently treating history as current is not: whoever reads
 * the result has to be told, and told only when the artifacts behind it were really verified.
 * @param read - value returned by `readVerifiedPatch`, or by `readCheckRecord` for records with no patch
 * @returns a Chinese sentence, or null when the record is current
 */
export function historyNoticeOf(read) {
  if (typeof read?.migration === 'string' && read.migration !== '') return `这条检查记录是旧写法，内容已经核对过：${read.migration}`
  return null
}

/**
 * The restricted version of the notice, for a reader that has only opened the record and has **not** verified
 * the commit, the digest or the patch bytes. It says the record is history and says plainly that this is all
 * that is known, so nobody is told a migration is safe when it was never checked.
 * @param read - value returned by `readCheckRecord`
 * @returns a Chinese sentence, or null when the record is current
 */
export function historySeenNoticeOf(read) {
  const known = typeof read?.migration === 'string' && read.migration !== '' || read?.oldShape === true
  if (!known) return null
  return `这条检查记录是旧写法（记录名和运行标记都不是现在的样子，记录在 ${String(read?.path ?? '')}）；`
    + '这次只读了记录本身，没有核对它的快照和 patch，所以先按历史记录看待，别直接把它当成本次检查的证据'
}



/**
 * Write the record of this run under its run-private name and read it back. The module is only
 * pointed at a record that is really on disk and really carries this run's mark; the caller does this
 * inside the same write permission that publishes the reference, so the two always agree.
 * @param filePath - run-private path of the record
 * @param record - the record to write
 * @returns the record as it was read back
 */
export async function stageCheckRecord(filePath, record) {
  await writeJsonAtomic(filePath, record)
  let readBack
  try {
    readBack = JSON.parse(await readFile(filePath, 'utf8'))
  } catch (error) {
    fail(`检查记录没能写到 ${filePath}（${reasonOf(error)}），这次检查结果没有写回`)
  }
  if (readBack?.runId !== record.runId || readBack?.n !== record.n) {
    fail(`检查记录 ${filePath} 写出来的内容和这次检查对不上，这次检查结果没有写回`)
  }
  return readBack
}