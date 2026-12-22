/**
 * One physical writer of a Git write area, shared by every root session and every module of one
 * installation.
 *
 * The gate is a cooperative boundary and not an operating-system write lock: it only arbitrates between
 * requests that go through the same registry directory, and a process that never asks is not stopped by
 * it. What it does enforce is that overlapping requests get at most one writer, that a writer whose
 * processes cannot be accounted for is never replaced, and that a stop request seals an occupation
 * without releasing it.
 *
 * Every decision that changes the registry happens inside one short critical section of the registry
 * directory (the directory lock of the module store), on records that carry a version. An observation
 * taken outside the lock is only used when the record version it was taken against is still current, so
 * a queued request can never act on an old result.
 */

import { randomUUID } from 'node:crypto'
import { readFile, readdir, realpath, rename, stat } from 'node:fs/promises'
import { basename, dirname, join, resolve } from 'node:path'
import { isAbsolutePath } from '../config.js'
import { writerStopCheckOf } from './delivery-collaboration.js'
import { inputVersionDigestOf } from './delivery-contract.js'
import {
  authorizationDigestOf, isolationBindingProblemOf, isolationOfGateFacts, isolationPeerProblemOf,
  isolationDomainPathsOf, isolationProofOf, isolationSourceDisjointProblemOf, isolationStableDigestOf
} from './delivery-isolation.js'
import {
  discardPreparedFile, isInside, pathKey, prepareTextFile, resolveAbsolute, writeTextExclusive
} from './fs-utils.js'
import { runGit } from './git.js'
import { readModule, withDirectoryLock } from './store.js'

/** The protocols one claim can speak; they exclude each other on the same physical resources. */
export const WRITER_PROTOCOLS = Object.freeze(['legacy', 'team-v2'])

/** What a claim is about to do; only a write or integration claim may open a new occupation. */
export const WRITER_INTENTS = Object.freeze(['write', 'candidate', 'redispatch', 'revert', 'integration'])

/** The step of a dispatch a claim belongs to. */
export const WRITER_PHASES = Object.freeze(['register', 'start', 'handover'])

/**
 * The intents that open a whole-phase occupation of their own when they arrive as a registration.
 *
 * A candidate freeze and a revert are not steps of one dispatch: each has to hold the area from its
 * first observation until its last side effect is over, so it may open an occupation the way a write
 * registration does, and it is never continued through a later dispatch step.
 */
const HOLD_INTENTS = new Set(['candidate', 'revert', 'integration'])

/** The record schema this gate writes; a record of an earlier schema keeps the release rules it was written under. */
const RECORD_SCHEMA = 2

/** The states one operation can be in, as the host reports them. */
const OPERATION_STATES = new Set(['running', 'ended', 'withdrawn'])

/** The operation states in which an operation can no longer write. */
const OPERATION_TERMINAL = new Set(['ended', 'withdrawn'])

/** The states one gate answer can be in. */
export const WRITER_STATES = Object.freeze(['granted', 'refused', 'clear', 'held', 'unknown', 'sealing', 'released'])

/** The only observation source that may grant a real writer. */
const SOURCE_HOST = 'host'

/** File name of the installation record inside one registry directory. */
const AUTHORITY_FILE = 'authority.json'

/** An occupation that may still write. */
const STATE_HELD = 'held'

/** An occupation a stop request sealed: no new start, write or progress through it. */
const STATE_SEALING = 'sealing'

/** An occupation nobody may write through any more; it stays on disk as history. */
const STATE_GONE = 'gone'

/** How often a claim re-reads the registry when records changed under it. */
const MAX_ROUNDS = 3

/** Errors that mean a rename was busy for a moment rather than impossible. */
const TRANSIENT_CODES = new Set(['EPERM', 'EACCES', 'EBUSY'])

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/**
 * The normalized module reference a permission judgment compares with the authorization scope.
 *
 * Some callers (a stop request, a legacy hold, a hold re-check) present `moduleDir` without the
 * normalized reference. When the reference is absent it is derived from that explicit absolute
 * directory exactly like the host facts do (`pathKey(resolveAbsolute(moduleDir))`); a relative or
 * missing directory yields '' so the host still refuses it as missing and no rule is relaxed.
 * @param facts - the host facts of one claim/permission question
 * @returns the normalized reference, or ''
 */
function moduleRefOfFacts(facts) {
  if (!isPlainObject(facts)) return ''
  const given = textOf(facts.moduleRef)
  if (given !== '') return given
  const dir = textOf(facts.moduleDir)
  if (dir === '' || !isAbsolutePath(dir)) return ''
  try {
    return pathKey(resolveAbsolute(dir))
  } catch {
    return ''
  }
}

/**
 * The plan generation a host permission judgment compares with the authorization scope: the facts'
 * own generation, or the generation of the request scope a stop/revoke fact carries instead.
 * @param facts - the host facts of one question
 * @returns the positive integer generation, or null
 */
function planGenerationOfFacts(facts) {
  if (!isPlainObject(facts)) return null
  if (Number.isInteger(facts.planGeneration) && facts.planGeneration >= 1) return facts.planGeneration
  const fromScope = isPlainObject(facts.scope) ? facts.scope.planGeneration : null
  return Number.isInteger(fromScope) && fromScope >= 1 ? fromScope : null
}

/**
 * A copy of the facts carrying the normalized module reference (derived from `moduleDir` when absent)
 * and the positive plan generation (taken from the request `scope` when absent, as stop/revoke facts
 * do). Nothing missing is invented: without an explicit absolute moduleDir/scope the fields stay
 * absent and the host refuses. The caller's object is never mutated.
 */
function withHostRefsOfFacts(facts) {
  if (!isPlainObject(facts)) return facts
  const ref = moduleRefOfFacts(facts)
  const generation = planGenerationOfFacts(facts)
  const hasRef = ref !== '' && textOf(facts.moduleRef) === ref
  const hasGeneration = Number.isInteger(facts.planGeneration) && facts.planGeneration >= 1
  if (hasRef && hasGeneration) return facts
  return {
    ...facts,
    ...(hasRef || ref === '' ? {} : { moduleRef: ref }),
    ...(hasGeneration || generation === null ? {} : { planGeneration: generation })
  }
}

/**
 * One short, safe refusal reason a host returned in a permission answer.
 *
 * Only a plain string is accepted (objects, arrays and the facts themselves are never serialized), the
 * text is flattened to a single line and capped, and credential-like values or long opaque tokens are
 * redacted. It is used only when the permission answer is not `true`; it never changes the verdict.
 * @param value - one entry of the host's `problems`
 * @returns a safe short sentence, or ''
 */
function safePermissionReasonOf(value) {
  if (typeof value !== 'string') return ''
  let reason = value.replace(/[\u0000-\u001f\u007f]+/g, ' ').replace(/\s+/g, ' ').trim()
  if (reason === '') return ''
  reason = reason
    .replace(/((?:signature|sign|secret|token|password|passwd|credential|private[_-]?key|authorization)\s*[:=：]\s*)([^\s，,；;]+)/gi, '$1***')
    .replace(/((?:签名|密钥|凭据|令牌|口令)\s*[:=：]\s*)([^\s，,；;]+)/g, '$1***')
    .replace(/\b[0-9a-f]{32,}\b/gi, '***')
    .replace(/\beyJ[A-Za-z0-9_-]{20,}\.[A-Za-z0-9_-]+\.[A-Za-z0-9_-]+\b/g, '***')
  const limit = 240
  return reason.length > limit ? `${reason.slice(0, limit)}…` : reason
}

/** How many short host refusal reasons one permission observation carries upward. */
const PERMISSION_REASON_LIMIT = 4

function sleep(ms) {
  return new Promise((resolve) => { setTimeout(resolve, ms) })
}

/**
 * The comparison key of one module directory.
 *
 * The same directory reaches the gate spelled in different ways: the tool resolves its module directory
 * with forward slashes, the host adapter passes the native spelling and a revocation carries whatever the
 * grant was sealed with. Only an explicit absolute directory is normalized, so a relative text is never
 * resolved against the current directory and can never match an absolute record by accident.
 * @param value - the directory as one caller spelled it
 * @returns the comparison key, or the trimmed text when it is not an absolute directory
 */
function moduleDirKeyOf(value) {
  const text = textOf(value)
  if (text === '' || !isAbsolutePath(text)) return text
  try {
    return pathKey(text)
  } catch {
    return text
  }
}

/** The one shape every gate answer has. */
function answerOf({ ok, state, occupationId = '', version = 0, resources = [], holders = [], problems = [] }) {
  return {
    ok,
    state,
    occupationId: textOf(occupationId),
    version: Number.isInteger(version) ? version : 0,
    resources,
    holders,
    problems: [...new Set((Array.isArray(problems) ? problems : []).filter((item) => textOf(item) !== ''))]
  }
}

/** Whether two absolute paths are the same or one contains the other. */
function pathOverlaps(left, right) {
  if (left === '' || right === '') return false
  return isInside(left, right) || isInside(right, left)
}

/** The comparable key of one resolved resource. */
function resourceKeyOf(resource) {
  return `${textOf(resource.kind)}|${pathKey(resource.realPath)}|${textOf(resource.gitCommon) === '' ? '' : pathKey(resource.gitCommon)}`
}

/** Whether two resolved resources are the same physical thing or share a writable one. */
function resourcesOverlap(left, right) {
  if (textOf(left.identity) !== '' && textOf(left.identity) === textOf(right.identity)) return true
  if (pathOverlaps(left.realPath, right.realPath)) return true
  const leftCommon = textOf(left.gitCommon)
  const rightCommon = textOf(right.gitCommon)
  if (leftCommon !== '' && rightCommon !== '' && pathOverlaps(leftCommon, rightCommon)) return true
  if (leftCommon !== '' && pathOverlaps(leftCommon, right.realPath)) return true
  if (rightCommon !== '' && pathOverlaps(left.realPath, rightCommon)) return true
  return false
}

/** The resources of one stored record, or null when the record cannot be read as physical paths. */
function recordResourcesOf(record) {
  if (!Array.isArray(record?.resources)) return null
  const resources = []
  for (const item of record.resources) {
    if (!isPlainObject(item) || !isAbsolutePath(textOf(item.realPath))) return null
    resources.push({
      kind: textOf(item.kind),
      path: textOf(item.path),
      realPath: textOf(item.realPath),
      identity: textOf(item.identity),
      gitCommon: textOf(item.gitCommon)
    })
  }
  return resources
}

/**
 * The stored records that still hold something overlapping the given resources.
 *
 * A record whose resources cannot be read counts as overlapping everything: an area nobody can name is
 * not an area nobody holds.
 */
function overlappingOf(records, resources, excludeId) {
  const holders = []
  for (const record of records) {
    if (textOf(record.state) === STATE_GONE) continue
    if (excludeId !== '' && textOf(record.occupationId) === excludeId) continue
    const held = recordResourcesOf(record)
    if (held === null || held.some((item) => resources.some((mine) => resourcesOverlap(item, mine)))) {
      holders.push(record)
    }
  }
  return holders
}

/** The normalized isolation proof a stored occupation was opened with, or null; unreadable proofs are flagged. */
function recordIsolationOf(record) {
  if (!isPlainObject(record) || !Object.hasOwn(record, 'isolation')
    || record.isolation === null || record.isolation === undefined) return null
  const parsed = isolationProofOf(record.isolation)
  return parsed.problem === '' ? parsed.proof : { invalid: true, problem: parsed.problem }
}

/** Whether one stored record was opened as an isolated writer with a readable proof. */
function recordIsIsolated(record) {
  const proof = recordIsolationOf(record)
  return proof !== null && proof.invalid !== true
}

/** The source-work-tree guard resources stored with an isolated occupation, or null when unreadable. */
function recordGuardResourcesOf(record) {
  if (!Array.isArray(record?.guardResources)) return null
  const items = []
  for (const item of record.guardResources) {
    if (!isPlainObject(item) || !isAbsolutePath(textOf(item.realPath))) return null
    items.push({
      kind: textOf(item.kind),
      path: textOf(item.path),
      realPath: textOf(item.realPath),
      identity: textOf(item.identity),
      gitCommon: textOf(item.gitCommon)
    })
  }
  return items
}

/** The write resources and source guard one claim presents to the conflict check. */
function claimOfBase(base) {
  return {
    resources: Array.isArray(base?.resources) ? base.resources : [],
    isolation: isPlainObject(base?.isolation) ? base.isolation : null,
    guardResources: Array.isArray(base?.guardResources) ? base.guardResources : []
  }
}

/** The same claim view reconstructed from one stored occupation record. */
function claimOfRecord(record) {
  const resources = recordResourcesOf(record) ?? []
  const isolation = recordIsolationOf(record)
  if (isolation === null || isolation.invalid === true) {
    return { resources, isolation: null, guardResources: [], invalidIsolation: isolation !== null }
  }
  return {
    resources,
    isolation,
    guardResources: recordGuardResourcesOf(record) ?? [],
    invalidIsolation: false
  }
}

/** Whether one resource list overlaps another. */
function resourceListsOverlap(left, right) {
  return left.some((mine) => right.some((other) => resourcesOverlap(mine, other)))
}

/**
 * The stored occupations a claim conflicts with.
 *
 * Plain writers keep the old rule: any resource overlap. Two isolated writers of the same module never
 * conflict over the shared read-only source guard; they conflict when their write domains overlap, or
 * when different modules' domains and guards reach each other's area. A plain writer and an isolated
 * writer conflict whenever either side touches the other's write domain or source guard. A record
 * whose isolation facts cannot be read conflicts with everything.
 */
function conflictHoldersOf(records, claim, excludeId) {
  const holders = []
  const claimIsolation = isPlainObject(claim?.isolation) ? claim.isolation : null
  const sameModule = (record) => pathKey(textOf(record?.isolation?.moduleDir)) === pathKey(textOf(claimIsolation?.moduleDir))
  for (const record of records) {
    if (textOf(record.state) === STATE_GONE) continue
    if (excludeId !== '' && textOf(record.occupationId) === excludeId) continue
    const held = recordResourcesOf(record)
    if (held === null) {
      holders.push(record)
      continue
    }
    const recorded = recordIsolationOf(record)
    if (recorded !== null && recorded.invalid === true) {
      holders.push(record)
      continue
    }
    if (claimIsolation !== null && recorded !== null) {
      const guards = recordGuardResourcesOf(record)
      if (guards === null) {
        holders.push(record)
        continue
      }
      if (resourceListsOverlap(held, claim.resources)) {
        holders.push(record)
        continue
      }
      if (!sameModule(record)
        && (resourceListsOverlap(claim.resources, guards)
          || resourceListsOverlap(claim.guardResources, held)
          || resourceListsOverlap(claim.guardResources, guards))) {
        holders.push(record)
      }
      continue
    }
    const recordRelevant = recorded !== null ? [...held, ...(recordGuardResourcesOf(record) ?? held)] : held
    const claimRelevant = claimIsolation !== null
      ? [...claim.resources, ...claim.guardResources]
      : [...(claim?.resources ?? []), ...(claim?.guardResources ?? [])]
    if (resourceListsOverlap(recordRelevant, claimRelevant)) holders.push(record)
  }
  return holders
}

/**
 * Isolated records of the same module a new isolated claim cannot coexist with, and why.
 *
 * Overlapping write domains are left to the ordinary holder/takeover path; what is refused here is a
 * different generation, baseline or authorization, a different execution identity, or two attempts of
 * the same task that want to run side by side. Such a mismatch is never solved by stopping a holder.
 */
function incompatibleIsolationHoldersOf(records, claim, excludeId) {
  const claimIsolation = isPlainObject(claim?.isolation) ? claim.isolation : null
  if (claimIsolation === null) return { holders: [], problems: [] }
  for (const record of records) {
    if (textOf(record.state) === STATE_GONE) continue
    if (excludeId !== '' && textOf(record.occupationId) === excludeId) continue
    const recorded = recordIsolationOf(record)
    if (recorded === null || recorded.invalid === true) continue
    if (pathKey(recorded.moduleDir) !== pathKey(claimIsolation.moduleDir)) continue
    const held = recordResourcesOf(record) ?? []
    if (resourceListsOverlap(held, claim.resources)) continue
    const problem = isolationPeerProblemOf(claimIsolation, recorded, {})
    if (problem !== '') return { holders: [record], problems: [problem] }
  }
  return { holders: [], problems: [] }
}

/** The short description of one holder a person reads. */
function holderLabelOf(record) {
  return `写区占用 ${textOf(record.requestId) || textOf(record.occupationId)}`
    + `（${textOf(record.protocol) || '协议未写'}，片 ${textOf(record.sliceId) || '未写'}）`
}

/** What one answer says about the other occupations, without their authorization data. */
function holderOf(record) {
  return {
    occupationId: textOf(record.occupationId),
    version: record.version,
    state: textOf(record.state),
    protocol: textOf(record.protocol),
    requestId: textOf(record.requestId),
    attemptId: textOf(record.attemptId),
    moduleDir: textOf(record.moduleDir),
    sliceId: textOf(record.sliceId),
    taskId: textOf(record.taskId),
    executionId: textOf(record.actor?.executionId)
  }
}

/** Whether one stored record is a whole-phase occupation this gate opened. */
function isHoldRecord(record) {
  return record?.hold === true
}

/** The record one request already owns: same retry key, same session, same scope. */
function ownRecordOf(records, facts) {
  const requestId = textOf(facts.requestId)
  const sessionId = textOf(facts.actor?.sessionId)
  return records.find((record) => textOf(record.state) !== STATE_GONE
    && textOf(record.requestId) === requestId
    && textOf(record.actor?.sessionId) === sessionId
    && moduleDirKeyOf(record.moduleDir) === moduleDirKeyOf(facts.moduleDir)
    && textOf(record.sliceId) === textOf(facts.sliceId)) ?? null
}

/** The record a stop or release request names, by occupation id or by its verified scope. */
function findRecordOf(records, facts) {
  const occupationId = textOf(facts?.occupationId)
  if (occupationId !== '') {
    return records.find((record) => textOf(record.occupationId) === occupationId
      && textOf(record.state) !== STATE_GONE) ?? null
  }
  const requestId = textOf(facts?.requestId)
  if (requestId === '') return null
  const attemptId = textOf(facts?.attemptId)
  return records.find((record) => textOf(record.state) !== STATE_GONE
    && textOf(record.requestId) === requestId
    && (attemptId === '' || textOf(record.attemptId) === attemptId)
    && moduleDirKeyOf(record.moduleDir) === moduleDirKeyOf(facts?.moduleDir)
    && textOf(record.sliceId) === textOf(facts?.sliceId)) ?? null
}

/** Rename over a target, retrying only the errors that mean the file was busy for a moment. */
async function renameWithRetry(from, to) {
  for (let attempt = 0; ; attempt += 1) {
    try {
      await rename(from, to)
      return null
    } catch (error) {
      if (attempt >= 5 || !TRANSIENT_CODES.has(error?.code)) return error
      await sleep(25 * (attempt + 1))
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * The registry: one directory of versioned occupation records, shared by every process of one
 * installation. It offers no read-then-write outside its critical section.
 * ---------------------------------------------------------------------------------------------- */

/**
 * One file-backed registry directory.
 *
 * The directory is the shared authority of one installation and host. Records are only ever created
 * exclusively or replaced under the directory lock after their version was compared, so a stale caller
 * cannot overwrite or release a newer occupation.
 * @param options - `{ dir, authority: { installId, hostId } }`
 * @returns `{ authority, withAuthority(work) }`; `work` receives a view with `problem`, `list()`,
 *   `create(record)` and `replace(record, expectedVersion)`
 */
export function createFileWriterRegistry({ dir = '', authority = null } = {}) {
  const root = textOf(dir)
  const owner = { installId: textOf(authority?.installId), hostId: textOf(authority?.hostId) }

  function recordFile(occupationId) {
    return join(root, `${occupationId}.json`)
  }

  function recordText(record) {
    return `${JSON.stringify(record, null, 2)}\n`
  }

  async function readJson(file) {
    try {
      const parsed = JSON.parse(await readFile(file, 'utf8'))
      return isPlainObject(parsed) ? parsed : null
    } catch {
      return null
    }
  }

  /** Why this directory is not the authority of this installation, or an empty string. */
  async function authorityProblem() {
    const file = join(root, AUTHORITY_FILE)
    let existing = await readJson(file)
    if (existing === null) {
      try {
        await readFile(file, 'utf8')
        return `写区权威的安装记录 ${file} 读不出来：不能确认这个目录属于哪个安装`
      } catch (error) {
        if (error?.code !== 'ENOENT') {
          return `读不出写区权威的安装记录 ${file}（${error?.code ?? error?.message}）：状态未知`
        }
      }
      try {
        await writeTextExclusive(file, `${JSON.stringify(owner)}\n`)
      } catch (error) {
        if (error?.code !== 'EEXIST') {
          return `写不了写区权威的安装记录 ${file}（${error?.code ?? error?.message}）：状态未知`
        }
        existing = await readJson(file)
        if (existing === null) return `写区权威的安装记录 ${file} 刚被别人写坏：状态未知`
      }
    }
    if (existing !== null
      && (textOf(existing.installId) !== owner.installId || textOf(existing.hostId) !== owner.hostId)) {
      return `写区权威目录 ${root} 属于另一个安装或主机（${textOf(existing.installId)} / ${textOf(existing.hostId)}），`
        + `不是这次调用的权威（${owner.installId} / ${owner.hostId}）`
    }
    return ''
  }

  async function lockHeld(lock) {
    const current = await readJson(lock.lockPath)
    return current !== null && textOf(current.token) === textOf(lock.owner?.token)
  }

  return {
    authority: owner,
    async withAuthority(work) {
      if (root === '' || owner.installId === '' || owner.hostId === '') {
        throw new Error('写区权威的目录或安装身份没有给全')
      }
      return withDirectoryLock(root, async (lock) => {
        const problem = await authorityProblem()
        const view = {
          problem,
          async list() {
            let names
            try {
              names = await readdir(root)
            } catch (error) {
              return { problem: `读不出写区权威目录 ${root}（${error?.code ?? error?.message}）：状态未知`, records: [] }
            }
            const records = []
            for (const name of [...names].sort()) {
              if (!name.endsWith('.json') || name === AUTHORITY_FILE) continue
              const record = await readJson(join(root, name))
              if (record === null || textOf(record.occupationId) === '' || !Number.isInteger(record.version)
                || !Array.isArray(record.resources)) {
                return { problem: `写区占用记录 ${name} 读不出来或形状不对：不能判断谁在占用，保留现场`, records: [] }
              }
              records.push(record)
            }
            return { problem: '', records }
          },
          async create(record) {
            if (problem !== '') return { ok: false, problem }
            try {
              await writeTextExclusive(recordFile(record.occupationId), recordText(record))
              return { ok: true, problem: '' }
            } catch (error) {
              if (error?.code === 'EEXIST') return { ok: false, problem: '写区占用记录已经存在' }
              return { ok: false, problem: `写区占用记录没能创建（${error?.code ?? error?.message}）：状态未知` }
            }
          },
          async replace(record, expectedVersion) {
            if (problem !== '') return { ok: false, problem }
            const file = recordFile(record.occupationId)
            const current = await readJson(file)
            if (current === null || current.version !== expectedVersion) {
              return { ok: false, problem: `写区占用记录 ${textOf(record.occupationId)} 的版本已经不是 ${expectedVersion}：没有替换` }
            }
            if (!(await lockHeld(lock))) {
              return { ok: false, problem: '写区权威的锁在收尾前已经不在这次调用手里：没有替换' }
            }
            let temp = ''
            try {
              temp = await prepareTextFile(file, recordText(record))
            } catch (error) {
              return { ok: false, problem: `写区占用记录没能准备（${error?.code ?? error?.message}）：没有替换` }
            }
            const failed = await renameWithRetry(temp, file)
            discardPreparedFile(temp)
            if (failed !== null) {
              return { ok: false, problem: `写区占用记录没能替换（${failed?.code ?? failed?.message}）：状态未知` }
            }
            return { ok: true, problem: '' }
          }
        }
        return work(view)
      })
    }
  }
}

/* ------------------------------------------------------------------------------------------------
 * The observer: what the host can really see about paths, repositories and processes. Permission and
 * write coverage are host injections; without them the answer is unknown, never a grant.
 * ---------------------------------------------------------------------------------------------- */

/** Whether a process id still names a live process on this machine. */
function pidAlive(pid) {
  try {
    process.kill(pid, 0)
    return true
  } catch (error) {
    return error?.code !== 'ESRCH'
  }
}

/** The physical path of a target: every existing link resolved, a missing tail kept as it was asked for. */
async function realPathOf(target) {
  try {
    return await realpath(target)
  } catch (error) {
    if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
    const parent = dirname(target)
    if (parent === target) return target
    return join(await realPathOf(parent), basename(target))
  }
}

/** The nearest existing directory of a target, for commands that need a real working directory. */
async function nearestExisting(target) {
  let current = target
  for (;;) {
    try {
      const info = await stat(current)
      return info.isDirectory() ? current : dirname(current)
    } catch (error) {
      if (error?.code !== 'ENOENT' && error?.code !== 'ENOTDIR') throw error
      const parent = dirname(current)
      if (parent === current) return current
      current = parent
    }
  }
}

/** The device and inode of an existing path, or an empty string. */
async function identityOf(target) {
  try {
    const info = await stat(target)
    return Number.isInteger(info.ino) && info.ino > 0 ? `${info.dev}:${info.ino}` : ''
  } catch {
    return ''
  }
}

/** The real common directory of the repository a path belongs to; linked work trees share it. */
async function gitCommonOf(target) {
  const cwd = await nearestExisting(target)
  let outcome
  try {
    outcome = await runGit(['rev-parse', '--git-common-dir'], { cwd, allowExitCodes: [0, 128] })
  } catch (error) {
    return { problem: `认不出 ${target} 所属的版本库：${String(error?.message ?? error)}`, value: '' }
  }
  const text = String(outcome.stdout ?? '').trim()
  if (outcome.code !== 0) {
    const detail = String(outcome.stderr ?? '').trim()
    if (/not a git repository/i.test(detail)) return { problem: '', value: '' }
    return { problem: `认不出 ${target} 所属的版本库：${detail || 'git rev-parse 失败'}`, value: '' }
  }
  if (text === '') return { problem: '', value: '' }
  return { problem: '', value: await realPathOf(resolve(cwd, text)) }
}

/** The fields one host injection is asked about. */
function selectorOf(value) {
  return {
    requestId: textOf(value?.requestId),
    moduleDir: textOf(value?.moduleDir),
    sliceId: textOf(value?.sliceId),
    taskId: textOf(value?.taskId),
    attemptId: textOf(value?.attemptId),
    runId: textOf(value?.runId),
    executionId: textOf(value?.executionId),
    sessionId: textOf(value?.actor?.sessionId)
  }
}

/**
 * One host observer over real paths, repositories and processes.
 *
 * `processesOf(selector)` returns the host's current knowledge of one writer's process tree
 * (`{ complete, executionId, items: [{ id, pid }], canStart, canReactivate }`): `complete` says the list
 * has no missing entry, `executionId` names the actual execution it belongs to, and the two flags say
 * whether the host could start or reactivate the writer. `permission(facts)` judges whether the
 * authorization a request presents is valid right now, `coverage(facts)` says what the execution can
 * write besides its declared areas and whether every write channel is covered, and `stop(record)` really
 * tells one writer to stop. None of them has a default: a host that cannot answer leaves the gate
 * unknown, and a stop that was not delivered is never reported as a stop. A selector that carries
 * `self: true` asks about the execution that is making this very call: the host answers from what it
 * itself knows about the caller, never from a name the request carries. `operationOf(selector)` answers
 * `{ complete, executionId, state, pending, canResume }` for the operation of one whole-phase
 * occupation: `complete` says the answer covers every process, asynchronous task and write channel of
 * that execution, `state` is `running`, `ended` or `withdrawn`, `pending` lists everything that can
 * still write for it - a process, an asynchronous task of the same process, an unfinished write-back -
 * and `canResume` says whether it could be continued.
 * @param options - `{ hostId, installId, processesOf, permission, coverage, stop, operationOf, now }`
 * @returns an async `observe(question)`; `question.kind` is `resources`, `processes`, `permission`,
 *   `scene`, `stop`, `stop-check`, `self` or `operation`
 */
export function createHostWriterObserver({
  hostId = '', installId = '', processesOf = null, permission = null, coverage = null, stop = null,
  operationOf = null, now = null
} = {}) {
  const clock = typeof now === 'function' ? now : () => new Date().toISOString()
  const host = textOf(hostId)

  async function callHost(fn, arg) {
    if (typeof fn !== 'function') return { value: null, problem: '' }
    try {
      return { value: await fn(arg), problem: '' }
    } catch (error) {
      return { value: null, problem: `宿主注入的观察失败：${String(error?.message ?? error)}` }
    }
  }

  async function resourceOf(kind, value) {
    const text = textOf(value)
    if (text === '' || !isAbsolutePath(text)) return { problem: `${kind} 不是绝对路径：${String(value)}`, item: null }
    const absolute = resolveAbsolute(text)
    const realPath = await realPathOf(absolute)
    const item = { kind, path: absolute, realPath, identity: await identityOf(realPath), gitCommon: '' }
    if (kind === 'root') {
      const common = await gitCommonOf(realPath)
      if (common.problem !== '') return { problem: common.problem, item: null }
      item.gitCommon = common.value
    }
    return { problem: '', item }
  }

  async function observeResources(facts, self = false) {
    const problems = []
    const items = []
    const roots = []
    for (const area of Array.isArray(facts.areas) ? facts.areas : []) {
      const resolved = await resourceOf('root', area)
      if (resolved.problem !== '') problems.push(resolved.problem)
      else {
        items.push(resolved.item)
        roots.push(resolved.item)
      }
    }
    const covered = await callHost(coverage, facts)
    if (covered.problem !== '') problems.push(covered.problem)
    const cover = isPlainObject(covered.value) ? covered.value : null
    // An absent or damaged coverage list is not an empty list: the host's conclusion about uncovered
    // channels stays apart from the fields whose coverage evidence cannot be read.
    const damaged = []
    if (cover !== null) {
      for (const [kind, key] of [['output', 'outputRoots'], ['cache', 'cacheRoots'], ['temp', 'tempRoots']]) {
        if (!Array.isArray(cover[key])) {
          damaged.push(key)
          continue
        }
        for (const value of cover[key]) {
          const resolved = await resourceOf(kind, value)
          if (resolved.problem !== '') problems.push(resolved.problem)
          else items.push(resolved.item)
        }
      }
      if (!Array.isArray(cover.uncovered)
        || cover.uncovered.some((item) => typeof item !== 'string' || item.trim() === '')) {
        damaged.push('uncovered')
      }
    }
    if (damaged.length > 0) {
      problems.push(`宿主给出的写区覆盖清单读不出来（缺项或形状不对）：${damaged.join('、')}；不能当作没有额外写区`)
    }
    for (const root of roots) {
      if (root.gitCommon === '') continue
      if (items.some((item) => item.kind === 'git-common' && pathKey(item.realPath) === pathKey(root.gitCommon))) continue
      items.push({
        kind: 'git-common',
        path: root.gitCommon,
        realPath: root.gitCommon,
        identity: await identityOf(root.gitCommon),
        gitCommon: ''
      })
    }
    const table = await callHost(processesOf, self ? { ...selectorOf(facts), self: true } : selectorOf(facts))
    if (table.problem !== '') problems.push(table.problem)
    const hasTable = isPlainObject(table.value)
    // A list that is absent or damaged is not an empty list: only a real array of process records
    // says that this execution has no process of its own.
    const listed = hasTable && Array.isArray(table.value.items) ? table.value.items : null
    const readable = listed !== null && listed.every(isPlainObject)
    if (hasTable && !readable) problems.push('宿主给出的进程列表读不出来（缺项或形状不对）：停写时无从核对')
    const processes = readable
      ? listed.map((item) => ({ id: textOf(item.id), pid: item.pid ?? null, role: textOf(item.role) }))
      : []
    return {
      executionId: hasTable ? textOf(table.value.executionId) : '',
      items,
      processes,
      processesComplete: hasTable && readable && table.value.complete === true
        && textOf(table.value.executionId) !== '',
      problems,
      complete: cover !== null && cover.complete === true && damaged.length === 0,
      writeConstrained: cover !== null && typeof cover.writeConstrained === 'boolean' ? cover.writeConstrained : null,
      uncovered: cover !== null && !damaged.includes('uncovered')
        ? cover.uncovered.map((item) => item.trim())
        : [],
      damaged
    }
  }

  function statusOf(item) {
    if (item.exited === true) return 'exited'
    const pid = Number(item.pid)
    if (!Number.isInteger(pid) || pid <= 0) return 'unknown'
    return pidAlive(pid) ? 'running' : 'exited'
  }

  /** Whether two process records name the same process. */
  function samePid(left, right) {
    const first = Number(left)
    const second = Number(right)
    return Number.isInteger(first) && first > 0 && first === second
  }

  /**
   * Verify the trusted host's explicit cold-release proof on one process observation.
   *
   * After a cold restart the host process id changes while an old held occupation still records the
   * previous pid. Only a complete, explicitly marked cold-release proof from the trusted observer
   * (same execution/attempt/task/slice/module/request, both verifiedRun and hostStart agreeing on
   * childId/runId/parentSessionId with observedAt, a valid endedAt, and liveAgent === false) lets
   * observeProcesses skip the recorded-pid equality; recorded process ids still have to match
   * one-to-one. A normal in-memory observation carries no such mark and keeps exact pid matching.
   * @returns the verified cold-release facts, or null when the mark/proof is absent or inconsistent
   */
  function coldProcessReleaseOf(answer, record, expectedExecutionId) {
    if (!isPlainObject(answer) || answer.cold !== true || answer.complete !== true) return null
    const proof = isPlainObject(answer.coldProof) ? answer.coldProof : null
    if (proof === null) return null
    if (textOf(proof.kind) !== 'live-writer-cold-release') return null
    // Old protocol and hold (non-write) occupations never use the cold pid relaxation; isolated
    // occupations keep their own proof/boundary semantics. Stop-check records omit protocol/intent.
    if (textOf(record?.protocol) !== '' && textOf(record.protocol) !== 'team-v2') return null
    if (textOf(record?.intent) !== '' && textOf(record.intent) !== 'write') return null
    const isolation = record?.isolation
    if (isolation !== undefined && isolation !== null && isolation !== false) return null
    const attemptId = textOf(record?.attemptId)
    const taskId = textOf(record?.taskId)
    const sliceId = textOf(record?.sliceId)
    const recordModuleDir = textOf(record?.moduleDir)
    if (attemptId === '' || taskId === '' || sliceId === '' || recordModuleDir === '') return null
    const executionId = textOf(answer.executionId)
    if (executionId === '') return null
    if (expectedExecutionId !== '' && executionId !== expectedExecutionId) return null
    if (textOf(proof.executionId) !== executionId) return null
    if (textOf(proof.attemptId) !== attemptId || textOf(proof.taskId) !== taskId
      || textOf(proof.sliceId) !== sliceId) return null
    if (pathKey(textOf(proof.moduleDir)) !== pathKey(recordModuleDir)) return null
    const proofRequestId = textOf(proof.requestId)
    if (proofRequestId === '') return null
    if (textOf(record?.requestId) !== '' && proofRequestId !== textOf(record.requestId)) return null
    if (textOf(record?.runId) !== '' && textOf(proof.runId) !== textOf(record.runId)) return null
    const childId = textOf(proof.childId)
    const runId = textOf(proof.runId)
    const parentSessionId = textOf(proof.parentSessionId)
    const endedAt = textOf(proof.endedAt)
    if (childId === '' || runId === '' || parentSessionId === '' || endedAt === ''
      || !Number.isFinite(Date.parse(endedAt))) return null
    if (textOf(record?.actor?.sessionId) !== '' && textOf(record.actor.sessionId) !== parentSessionId) return null
    if (proof.liveAgent !== false) return null
    for (const source of [proof.verifiedRun, proof.hostStart]) {
      if (!isPlainObject(source)) return null
      if (textOf(source.childId) !== childId || textOf(source.runId) !== runId
        || textOf(source.parentSessionId) !== parentSessionId) return null
      if (textOf(source.observedAt) === '' || !Number.isFinite(Date.parse(textOf(source.observedAt)))) return null
    }
    if (textOf(proof.verifiedRun.messageId) !== '' && textOf(proof.hostStart.messageId) !== ''
      && textOf(proof.verifiedRun.messageId) !== textOf(proof.hostStart.messageId)) return null
    if (!Array.isArray(answer.items) || answer.items.length === 0
      || !answer.items.every((item) => isPlainObject(item) && item.cold === true && item.exited === true)) return null
    return { executionId, childId, runId, parentSessionId, endedAt }
  }

  /**
   * Whether one writer has really stopped.
   *
   * A dead process id alone proves nothing: the host has to name the same execution the occupation was
   * registered with, prove that its list has no missing entry (including every process recorded at
   * registration), show every listed process gone and say that the writer can be neither started nor
   * reactivated. Anything else is unknown - and a list that is absent or damaged is not an empty
   * list, neither in the host's answer nor in the processes a record of this gate was registered with.
   * The one exception is an explicitly marked, complete cold-release proof from the trusted host:
   * after a cold restart the old host process pid is gone, so the recorded process ids must match by
   * id but their old pids need not equal the new process's observed pid.
   */
  async function observeProcesses(record) {
    const table = await callHost(processesOf, selectorOf(record))
    const hasTable = isPlainObject(table.value)
    const expected = textOf(record?.actor?.executionId) || textOf(record?.executionId)
    const items = hasTable && Array.isArray(table.value.items) ? table.value.items : null
    const recorded = Array.isArray(record?.processes) ? record.processes : null
    const ownRecord = Number.isInteger(record?.schema) && record.schema >= RECORD_SCHEMA
    const readable = items !== null && items.every(isPlainObject)
      && (!ownRecord || (recorded !== null && recorded.every(isPlainObject)))
    const listed = readable ? items : []
    const processes = listed.map((item) => ({ id: textOf(item.id), pid: item.pid ?? null, status: statusOf(item) }))
    // An explicit cold marker from the trusted observer is only accepted with its complete verified
    // proof; anything marked cold but incomplete/mismatching fails closed instead of falling back.
    const coldMarked = hasTable && table.value.cold === true
    const coldRelease = coldMarked ? coldProcessReleaseOf(table.value, record, expected) : null
    const recordedList = Array.isArray(recorded) ? recorded : []
    const listedIds = listed.map((item) => textOf(item.id)).filter((id) => id !== '')
    const recordedIds = recordedList.map((item) => textOf(item.id)).filter((id) => id !== '')
    // With a valid cold proof the recorded process ids still have to match the observed ids one-to-one;
    // only the old host pid equality is skipped. Without it, the normal exact id+pid rule applies.
    const coldIdsMatch = recordedList.length === 0 || (
      recordedIds.length === recordedList.length
      && recordedIds.every((id) => listedIds.includes(id))
      && listedIds.every((id) => recordedIds.includes(id))
    )
    const normalProcessMismatch = recordedList.some((item) => !listed.some((other) => textOf(other.id) === textOf(item.id)
      && samePid(other.pid, item.pid)))
    const problems = []
    let state = 'stopped'
    if (table.problem !== '') {
      state = 'unknown'
      problems.push(table.problem)
    } else if (!hasTable) {
      state = 'unknown'
      problems.push('宿主没有给出这个写者的进程记录')
    } else if (items === null || !items.every(isPlainObject)) {
      state = 'unknown'
      problems.push('宿主给出的进程列表读不出来（缺项或形状不对）：不能确认这个写者的进程')
    } else if (ownRecord && (recorded === null || !recorded.every(isPlainObject))) {
      state = 'unknown'
      problems.push('这条写区占用登记的进程记录读不出来（缺项或形状不对）：不能确认它的进程')
    } else if (textOf(table.value.executionId) === ''
      || (expected !== '' && textOf(table.value.executionId) !== expected)) {
      state = 'unknown'
      problems.push('宿主给出的执行身份和登记时的那一次对不上，或没有给出')
    } else if (table.value.complete !== true) {
      state = 'unknown'
      problems.push('宿主没有证明这份进程列表是完整的')
    } else if (coldMarked && coldRelease === null) {
      state = 'unknown'
      problems.push('宿主给出的冷启释放证明不完整或和登记的写者身份对不上：不能按旧宿主进程已退出放行')
    } else if (coldRelease !== null ? !coldIdsMatch : normalProcessMismatch) {
      state = 'unknown'
      problems.push('进程列表里缺了登记时记下的进程')
    } else if (processes.some((item) => item.status === 'unknown')) {
      state = 'unknown'
      problems.push('有进程记录不带可核对的进程号')
    } else if (processes.some((item) => item.status === 'running')) {
      state = 'running'
    } else if (table.value.canStart !== false || table.value.canReactivate !== false) {
      state = 'unknown'
      problems.push('宿主没有证明这个写者不会再被启动或重新激活')
    }
    return {
      state,
      processes,
      problems,
      canStart: hasTable && typeof table.value.canStart === 'boolean' ? table.value.canStart : null,
      canReactivate: hasTable && typeof table.value.canReactivate === 'boolean' ? table.value.canReactivate : null,
      raw: {
        checked: processes,
        table: hasTable,
        complete: hasTable && table.value.complete === true,
        cold: coldRelease !== null
      }
    }
  }

  async function observeScene(record) {
    const changed = []
    for (const item of Array.isArray(record?.resources) ? record.resources : []) {
      const path = textOf(item?.path)
      if (path === '' || !isAbsolutePath(path)) {
        changed.push(`${String(item?.path)}（不是绝对路径）`)
        continue
      }
      let realPath
      try {
        realPath = await realPathOf(path)
      } catch (error) {
        changed.push(`${path}（${String(error?.message ?? error)}）`)
        continue
      }
      const identity = await identityOf(realPath)
      const identityChanged = textOf(item.identity) !== '' && identity !== textOf(item.identity)
      if (pathKey(realPath) !== pathKey(textOf(item.realPath)) || identityChanged) changed.push(path)
    }
    return { same: changed.length === 0, changed }
  }

  /** The execution the host itself attributes to the call that is asking, or the reason it cannot say. */
  async function observeSelf(facts) {
    const table = await callHost(processesOf, { ...selectorOf(facts), self: true })
    const hasTable = isPlainObject(table.value)
    return {
      source: SOURCE_HOST,
      observedAt: clock(),
      executionId: hasTable ? textOf(table.value.executionId) : '',
      complete: hasTable && table.value.complete === true,
      problems: table.problem !== '' ? [table.problem] : (hasTable ? [] : ['宿主没有给出当前调用的执行身份'])
    }
  }

  /** What the host knows about whether the operation behind one whole-phase occupation can still write. */
  async function observeOperation(record) {
    const answer = await callHost(operationOf, {
      ...selectorOf(record),
      occupationId: textOf(record.occupationId),
      version: record.version
    })
    const has = isPlainObject(answer.value)
    return {
      source: SOURCE_HOST,
      observedAt: clock(),
      executionId: has ? textOf(answer.value.executionId) : '',
      complete: has && answer.value.complete === true,
      state: has ? textOf(answer.value.state) : '',
      pending: has && Array.isArray(answer.value.pending) ? answer.value.pending : null,
      canResume: has && typeof answer.value.canResume === 'boolean' ? answer.value.canResume : null,
      problems: answer.problem !== ''
        ? [answer.problem]
        : (has ? [] : ['宿主没有给出这个操作是否已经终结的证据'])
    }
  }

  /** The envelope one module-level stop check asks the host for, answered from the same process facts. */
  async function stopCheck(request, observedAt) {
    const others = []
    for (const writer of Array.isArray(request?.writers) ? request.writers : []) {
      const attempt = writer.kind === 'attempt'
      const entity = attempt
        ? {
          kind: 'attempt',
          sliceId: textOf(writer.sliceId),
          planGeneration: writer.planGeneration,
          attemptId: textOf(writer.attemptId),
          taskId: textOf(writer.taskId),
          runId: textOf(writer.runId),
          executionId: textOf(writer.executionId)
        }
        : {
          kind: 'slice',
          sliceId: textOf(writer.sliceId),
          planGeneration: writer.planGeneration,
          runId: textOf(writer.pendingCheckRunId)
        }
      const answer = await observeProcesses({
        ...selectorOf({
          moduleDir: textOf(request?.moduleDir),
          sliceId: writer.sliceId,
          taskId: writer.taskId,
          attemptId: writer.attemptId,
          runId: attempt ? writer.runId : writer.pendingCheckRunId,
          executionId: writer.executionId
        }),
        executionId: textOf(writer.executionId),
        processes: []
      })
      let release
      if (answer.state === 'stopped' && answer.processes.length === 0 && writer.hasStart !== true) {
        release = {
          state: 'not-started', complete: true, raw: answer.raw, processes: [], canStart: false, canReactivate: false
        }
      } else if (answer.state === 'stopped') {
        release = {
          state: 'exited',
          complete: true,
          raw: answer.raw,
          processes: answer.processes.map((item) => ({ id: item.id, status: 'exited' })),
          canStart: false,
          canReactivate: false,
          allWritableProcessesExited: true
        }
      } else {
        release = {
          state: answer.state === 'running' ? 'running' : 'unknown',
          complete: false,
          raw: answer.raw,
          processes: answer.processes.map((item) => ({ id: item.id, status: item.status })),
          canStart: answer.canStart,
          canReactivate: answer.canReactivate,
          allWritableProcessesExited: false
        }
      }
      others.push({ ...entity, release })
    }
    return {
      requestId: textOf(request?.requestId),
      source: SOURCE_HOST,
      hostId: host,
      observedAt,
      raw: { writers: others.length, observedAt },
      others,
      target: null
    }
  }

  return async function observe(question) {
    const kind = textOf(question?.kind)
    const facts = withHostRefsOfFacts(isPlainObject(question?.facts) ? question.facts : {})
    const record = isPlainObject(question?.record) ? question.record : {}
    const observedAt = clock()
    try {
      if (kind === 'resources') {
        return { source: SOURCE_HOST, observedAt, ...(await observeResources(facts, question.self === true)) }
      }
      if (kind === 'self') return { source: SOURCE_HOST, observedAt, ...(await observeSelf(facts)) }
      if (kind === 'operation') return { source: SOURCE_HOST, observedAt, ...(await observeOperation(record)) }
      if (kind === 'processes') return { source: SOURCE_HOST, observedAt, ...(await observeProcesses(record)) }
      if (kind === 'permission') {
        const judged = await callHost(permission, facts)
        const valid = isPlainObject(judged.value) && typeof judged.value.valid === 'boolean' ? judged.value.valid : null
        const problems = []
        const addReason = (value) => {
          const reason = safePermissionReasonOf(value)
          if (reason === '' || problems.includes(reason) || problems.length >= PERMISSION_REASON_LIMIT) return
          problems.push(reason)
        }
        // Only a refused or undetermined answer may carry the host's reasons upward; a true answer
        // never exposes anything the host happened to attach beside it. The verdict itself is unchanged.
        if (valid !== true) {
          if (judged.problem !== '') addReason(judged.problem)
          for (const item of Array.isArray(judged.value?.problems) ? judged.value.problems : []) addReason(item)
        }
        return { source: SOURCE_HOST, observedAt, valid, problems }
      }
      if (kind === 'scene') return { source: SOURCE_HOST, observedAt, ...(await observeScene(record)) }
      if (kind === 'stop') {
        const answer = await callHost(stop, record)
        const delivered = isPlainObject(answer.value) && answer.value.delivered === true
        const problems = []
        if (answer.problem !== '') problems.push(answer.problem)
        else if (!isPlainObject(answer.value)) problems.push('宿主没有给出停写通知的结果')
        else if (!delivered && textOf(answer.value.problem) !== '') problems.push(textOf(answer.value.problem))
        return { source: SOURCE_HOST, observedAt, delivered, problems }
      }
      if (kind === 'stop-check') return await stopCheck(question.request, observedAt)
    } catch (error) {
      return { source: SOURCE_HOST, observedAt, problems: [`宿主写区观察失败：${String(error?.message ?? error)}`] }
    }
    return { source: SOURCE_HOST, observedAt, problems: [`不认识的写区观察种类：${kind || '未写'}`] }
  }
}

/* ------------------------------------------------------------------------------------------------
 * The gate.
 * ---------------------------------------------------------------------------------------------- */

/**
 * One gate over a shared registry and a host observer.
 * @param options - `{ registry, observe, now }`
 * @returns `{ claim, verify, requestStop, release }`; every answer is
 *   `{ ok, state, occupationId, version, resources, holders, problems }`
 */
export function createGitWriterGate({ registry = null, observe = null, now = null } = {}) {
  const clock = typeof now === 'function' ? now : () => new Date().toISOString()
  const authority = isPlainObject(registry?.authority) ? registry.authority : { installId: '', hostId: '' }

  /** Ask the host once; anything but a host-sourced answer is a problem, never a grant. */
  async function ask(question) {
    if (typeof observe !== 'function') return { problem: '没有安装可信宿主的写区观察（observe）', answer: null }
    // Every host question carries the normalized module reference when the caller gave a moduleDir but
    // no reference (stop requests, legacy holds, hold re-checks); the caller's object is not mutated.
    const asked = isPlainObject(question) && isPlainObject(question.facts)
      ? { ...question, facts: withHostRefsOfFacts(question.facts) }
      : question
    let answer
    try {
      answer = await observe(asked)
    } catch (error) {
      return { problem: `宿主写区观察失败：${String(error?.message ?? error)}`, answer: null }
    }
    if (!isPlainObject(answer)) return { problem: '宿主写区观察没有给出可读的结果', answer: null }
    const source = textOf(answer.source)
    if (source !== SOURCE_HOST) {
      return { problem: `写区观察的来源是「${source || '未写'}」，不是受信宿主：试验来源不能当作真实可写`, answer: null }
    }
    return { problem: '', answer }
  }

  /** Run one short critical section of the registry; a busy or broken authority is unknown. */
  async function inAuthority(work) {
    if (!isPlainObject(registry) || typeof registry.withAuthority !== 'function') {
      return { kind: 'unknown', problems: ['没有安装写区权威（registry）'] }
    }
    try {
      return await registry.withAuthority(work)
    } catch (error) {
      return { kind: 'unknown', problems: [`写区权威没能进入临界区：${String(error?.message ?? error)}`] }
    }
  }

  /** The resolved resources of one observation, with the problems of entries that cannot be read. */
  function resourcesOf(answer, problems) {
    const resources = []
    for (const item of Array.isArray(answer?.items) ? answer.items : []) {
      if (!isPlainObject(item) || !isAbsolutePath(textOf(item.path)) || !isAbsolutePath(textOf(item.realPath))) {
        problems.push('宿主给出的写区资源里有不是绝对路径的项')
        continue
      }
      resources.push({
        kind: textOf(item.kind) || 'root',
        path: resolveAbsolute(item.path),
        realPath: resolveAbsolute(item.realPath),
        identity: textOf(item.identity),
        gitCommon: textOf(item.gitCommon)
      })
    }
    return resources
  }

  /** Why the facts of one claim cannot be judged at all, or an empty string. */
  function factsProblemOf(facts) {
    if (!isPlainObject(facts)) return '没有给出写区申请的事实'
    const phase = textOf(facts.phase)
    const protocol = textOf(facts.protocol)
    if (!WRITER_PHASES.includes(phase)) return `写区申请的阶段不明（应为 ${WRITER_PHASES.join(' / ')}）`
    if (!WRITER_INTENTS.includes(textOf(facts.intent))) return `写区申请的意图不明（应为 ${WRITER_INTENTS.join(' / ')}）`
    if (!WRITER_PROTOCOLS.includes(protocol)) return `写区申请的协议不明（应为 ${WRITER_PROTOCOLS.join(' / ')}）`
    if (textOf(facts.requestId) === '') return '写区申请缺少登记重试键（requestId）'
    if (phase === 'register' && textOf(facts.attemptId) !== '' && textOf(facts.intent) !== 'integration') {
      return '登记阶段的写区申请不应带尝试编号（attemptId）'
    }
    if (phase !== 'register' && protocol === 'team-v2' && textOf(facts.attemptId) === '') {
      return `${phase} 阶段的写区申请缺少尝试编号（attemptId）`
    }
    const installation = facts.installation
    if (!isPlainObject(installation)
      || textOf(installation.installId) !== textOf(authority.installId)
      || textOf(installation.hostId) !== textOf(authority.hostId)) {
      return '写区申请的安装身份和这个权威不是同一个安装'
    }
    if (!isPlainObject(facts.authorization) || Object.keys(facts.authorization).length === 0) {
      return '写区申请没有带可核对的授权记录'
    }
    if (!isPlainObject(facts.actor) || textOf(facts.actor.sessionId) === '') return '写区申请缺少登记会话'
    if (!Array.isArray(facts.areas) || facts.areas.length === 0) return '写区申请没有给出要写的区域'
    if (Object.hasOwn(facts, 'priorOccupation') && facts.priorOccupation !== undefined
      && facts.priorOccupation !== null) {
      const prior = facts.priorOccupation
      if (!isPlainObject(prior)) return '严格恢复要核对的旧写区占用档案形状不对（应为对象）'
      if (textOf(prior.occupationId) === '' || textOf(prior.requestId) === ''
        || !Number.isInteger(prior.version) || prior.version < 1) {
        return '严格恢复要核对的旧写区占用档案缺少有效的占用编号、请求重试键或版本'
      }
      if (textOf(prior.requestId) === textOf(facts.requestId)) {
        return '严格恢复的新写区申请不能沿用旧占用的请求重试键：必须用新的登记请求'
      }
      if (textOf(facts.occupationId) !== '' || (facts.version !== undefined && facts.version !== null)) {
        return '严格恢复核对旧写区占用时不能同时按旧占用编号或版本续持重核：请用新的登记请求'
      }
      if (!holdFactsOf(facts)) return '核对旧写区占用的约束只能用于登记新的整段写区占用'
    }
    return ''
  }

  /** Whether these facts ask for a whole-phase occupation of their own. */
  function holdFactsOf(facts) {
    return textOf(facts?.phase) === 'register' && HOLD_INTENTS.has(textOf(facts?.intent))
  }

  /**
   * Everything one isolated write claim needs from the host and the real file system.
   *
   * The trusted isolation proof replaces the shared source work tree as the area this claim occupies;
   * the source work trees become a read-only guard. Every declared domain path is resolved for real
   * (a link or junction that leads elsewhere is refused), the Git metadata directory is re-read from
   * Git itself and checked to live inside the writer's own roots, the host has to report exactly the
   * declared write resources and a complete, covered process table, and the permission observation
   * has to be the same bounded isolated execution the module-record admission accepted.
   */
  async function prepareIsolation(facts) {
    const fail = (problems) => ({
      problems: [].concat(problems).filter((item) => textOf(item) !== ''),
      resources: [],
      processes: [],
      executionId: '',
      digest: ''
    })
    const parsed = isolationOfGateFacts({ isolation: facts.isolation })
    if (parsed.problem !== '') return fail([parsed.problem])
    const proof = parsed.proof
    const bindingProblem = isolationBindingProblemOf(proof, facts)
    if (bindingProblem !== '') return fail([bindingProblem])
    if (textOf(proof.installId) !== textOf(authority.installId)
      || textOf(proof.hostId) !== textOf(authority.hostId)) {
      return fail(['隔离证明的宿主或安装身份和这个写区权威不是同一个'])
    }
    const sourceRoots = (Array.isArray(facts.areas) ? facts.areas : [])
      .map((item) => resolveAbsolute(textOf(item))).filter((item) => item !== '')
    const guardRoots = [...sourceRoots]
    if (textOf(proof.interruption?.areaRoot) !== ''
      && !guardRoots.some((root) => pathKey(root) === pathKey(proof.interruption.areaRoot))) {
      guardRoots.push(resolveAbsolute(proof.interruption.areaRoot))
    }
    const sourceProblem = isolationSourceDisjointProblemOf(proof, guardRoots)
    if (sourceProblem !== '') return fail([sourceProblem])
    // Every declared path has to be its own real path: an alias or link resolving elsewhere cannot be
    // an independent write domain.
    const problems = []
    const domainPaths = isolationDomainPathsOf(proof.domain)
    for (const item of domainPaths) {
      let real
      try {
        real = await realPathOf(resolveAbsolute(item.path))
      } catch (error) {
        problems.push(`隔离写域的${item.label} ${item.path} 无法解析真实路径：${String(error?.message ?? error)}`)
        continue
      }
      if (pathKey(real) !== pathKey(item.path)) {
        problems.push(`隔离写域的${item.label} ${item.path} 实际指向 ${real}（路径别名或链接），不能算独立写域`)
      }
    }
    // The Git metadata directory is re-read from Git itself and must live inside the writer's own
    // writable roots: a linked work tree sharing a common .git is not independent metadata.
    let gitCommon = ''
    try {
      const common = await gitCommonOf(proof.domain.realRoot)
      if (common.problem !== '') problems.push(common.problem)
      else if (common.value === '') problems.push('隔离写域不是可识别的 Git 工作区：认不出它的 Git 元数据目录')
      else gitCommon = common.value
    } catch (error) {
      problems.push(`认不出隔离写域的 Git 元数据目录：${String(error?.message ?? error)}`)
    }
    if (gitCommon !== '' && pathKey(gitCommon) !== pathKey(proof.domain.gitCommon)) {
      problems.push(`隔离证明里的 Git 元数据目录（${proof.domain.gitCommon}）不是这个写区真实的公共目录（${gitCommon}）`)
    }
    if (problems.length > 0) return fail(problems)
    const permission = await ask({ kind: 'permission', facts })
    if (permission.problem !== '') return fail([permission.problem])
    if (permission.answer.valid !== true) {
      for (const item of Array.isArray(permission.answer.problems) ? permission.answer.problems : []) problems.push(String(item))
      problems.push(permission.answer.valid === false
        ? '宿主判定这次写区申请的授权已经无效'
        : '宿主无法核实这次写区申请的授权：状态未知，不授写')
      return fail(problems)
    }
    // Ask the host about the isolated execution's own roots, outputs, caches, temporary files and
    // processes; the shared source tree is deliberately not passed as a writable area here.
    const seen = await ask({ kind: 'resources', facts: { ...facts, areas: proof.domain.writableRoots } })
    if (seen.problem !== '') return fail([...problems, seen.problem])
    for (const item of Array.isArray(seen.answer.problems) ? seen.answer.problems : []) problems.push(String(item))
    const executionId = textOf(seen.answer.executionId)
    if (executionId === '') problems.push('宿主没有给出这次执行的身份（executionId）')
    if (executionId !== '' && executionId !== proof.processes.executionId) {
      problems.push('宿主观察到的执行身份和隔离证明里的派生进程覆盖对不上')
    }
    const presented = textOf(facts.actor.executionId)
    if (presented !== '' && presented !== executionId) problems.push('请求里的执行身份和宿主观察到的不一致')
    if (seen.answer.complete !== true) {
      problems.push('宿主没有证明这次隔离执行能写的资源只有这些：范围外文件、缓存或子进程写入风险无法排除，不授写')
    }
    if (textOf(facts.protocol) === 'team-v2' && seen.answer.writeConstrained !== true) {
      problems.push('没有全路径写约束的证明：不授交付协议的写权；这道边界也不是操作系统写锁')
    }
    const rawUncovered = Array.isArray(seen.answer.uncovered) ? seen.answer.uncovered : null
    const readableUncovered = rawUncovered !== null
      && rawUncovered.every((item) => typeof item === 'string' && item.trim() !== '')
    if (!readableUncovered) {
      problems.push('宿主给出的未覆盖写通道清单读不出来（缺项或形状不对）：不能当作全部覆盖，不授写')
    } else if (rawUncovered.length > 0) {
      problems.push(`还有没覆盖的写通道：${rawUncovered.map((item) => item.trim()).join('、')}`)
    }
    const listed = Array.isArray(seen.answer.processes) ? seen.answer.processes : null
    const readable = listed !== null && listed.every(isPlainObject)
    if (!readable) problems.push('宿主给出的进程列表读不出来（缺项或形状不对）：停写时无从核对')
    const processes = readable
      ? listed.map((item) => ({ id: textOf(item.id), pid: item.pid ?? null, role: textOf(item.role) }))
      : []
    if (!readable || processes.length === 0) {
      problems.push('宿主没有给出这次执行的进程：停写时无从核对')
    } else if (seen.answer.processesComplete !== true) {
      problems.push('宿主没有证明这次执行的进程列表是完整的（可能缺项，或没有给出执行身份）：停写时无从核对')
    }
    // The host's own observed resources have to be exactly the domain the isolation proof names.
    const observed = resourcesOf(seen.answer, problems)
    const observedRoots = [...new Set(observed.filter((item) => item.kind === 'root').map((item) => pathKey(item.realPath)))].sort()
    const declaredRoots = [...new Set(proof.domain.writableRoots.map(pathKey))].sort()
    if (JSON.stringify(observedRoots) !== JSON.stringify(declaredRoots)) {
      problems.push('宿主观察到的可写根和隔离证明的可写根对不上')
    }
    const groupChecks = [
      ['output', proof.domain.outputRoots, '输出区'],
      ['cache', proof.domain.cacheRoots, '缓存区'],
      ['temp', proof.domain.tempRoots, '临时区']
    ]
    for (const [kind, declared, label] of groupChecks) {
      const seenKeys = [...new Set(observed.filter((item) => item.kind === kind).map((item) => pathKey(item.realPath)))].sort()
      const declaredKeys = [...new Set(declared.map(pathKey))].sort()
      if (JSON.stringify(seenKeys) !== JSON.stringify(declaredKeys)) {
        problems.push(`宿主观察到的${label}和隔离证明对不上`)
      }
    }
    const observedGit = [...new Set(observed.filter((item) => item.kind === 'git-common').map((item) => pathKey(item.realPath)))]
    if (observedGit.some((key) => key !== pathKey(proof.domain.gitCommon))) {
      problems.push('宿主观察到的 Git 元数据目录和隔离证明对不上')
    }
    if (problems.length > 0) return fail(problems)
    // The source work trees (and the interruption area when it is outside them) are held as a
    // read-only guard: a plain writer, a candidate freeze, a revert or the old path touching them
    // conflicts with this isolated occupation, while two isolated writers of the same module share it.
    const guardResources = []
    for (const root of guardRoots) {
      const real = await realPathOf(root)
      guardResources.push({
        kind: 'source-root', path: root, realPath: real, identity: await identityOf(real), gitCommon: ''
      })
      let common = ''
      try {
        common = (await gitCommonOf(root)).value
      } catch {
        common = ''
      }
      if (common !== '' && !guardResources.some((item) => item.kind === 'source-git-common'
        && pathKey(item.realPath) === pathKey(common))) {
        guardResources.push({
          kind: 'source-git-common', path: common, realPath: common, identity: await identityOf(common), gitCommon: ''
        })
      }
    }
    return {
      problems: [],
      resources: observed.map((item) => ({
        kind: item.kind || 'root',
        path: item.path,
        realPath: item.realPath,
        identity: item.identity,
        gitCommon: item.gitCommon
      })),
      processes,
      executionId,
      digest: authorizationDigestOf(facts.authorization),
      isolation: proof,
      guardResources
    }
  }

  /**
   * Everything one integration-only whole-area occupation needs.
   *
   * An integration hold is not a writer claim and not a shared-area hold: it may only occupy the
   * pre-registered non-primary Git integration workspace the Slice names, exactly as the trusted
   * integration isolation proof declares it. The caller cannot widen that area: every declared domain
   * path has to stay inside the registered root, the root has to be disjoint from the primary and every
   * other registered workspace, and the proof has to bind the live received integrator attempt, the
   * module generation, the common baseline and the user authorization. The physical and host checks
   * are the same as for one isolated claim; the source guard is not taken (only the target is held).
   */
  async function prepareIntegrationHold(facts) {
    const fail = (problems) => ({
      problems: [].concat(problems).filter((item) => textOf(item) !== ''),
      resources: [],
      processes: [],
      executionId: '',
      digest: ''
    })
    if (textOf(facts.protocol) !== 'team-v2') return fail(['整合专用占用只用于交付协议 V2 的片'])
    const parsed = isolationProofOf(facts.integrationProof)
    if (parsed.problem !== '') return fail([`整合区受信隔离证明读不出来：${parsed.problem}`])
    const proof = parsed.proof
    if (textOf(proof.installId) !== textOf(authority.installId) || textOf(proof.hostId) !== textOf(authority.hostId)) {
      return fail(['整合区隔离证明的宿主或安装身份和这个写区权威不是同一个'])
    }
    if (proof.interruption !== null) return fail(['整合区隔离证明不能绑定挂起插队记录'])
    if (!isPlainObject(facts.integrationAuthorization)
      || authorizationDigestOf(facts.integrationAuthorization) !== proof.authorizationDigest) {
      return fail(['宿主给出的独立整合作业授权（integrationAuthorization）和整合区隔离证明绑定的授权不一致'])
    }
    if (!isPlainObject(facts.integration)) return fail(['整合专用占用缺少受信整合目标事实（integration）'])
    const target = facts.integration
    const root = resolveAbsolute(textOf(target.root))
    if (root === '' || pathKey(root) !== pathKey(proof.domain.realRoot)) {
      return fail(['整合占用目标根和隔离证明的真实根不一致'])
    }
    const otherRoots = (Array.isArray(target.otherRoots) ? target.otherRoots : [])
      .map((item) => resolveAbsolute(textOf(item))).filter((item) => item !== '')
    const primaryRoot = resolveAbsolute(textOf(target.primaryRoot))
    if (primaryRoot === '' || otherRoots.length === 0 || !otherRoots.some((item) => pathKey(item) === pathKey(primaryRoot))) {
      return fail(['整合占用缺少主工作区根或与其他已登记工作区的边界：不能证明只占已登记的非主整合区'])
    }
    if (pathKey(root) === pathKey(primaryRoot)) return fail(['整合专用占用不能把用户主工作区当目标'])
    // A caller cannot widen the write area: every path of the proof domain stays inside the registered
    // integration root, and that area may not overlap the primary or any other registered workspace.
    for (const item of isolationDomainPathsOf(proof.domain)) {
      if (!isInside(item.path, root)) {
        return fail([`整合区隔离证明把${item.label}（${item.path}）扩到了预登记整合区根（${root}）之外：不准由调用者扩大写区`])
      }
    }
    const disjoint = isolationSourceDisjointProblemOf(proof, otherRoots)
    if (disjoint !== '') return fail([`整合写域不能和主区或其他已登记工作区重叠：${disjoint}`])
    // Reuse the physical path / Git metadata / permission / coverage / process checks of one isolated
    // claim against the integration area. The synthetic view only gives prepareIsolation the binding
    // fields of the proof; its source guard is discarded below.
    const synthetic = {
      ...facts,
      phase: 'register',
      isolation: proof,
      requestId: proof.requestId,
      attemptId: proof.attemptId,
      taskId: proof.taskId,
      baselineDigest: proof.inputDigest,
      actor: { ...(isPlainObject(facts.actor) ? facts.actor : {}), sessionId: proof.session },
      areas: otherRoots
    }
    const base = await prepareIsolation(synthetic)
    if (base.problems.length > 0) return base
    return {
      ...base,
      isolation: undefined,
      guardResources: [],
      integrationProof: proof,
      integration: {
        root,
        workspace: textOf(target.workspace),
        primaryRoot,
        otherRoots
      }
    }
  }

  /** Everything a claim needs from the host before it may touch the registry. */
  async function prepare(facts) {
    const problem = factsProblemOf(facts)
    if (problem !== '') return { problems: [problem], resources: [], processes: [], executionId: '', digest: '' }
    if (textOf(facts.intent) === 'integration') return await prepareIntegrationHold(facts)
    if (isPlainObject(facts) && facts.isolation !== undefined && facts.isolation !== null) {
      return await prepareIsolation(facts)
    }
    const permission = await ask({ kind: 'permission', facts })
    if (permission.problem !== '') return { problems: [permission.problem], resources: [], processes: [], executionId: '', digest: '' }
    const permissionProblems = Array.isArray(permission.answer.problems) ? [...permission.answer.problems] : []
    if (permission.answer.valid !== true) {
      permissionProblems.push(permission.answer.valid === false
        ? '宿主判定这次写区申请的授权已经无效'
        : '宿主无法核实这次写区申请的授权：状态未知，不授写')
    }
    const seen = await ask({ kind: 'resources', facts, ...(holdFactsOf(facts) ? { self: true } : {}) })
    if (seen.problem !== '') return { problems: [seen.problem], resources: [], processes: [], executionId: '', digest: '' }
    const problems = permissionProblems
    for (const item of Array.isArray(seen.answer.problems) ? seen.answer.problems : []) problems.push(String(item))
    const resources = resourcesOf(seen.answer, problems)
    if (resources.length === 0) problems.push('宿主没有给出这次执行实际能写的资源')
    const executionId = textOf(seen.answer.executionId)
    if (executionId === '') problems.push('宿主没有给出这次执行的身份（executionId）')
    const presented = textOf(facts.actor.executionId)
    if (presented !== '' && presented !== executionId) problems.push('请求里的执行身份和宿主观察到的不一致')
    if (seen.answer.complete !== true) {
      problems.push('宿主没有证明这次执行能写的资源只有这些：范围外文件、缓存或子进程写入风险无法排除，不授写')
    }
    // The gate reads the conclusion list itself: an absent or damaged list is not "nothing uncovered".
    const rawUncovered = Array.isArray(seen.answer.uncovered) ? seen.answer.uncovered : null
    const readableUncovered = rawUncovered !== null
      && rawUncovered.every((item) => typeof item === 'string' && item.trim() !== '')
    if (!readableUncovered) {
      problems.push('宿主给出的未覆盖写通道清单读不出来（缺项或形状不对）：不能当作全部覆盖，不授写')
    }
    const uncovered = readableUncovered ? rawUncovered.map((item) => item.trim()) : []
    if (uncovered.length > 0) problems.push(`还有没覆盖的写通道：${uncovered.join('、')}`)
    if (textOf(facts.protocol) === 'team-v2' && seen.answer.writeConstrained !== true) {
      problems.push('没有全路径写约束的证明：不授交付协议的写权；这道边界也不是操作系统写锁')
    }
    // The gate reads the answer itself: a list that is absent or damaged is not an empty list, whatever
    // produced the answer.
    const listed = Array.isArray(seen.answer.processes) ? seen.answer.processes : null
    const readable = listed !== null && listed.every(isPlainObject)
    if (!readable) problems.push('宿主给出的进程列表读不出来（缺项或形状不对）：停写时无从核对')
    const processes = readable
      ? listed.map((item) => ({ id: textOf(item.id), pid: item.pid ?? null, role: textOf(item.role) }))
      : []
    // A whole-phase occupation is judged at its end against the host's termination evidence, so an
    // execution that has no process of its own yet is allowed as long as the host proves the list
    // complete; every other claim still has to name the processes it will be checked against.
    const named = readable && (processes.length > 0 || (holdFactsOf(facts) && seen.answer.processesComplete === true))
    if (!named) problems.push('宿主没有给出这次执行的进程：停写时无从核对')
    else if (seen.answer.processesComplete !== true) {
      problems.push('宿主没有证明这次执行的进程列表是完整的（可能缺项，或没有给出执行身份）：停写时无从核对')
    }
    return { problems, resources, processes, executionId, digest: authorizationDigestOf(facts.authorization) }
  }

  /** The module-level stop check of a delivery-protocol holder, or the reason it does not pass. */
  async function moduleStopProblemOf(record) {
    let module
    try {
      module = await readModule(textOf(record.moduleDir))
    } catch (error) {
      return `读不到模块记录（${String(error?.message ?? error)}）：不能确认这个写者已停`
    }
    let stop
    try {
      stop = await writerStopCheckOf({
        module,
        moduleDir: textOf(record.moduleDir),
        sliceId: textOf(record.sliceId),
        hostEvidence: (request) => observe({ kind: 'stop-check', request }),
        now: clock()
      })
    } catch (error) {
      return `模块记录的停写核对失败（${String(error?.message ?? error)}）：状态未知`
    }
    if (stop.ok !== true) {
      const problems = Array.isArray(stop.problems) ? stop.problems : []
      return `模块记录还没停写：${problems.join('；') || '有写者没有退出证明'}`
    }
    return ''
  }

  /** A short name of one pending entry of an operation, for the sentence a person reads. */
  function pendingLabelOf(item) {
    if (isPlainObject(item)) return textOf(item.id) || textOf(item.kind) || textOf(item.pid) || '未命名'
    return textOf(item) || String(item ?? '未命名')
  }

  /**
   * Whether the host's knowledge proves that the operation behind one whole-phase occupation can no
   * longer write: it has ended, or its write capability was withdrawn.
   *
   * Process facts alone never prove that, and neither does the fact that the holder is the one
   * asking: an asynchronous task of the same process, an unfinished write-back, evidence that does
   * not cover the whole operation and an operation that could still be resumed all keep the
   * occupation. No process is ever set aside because it is the one this gate runs in.
   * @returns `{ state: 'stopped' | 'running' | 'unknown', problems }`
   */
  function terminalStateOf(answer, record) {
    if (!isPlainObject(answer)) return { state: 'unknown', problems: ['宿主没有给出这个操作是否已经终结的证据'] }
    const expected = textOf(record.actor?.executionId)
    const seen = textOf(answer.executionId)
    if (seen === '' || expected === '' || seen !== expected) {
      return { state: 'unknown', problems: [`宿主给出的执行身份（${seen || '没有给出'}）和登记占用的那一次对不上`] }
    }
    if (answer.complete !== true) {
      return { state: 'unknown', problems: ['宿主没有证明这份终结证据覆盖了这个操作的全部进程、异步任务和写通道'] }
    }
    const state = textOf(answer.state)
    if (!OPERATION_STATES.has(state)) {
      return { state: 'unknown', problems: [`宿主给出的操作状态「${state || '没有给出'}」不是可核对的状态`] }
    }
    if (!Array.isArray(answer.pending)) {
      return { state: 'unknown', problems: ['宿主没有给出这个操作还在进行的写入清单'] }
    }
    if (answer.pending.length > 0) {
      return { state: 'running', problems: [`这个操作还有没结束的写入（${answer.pending.map(pendingLabelOf).join('、')}）`] }
    }
    if (answer.canResume !== false) {
      return { state: 'running', problems: ['宿主没有证明这个操作不能被继续或恢复'] }
    }
    if (!OPERATION_TERMINAL.has(state)) {
      return { state: 'running', problems: ['宿主说这个操作还在运行'] }
    }
    return { state: 'stopped', problems: [] }
  }

  /** The archived whole-phase occupation a strict recovery must settle before a new hold opens. */
  function priorOccupationOf(facts) {
    const raw = facts?.priorOccupation
    if (raw === undefined || raw === null) return null
    return {
      occupationId: textOf(raw.occupationId),
      requestId: textOf(raw.requestId),
      version: Number.isInteger(raw.version) ? raw.version : null
    }
  }

  /**
   * Why the archived old occupation does not match the trusted context of this claim, or ''.
   *
   * Only the occupation id, retry key and version come from the recovery archive. Module, Slice, plan
   * generation, intent, protocol and the write-area scope are compared with what the trusted caller and
   * the host observed for this claim: an archived identity alone can never widen or redirect the check.
   */
  function priorContextProblemOf(record, facts, base, prior) {
    if (!isHoldRecord(record)) {
      return '严格恢复指定的旧写区占用在权威记录里不是一条整段写区占用'
    }
    if (textOf(record.requestId) !== prior.requestId) {
      return `严格恢复指定的旧写区占用档案里的请求重试键（${prior.requestId}）和权威记录对不上`
    }
    if (!Number.isInteger(record.version) || prior.version === null || record.version < prior.version) {
      return `严格恢复指定的旧写区占用档案版本（${String(prior.version)}）比权威记录的版本（${String(record.version)}）还新或读不出来`
    }
    const recordedModule = moduleDirKeyOf(record.moduleDir)
    if (recordedModule === '' || recordedModule !== moduleDirKeyOf(facts.moduleDir)) {
      return '严格恢复指定的旧写区占用登记的模块目录和这次可信上下文对不上'
    }
    if (textOf(record.sliceId) === '' || textOf(record.sliceId) !== textOf(facts.sliceId)) {
      return '严格恢复指定的旧写区占用登记的片和这次可信上下文对不上'
    }
    const generation = generationOf(facts)
    if (generation === null || recordGenerationOf(record) !== generation) {
      return '严格恢复指定的旧写区占用登记的计划代次和这次可信上下文对不上'
    }
    if (textOf(record.intent) !== textOf(facts.intent)) {
      return '严格恢复指定的旧写区占用登记的意图和这次可信上下文对不上'
    }
    if (textOf(record.protocol) !== textOf(facts.protocol)) {
      return '严格恢复指定的旧写区占用登记的协议和这次可信上下文对不上'
    }
    const held = recordResourcesOf(record)
    if (held === null || held.length === 0) {
      return '严格恢复指定的旧写区占用登记的写区范围读不出来'
    }
    const before = held.map(resourceKeyOf).sort().join('\n')
    const now = base.resources.map(resourceKeyOf).sort().join('\n')
    if (before === '' || before !== now) {
      return '严格恢复指定的旧写区占用登记的写区范围和这次可信上下文里的模块写区对不上'
    }
    return ''
  }

  /**
   * Why a retired old occupation has no explicit settlement, or ''.
   *
   * A record that is gone is only accepted as retired when it carries the authority's own explicit
   * settlement: a parsable `releasedAt` or a `supersededBy` naming another occupation, and a version that
   * moved past the archived version. A bare `gone` flag or `retiredAt` (a fresh occupation retired before
   * anything was handed to a writer) is not a settlement of the old execution.
   */
  function priorSettlementProblemOf(record, prior) {
    if (textOf(record.state) !== STATE_GONE) return ''
    const releasedAt = textOf(record.releasedAt)
    const supersededBy = textOf(record.supersededBy)
    const released = releasedAt !== '' && Number.isFinite(Date.parse(releasedAt))
    const superseded = supersededBy !== '' && supersededBy !== textOf(record.occupationId)
    if (!released && !superseded) {
      return `严格恢复指定的旧写区占用已不在册，但没有正规释放或接管退役的结清事实：${holderLabelOf(record)}`
    }
    if (!Number.isInteger(record.version) || prior.version === null || record.version <= prior.version) {
      return '严格恢复指定的旧写区占用虽然已退役，但记录版本没有从档案版本前进：结清记录对不上'
    }
    return ''
  }

  /** A stable identity of one retired old record, so its outside-lock proof names exactly that snapshot. */
  function priorSignatureOf(record) {
    return JSON.stringify([
      textOf(record.occupationId), record.version, textOf(record.state),
      textOf(record.releasedAt), textOf(record.supersededBy), textOf(record.actor?.executionId)
    ])
  }

  /** The termination evidence of one whole-phase occupation, or the reason it does not let go. */
  async function operationProofOf(record, verb) {
    const label = holderLabelOf(record)
    const operation = await ask({ kind: 'operation', record })
    if (operation.problem !== '') return { state: 'unknown', problems: [`${label}：${operation.problem}：不${verb}`] }
    const terminal = terminalStateOf(operation.answer, record)
    if (terminal.state === 'stopped') return terminal
    return { state: terminal.state, problems: [`${label}：${terminal.problems.join('；')}：不${verb}`] }
  }

  /**
   * Why a process answer about a whole-phase occupation cannot be read as it stands, or an empty
   * string. A list that is absent or damaged is not an empty list, and a list whose entries
   * contradict the state the answer claims is not evidence.
   */
  function processAnswerProblemOf(answer) {
    if (!Array.isArray(answer?.processes) || !answer.processes.every(isPlainObject)) {
      return '宿主给出的进程列表读不出来（缺项或形状不对）'
    }
    const statuses = answer.processes.map((item) => textOf(item.status))
    if (statuses.some((status) => !['exited', 'running', 'unknown'].includes(status))) {
      return '宿主给出的进程状态不是可核对的状态'
    }
    const state = textOf(answer.state)
    if (state === 'stopped' && statuses.some((status) => status !== 'exited')) {
      return '宿主说进程都已退出，列表里却有不是已退出的进程'
    }
    if (state === 'running' && !statuses.includes('running')) {
      return '宿主说有进程还在运行，列表里却没有运行中的进程'
    }
    return ''
  }

  /**
   * Whether one holder has really stopped: processes gone, scene unchanged, module records clear.
   *
   * A whole-phase occupation is only ever set aside when the host's termination evidence says its
   * operation has ended or had its write capability withdrawn. An operation that is still taking
   * snapshots, publishing, reverting or recovering is never replaced on the strength of a process
   * answer, however that answer was reached.
   */
  async function proofOf(record) {
    const label = holderLabelOf(record)
    if (isHoldRecord(record)) {
      const terminal = await operationProofOf(record, '接管')
      if (terminal.state !== 'stopped') return terminal
    }
    const processes = await ask({ kind: 'processes', record })
    if (processes.problem !== '') return { state: 'unknown', problems: [`${label}：${processes.problem}`] }
    if (isHoldRecord(record)) {
      const unreadable = processAnswerProblemOf(processes.answer)
      if (unreadable !== '') return { state: 'unknown', problems: [`${label}：${unreadable}：不接管`] }
    }
    if (textOf(processes.answer.state) === 'running') {
      const running = (Array.isArray(processes.answer.processes) ? processes.answer.processes : [])
        .filter((item) => textOf(item?.status) === 'running')
        .map((item) => textOf(item.id) || '未命名进程')
      return { state: 'running', problems: [`${label} 的进程还在运行（${running.join('、')}）：不交接`] }
    }
    const scene = await ask({ kind: 'scene', record })
    if (scene.problem !== '') return { state: 'unknown', problems: [`${label}：${scene.problem}`] }
    const changed = (Array.isArray(scene.answer.changed) ? scene.answer.changed : []).map((item) => String(item))
    if (scene.answer.same !== true || changed.length > 0) {
      return { state: 'unknown', problems: [`${label} 的写区现场和登记时不一样了（${changed.join('、') || '无法核实'}）：先核对现场`] }
    }
    if (textOf(processes.answer.state) !== 'stopped') {
      const problems = Array.isArray(processes.answer.problems) ? processes.answer.problems : []
      return { state: 'unknown', problems: [`${label}：${problems.join('；') || '宿主没有证明它的进程都已退出且不会再启动'}`] }
    }
    if (textOf(record.protocol) === 'team-v2' && textOf(record.moduleDir) !== '' && !recordIsIsolated(record)) {
      const moduleProblem = await moduleStopProblemOf(record)
      if (moduleProblem !== '') return { state: 'unknown', problems: [`${label}：${moduleProblem}`] }
    }
    return { state: 'stopped', problems: [] }
  }

  async function proofsOf(records) {
    const proofs = []
    for (const record of records) proofs.push(await proofOf(record))
    return proofs
  }

  /**
   * Whether a formally retired old occupation's own execution is really over.
   *
   * The explicit settlement fields only say the gate retired the record; they do not say that the
   * operation behind it, including every child process and asynchronous write it had, can no longer
   * write. The same trusted host facts that end a takeover are asked for this exact record: the
   * operation with the same execution identity has to be ended or withdrawn with nothing pending and no
   * resume, and the complete process table has to show every recorded process of it gone and neither
   * startable nor reactivatable. A host that cannot observe the old operation or its P4 child leaves
   * this unknown.
   */
  async function retiredSettlementProofOf(record) {
    const label = holderLabelOf(record)
    const terminal = await operationProofOf(record, '确认旧操作已经结束')
    if (terminal.state !== 'stopped') return terminal
    const recorded = Array.isArray(record?.processes) ? record.processes : null
    if (recorded === null || !recorded.every(isPlainObject)) {
      return {
        state: 'unknown',
        problems: [`${label}：旧占用登记时没有可核对的进程清单：不能确认旧进程及子进程都已退出`]
      }
    }
    const processes = await ask({ kind: 'processes', record })
    if (processes.problem !== '') return { state: 'unknown', problems: [`${label}：${processes.problem}`] }
    const unreadable = processAnswerProblemOf(processes.answer)
    if (unreadable !== '') return { state: 'unknown', problems: [`${label}：${unreadable}：不确认旧占用已结清`] }
    if (textOf(processes.answer.state) === 'running') {
      const running = (Array.isArray(processes.answer.processes) ? processes.answer.processes : [])
        .filter((item) => textOf(item?.status) === 'running')
        .map((item) => textOf(item.id) || '未命名进程')
      return { state: 'running', problems: [`${label} 的旧进程还在运行（${running.join('、')}）：不确认旧占用已结清`] }
    }
    if (textOf(processes.answer.state) !== 'stopped') {
      const problems = Array.isArray(processes.answer.problems) ? processes.answer.problems : []
      return {
        state: 'unknown',
        problems: [`${label}：${problems.join('；') || '宿主没有证明旧进程都已退出且不会再启动'}：不确认旧占用已结清`]
      }
    }
    return { state: 'stopped', problems: [] }
  }

  /**
   * Whether the hold of one whole-phase occupation may be retired by the call that is asking.
   *
   * The host has to attribute this very call to the execution the occupation was registered with, its
   * termination evidence has to say that this operation has ended or had its write capability
   * withdrawn, and every process it lists has to be gone. Anything else keeps the occupation: no
   * process is set aside because it is the one this gate runs in.
   */
  async function holdProofOf(record, facts) {
    const label = holderLabelOf(record)
    // An integration occupation binds its real job execution: the host attributes the releasing call
    // to the execution recorded in the trusted integration proof (the same one that took the hold).
    // A real host's self observation ignores a caller-supplied executionId and answers about the caller;
    // a controlled host answers for the bound job identity.
    const selfFacts = isPlainObject(record?.integrationProof?.processes)
      ? {
        ...facts,
        executionId: textOf(record.integrationProof.processes.executionId),
        actor: {
          ...(isPlainObject(facts?.actor) ? facts.actor : {}),
          executionId: textOf(record.integrationProof.processes.executionId)
        }
      }
      : facts
    const self = await ask({ kind: 'self', facts: selfFacts })
    if (self.problem !== '') return { state: 'unknown', problems: [`${label}：${self.problem}`] }
    const expected = textOf(record.actor?.executionId)
    const seen = textOf(self.answer.executionId)
    if (self.answer.complete !== true || seen === '' || expected === '' || seen !== expected) {
      return {
        state: 'unknown',
        problems: [`${label}：宿主没有证明这次调用就是登记占用的那个执行（${seen || '没有给出执行身份'}）：不能由别的调用收尾`]
      }
    }
    const terminal = await operationProofOf(record, '释放')
    if (terminal.state !== 'stopped') return terminal
    const processes = await ask({ kind: 'processes', record })
    if (processes.problem !== '') return { state: 'unknown', problems: [`${label}：${processes.problem}`] }
    const unreadable = processAnswerProblemOf(processes.answer)
    if (unreadable !== '') return { state: 'unknown', problems: [`${label}：${unreadable}：不释放`] }
    if (textOf(processes.answer.state) === 'running') {
      const running = (Array.isArray(processes.answer.processes) ? processes.answer.processes : [])
        .filter((item) => textOf(item?.status) === 'running')
        .map((item) => textOf(item.id) || '未命名进程')
      return { state: 'running', problems: [`${label} 的进程还在运行（${running.join('、')}）：不释放`] }
    }
    if (textOf(processes.answer.state) !== 'stopped') {
      const problems = Array.isArray(processes.answer.problems) ? processes.answer.problems : []
      return { state: 'unknown', problems: [`${label}：${problems.join('；') || '宿主没有证明它的进程都已退出且不会再启动'}`] }
    }
    return { state: 'stopped', problems: [] }
  }

  /**
   * Why a claim that presents an occupation cannot act on it, or an empty string.
   *
   * A whole-phase occupation is only ever re-checked with the identity and the version the authority
   * issued for this very request: a bare retry key or a hand-filled identifier is not a holder.
   */
  function presentedProblemOf(record, facts) {
    const hold = isHoldRecord(record)
    const occupationId = textOf(facts.occupationId)
    const version = facts.version
    const hasVersion = version !== undefined && version !== null
    if (hold && textOf(facts.phase) !== 'register') {
      return '整段写区占用只能在登记阶段带占用编号和版本重核：不按派发步骤续持'
    }
    if (occupationId === '' && !hasVersion) {
      return hold ? '整段写区占用必须带占用编号和版本重核：不能只凭请求重试键重入' : ''
    }
    if (occupationId !== textOf(record.occupationId)) {
      return '给出的占用编号不是这个请求在册的那一条：不采信裸编号'
    }
    if (!Number.isInteger(version) || version !== record.version) {
      return `写区占用的版本已经是 ${record.version}，不是给出的 ${String(version)}：重核不通过`
    }
    return ''
  }

  /** Why a retry key whose whole-phase occupation is already gone cannot open a new one, or an empty string. */
  function stoppedKeyProblemOf(records, facts) {
    const requestId = textOf(facts.requestId)
    const session = textOf(facts.actor?.sessionId)
    const gone = records.find((record) => textOf(record.state) === STATE_GONE
      && isHoldRecord(record)
      && textOf(record.requestId) === requestId
      && textOf(record.actor?.sessionId) === session
      && moduleDirKeyOf(record.moduleDir) === moduleDirKeyOf(facts.moduleDir)
      && textOf(record.sliceId) === textOf(facts.sliceId))
    if (gone === undefined) return ''
    const why = textOf(gone.supersededBy) !== ''
      ? '已被别的请求接管'
      : (textOf(gone.sealedBy) !== ''
        ? '被停写请求封过'
        : (textOf(gone.releasedAt) !== '' ? '已经释放' : '授权失效后已撤回'))
    return `这个请求的整段写区占用已经不在了（${why}）：同一重试键不能重新开占用；换一个新的请求并重新核对授权`
  }

  /**
   * Why a release request is not the registered holder's, or an empty string.
   *
   * A record this gate wrote can only be released by the request, session, module, Slice and
   * occupation it was registered with. A record of an earlier schema keeps the old rule: an
   * occupation identifier with its version was enough.
   */
  function scopeProblemOf(record, facts) {
    const strict = Number.isInteger(record?.schema) && record.schema >= RECORD_SCHEMA
    const session = textOf(facts?.actor?.sessionId)
    const mismatched = []
    if (textOf(facts?.requestId) !== '' && textOf(facts.requestId) !== textOf(record.requestId)) mismatched.push('请求')
    if (textOf(facts?.moduleDir) !== '' && moduleDirKeyOf(facts.moduleDir) !== moduleDirKeyOf(record.moduleDir)) {
      mismatched.push('模块目录')
    }
    if (textOf(facts?.sliceId) !== '' && textOf(facts.sliceId) !== textOf(record.sliceId)) mismatched.push('片')
    if (session !== '' && session !== textOf(record.actor?.sessionId)) mismatched.push('会话')
    if (mismatched.length > 0) {
      return `给出的${mismatched.join('、')}和这条写区占用登记的不一致：不是持有人的释放，没有动任何记录`
    }
    if (!strict) return ''
    const missing = []
    if (textOf(facts?.occupationId) !== textOf(record.occupationId)) missing.push('占用编号')
    if (textOf(facts?.requestId) !== textOf(record.requestId)) missing.push('请求')
    if (session !== textOf(record.actor?.sessionId)) missing.push('会话')
    if (moduleDirKeyOf(facts?.moduleDir) !== moduleDirKeyOf(record.moduleDir)) missing.push('模块目录')
    if (textOf(facts?.sliceId) !== textOf(record.sliceId)) missing.push('片')
    if (missing.length > 0) {
      return `释放这条写区占用必须给出和登记一致的${missing.join('、')}：缺项或对不上，不采信裸编号，没有动任何记录`
    }
    return ''
  }

  /** The whole-phase occupation of this scope that a release already retired, or null. */
  function releasedRecordOf(records, facts) {
    const requestId = textOf(facts?.requestId)
    if (requestId === '') return null
    const session = textOf(facts?.actor?.sessionId)
    return records.find((record) => textOf(record.state) === STATE_GONE
      && isHoldRecord(record)
      && textOf(record.requestId) === requestId
      && textOf(record.actor?.sessionId) === session
      && moduleDirKeyOf(record.moduleDir) === moduleDirKeyOf(facts?.moduleDir)
      && textOf(record.sliceId) === textOf(facts?.sliceId)
      && (textOf(facts?.occupationId) === '' || textOf(facts.occupationId) === textOf(record.occupationId))) ?? null
  }

  /** The answer to a release that is asked again about an occupation which is no longer on the books. */
  function releasedAgain(record, facts) {
    if (textOf(record.supersededBy) !== '') {
      return answerOf({ ok: false, state: 'refused', problems: ['这次写区占用已经被另一请求接管：没有释放任何东西'] })
    }
    if (textOf(record.releasedAt) === '') {
      return answerOf({
        ok: false,
        state: 'refused',
        problems: ['这次写区占用没有按释放退役（授权失效后已撤回）：没有可释放的占用']
      })
    }
    if (!Number.isInteger(facts?.version) || facts.version !== record.version - 1) {
      return answerOf({
        ok: false,
        state: 'refused',
        problems: [`这条写区占用已经释放到版本 ${record.version}，不是从给出的 ${String(facts?.version)} 释放的`]
      })
    }
    return answerOf({ ok: true, state: 'released', occupationId: record.occupationId, version: record.version })
  }

  /** The first proof that is not a stop, as the refusal of a claim. */
  function blockedBy(proofs, records) {
    const blocked = proofs.find((item) => item.state !== 'stopped')
    if (blocked === undefined) return null
    return {
      kind: 'refused',
      state: blocked.state === 'running' ? 'held' : 'unknown',
      holders: records.map(holderOf),
      problems: blocked.problems
    }
  }

  function newRecord(facts, base) {
    const at = clock()
    return {
      schema: RECORD_SCHEMA,
      occupationId: randomUUID(),
      version: 1,
      state: STATE_HELD,
      hold: holdFactsOf(facts),
      sealedBy: '',
      supersededBy: '',
      claimedAt: at,
      updatedAt: at,
      installation: { installId: textOf(authority.installId), hostId: textOf(authority.hostId) },
      protocol: textOf(facts.protocol),
      intent: textOf(facts.intent),
      requestId: textOf(facts.requestId),
      attemptId: textOf(facts.attemptId),
      moduleDir: textOf(facts.moduleDir),
      sliceId: textOf(facts.sliceId),
      taskId: textOf(facts.taskId),
      planGeneration: generationOf(facts),
      actor: {
        rootId: textOf(facts.actor.rootId),
        sessionId: textOf(facts.actor.sessionId),
        executionId: base.executionId
      },
      authorizationDigest: base.digest,
      resources: base.resources,
      processes: base.processes,
      ...(isPlainObject(base.isolation) ? { isolation: base.isolation } : {}),
      ...(isPlainObject(base.integrationProof) ? { integrationProof: base.integrationProof } : {}),
      ...(isPlainObject(base.integration) ? { integration: base.integration } : {}),
      ...(isPlainObject(base.integrationProof) ? { executionId: base.executionId } : {}),
      ...(Array.isArray(base.guardResources) && base.guardResources.length > 0
        ? { guardResources: base.guardResources }
        : {})
    }
  }

  function granted(record) {
    return answerOf({
      ok: true,
      state: 'granted',
      occupationId: record.occupationId,
      version: record.version,
      resources: record.resources.map((item) => ({ kind: item.kind, path: item.path, realPath: item.realPath }))
    })
  }

  /** The plan generation one request names, or null when it names none. */
  function generationOf(facts) {
    if (Number.isInteger(facts?.planGeneration) && facts.planGeneration >= 1) return facts.planGeneration
    const scoped = facts?.scope?.planGeneration
    return Number.isInteger(scoped) && scoped >= 1 ? scoped : null
  }

  /**
   * Why a re-claim cannot continue its own occupation, or an empty string.
   *
   * A write step has to be the same request, task and actual execution that were registered; a later
   * step of the same occupation (a candidate, a re-dispatch or a revert) is run by the authority itself
   * and only has to be the same request and task.
   */
  function ownProblemOf(record, facts, base, { sameExecution = true } = {}) {
    if (textOf(record.state) !== STATE_HELD) {
      return '这次写区占用已经被停写请求封住（撤权或取消）：不能再启动、写入或推进'
    }
    if (textOf(record.protocol) !== textOf(facts.protocol)) return '这次写区占用登记的是另一种协议：不换轨，请重新登记'
    if (textOf(record.intent) !== textOf(facts.intent)) return '这次写区占用登记的意图和现在不一致：不换轨，请重新登记'
    if (textOf(record.authorizationDigest) !== base.digest) {
      return '这次写区占用登记时的授权记录和现在不是同一份：授权变了不继承，请重新登记'
    }
    if (textOf(record.taskId) !== textOf(facts.taskId)) {
      return '这次写区占用登记的任务编号和现在不一致：不换任务，请重新登记'
    }
    if (sameExecution && textOf(record.actor?.executionId) !== base.executionId) {
      return '宿主这次观察到的执行身份和登记时固定下来的那一次不一致：不换执行，请重新登记'
    }
    const before = (recordResourcesOf(record) ?? []).map(resourceKeyOf).sort().join('\n')
    const now = base.resources.map(resourceKeyOf).sort().join('\n')
    if (before !== now) return '这次写区占用登记时的写区资源和现在不是同一组：请重新登记'
    const recorded = recordIsolationOf(record)
    const wanted = isPlainObject(base.isolation) ? base.isolation : null
    if ((recorded === null) !== (wanted === null)) {
      return '这次写区占用登记时的隔离证明和现在不一致（普通写者与受信隔离写者不能中途互换）：请重新登记'
    }
    if (recorded !== null && wanted !== null) {
      if (recorded.invalid === true) return '登记时的隔离证明读不出来：不能继续这次写区占用，请重新登记'
      if (isolationStableDigestOf(recorded) !== isolationStableDigestOf(wanted)) {
        return '这次写区占用登记时的隔离写域、共同基准或用户授权和现在不是同一份：请重新登记'
      }
    }
    const recordedIntegration = isPlainObject(record.integrationProof) ? record.integrationProof : null
    const wantedIntegration = isPlainObject(base.integrationProof) ? base.integrationProof : null
    if ((recordedIntegration === null) !== (wantedIntegration === null)) {
      return '这次写区占用登记时的整合专用占用和现在不一致：不能换成普通写者占用，请重新登记'
    }
    if (recordedIntegration !== null && wantedIntegration !== null) {
      const parsedRecorded = isolationProofOf(recordedIntegration)
      const parsedWanted = isolationProofOf(wantedIntegration)
      if (parsedRecorded.problem !== '' || parsedWanted.problem !== '') {
        return '整合占用的隔离证明读不出来：不能继续，请重新登记'
      }
      if (isolationStableDigestOf(parsedRecorded.proof) !== isolationStableDigestOf(parsedWanted.proof)) {
        return '这次整合占用登记时的整合区、共同基准或授权和现在不是同一份：请重新登记'
      }
    }
    return ''
  }

  /** Replace one own record under the lock, after its version and the empty area were checked again. */
  async function updateOwn(record, base, mutate) {
    const updated = await inAuthority(async (view) => {
      if (view.problem !== '') return { kind: 'unknown', problems: [view.problem] }
      const listed = await view.list()
      if (listed.problem !== '') return { kind: 'unknown', problems: [listed.problem] }
      const current = listed.records.find((item) => textOf(item.occupationId) === textOf(record.occupationId)) ?? null
      if (current === null || current.version !== record.version || textOf(current.state) !== STATE_HELD) {
        return { kind: 'retry' }
      }
      if (conflictHoldersOf(listed.records, claimOfBase(base), textOf(record.occupationId)).length > 0) {
        return { kind: 'unknown', problems: ['本任务的写区占用之外又出现了重叠的占用：状态不一致，保留现场'] }
      }
      const next = { ...current, version: current.version + 1, updatedAt: clock() }
      mutate(next)
      const replaced = await view.replace(next, current.version)
      if (!replaced.ok) return { kind: 'unknown', problems: [replaced.problem] }
      return { kind: 'granted', record: next, fresh: false }
    })
    if (updated.kind === 'retry') {
      return { kind: 'refused', state: 'unknown', problems: ['写区占用在核对期间变了：状态未知，保留现有占用'] }
    }
    return updated
  }

  /** Read the registry for one write claim and open the occupation when the area is free. */
  async function readForClaim(view, facts, base, priorSettled = null) {
    if (view.problem !== '') return { kind: 'unknown', problems: [view.problem] }
    const listed = await view.list()
    if (listed.problem !== '') return { kind: 'unknown', problems: [listed.problem] }
    const prior = priorOccupationOf(facts)
    let priorRecord = null
    if (prior !== null) {
      priorRecord = listed.records.find((record) => textOf(record.occupationId) === prior.occupationId) ?? null
      if (priorRecord === null) {
        return {
          kind: 'refused',
          state: 'unknown',
          problems: [`严格恢复要核对的旧写区占用 ${prior.occupationId} 不在权威记录里：缺记录，不能确认旧操作已结束`]
        }
      }
      const mismatched = priorContextProblemOf(priorRecord, facts, base, prior)
      if (mismatched !== '') return { kind: 'refused', state: 'unknown', problems: [mismatched] }
      const oldState = textOf(priorRecord.state)
      if (oldState !== STATE_HELD && oldState !== STATE_SEALING && oldState !== STATE_GONE) {
        return {
          kind: 'refused',
          state: 'unknown',
          problems: [`严格恢复指定的旧写区占用的状态（${oldState || '未写'}）不可核对`]
        }
      }
      if (oldState === STATE_GONE) {
        const settlement = priorSettlementProblemOf(priorRecord, prior)
        if (settlement !== '') return { kind: 'refused', state: 'unknown', problems: [settlement] }
        if (priorSettled === null || priorSettled !== priorSignatureOf(priorRecord)) {
          return { kind: 'prior-gone', record: priorRecord }
        }
      }
    }
    const own = ownRecordOf(listed.records, facts)
    if (own !== null) {
      const presented = presentedProblemOf(own, facts)
      if (presented !== '') return { kind: 'refused', problems: [presented] }
      if (conflictHoldersOf(listed.records, claimOfBase(base), textOf(own.occupationId)).length > 0) {
        return { kind: 'unknown', problems: ['本任务的写区占用之外又出现了重叠的占用：状态不一致，保留现场'] }
      }
      return { kind: 'own', record: own }
    }
    if (textOf(facts.occupationId) !== '' || (facts.version !== undefined && facts.version !== null)) {
      return {
        kind: 'refused',
        problems: ['给出的占用编号或版本在权威里没有属于这个请求的在册占用：不采信裸编号']
      }
    }
    // Only a registration may open an occupation; a start or a handover continues a registered one.
    if (textOf(facts.phase) !== 'register') {
      return {
        kind: 'refused',
        problems: [`${textOf(facts.phase)} 之前没有登记过这个请求的写区占用（requestId ${textOf(facts.requestId)}）：不能直接启动或放行`]
      }
    }
    const stoppedKey = stoppedKeyProblemOf(listed.records, facts)
    if (stoppedKey !== '') return { kind: 'refused', problems: [stoppedKey] }
    const claim = claimOfBase(base)
    const incompatible = incompatibleIsolationHoldersOf(listed.records, claim, '')
    if (incompatible.problems.length > 0) {
      return { kind: 'refused', state: 'refused', holders: incompatible.holders.map(holderOf), problems: incompatible.problems }
    }
    const holders = conflictHoldersOf(listed.records, claim, '')
    if (priorRecord !== null && textOf(priorRecord.state) !== STATE_GONE
      && !holders.some((holder) => textOf(holder.occupationId) === textOf(priorRecord.occupationId))) {
      return {
        kind: 'refused',
        state: 'unknown',
        problems: ['严格恢复指定的旧写区占用还在册，但没有落在这次写区的冲突范围里：不能绕过它另开占用']
      }
    }
    if (holders.length === 0) {
      const record = newRecord(facts, base)
      const created = await view.create(record)
      if (!created.ok) return { kind: 'unknown', problems: [created.problem] }
      return { kind: 'granted', record, fresh: true }
    }
    return { kind: 'holders', holders }
  }

  /** Continue one own occupation: the same request, task, authorization, execution and resources. */
  async function ownClaim(facts, base, record) {
    const problem = ownProblemOf(record, facts, base)
    if (problem !== '') return { kind: 'refused', state: 'refused', problems: [problem] }
    const phase = textOf(facts.phase)
    if (phase === 'register') {
      // An integration hold is opened once per real integration job; re-claiming the same request
      // returns the same occupation/version without touching the bound attempt id.
      if (textOf(record.intent) === 'integration') return { kind: 'granted', record, fresh: false }
      if (textOf(record.attemptId) !== '') {
        return { kind: 'refused', state: 'refused', problems: ['登记时的写区占用已经绑定了尝试编号，不能再按登记重试'] }
      }
      return { kind: 'granted', record, fresh: false }
    }
    if (textOf(facts.protocol) !== 'team-v2') return { kind: 'granted', record, fresh: false }
    const attemptId = textOf(facts.attemptId)
    const bound = textOf(record.attemptId)
    if (bound === '') {
      if (phase === 'handover') {
        return { kind: 'refused', state: 'refused', problems: ['放行前这次写区占用还没有绑定尝试编号：先走启动核对'] }
      }
      return updateOwn(record, base, (draft) => { draft.attemptId = attemptId })
    }
    if (bound !== attemptId) {
      return { kind: 'refused', state: 'refused', problems: [`登记时的写区占用绑定的是尝试 ${bound}，不是 ${attemptId}`] }
    }
    return { kind: 'granted', record }
  }

  /**
   * Seal every holder under the lock, after the very records the proof was taken against were re-read.
   *
   * A record another request sealed before is sealed again under this request and gets a new version,
   * so the earlier request cannot retire it any more: exactly one request can finish a takeover, and a
   * takeover that was abandoned never leaves the area closed to the next one.
   */
  async function sealHolders(view, facts, base, holders) {
    if (view.problem !== '') return { kind: 'unknown', problems: [view.problem] }
    const listed = await view.list()
    if (listed.problem !== '') return { kind: 'unknown', problems: [listed.problem] }
    const current = conflictHoldersOf(listed.records, claimOfBase(base), '')
    const requestId = textOf(facts.requestId)
    const same = holders.every((holder) => current.some((item) => textOf(item.occupationId) === textOf(holder.occupationId)
      && item.version === holder.version
      && (textOf(item.state) === STATE_HELD || textOf(item.state) === STATE_SEALING)))
    if (!same || current.length !== holders.length) return { kind: 'retry' }
    const records = []
    for (const holder of holders) {
      if (textOf(holder.state) === STATE_SEALING && textOf(holder.sealedBy) === requestId) {
        records.push(holder)
        continue
      }
      const next = {
        ...holder, state: STATE_SEALING, sealedBy: requestId, updatedAt: clock(), version: holder.version + 1
      }
      const replaced = await view.replace(next, holder.version)
      if (!replaced.ok) return { kind: 'unknown', problems: [replaced.problem] }
      records.push(next)
    }
    return { kind: 'sealed', records }
  }

  /** Retire every sealed holder and open the new occupation in the same critical section. */
  async function supersedeAndCreate(view, facts, base, sealedRecords) {
    if (view.problem !== '') return { kind: 'unknown', problems: [view.problem] }
    const listed = await view.list()
    if (listed.problem !== '') return { kind: 'unknown', problems: [listed.problem] }
    const current = conflictHoldersOf(listed.records, claimOfBase(base), '')
    const requestId = textOf(facts.requestId)
    const ours = (item) => sealedRecords.some((record) => textOf(record.occupationId) === textOf(item.occupationId)
      && record.version === item.version
      && textOf(item.state) === STATE_SEALING
      && textOf(item.sealedBy) === requestId)
    if (current.length !== sealedRecords.length || !current.every(ours)) return { kind: 'retry' }
    const record = newRecord(facts, base)
    for (const sealed of sealedRecords) {
      const next = {
        ...sealed,
        state: STATE_GONE,
        supersededBy: record.occupationId,
        updatedAt: clock(),
        version: sealed.version + 1
      }
      const replaced = await view.replace(next, sealed.version)
      if (!replaced.ok) return { kind: 'unknown', problems: [replaced.problem] }
    }
    const created = await view.create(record)
    if (!created.ok) return { kind: 'unknown', problems: [created.problem] }
    return { kind: 'granted', record }
  }

  /**
   * Take over the area of holders that have really stopped.
   *
   * The stop is proved outside the lock, then the holders are sealed under it (no new start, write or
   * progress can enter the area any more), then the stop is proved again against the sealed records, and
   * only then are the holders retired and the new occupation opened. A holder that is running, or whose
   * state is unknown, is never sealed and never replaced.
   */
  async function takeover(facts, base, holders) {
    const blocked = blockedBy(await proofsOf(holders), holders)
    if (blocked !== null) return blocked
    const sealed = await inAuthority((view) => sealHolders(view, facts, base, holders))
    if (sealed.kind !== 'sealed') return sealed
    const still = blockedBy(await proofsOf(sealed.records), sealed.records)
    if (still !== null) return still
    return inAuthority((view) => supersedeAndCreate(view, facts, base, sealed.records))
  }

  async function writeClaim(facts, base) {
    let priorSettled = null
    let priorProofs = 0
    let round = 0
    while (round < MAX_ROUNDS) {
      const seen = await inAuthority((view) => readForClaim(view, facts, base, priorSettled))
      if (seen.kind === 'prior-gone') {
        priorProofs += 1
        if (priorProofs > MAX_ROUNDS) {
          return { kind: 'refused', state: 'unknown', problems: ['严格恢复指定的旧写区占用在核对期间反复变化：状态未知，保留现有占用'] }
        }
        const blocked = blockedBy([await retiredSettlementProofOf(seen.record)], [seen.record])
        if (blocked !== null) return blocked
        priorSettled = priorSignatureOf(seen.record)
        continue
      }
      if (seen.kind === 'granted') return { kind: 'granted', record: seen.record, fresh: true }
      if (seen.kind === 'unknown') return { kind: 'refused', state: 'unknown', problems: seen.problems }
      if (seen.kind === 'refused') return { kind: 'refused', state: seen.state ?? 'refused', problems: seen.problems }
      if (seen.kind === 'own') {
        const own = await ownClaim(facts, base, seen.record)
        if (own.kind === 'granted') return own
        return {
          kind: 'refused', state: own.state ?? 'unknown', holders: [holderOf(seen.record)], problems: own.problems
        }
      }
      if (seen.kind === 'holders') {
        const taken = await takeover(facts, base, seen.holders)
        if (taken.kind === 'retry') {
          round += 1
          continue
        }
        if (taken.kind === 'granted') return { kind: 'granted', record: taken.record, fresh: true }
        return {
          kind: 'refused', state: taken.state ?? 'unknown', holders: taken.holders ?? [], problems: taken.problems
        }
      }
      round += 1
    }
    return { kind: 'refused', state: 'unknown', problems: ['写区占用在核对期间反复变化：状态未知，保留现有占用'] }
  }

  /** A later step of one own occupation: it needs the area really quiet, not just the record. */
  async function stepClaim(facts, base) {
    const seen = await inAuthority(async (view) => {
      if (view.problem !== '') return { kind: 'unknown', problems: [view.problem] }
      const listed = await view.list()
      if (listed.problem !== '') return { kind: 'unknown', problems: [listed.problem] }
      const own = ownRecordOf(listed.records, facts)
      if (own === null) {
        return { kind: 'refused', problems: ['没有本任务的写区占用：这一步不能只凭请求字段放行'] }
      }
      return {
        kind: 'own',
        record: own,
        others: conflictHoldersOf(listed.records, claimOfBase(base), textOf(own.occupationId)),
        incompatible: incompatibleIsolationHoldersOf(listed.records, claimOfBase(base), textOf(own.occupationId))
      }
    })
    if (seen.kind !== 'own') {
      return { kind: 'refused', state: seen.kind === 'unknown' ? 'unknown' : 'refused', problems: seen.problems }
    }
    if (seen.incompatible.problems.length > 0) {
      return {
        kind: 'refused',
        state: 'refused',
        holders: seen.incompatible.holders.map(holderOf),
        problems: seen.incompatible.problems
      }
    }
    if (isHoldRecord(seen.record)) {
      return {
        kind: 'refused',
        state: 'refused',
        holders: [holderOf(seen.record)],
        problems: ['整段写区占用不能按派发步骤续持：只能在登记阶段带占用编号和版本重核']
      }
    }
    const problem = ownProblemOf(seen.record, facts, base, { sameExecution: false })
    if (problem !== '') {
      return { kind: 'refused', state: 'refused', holders: [holderOf(seen.record)], problems: [problem] }
    }
    if (textOf(facts.attemptId) !== textOf(seen.record.attemptId)) {
      return {
        kind: 'refused',
        state: 'refused',
        holders: [holderOf(seen.record)],
        problems: ['这一步的尝试编号和登记时的写区占用对不上']
      }
    }
    const records = [seen.record, ...seen.others]
    const blocked = blockedBy(await proofsOf(records), records)
    if (blocked !== null) return blocked
    const updated = await updateOwn(seen.record, base, (draft) => { draft.intent = textOf(facts.intent) })
    if (updated.kind !== 'granted') {
      return {
        kind: 'refused', state: updated.state ?? 'unknown', holders: [holderOf(seen.record)], problems: updated.problems
      }
    }
    return { kind: 'granted', record: updated.record, fresh: false }
  }

  /** Retire the occupation this very call opened, once nothing was handed to a writer. */
  async function retireOwn(record) {
    const done = await inAuthority(async (view) => {
      if (view.problem !== '') return { ok: false, problems: [view.problem] }
      const listed = await view.list()
      if (listed.problem !== '') return { ok: false, problems: [listed.problem] }
      const current = listed.records.find((item) => textOf(item.occupationId) === textOf(record.occupationId)) ?? null
      if (current === null || current.version !== record.version || textOf(current.state) !== STATE_HELD) {
        return { ok: false, problems: ['这次调用刚开的写区占用已经变了：不能确认清理，保留现场'] }
      }
      const at = clock()
      const next = { ...current, state: STATE_GONE, retiredAt: at, updatedAt: at, version: current.version + 1 }
      const replaced = await view.replace(next, current.version)
      return replaced.ok ? { ok: true, problems: [] } : { ok: false, problems: [replaced.problem] }
    })
    if (done.kind === 'unknown') return { ok: false, problems: done.problems }
    return done
  }

  /**
   * Seal the given records under the lock and then really tell every writer to stop.
   *
   * A sealed record is not a stopped writer: the stop only counts when the host confirms it reached
   * the writer, so an undelivered stop is reported as a failure with the record left sealed.
   */
  async function sealAndNotify(facts, records) {
    const targets = records.map(holderOf)
    const sealed = await inAuthority(async (view) => {
      if (view.problem !== '') return { problems: [view.problem], records: [] }
      const listed = await view.list()
      if (listed.problem !== '') return { problems: [listed.problem], records: [] }
      const out = []
      for (const record of records) {
        const current = listed.records.find((item) => textOf(item.occupationId) === textOf(record.occupationId)) ?? null
        if (current === null || current.version !== record.version || textOf(current.state) === STATE_GONE) {
          return { problems: [`写区占用 ${textOf(record.occupationId)} 在停写前已经变了：没有封住它`], records: out }
        }
        if (textOf(current.state) === STATE_SEALING) {
          out.push(current)
          continue
        }
        const at = clock()
        const next = {
          ...current,
          state: STATE_SEALING,
          sealedBy: textOf(facts?.requestId) || 'stop',
          stopRequestedAt: at,
          updatedAt: at,
          version: current.version + 1
        }
        const replaced = await view.replace(next, current.version)
        if (!replaced.ok) return { problems: [replaced.problem], records: out }
        out.push(next)
      }
      return { problems: [], records: out }
    })
    if (!Array.isArray(sealed.records)) {
      // The authority could not be entered at all: nothing was sealed, the records stay exactly as they are.
      return {
        ok: false,
        records: [],
        notified: [],
        targets,
        problems: [
          ...(Array.isArray(sealed.problems) ? sealed.problems : []),
          '写区权威没能进入临界区：没有封任何记录，原记录原样保留'
        ]
      }
    }
    const problems = [...sealed.problems]
    const notified = []
    for (const record of sealed.records) {
      const answer = await ask({ kind: 'stop', record })
      const delivered = answer.problem === '' && answer.answer.delivered === true
      if (!delivered) {
        const reasons = answer.problem !== ''
          ? [answer.problem]
          : (Array.isArray(answer.answer?.problems) ? answer.answer.problems : [])
        for (const item of reasons) problems.push(`${holderLabelOf(record)}：${String(item)}`)
        problems.push(`${holderLabelOf(record)}：停写通知没有送到写者，只在记录里封住了新增`)
      }
      notified.push({ occupationId: textOf(record.occupationId), delivered })
    }
    return {
      ok: problems.length === 0 && notified.length === sealed.records.length,
      records: sealed.records,
      notified,
      targets,
      problems
    }
  }

  /**
   * Ask the host once more, after the registry accepted a claim, whether the authorization still holds.
   *
   * A queued request must not act on an authorization that was checked before it waited: when the
   * answer is no longer a yes, an occupation this very call opened is retired (nothing was handed to a
   * writer yet) and an occupation that existed before is sealed and its writer told to stop.
   */
  async function confirmPermission(facts, done) {
    const again = await ask({ kind: 'permission', facts })
    const problems = []
    if (again.problem !== '') problems.push(again.problem)
    else {
      for (const item of Array.isArray(again.answer.problems) ? again.answer.problems : []) problems.push(String(item))
      if (again.answer.valid !== true) {
        problems.push(again.answer.valid === false
          ? '写区权威受理之后，宿主判定这次申请的授权已经无效'
          : '写区权威受理之后，宿主无法核实这次申请的授权：状态未知')
      }
    }
    if (problems.length === 0) return null
    if (done.fresh !== true) {
      const sealed = await sealAndNotify(facts, [done.record])
      return { state: sealed.ok ? 'refused' : 'unknown', problems: [...problems, ...sealed.problems] }
    }
    const retired = await retireOwn(done.record)
    return { state: retired.ok ? 'refused' : 'unknown', problems: [...problems, ...retired.problems] }
  }

  /** Why a stop request cannot be judged at all, or an empty string. */
  function stopFactsProblemOf(facts) {
    if (!isPlainObject(facts)) return '没有给出停写请求的事实'
    if (!isPlainObject(facts.authorization) || Object.keys(facts.authorization).length === 0) {
      return '停写请求没有带可核对的授权记录'
    }
    const installation = facts.installation
    if (isPlainObject(installation)
      && (textOf(installation.installId) !== textOf(authority.installId)
        || textOf(installation.hostId) !== textOf(authority.hostId))) {
      return '停写请求的安装身份和这个权威不是同一个安装'
    }
    const named = ['occupationId', 'requestId', 'attemptId', 'moduleDir', 'sliceId']
      .some((key) => textOf(facts[key]) !== '')
    if (!named) return '停写请求没有给出要封的范围（占用编号、请求、尝试或模块）'
    return ''
  }

  /** The plan generation one stored record was registered with, or null. */
  function recordGenerationOf(record) {
    return Number.isInteger(record?.planGeneration) && record.planGeneration >= 1 ? record.planGeneration : null
  }

  /** What the host is asked to judge one stop target against the presented authorization. */
  function stopTargetOf(record) {
    return {
      occupationId: textOf(record.occupationId),
      version: record.version,
      requestId: textOf(record.requestId),
      attemptId: textOf(record.attemptId),
      taskId: textOf(record.taskId),
      moduleDir: textOf(record.moduleDir),
      sliceId: textOf(record.sliceId),
      planGeneration: recordGenerationOf(record),
      protocol: textOf(record.protocol),
      sessionId: textOf(record.actor?.sessionId),
      executionId: textOf(record.actor?.executionId)
    }
  }

  /**
   * Every live record a stop request names: one occupation, or all occupations of one scope.
   *
   * A request that names a plan generation only reaches records registered with exactly that generation;
   * a record without a readable generation is not reached by a generation-scoped stop. Naming an
   * occupation id narrows the scope and never widens it.
   */
  function scopeRecordsOf(records, facts) {
    const wanted = generationOf(facts)
    const moduleDir = textOf(facts.moduleDir)
    const matches = (record) => ['sliceId', 'taskId', 'attemptId', 'requestId'].every((key) => {
      const value = textOf(facts[key])
      return value === '' || textOf(record[key]) === value
    }) && (moduleDir === '' || moduleDirKeyOf(record.moduleDir) === moduleDirKeyOf(moduleDir))
      && (wanted === null || recordGenerationOf(record) === wanted)
    const live = records.filter((record) => textOf(record.state) !== STATE_GONE && matches(record))
    const occupationId = textOf(facts.occupationId)
    if (occupationId === '') return live
    return live.filter((record) => textOf(record.occupationId) === occupationId)
  }

  /**
   * Why one integration-only hold no longer matches the live module record, or ''.
   *
   * The occupation binds a real integration job: the same received integrator attempt (task, request,
   * session and input version) and the same pre-registered non-primary integration workspace root as
   * when it was taken. If the record moved, the hold is kept and the release is refused as unknown; a
   * caller cannot retire an occupation whose job no longer matches the ledger.
   */
  async function integrationRecordStateProblemOf(record) {
    let module
    try {
      module = await readModule(textOf(record.moduleDir))
    } catch (error) {
      return `读不到模块记录（${String(error?.message ?? error)}）：不能确认整合作业仍是对应的那一次，未释放`
    }
    const slice = (Array.isArray(module?.slices) ? module.slices : [])
      .find((item) => textOf(item?.id) === textOf(record.sliceId)) ?? null
    if (slice === null) return '模块记录里找不到这个整合占用的片：未释放'
    const parsed = isolationProofOf(record.integrationProof)
    if (parsed.problem !== '') return `占用记录里的整合隔离证明读不出来（${parsed.problem}）：未释放`
    const bound = parsed.proof
    const primaryName = textOf(module?.primaryWorkspace)
    if (primaryName !== '' && textOf(slice.workspace) === primaryName) {
      return '这一片现在登记在用户主工作区，不再是预登记的非主整合工作区：未释放'
    }
    const workspace = isPlainObject(module?.workspaces) ? module.workspaces[textOf(slice.workspace)] : null
    const root = textOf(workspace?.root) === '' ? '' : resolveAbsolute(textOf(workspace.root))
    if (root === '' || pathKey(root) !== pathKey(bound.domain.realRoot)) {
      return '这一片登记的整合工作区根和占用时的预登记目标不一致：未释放'
    }
    const attempt = (Array.isArray(slice?.deliveryV2?.attempts) ? slice.deliveryV2.attempts : [])
      .find((item) => textOf(item?.attemptId) === bound.attemptId) ?? null
    if (attempt === null) return '模块记录里已经找不到这次整合的尝试：未释放'
    if (textOf(attempt.requestId) !== bound.requestId || textOf(attempt.taskId) !== bound.taskId
      || textOf(attempt.session) !== bound.session) {
      return '整合尝试的登记身份在占用期间变了：未释放'
    }
    if (inputVersionDigestOf(attempt.inputVersion) !== bound.inputDigest) {
      return '整合尝试的输入版本在占用期间变了：未释放'
    }
    return ''
  }

  return {
    async claim(facts) {
      const base = await prepare(facts)
      if (base.problems.length > 0) return answerOf({ ok: false, state: 'refused', problems: base.problems })
      const opening = textOf(facts.intent) === 'write' || holdFactsOf(facts)
      const done = opening ? await writeClaim(facts, base) : await stepClaim(facts, base)
      if (done.kind !== 'granted') {
        return answerOf({
          ok: false, state: done.state ?? 'unknown', holders: done.holders ?? [], problems: done.problems
        })
      }
      const confirmed = await confirmPermission(facts, done)
      if (confirmed !== null) {
        return answerOf({
          ok: false, state: confirmed.state, holders: [holderOf(done.record)], problems: confirmed.problems
        })
      }
      return granted(done.record)
    },

    async verify(facts) {
      if (!isPlainObject(facts) || !Array.isArray(facts.areas) || facts.areas.length === 0) {
        return answerOf({ ok: false, state: 'unknown', problems: ['没有给出要核对的写区'] })
      }
      const seen = await ask({ kind: 'resources', facts })
      if (seen.problem !== '') return answerOf({ ok: false, state: 'unknown', problems: [seen.problem] })
      const problems = (Array.isArray(seen.answer.problems) ? seen.answer.problems : []).map((item) => String(item))
      const resources = resourcesOf(seen.answer, problems)
      if (seen.answer.complete !== true) problems.push('宿主没有证明要核对的写区资源是完整的：状态未知，不放行')
      // Same reading as a claim: a damaged conclusion list is not an empty one.
      const rawUncovered = Array.isArray(seen.answer.uncovered) ? seen.answer.uncovered : null
      const readableUncovered = rawUncovered !== null
        && rawUncovered.every((item) => typeof item === 'string' && item.trim() !== '')
      if (!readableUncovered) {
        problems.push('宿主给出的未覆盖写通道清单读不出来（缺项或形状不对）：不能当作全部覆盖，不放行')
      }
      const uncovered = readableUncovered ? rawUncovered.map((item) => item.trim()) : []
      if (uncovered.length > 0) problems.push(`还有没覆盖的写通道：${uncovered.join('、')}`)
      if (resources.length === 0) problems.push('宿主没有给出要核对的写区资源')
      if (problems.length > 0) return answerOf({ ok: false, state: 'unknown', problems })
      const listed = await inAuthority(async (view) => {
        if (view.problem !== '') return { kind: 'unknown', problems: [view.problem] }
        const all = await view.list()
        if (all.problem !== '') return { kind: 'unknown', problems: [all.problem] }
        return {
          kind: 'listed',
          records: conflictHoldersOf(all.records, { resources, isolation: null, guardResources: [] }, '')
        }
      })
      if (listed.kind !== 'listed') return answerOf({ ok: false, state: 'unknown', problems: listed.problems })
      if (listed.records.length === 0) return answerOf({ ok: true, state: 'clear' })
      const blocked = blockedBy(await proofsOf(listed.records), listed.records)
      if (blocked !== null) {
        return answerOf({ ok: false, state: blocked.state, holders: blocked.holders, problems: blocked.problems })
      }
      return answerOf({ ok: true, state: 'clear' })
    },

    /**
     * Seal what a stop request names and really tell the writers to stop.
     *
     * A request that names no occupation reaches every occupation of its scope (module directory, Slice,
     * task, attempt, request and plan generation when given). Every target is then judged on its own
     * against the presented authorization by the host (`permission` receives the request facts with
     * `gateCall: 'requestStop'` and the `target` it is asked about), so a grant never reaches another
     * generation, another module or another person's occupation, and naming an occupation id never widens
     * what the grant covers. Only covered targets are sealed. The answer is `ok` only when nothing was
     * skipped and every sealed writer was really reached; a target the host cannot judge leaves the
     * answer unknown.
     */
    async requestStop(facts) {
      const problem = stopFactsProblemOf(facts)
      if (problem !== '') return answerOf({ ok: false, state: 'refused', problems: [problem] })
      const targets = await inAuthority(async (view) => {
        if (view.problem !== '') return { kind: 'unknown', problems: [view.problem], records: [] }
        const listed = await view.list()
        if (listed.problem !== '') return { kind: 'unknown', problems: [listed.problem], records: [] }
        const records = scopeRecordsOf(listed.records, facts)
        if (records.length === 0) {
          return { kind: 'refused', problems: ['找不到要停写的写区占用：没有动任何记录'], records: [] }
        }
        return { kind: 'found', problems: [], records }
      })
      if (targets.kind !== 'found') {
        return answerOf({
          ok: false, state: targets.kind === 'unknown' ? 'unknown' : 'refused', problems: targets.problems
        })
      }
      const covered = []
      const skipped = []
      let unverifiable = false
      for (const record of targets.records) {
        const judged = await ask({
          kind: 'permission',
          facts: { ...facts, gateCall: 'requestStop', target: stopTargetOf(record) }
        })
        const problems = []
        if (judged.problem !== '') problems.push(judged.problem)
        else {
          for (const item of Array.isArray(judged.answer.problems) ? judged.answer.problems : []) {
            problems.push(String(item))
          }
          if (judged.answer.valid !== true) {
            problems.push(judged.answer.valid === false
              ? '宿主判定这份授权没有覆盖这条占用'
              : '宿主无法核实这份授权是否覆盖这条占用')
          }
        }
        if (judged.problem === '' && judged.answer.valid === true) {
          covered.push(record)
          continue
        }
        if (judged.problem !== '' || judged.answer.valid !== false) unverifiable = true
        skipped.push({
          occupationId: textOf(record.occupationId),
          requestId: textOf(record.requestId),
          label: holderLabelOf(record),
          problems
        })
      }
      const skippedProblems = skipped.flatMap((item) => item.problems.map((text) => `${item.label}：${text}`))
      if (covered.length === 0) {
        return {
          ...answerOf({
            ok: false,
            state: unverifiable ? 'unknown' : 'refused',
            holders: targets.records.map(holderOf),
            problems: ['这份授权没有覆盖任何一条要停写的占用：没有封任何记录', ...skippedProblems]
          }),
          occupations: [],
          notified: [],
          skipped: skipped.map(({ occupationId, requestId }) => ({ occupationId, requestId }))
        }
      }
      const done = await sealAndNotify(facts, covered)
      const first = done.records[0] ?? null
      const problems = [...done.problems, ...skippedProblems]
      return {
        ...answerOf({
          ok: problems.length === 0,
          state: done.records.length === 0 ? 'unknown' : 'sealing',
          occupationId: first?.occupationId ?? '',
          version: first?.version ?? 0,
          holders: done.records.length === 0 ? covered.map(holderOf) : [],
          problems
        }),
        occupations: done.records.map((record) => ({
          occupationId: textOf(record.occupationId),
          version: record.version
        })),
        notified: done.notified,
        skipped: skipped.map(({ occupationId, requestId }) => ({ occupationId, requestId }))
      }
    },

    async release(facts) {
      const first = await inAuthority(async (view) => {
        if (view.problem !== '') return { kind: 'unknown', problems: [view.problem] }
        const listed = await view.list()
        if (listed.problem !== '') return { kind: 'unknown', problems: [listed.problem] }
        const record = findRecordOf(listed.records, facts)
        if (record === null) {
          const gone = releasedRecordOf(listed.records, facts)
          if (gone !== null) return { kind: 'gone', record: gone }
          return { kind: 'refused', problems: ['找不到要释放的写区占用：没有动任何记录'] }
        }
        if (!Number.isInteger(facts?.version)) return { kind: 'refused', problems: ['没有给出占用版本（version）：不释放'] }
        if (record.version !== facts.version) {
          return { kind: 'refused', problems: [`写区占用的版本已经是 ${record.version}，不是给出的 ${facts.version}：不释放`] }
        }
        const scopeProblem = scopeProblemOf(record, facts)
        if (scopeProblem !== '') return { kind: 'refused', problems: [scopeProblem] }
        return { kind: 'record', record }
      })
      if (first.kind === 'gone') return releasedAgain(first.record, facts)
      if (first.kind !== 'record') {
        return answerOf({
          ok: false, state: first.kind === 'unknown' ? 'unknown' : 'refused', problems: first.problems
        })
      }
      if (isHoldRecord(first.record) && textOf(first.record.intent) === 'integration') {
        const stateProblem = await integrationRecordStateProblemOf(first.record)
        if (stateProblem !== '') {
          return answerOf({ ok: false, state: 'unknown', holders: [holderOf(first.record)], problems: [stateProblem] })
        }
      }
      const proof = isHoldRecord(first.record)
        ? await holdProofOf(first.record, facts)
        : await proofOf(first.record)
      if (proof.state !== 'stopped') {
        return answerOf({
          ok: false,
          state: proof.state === 'running' ? 'held' : 'unknown',
          holders: [holderOf(first.record)],
          problems: proof.problems
        })
      }
      const done = await inAuthority(async (view) => {
        if (view.problem !== '') return { kind: 'unknown', problems: [view.problem] }
        const listed = await view.list()
        if (listed.problem !== '') return { kind: 'unknown', problems: [listed.problem] }
        const current = listed.records.find((item) => textOf(item.occupationId) === textOf(first.record.occupationId)) ?? null
        if (current === null || current.version !== facts.version) {
          return { kind: 'unknown', problems: ['写区占用在核对期间变了：没有释放'] }
        }
        const strict = Number.isInteger(current?.schema) && current.schema >= RECORD_SCHEMA
        if (strict && conflictHoldersOf(listed.records, claimOfRecord(current), textOf(current.occupationId)).length > 0) {
          return { kind: 'unknown', problems: ['这条写区占用之外还有重叠的占用：状态不一致，保留现场'] }
        }
        const at = clock()
        const next = { ...current, state: STATE_GONE, releasedAt: at, updatedAt: at, version: current.version + 1 }
        const replaced = await view.replace(next, current.version)
        if (!replaced.ok) return { kind: 'unknown', problems: [replaced.problem] }
        return { kind: 'released', record: next }
      })
      if (done.kind !== 'released') return answerOf({ ok: false, state: 'unknown', problems: done.problems })
      return answerOf({
        ok: true, state: 'released', occupationId: done.record.occupationId, version: done.record.version
      })
    }
  }
}
