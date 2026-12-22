/**
 * Controlled run evidence and original archive of the delivery protocol.
 *
 * An external verification command is never executed by the plugin, so a Slice that runs the protocol
 * cannot accept a self-reported verdict for it. This module is the only path that turns one registered
 * original execution into `deliveryV2.evidence`: it asks the trusted host seam for the execution record,
 * binds that record to the current project, plan generation, Slice, candidate, policy and check, reads
 * the registered originals itself, archives the very bytes it verified, and only then publishes the entry.
 *
 * Two consumption points stay separate on purpose:
 * - `evidenceBlockers` is a pure reading of the published records and never touches a file;
 * - `reverifyOriginalEvidence` re-reads the registered originals and the archived copies and hands the
 *   bytes it just verified back to the caller, so a later measurement step never reads a path twice.
 *
 * The plugin's own registration never installs the seam, so a regular session can only be refused here.
 */

import { createHash, randomUUID } from 'node:crypto'
import { lstat, readFile, realpath } from 'node:fs/promises'
import { basename, join, relative } from 'node:path'
import { isInside, isSafeRelative, pathKey, toSlash, writeTextExclusive } from './fs-utils.js'
import { readModule, updateModule } from './store.js'

const PREFIX = 'slice_module：'

/** The only shape of an entry this version writes and reads. */
export const ORIGINAL_EVIDENCE_SCHEMA = 1

/** Where an execution record came from; only the first two can produce a key pass. */
const SOURCES = Object.freeze(['plugin', 'trusted-external', 'manual'])
/** Units a trusted clock may report `durationMs` in. */
const CLOCK_UNITS = Object.freeze(['ms', 'us', 'ns', 's'])
/** Slice states in which a late original may only be history. */
const TERMINAL_STATUSES = Object.freeze(['abandoned', 'reverted', 'delivered', 'accepted', 'submitted', 'finished'])
/** Slice states in which evidence may still be registered. */
const OPEN_STATUSES = Object.freeze(['checked', 'reviewing', 'verifying', 'reviewed'])
/** How often one registration is retried after a real concurrent version conflict. */
const WRITE_TRIES = 3

/** Throw a user-facing error; every message starts with the tool name. */
function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Full SHA-256 of one buffer. */
function sha256Of(buffer) {
  return createHash('sha256').update(buffer).digest('hex')
}

/** Stable digest of one JSON-serializable value. */
function digestOf(value) {
  return createHash('sha256').update(JSON.stringify(value)).digest('hex')
}

/** File-name part safe on every platform; keeps Chinese characters. */
function safeFilePart(value) {
  const text = String(value ?? '')
    .replace(/[\\/:*?"<>|\r\n\t]+/g, '-')
    .replace(/\s+/g, '-')
    .replace(/^-+|-+$/g, '')
    .slice(0, 80)
  return text === '' ? 'original' : text
}

/** One slice by id, or a readable error. */
function findSlice(module, sliceId) {
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const slice = slices.find((item) => item?.id === sliceId)
  if (slice === undefined) fail(`模块里没有 ${sliceId} 这个 Slice`)
  return slice
}

/** Whether this Slice really runs the delivery protocol. */
function isProtocolSlice(slice) {
  return isPlainObject(slice) && isPlainObject(slice.deliveryV2) && slice.deliveryV2.schema === 1
}

/** The candidate of this Slice, or null when none is frozen. */
function candidateOf(slice) {
  const candidate = isPlainObject(slice?.deliveryV2) ? slice.deliveryV2.candidate : null
  if (!isPlainObject(candidate)) return null
  return textOf(candidate.candidateId) !== '' && textOf(candidate.snapshotId) !== ''
    && textOf(candidate.policyId) !== '' ? candidate : null
}

/** The frozen policy of this Slice, or null. */
function policyOf(slice) {
  return isPlainObject(slice?.deliveryV2) && isPlainObject(slice.deliveryV2.policy) ? slice.deliveryV2.policy : null
}

/** The plan generation of one module document. */
function generationOf(module) {
  return Number.isInteger(module?.planGeneration) ? module.planGeneration : 1
}

/**
 * Absolute path one original is archived under. The name carries the full digest, so two different
 * originals can never compete for one archive name and a replay always finds the same file.
 * @param options - `{ moduleDir, sliceId, file }`; `file` is one `originals` entry
 * @returns the absolute archive path, or '' when the file carries no identity
 */
export function originalArchivePathOf({ moduleDir = '', sliceId = '', file = null } = {}) {
  const sha = textOf(file?.sha256).toLowerCase()
  const rel = textOf(file?.relative)
  if (textOf(moduleDir) === '' || textOf(sliceId) === '' || sha === '' || rel === '') return ''
  return join(String(moduleDir), String(sliceId), 'originals', `${sha}-${safeFilePart(basename(toSlash(rel)))}`)
}

/** The module-relative, slash-normalized archive name of one original. */
function archiveNameOf({ moduleDir, sliceId, file }) {
  const target = originalArchivePathOf({ moduleDir, sliceId, file })
  return target === '' ? '' : toSlash(relative(String(moduleDir), target))
}

/**
 * Read the registered originals of one execution from the registration root.
 *
 * Only ordinary files inside the registration root are read: a link, a directory, a path that escapes
 * the root or a name whose real bytes differ from the registered digest stops the registration. The
 * bytes that are verified here are the bytes that are archived later.
 * @param registration - `{ registrationId, root, files: [{ role, relative, sha256, bytes }] }`
 * @returns `{ problem, files, registrationId, root }`; `files` carry the verified `buffer`
 */
async function readRegisteredOriginals(registration) {
  if (!isPlainObject(registration)) {
    return { problem: '受信运行记录里没有原件登记（originals）', files: [] }
  }
  const registrationId = textOf(registration.registrationId)
  if (registrationId === '') {
    return { problem: '受信运行记录没有登记身份（registrationId），跨会话没法重取这批原件', files: [] }
  }
  const rootText = textOf(registration.root)
  if (rootText === '') return { problem: '受信运行记录没有登记根目录', files: [] }
  const list = Array.isArray(registration.files) ? registration.files : []
  if (list.length === 0) return { problem: '受信运行记录没有登记任何原件', files: [] }
  let rootInfo = null
  try {
    rootInfo = await lstat(rootText)
  } catch {
    return { problem: `登记根读不到：${rootText}`, files: [] }
  }
  if (rootInfo.isSymbolicLink()) return { problem: `登记根是一个链接，不收：${rootText}`, files: [] }
  if (!rootInfo.isDirectory()) return { problem: `登记根不是目录：${rootText}`, files: [] }
  let realRoot = ''
  try {
    realRoot = await realpath(rootText)
  } catch {
    return { problem: `登记根的真实路径读不出来：${rootText}`, files: [] }
  }
  const files = []
  for (const item of list) {
    const rel = textOf(item?.relative)
    if (rel === '' || !isSafeRelative(rel)) {
      return { problem: `原件的相对路径不安全：${rel || '（没写）'}`, files: [] }
    }
    const target = join(realRoot, rel)
    let info = null
    try {
      info = await lstat(target)
    } catch {
      return { problem: `原件读不到：${rel}`, files: [] }
    }
    if (info.isSymbolicLink()) return { problem: `原件是一个链接，不收：${rel}`, files: [] }
    if (!info.isFile()) return { problem: `原件不是普通文件，不收：${rel}`, files: [] }
    let realTarget = ''
    try {
      realTarget = await realpath(target)
    } catch {
      return { problem: `原件的真实路径读不出来：${rel}`, files: [] }
    }
    if (!isInside(realTarget, realRoot)) return { problem: `原件逃出了登记根：${rel}`, files: [] }
    let buffer = null
    try {
      buffer = await readFile(realTarget)
    } catch {
      return { problem: `原件的字节读不出来：${rel}`, files: [] }
    }
    const actual = sha256Of(buffer)
    const declared = textOf(item?.sha256).toLowerCase()
    if (declared === '' || declared !== actual) {
      return { problem: `原件换版：${rel}（登记 ${declared || '没写'}，实际 ${actual}）`, files: [] }
    }
    if (Number.isInteger(item?.bytes) && item.bytes !== buffer.length) {
      return { problem: `原件长度和登记的对不上：${rel}`, files: [] }
    }
    files.push({
      role: textOf(item?.role) || 'original',
      relative: rel,
      sha256: actual,
      bytes: buffer.length,
      buffer
    })
  }
  return { problem: '', files, registrationId, root: realRoot }
}

/** What is really at one archive path: its bytes, or why it cannot be used. */
async function readArchivedOne(target) {
  let info = null
  try {
    info = await lstat(target)
  } catch (error) {
    if (error?.code === 'ENOENT') return { kind: 'missing', buffer: null }
    return { kind: 'other', buffer: null }
  }
  if (info.isSymbolicLink()) return { kind: 'link', buffer: null }
  if (!info.isFile()) return { kind: 'other', buffer: null }
  try {
    return { kind: 'file', buffer: await readFile(target) }
  } catch {
    return { kind: 'other', buffer: null }
  }
}

/**
 * Refuse an archive directory that is reached through a link or points outside the module.
 *
 * The Slice directory and the `originals` directory below it are walked component by component: a
 * junction or link anywhere on the way would let a write land outside the module, and a directory that
 * already exists as something else would silently change what an archive name means.
 * @param options - `{ moduleDir, sliceId }`
 * @returns a Chinese sentence, or ''
 */
async function archiveDirectoryProblemOf({ moduleDir, sliceId }) {
  const root = String(moduleDir)
  let rootInfo = null
  try {
    rootInfo = await lstat(root)
  } catch {
    return `模块目录读不到：${root}`
  }
  if (rootInfo.isSymbolicLink()) return `模块目录本身是一个链接，不在它下面归档：${root}`
  let rootReal = ''
  try {
    rootReal = await realpath(root)
  } catch {
    return `模块目录的真实路径读不出来：${root}`
  }
  let current = root
  for (const segment of [String(sliceId), 'originals']) {
    current = join(current, segment)
    let info = null
    try {
      info = await lstat(current)
    } catch (error) {
      // A directory that is not there yet is created by the exclusive write itself.
      if (error?.code === 'ENOENT') return ''
      return `归档目录读不到：${current}`
    }
    if (info.isSymbolicLink()) return `归档目录 ${current} 是一个链接，不在它里面归档`
    if (!info.isDirectory()) return `归档目录 ${current} 不是目录`
    let real = ''
    try {
      real = await realpath(current)
    } catch {
      return `归档目录的真实路径读不出来：${current}`
    }
    if (!isInside(real, rootReal)) return `归档目录 ${current} 指向模块之外`
  }
  return ''
}

/**
 * Compare the archived copies with the originals that were just verified.
 * @param options - `{ moduleDir, sliceId, files, expectArchived }`; `files` carry the verified `buffer`;
 *   `expectArchived` demands that every archive really exists, which a replay and the last check before
 *   the rename both need - an archive that was deleted since is not a successful replay
 * @returns `{ problem, files }`
 */
async function compareArchived({ moduleDir, sliceId, files, expectArchived = false }) {
  const out = []
  for (const file of files) {
    const target = originalArchivePathOf({ moduleDir, sliceId, file })
    if (target === '') return { problem: `原件 ${file.relative} 没有可用的归档位置`, files: [] }
    const read = await readArchivedOne(target)
    if (read.kind === 'link') return { problem: `归档位置是一个链接，不认：${target}`, files: [] }
    if (read.kind === 'other') return { problem: `归档位置不是可读的普通文件：${target}`, files: [] }
    if (read.kind === 'missing') {
      if (expectArchived) return { problem: `归档副本不见了：${target}`, files: [] }
      out.push({
        ...file,
        archive: toSlash(relative(String(moduleDir), target)),
        archiveBuffer: null,
        archived: false
      })
      continue
    }
    if (!read.buffer.equals(file.buffer)) {
      return { problem: `归档副本换了字节：${target}`, files: [] }
    }
    out.push({
      ...file,
      archive: toSlash(relative(String(moduleDir), target)),
      archiveBuffer: read.buffer,
      archived: true
    })
  }
  return { problem: '', files: out }
}

/**
 * Archive the verified bytes without ever replacing an existing file.
 *
 * The buffer that was just verified is handed to the exclusive write as-is, so no intermediate string
 * copy can change a byte. A name that already exists is read back and compared: identical bytes are the
 * same original archived twice (idempotent), different bytes are a conflict and stop the registration.
 * @param options - `{ moduleDir, sliceId, files }`
 * @returns the archive names, in file order
 */
async function archiveOriginals({ moduleDir, sliceId, files }) {
  const directoryProblem = await archiveDirectoryProblemOf({ moduleDir, sliceId })
  if (directoryProblem !== '') fail(directoryProblem)
  const names = []
  for (const file of files) {
    const target = originalArchivePathOf({ moduleDir, sliceId, file })
    if (target === '') fail(`原件 ${file.relative} 没有可用的归档位置`)
    try {
      await writeTextExclusive(target, file.buffer)
    } catch (error) {
      if (error?.code !== 'EEXIST') throw error
      const read = await readArchivedOne(target)
      if (read.kind !== 'file' || !read.buffer.equals(file.buffer)) {
        fail(`归档位置已经有一份字节不同的文件，不覆盖也不认：${target}`)
      }
    }
    names.push(toSlash(relative(String(moduleDir), target)))
  }
  return names
}

/**
 * Why one execution record may not be bound to the current state, or '' when it may.
 *
 * Everything the record claims is compared with what the module really holds: the project, the plan
 * generation, the Slice, the candidate, the snapshot, the policy, the check, the verification inputs and
 * the environment. A record without a real exit status, a trusted clock, registered artifacts, a frozen
 * snapshot or an independent runner is refused instead of being read as a pass.
 * @param options - `{ record, moduleDir, sliceId, planGeneration, candidate, policyId, check, kind, name }`
 * @returns a Chinese sentence, or ''
 */
export function bindProblemOf({ record, moduleDir, sliceId, planGeneration, candidate, policyId, check, kind, name }) {
  if (!isPlainObject(record)) return '受信运行记录不是一个对象，没法核对'
  const runId = textOf(record.runId)
  if (runId === '') return '受信运行记录没有运行身份（runId），不能证明这是哪一次执行'
  const source = textOf(record.source)
  if (!SOURCES.includes(source)) return `受信运行记录的来源「${source || '没写'}」不是 plugin / trusted-external / manual`
  if (pathKey(textOf(record.project)) !== pathKey(String(moduleDir))) {
    return '这份运行记录不属于当前模块目录（项目对不上）'
  }
  if (record.planGeneration !== planGeneration) {
    return `这份运行记录是按计划代次 ${JSON.stringify(record.planGeneration ?? null)} 登记的，现在的是 ${planGeneration}`
  }
  if (textOf(record.sliceId) !== sliceId) return `这份运行记录属于 ${textOf(record.sliceId) || '另一片'}，不是 ${sliceId}`
  if (textOf(record.candidateId) !== textOf(candidate.candidateId)) return '错版：这份运行记录绑的是另一个候选'
  if (textOf(record.snapshotId) !== textOf(candidate.snapshotId)) return '错版：这份运行记录绑的是另一个快照'
  if (textOf(record.policyId) !== textOf(policyId)) return '错版：这份运行记录绑的是另一版开工政策'
  if (record.check !== check) {
    return `这份运行记录是第 ${JSON.stringify(record.check ?? null)} 次检查的，不是当前这一轮（第 ${check} 次）`
  }
  if (textOf(record.verificationDigest) !== textOf(candidate.verificationDigest)) return '验证输入摘要和当前候选对不上'
  if (textOf(record.environmentDigest) !== textOf(candidate.environmentDigest)) return '环境摘要和当前候选对不上'
  const runner = record.runner
  if (!isPlainObject(runner) || textOf(runner.name) === '') return '没有真实运行身份（runner），不能只凭文件证明是谁跑的'
  const command = record.command
  if (!isPlainObject(command) || textOf(command.kind) !== kind || textOf(command.name) !== name) {
    return '这份运行记录跑的不是当前这一项外部验证命令'
  }
  if (!Array.isArray(command.argv) || command.argv.length === 0) return '没有实际执行的命令参数'
  if (textOf(command.cwd) === '') return '没有命令的工作目录'
  if (record.exitCode === null || record.exitCode === undefined) return '没有真实退出状态（exitCode），不能算实跑'
  if (!Number.isInteger(record.exitCode)) return '退出状态不是整数'
  if (typeof record.timedOut !== 'boolean') return '超时状态不明'
  if (typeof record.cancelled !== 'boolean') return '取消状态不明'
  const clock = record.clock
  if (!isPlainObject(clock) || textOf(clock.id) === '') return '没有可信时钟标识（clock.id）'
  if (!CLOCK_UNITS.includes(textOf(clock.unit))) return `时长单位「${textOf(clock.unit) || '没写'}」不明`
  if (textOf(record.startedAt) === '' || textOf(record.finishedAt) === '') return '没有这次执行的起止时刻'
  if (!Number.isInteger(record.durationMs) || record.durationMs < 0) return '时长不是非负整数'
  if (!Array.isArray(record.artifacts) || record.artifacts.length === 0) return '没有登记这次执行的产物'
  for (const artifact of record.artifacts) {
    if (!isPlainObject(artifact) || textOf(artifact.role) === ''
      || !/^[0-9a-f]{64}$/.test(textOf(artifact.sha256).toLowerCase())) {
      return '产物登记不完整（缺角色或摘要）'
    }
  }
  if (record.writeFrozen !== true) return '这次执行没有可核的冻结且已停写的快照或不可写副本'
  if (record.independentRunner !== true) return '这次执行没有可核的独立测试者'
  return ''
}

/** What one registered execution means for the requirement it answers. */
function outcomeOf(record) {
  if (textOf(record.source) === 'manual') return 'observation'
  if (record.cancelled === true || record.timedOut === true) return 'failed'
  return record.exitCode === 0 ? 'passed' : 'failed'
}

/**
 * The complete execution facts of one entry, in a stable order.
 *
 * Idempotency compares all of it, never a digest of the originals alone: a run that comes back with a
 * different command, exit status, clock, runner, artifact or verification input is a different fact and
 * must not be swallowed by a replay.
 */
function executionFactsOf(entry) {
  return {
    source: textOf(entry?.source),
    outcome: textOf(entry?.outcome),
    passed: entry?.passed === true,
    project: textOf(entry?.project),
    sliceId: textOf(entry?.sliceId),
    planGeneration: entry?.planGeneration ?? null,
    candidateId: textOf(entry?.candidateId),
    snapshotId: textOf(entry?.snapshotId),
    policyId: textOf(entry?.policyId),
    check: entry?.check ?? null,
    verificationDigest: textOf(entry?.verificationDigest),
    environmentDigest: textOf(entry?.environmentDigest),
    writeFrozen: entry?.writeFrozen === true,
    independentRunner: entry?.independentRunner === true,
    registrationId: textOf(entry?.registration?.registrationId),
    originalsDigest: textOf(entry?.originalsDigest),
    run: {
      runId: textOf(entry?.run?.runId),
      runner: entry?.run?.runner ?? null,
      attemptId: entry?.run?.attemptId ?? null,
      command: entry?.run?.command ?? null,
      exitCode: entry?.run?.exitCode ?? null,
      timedOut: entry?.run?.timedOut === true,
      cancelled: entry?.run?.cancelled === true,
      clock: entry?.run?.clock ?? null,
      startedAt: textOf(entry?.run?.startedAt),
      finishedAt: textOf(entry?.run?.finishedAt),
      durationMs: entry?.run?.durationMs ?? null,
      durationUnit: textOf(entry?.run?.durationUnit)
    },
    artifacts: Array.isArray(entry?.artifacts) ? entry.artifacts : []
  }
}

/** Whether two entries of the same run carry exactly the same execution facts. */
function sameExecutionFacts(left, right) {
  return JSON.stringify(executionFactsOf(left)) === JSON.stringify(executionFactsOf(right))
}

/** The entry already registered for this candidate, command and run, or null. */
function findRegisteredEntry(slice, { candidateId, kind, name, runId }) {
  const entries = Array.isArray(slice?.deliveryV2?.evidence) ? slice.deliveryV2.evidence : []
  return entries.find((entry) => isPlainObject(entry)
    && textOf(entry.candidateId) === textOf(candidateId)
    && textOf(entry.kind) === textOf(kind)
    && textOf(entry.name) === textOf(name)
    && textOf(entry.run?.runId) === textOf(runId)) ?? null
}

/** One evidence entry as this version stores it. */
function buildEntry({
  record, moduleDir, sliceId, planGeneration, candidate, policyId, check, kind, name,
  files, by, userQuote, at, measurement = null
}) {
  const outcome = outcomeOf(record)
  const originals = files.map((file) => ({
    role: file.role,
    relative: file.relative,
    sha256: file.sha256,
    bytes: file.bytes,
    archive: archiveNameOf({ moduleDir, sliceId, file })
  }))
  return {
    schema: ORIGINAL_EVIDENCE_SCHEMA,
    evidenceId: randomUUID(),
    kind,
    name,
    requirement: `external:${kind}:${name}`,
    // The identity of this run came from the trusted host execution record, never from the request.
    // `kind` stays the command stage, so this entry can never answer the `independent-review`
    // requirement even though it carries the same identity source.
    identitySource: 'host-identity',
    source: textOf(record.source),
    outcome,
    passed: outcome === 'passed',
    by,
    userQuote,
    project: String(moduleDir),
    sliceId,
    planGeneration,
    candidateId: textOf(candidate.candidateId),
    snapshotId: textOf(candidate.snapshotId),
    policyId: textOf(policyId),
    check,
    verificationDigest: textOf(candidate.verificationDigest),
    environmentDigest: textOf(candidate.environmentDigest),
    writeFrozen: record.writeFrozen === true,
    independentRunner: record.independentRunner === true,
    registration: {
      registrationId: textOf(record.originals?.registrationId),
      root: textOf(record.originals?.root)
    },
    run: {
      runId: textOf(record.runId),
      runner: { name: textOf(record.runner?.name), kind: textOf(record.runner?.kind) },
      attemptId: textOf(record.attemptId) === '' ? null : textOf(record.attemptId),
      command: {
        kind: textOf(record.command?.kind),
        name: textOf(record.command?.name),
        argv: (Array.isArray(record.command?.argv) ? record.command.argv : []).map((item) => String(item)),
        cwd: textOf(record.command?.cwd)
      },
      exitCode: record.exitCode,
      timedOut: record.timedOut === true,
      cancelled: record.cancelled === true,
      clock: {
        id: textOf(record.clock?.id),
        unit: textOf(record.clock?.unit),
        monotonic: record.clock?.monotonic === true
      },
      startedAt: textOf(record.startedAt),
      finishedAt: textOf(record.finishedAt),
      durationMs: record.durationMs,
      durationUnit: 'ms'
    },
    artifacts: (Array.isArray(record.artifacts) ? record.artifacts : []).map((artifact) => ({
      role: textOf(artifact?.role),
      sha256: textOf(artifact?.sha256).toLowerCase(),
      bytes: Number.isInteger(artifact?.bytes) ? artifact.bytes : null
    })),
    originals,
    originalsDigest: digestOf(originals.map((file) => [file.role, file.relative, file.sha256, file.bytes])),
    verifiedAt: at,
    // The measurement facts of this very run, exactly as the trusted host registered them. They are
    // never taken from the request; an answer without them simply carries no measurement.
    ...(measurement === null ? {} : { measurement })
  }
}

/**
 * The paired-measurement facts one trusted answer carries, or null.
 *
 * The host registers where a run sits in its pair (side, order position, frozen rule, comparability
 * fields and the separated capture); the plugin only keeps what the host said. An answer that carries
 * no such facts is an ordinary controlled run and can never be measured later.
 * @param answer - the trusted host answer
 * @returns the measurement facts, or null
 */
function measurementFactsOf(answer) {
  if (!isPlainObject(answer)) return null
  if (!isPlainObject(answer.candidate) || !isPlainObject(answer.verification)) return null
  const state = textOf(answer.state)
  if (state === '') return null
  return {
    state,
    clockSource: textOf(answer.clockSource),
    synthetic: answer.synthetic === true,
    notRealMeasurement: answer.notRealMeasurement === true,
    candidate: JSON.parse(JSON.stringify(answer.candidate)),
    verification: JSON.parse(JSON.stringify(answer.verification))
  }
}

/**
 * Whether one external verification command of this Slice is satisfied by a trusted original.
 *
 * The rule is the same one `evidenceBlockers` applies: only an entry bound to the current candidate
 * counts, a real failed run of that candidate keeps it unsatisfied whatever else was registered, and a
 * manual observation is never a pass. The two older generations have no `deliveryV2` record and are
 * therefore never satisfied by this function.
 * @param slice - one Slice record
 * @param options - `{ kind, name, candidateId }`; `candidateId` defaults to the Slice's own candidate
 * @returns true when a trusted passing original of that candidate answers the command
 */
export function originalRequirementSatisfiedOf(slice, { kind, name, candidateId = null } = {}) {
  const record = isPlainObject(slice?.deliveryV2) ? slice.deliveryV2 : null
  if (record === null) return false
  const usedCandidateId = candidateId !== null
    ? textOf(candidateId)
    : textOf(candidateOf(slice)?.candidateId)
  if (usedCandidateId === '') return false
  const entries = (Array.isArray(record.evidence) ? record.evidence : []).filter(isPlainObject)
  const mine = entries.filter((entry) => (
    textOf(entry.kind) === textOf(kind) && textOf(entry.name) === textOf(name)
    && textOf(entry.candidateId) === usedCandidateId
  ))
  if (mine.some((entry) => textOf(entry.outcome) === 'failed')) return false
  return mine.some((entry) => textOf(entry.outcome) === 'passed')
}

/**
 * The external verification requirements of the current candidate that are still not satisfied.
 *
 * This is the pure consumption point: it reads published records only, never a file. A real failed run
 * of the current candidate stays a failure no matter what else was registered for it; a manual
 * observation is never a pass; a requirement nothing was registered for is a gap.
 * @param slice - one Slice record
 * @param options - `{ policy, candidate, item }`; `item` narrows the answer to one `{ kind, name }`
 * @returns Chinese sentences, one per unsatisfied requirement
 */
export function evidenceBlockers(slice, { policy = null, candidate = null, item = null } = {}) {
  const record = isPlainObject(slice?.deliveryV2) ? slice.deliveryV2 : null
  if (record === null) return []
  const usedPolicy = isPlainObject(policy) ? policy : policyOf(slice)
  if (usedPolicy === null) return []
  const usedCandidate = isPlainObject(candidate) ? candidate : candidateOf(slice)
  const entries = (Array.isArray(record.evidence) ? record.evidence : []).filter(isPlainObject)
  const wanted = item !== null
    ? [item]
    : (Array.isArray(usedPolicy.requirements?.evidence) ? usedPolicy.requirements.evidence : [])
      .map((value) => externalItemOf(usedPolicy, textOf(value)))
      .filter((value) => value !== null)
  const blockers = []
  for (const one of wanted) {
    const kind = textOf(one?.kind)
    const name = textOf(one?.name)
    if (name === '') continue
    const mine = entries.filter((entry) => (
      textOf(entry.kind) === kind && textOf(entry.name) === name
      && (usedCandidate === null || textOf(entry.candidateId) === textOf(usedCandidate.candidateId))
    ))
    if (mine.some((entry) => textOf(entry.outcome) === 'failed')) {
      blockers.push(`当前候选的外部验证「${name}」实跑没有通过：这份失败原件是这一版的真实结果，`
        + '别的记录、另一件成功或跳过阶段都盖不掉它；重新 check 生成新候选后再验')
      continue
    }
    if (mine.some((entry) => textOf(entry.outcome) === 'passed')) continue
    if (mine.some((entry) => textOf(entry.outcome) === 'observation')) {
      blockers.push(`当前候选的外部验证「${name}」只有人工观察，没有可信实跑原件：人工观察不能算关键通过`)
      continue
    }
    blockers.push(`当前候选还缺外部验证「${name}」的可信实跑原件：外部命令不会由插件本地执行，`
      + '手动登记、自述、普通证据记录或跳过阶段都不能算通过；只有同一轮、对应命令确有未命中 paths 的'
      + '系统记录才免验')
  }
  return blockers
}

/**
 * One `external:<kind>:<name>` requirement as `{ kind, name }`, or null when the policy does not bind it.
 * @param policy - the frozen policy
 * @param category - one required-evidence category
 * @returns `{ kind, name }` (the configured name when known), or null
 */
function externalItemOf(policy, category) {
  const prefix = 'external:'
  if (!category.startsWith(prefix)) return null
  const rest = category.slice(prefix.length)
  const colon = rest.indexOf(':')
  if (colon <= 0) return null
  const kind = rest.slice(0, colon)
  const name = rest.slice(colon + 1)
  if ((kind !== 'build' && kind !== 'test') || name === '') return null
  const commands = Array.isArray(policy?.commands) ? policy.commands : []
  const command = commands.find((item) => isPlainObject(item)
    && textOf(item.kind) === kind && textOf(item.name) === name)
  if (command === undefined || command?.definition?.external !== true) return null
  const rawName = typeof command?.rawName === 'string' && command.rawName !== '' ? command.rawName : name
  return { kind, name: rawName }
}

/**
 * Re-read one registered entry on site: the registered originals and the archived copies.
 *
 * This is the second, separate consumption point. It hands back the very buffers it verified, so a
 * measurement step works on the bytes that were checked instead of reading a path a second time. The
 * registration root is re-read through the trusted registration identity the entry carries; a caller
 * that re-obtained a fresh registration from the host passes it as `registration`.
 *
 * The archive directory is checked before any file is read: a module root, a slice directory or an
 * `originals` directory that is a link, is not a directory or points outside the module stops this
 * re-verification, so an archive path is never read through a node that was swapped in.
 * @param options - `{ moduleDir, sliceId, entry, registration }`
 * @returns `{ ok, problems, files }`; `files[i]` carries `buffer` (registered) and `archiveBuffer`
 */
export async function reverifyOriginalEvidence({
  moduleDir = '', sliceId = '', entry = null, registration = null
} = {}) {
  if (!isPlainObject(entry) || !Array.isArray(entry.originals) || entry.originals.length === 0) {
    return { ok: false, problems: ['没有可复核的原件记录'], files: [] }
  }
  const directoryProblem = await archiveDirectoryProblemOf({ moduleDir, sliceId })
  if (directoryProblem !== '') return { ok: false, problems: [directoryProblem], files: [] }
  const expected = entry.originals.map((file) => ({
    role: textOf(file?.role) || 'original',
    relative: textOf(file?.relative),
    sha256: textOf(file?.sha256).toLowerCase(),
    bytes: Number.isInteger(file?.bytes) ? file.bytes : null,
    archive: textOf(file?.archive)
  }))
  const problems = []
  const reg = isPlainObject(registration)
    ? registration
    : (isPlainObject(entry.registration) ? entry.registration : null)
  let registered = null
  if (reg !== null && textOf(reg.root) !== '') {
    const read = await readRegisteredOriginals({
      registrationId: reg.registrationId,
      root: reg.root,
      files: expected.map((file) => ({
        role: file.role, relative: file.relative, sha256: file.sha256, bytes: file.bytes
      }))
    })
    if (read.problem !== '') problems.push(read.problem)
    else registered = read.files
  } else {
    problems.push('这次复核没有登记根的受信身份，只核了归档副本')
  }
  const files = []
  for (let index = 0; index < expected.length; index += 1) {
    const want = expected[index]
    const target = originalArchivePathOf({ moduleDir, sliceId, file: want })
    if (target === '') {
      problems.push(`原件 ${want.relative || '（没写）'} 没有可用的归档位置`)
      continue
    }
    const read = await readArchivedOne(target)
    if (read.kind === 'link' || read.kind === 'other') {
      problems.push(`归档位置不是可读的普通文件：${target}`)
      continue
    }
    const registeredBuffer = registered === null ? null : registered[index]?.buffer ?? null
    if (read.kind === 'missing') {
      problems.push(`归档副本不见了：${target}`)
      files.push({
        ...want,
        archive: toSlash(relative(String(moduleDir), target)),
        buffer: registeredBuffer,
        archiveBuffer: null
      })
      continue
    }
    if (sha256Of(read.buffer) !== want.sha256) problems.push(`归档副本换了字节：${target}`)
    if (registeredBuffer !== null && !registeredBuffer.equals(read.buffer)) {
      problems.push(`登记原件和归档副本不是同一份字节：${want.relative}`)
    }
    files.push({
      ...want,
      archive: toSlash(relative(String(moduleDir), target)),
      buffer: registeredBuffer ?? read.buffer,
      archiveBuffer: read.buffer
    })
  }
  return { ok: problems.length === 0, problems, files }
}

/** Whether an error is the store's real concurrent version conflict. */
function isVersionConflict(error) {
  return /别的会话刚改过这个模块/.test(String(error?.message ?? ''))
}

/**
 * Take one external verification original into the delivery record.
 *
 * The order is fixed: the current state is read, the site is verified, the trusted record is asked for
 * and bound, the registered originals are read and the archived copies compared, and only then is the
 * entry published under the delivery write gate. A real concurrent version conflict is retried, and a
 * retry re-reads everything first - so an original replaced before the retry stops the write. The
 * archive happens inside the lock, and the last check before the rename re-reads the originals again.
 * @param options - `{ moduleDir, sliceId, kind, name, by, userQuote, context, grantOf, verifySite }`
 * @returns `{ ok, idempotent, entry, checkFilePath, outcome, runId, registrationId }`
 */
export async function consumeOriginalEvidence({
  moduleDir, sliceId, kind, name, by = 'lead', userQuote = null, context = {},
  grantOf = null, verifySite = null
}) {
  const seam = typeof context?.deliveryOriginalEvidence === 'function' ? context.deliveryOriginalEvidence : null
  if (seam === null) {
    fail('当前工具实例没有安装受信运行记录接缝（deliveryOriginalEvidence），'
      + '取不到这次外部验证的原始执行记录；自报结果、手写输出或截图都不能登记成关键通过，这次没有写任何状态')
  }
  if (typeof grantOf !== 'function') fail('这次登记没有带上项目授权核对，不能把已收原件写成业务状态')

  for (let attempt = 0; attempt < WRITE_TRIES; attempt += 1) {
    const module = await readModule(moduleDir)
    const slice = findSlice(module, sliceId)
    if (!isProtocolSlice(slice)) fail(`${sliceId} 没有运行交付协议，不能按受控实跑收原件`)
    const status = String(slice.status ?? '')
    if (TERMINAL_STATUSES.includes(status)) {
      fail(`${sliceId} 已经结束（当前状态：${status}）：这次交来的原件只作历史，`
        + '不会回写旧版、不会推进状态，也没有归档任何东西')
    }
    if (!OPEN_STATUSES.includes(status)) {
      fail(`${sliceId} 现在不能登记证据（当前状态：${status}）；只有检查之后、报告之前才能登记`)
    }
    const checks = Array.isArray(slice.checks) ? slice.checks : []
    const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
    if (lastCheck === null) fail(`${sliceId} 还没有检查记录，先 check`)
    if (!Number.isInteger(lastCheck.n) || lastCheck.n < 1) {
      fail(`${sliceId} 最后一条检查记录的编号是 ${JSON.stringify(lastCheck.n)}，不是有效编号；先人工把这个模块改对再继续`)
    }
    const n = lastCheck.n
    const candidate = candidateOf(slice)
    if (candidate === null) fail(`${sliceId} 当前候选还没有冻结，没有可绑定的版本`)
    const policy = policyOf(slice)
    if (policy === null) fail(`${sliceId} 的开工政策读不出来，不能绑定这次实跑`)
    const policyId = textOf(policy.policyId)
    const planGeneration = generationOf(module)
    const checkFilePath = verifySite === null ? null : await verifySite(module, slice, lastCheck, checks.length - 1)

    // The authorization boundary is asked before anything is read or archived, and again inside the lock.
    const granted = await grantOf({ moduleDir, module, slice, context })
    if (textOf(granted?.problem) !== '') fail(String(granted.problem))
    const gate = granted?.gate ?? null
    if (gate === null || typeof gate.optionsOf !== 'function') {
      fail('当前工具实例没有可用的写入门，不能把已收原件写成业务状态')
    }

    const answer = await seam({
      moduleDir, module, slice, sliceId, planGeneration,
      candidateId: textOf(candidate.candidateId), snapshotId: textOf(candidate.snapshotId), policyId,
      check: n, kind, name, requirement: `external:${kind}:${name}`
    })
    if (!isPlainObject(answer)) fail('受信运行记录接缝没有返回可读的结果，这次没有写任何状态')
    if (answer.state === 'none') {
      const why = textOf(answer.reason)
      fail(`主机没有登记第 ${n} 次检查里「${name}」的原始执行记录：没有实跑就没有原件，这次没有写任何状态`
        + `${why === '' ? '' : `（${why}）`}`)
    }
    if (answer.state !== 'recorded') {
      fail(`主机这次答不出「${name}」的原始执行记录（${textOf(answer.reason) || textOf(answer.state) || '原因没写'}），`
        + '这次没有写任何状态')
    }
    const record = answer.record
    const bindProblem = bindProblemOf({
      record, moduleDir, sliceId, planGeneration, candidate, policyId, check: n, kind, name
    })
    if (bindProblem !== '') fail(`${bindProblem}；记录与归档都没有写`)

    const registered = await readRegisteredOriginals(record.originals)
    if (registered.problem !== '') fail(`${registered.problem}；记录与归档都没有写`)

    const entry = buildEntry({
      record, moduleDir, sliceId, planGeneration, candidate, policyId, check: n, kind, name,
      files: registered.files, by, userQuote, at: typeof context?.now === 'function'
        ? String(context.now())
        : new Date().toISOString(),
      measurement: measurementFactsOf(answer)
    })

    const existing = findRegisteredEntry(slice, {
      candidateId: entry.candidateId, kind, name, runId: entry.run.runId
    })
    // A run that comes back with different execution facts is refused first: the archive check below
    // must never turn a changed run into a "the copy is missing" sentence.
    if (existing !== null && !sameExecutionFacts(existing, entry)) {
      fail(`同一个运行身份 ${entry.run.runId} 这次交来的执行事实和已经登记的不一样`
        + '（命令、退出状态、时钟、运行者、产物、验证输入或原件任一项变了都不能当成重发）；'
        + '已登记的原件保持不变，这次没有写任何状态')
    }
    // A first registration may find no archive yet; a replay has to find the very archive the earlier
    // registration wrote, so a deleted copy is a refusal and never a successful replay.
    const directoryProblem = await archiveDirectoryProblemOf({ moduleDir, sliceId })
    if (directoryProblem !== '') fail(`${directoryProblem}；记录与归档都没有写`)
    const compared = await compareArchived({
      moduleDir, sliceId, files: registered.files, expectArchived: existing !== null
    })
    if (compared.problem !== '') fail(`${compared.problem}；记录与归档都没有写`)

    if (existing !== null) {
      return {
        ok: true,
        idempotent: true,
        entry: existing,
        checkFilePath,
        outcome: textOf(existing.outcome),
        runId: textOf(existing.run?.runId),
        registrationId: textOf(existing.registration?.registrationId)
      }
    }

    const options = {
      ...gate.optionsOf({
        beforeCommit: async () => {
          await archiveOriginals({ moduleDir, sliceId, files: registered.files })
        },
        select: () => 0
      }),
      beforeSelect: async () => {
        // The last look before the rename: the registered originals and the archived copies are read
        // again, and the archive has to really be there by now, so an original replaced or removed
        // after the archive still stops the write.
        const again = await readRegisteredOriginals(record.originals)
        if (again.problem !== '') fail(`写前复核：${again.problem}`)
        const againDirectory = await archiveDirectoryProblemOf({ moduleDir, sliceId })
        if (againDirectory !== '') fail(`写前复核：${againDirectory}`)
        const againArchived = await compareArchived({
          moduleDir, sliceId, files: again.files, expectArchived: true
        })
        if (againArchived.problem !== '') fail(`写前复核：${againArchived.problem}`)
      }
    }
    let updated = null
    try {
      updated = await updateModule(moduleDir, module.revision, (draft) => {
        const target = findSlice(draft, sliceId)
        const list = Array.isArray(target.deliveryV2.evidence) ? target.deliveryV2.evidence : []
        target.deliveryV2.evidence = [...list, entry]
        return null
      }, options)
    } catch (error) {
      // A real concurrent write moved the revision: the next attempt re-reads the module, re-asks the
      // host and re-verifies the originals, so a retry can never publish on a stale view.
      if (isVersionConflict(error) && attempt < WRITE_TRIES - 1) continue
      throw error
    }
    return {
      ok: true,
      idempotent: false,
      entry,
      module: updated.module,
      checkFilePath,
      outcome: entry.outcome,
      runId: entry.run.runId,
      registrationId: entry.registration.registrationId
    }
  }
  fail('这次登记连续遇到并发版本冲突，没有写任何状态；请重新调用')
}
