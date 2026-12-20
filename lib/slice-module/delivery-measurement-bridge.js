/**
 * Paired performance measurement of the delivery protocol: the adapter between the archived originals
 * of item 9 and the verified measurement core.
 *
 * The core never reads a file. This module is the only place that turns published evidence entries
 * into the core's input, and it does so from the very buffers `reverifyOriginalEvidence` has just
 * verified - a measurement never re-reads a path a second time.
 *
 * Two consumption points stay separate, exactly like the original archive:
 * - `measurementBlockers` is a pure reading of the published verdict and never touches a file;
 * - `refreshPairedMeasurement` re-reads the registered originals and the archived copies on site,
 *   asks the trusted host for the frozen rule bytes and the registered pair, evaluates the pair and
 *   publishes the verdict.
 *
 * The rule identity is frozen in the policy before any run exists; a rule that is not the frozen one
 * is a pending-evidence fact, never a threshold verdict. A verdict that is not bound to the trusted
 * registration, or whose data is a synthetic replay, can never be reported as a verified measurement
 * of a target machine. An over-threshold figure is a hard failure only when it was computed on
 * complete, comparable, bound data under the frozen rule version; every other state stays pending
 * evidence.
 *
 * One evaluation is one registered pair: all the runs the trusted host lists under it, each bound to
 * this candidate, to one registration batch and to the rule of the pair. Entries of another batch stay
 * in the record as history; they are never mixed into the evaluation and never rewritten.
 */

import { createHash } from 'node:crypto'
import { readModule, updateModule } from './store.js'
import { deliveryProblemOf } from './delivery-contract.js'
import { reverifyOriginalEvidence } from './delivery-evidence-v2.js'
import { evaluatePairedMeasurement, MEASUREMENT_SCHEMA } from './delivery-measurement.js'
import { interruptedWriteOf } from './interrupted-write.js'

const PREFIX = 'slice_module：'
const HEX64 = /^[0-9a-f]{64}$/
/** The required-evidence category a frozen measurement adds to the policy. */
export const MEASUREMENT_CATEGORY = 'paired-measurement'
/** The only shape of a published verdict this version writes and reads. */
export const MEASUREMENT_VERDICT_SCHEMA = 1
/** Slice states in which a measurement may still be refreshed. */
const OPEN_STATUSES = Object.freeze(['checked', 'reviewing', 'verifying', 'reviewed'])
/** Slice states in which a late measurement may only be history. */
const TERMINAL_STATUSES = Object.freeze(['abandoned', 'reverted', 'delivered', 'accepted', 'submitted', 'finished'])
/** Original roles the core requires; the adapter never invents one. */
const TIMING_ROLES = Object.freeze(['frame-table', 'measurement-meta', 'log'])

function fail(message) {
  throw new Error(`${PREFIX}${message}`)
}

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function sha256Of(bytes) {
  return createHash('sha256').update(bytes).digest('hex')
}

/** JSON text with object keys sorted, so two records of the same facts compare equal. */
function stableTextOf(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableTextOf(item)).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableTextOf(value[key])}`).join(',')}}`
  }
  if (value === undefined) return 'null'
  return JSON.stringify(value)
}

/**
 * One stored verdict without its clock fields, so a re-evaluation that changed no fact is recognized as
 * the record that is already published.
 * @param record - one published verdict
 * @returns the record without `at` and without the clock of its `lastEvaluation`, or null
 */
function comparableRecordOf(record) {
  if (!isPlainObject(record)) return null
  const copy = { ...record }
  delete copy.at
  if (isPlainObject(copy.lastEvaluation)) {
    const last = { ...copy.lastEvaluation }
    delete last.at
    copy.lastEvaluation = last
  }
  return copy
}

/** One slice by id, or a readable error. */
function findSlice(module, sliceId) {
  const slices = Array.isArray(module?.slices) ? module.slices : []
  const slice = slices.find((item) => item?.id === sliceId)
  if (slice === undefined) fail(`模块里没有 ${sliceId} 这个 Slice`)
  return slice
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
 * The measurement rule identity the policy froze before any run existed, or null.
 * @param policy - the frozen policy of one Slice
 * @returns `{ ruleId, ruleVersion, sha256 }`, or null when this policy requires no measurement
 */
export function frozenMeasurementOf(policy) {
  const raw = isPlainObject(policy?.measurement) ? policy.measurement : null
  if (raw === null) return null
  const ruleId = textOf(raw.ruleId)
  const ruleVersion = textOf(raw.ruleVersion)
  const sha256 = textOf(raw.sha256).toLowerCase()
  if (ruleId === '' || ruleVersion === '' || !HEX64.test(sha256)) return null
  return { ruleId, ruleVersion, sha256 }
}

/** The published verdict of this Slice, or null. */
function verdictOf(slice) {
  const record = isPlainObject(slice?.deliveryV2) ? slice.deliveryV2.measurement : null
  return isPlainObject(record) ? record : null
}

/** The measurement facts the trusted answer carried into one published entry, or null. */
function entryMeasurementOf(entry) {
  const facts = isPlainObject(entry?.measurement) ? entry.measurement : null
  if (facts === null) return null
  if (textOf(facts.state) === '' || !isPlainObject(facts.candidate) || !isPlainObject(facts.verification)) return null
  return facts
}

/** Codes of one severity, in finding order, without duplicates. */
function codesOf(findings, severity) {
  const out = []
  for (const finding of findings) {
    if (finding?.severity !== severity) continue
    const code = textOf(finding.code)
    if (code !== '' && !out.includes(code)) out.push(code)
  }
  return out
}

/**
 * What the published records say about the paired measurement of this candidate.
 *
 * This is the pure reading: it never touches a file. `none` means this policy requires no measurement at
 * all; `waiting` means it is required and nothing was published yet; `stale` means the published verdict
 * belongs to another candidate, policy, check or rule version; `unreadable` means the verdict has a shape
 * this version cannot read; `hard` is an over-threshold failure on complete, comparable, same-version
 * data bound to the trusted registration; `missing` is every pending-evidence state (wrong version,
 * absent measurement, unbound registration, incomparable pair, synthetic replay); `pass` is the only
 * state that answers the requirement.
 * @param slice - one Slice record
 * @param options - `{ policy, candidate, check }`; each defaults to the Slice's own record
 * @returns `{ status, detail }`; `detail` is the Chinese sentence of every state but `none` and `pass`
 */
function measurementStateOf(slice, { policy = null, candidate = null, check = null } = {}) {
  const usedPolicy = isPlainObject(policy) ? policy : policyOf(slice)
  if (usedPolicy === null) return { status: 'none', detail: '' }
  // A policy that requires the category without a readable frozen rule identity can never be answered:
  // the basis a verdict would be judged against is missing, so this is a gap and never a pass.
  const required = (Array.isArray(usedPolicy.requirements?.evidence) ? usedPolicy.requirements.evidence : [])
    .map(textOf)
    .includes(MEASUREMENT_CATEGORY)
  const frozen = frozenMeasurementOf(usedPolicy)
  if (frozen === null) {
    if (!required) return { status: 'none', detail: '' }
    return {
      status: 'missing',
      detail: '这一版政策把配对性能测量列为必需证据，但政策里读不到冻结的测量规则身份'
        + '（ruleId、ruleVersion 和 64 位 sha256 都要有）：冻结依据缺失，不能放行，也不能按别的规则补测；'
        + '先重新开工，把测量规则冻结进政策'
    }
  }
  const usedCandidate = isPlainObject(candidate) ? candidate : candidateOf(slice)
  const checks = Array.isArray(slice?.checks) ? slice.checks : []
  const last = isPlainObject(check) ? check : (checks.length > 0 ? checks[checks.length - 1] : null)
  const n = Number.isInteger(last?.n) ? last.n : null
  const verdict = verdictOf(slice)
  const waiting = '配对性能测量还没有结论：需要同一登记批次里基准与候选各次的帧表、测量元数据和日志，'
    + '并按冻结规则判定；缺测、错版、不可比或未绑定都只能算待补证，不能算通过'
  if (verdict === null) return { status: 'waiting', detail: waiting }
  if (verdict.schema !== MEASUREMENT_VERDICT_SCHEMA || verdict.coreSchema !== MEASUREMENT_SCHEMA) {
    return {
      status: 'unreadable',
      detail: '配对性能测量的结论不是这一版能读的形状（schema 对不上）：这条结论既不能当通过，也不能当超阈；'
        + '重新测量后再判'
    }
  }
  if (usedCandidate === null || textOf(verdict.candidateId) !== textOf(usedCandidate.candidateId)) {
    return {
      status: 'stale',
      detail: '配对性能测量的结论不是当前候选的：候选换版以后要重新收原件、重新测量，旧结论不能当这一版的证据'
    }
  }
  if (textOf(verdict.policyId) !== textOf(usedPolicy.policyId)) {
    return { status: 'stale', detail: '配对性能测量的结论不是按现在的开工政策做的：政策变了以后要重新测量' }
  }
  if (n !== null && verdict.check !== n) {
    return {
      status: 'stale',
      detail: `配对性能测量的结论属于第 ${JSON.stringify(verdict.check ?? null)} 次检查，不是当前这一轮（第 ${n} 次）`
    }
  }
  if (textOf(verdict.ruleSha256).toLowerCase() !== frozen.sha256) {
    return {
      status: 'stale',
      detail: `配对性能测量用的不是冻结的那版规则（冻结 ${frozen.ruleId}@${frozen.ruleVersion}）：`
        + '换版只能算待补证，不能按另一版阈值放行'
    }
  }
  const status = textOf(verdict.status)
  if (status === 'hard') {
    // Only a hard failure the trusted registration really bound can stand as one. A record that says
    // over-threshold without that binding was computed on wrong-version, unbound or incomplete input:
    // it is pending evidence, never a hard failure and never a pass.
    if (verdict.bound !== true) {
      const pending = Array.isArray(verdict.missing) ? verdict.missing.map(textOf).filter((code) => code !== '') : []
      return {
        status: 'missing',
        detail: `当前候选的配对性能测量还不能下结论（待补证${pending.length > 0 ? `：${pending.join('、')}` : ''}）：`
          + '这条超阈结论没有绑定到受信登记批次，不是在冻结版本、完整可比的输入上算出的；'
          + '错版、缺测、不可比或未绑定都不能算通过，也不能变成超阈'
      }
    }
    const codes = Array.isArray(verdict.hard) ? verdict.hard.map(textOf).filter((code) => code !== '') : []
    return {
      status: 'hard',
      detail: `当前候选的配对性能测量超阈（硬失败${codes.length > 0 ? `：${codes.join('、')}` : ''}）：`
        + '这是完整、可比、同版数据上的真实超阈，证据问题盖不掉它，也不能靠换阈值或重跑样本洗掉'
    }
  }
  if (status !== 'pass') {
    const codes = Array.isArray(verdict.missing) ? verdict.missing.map(textOf).filter((code) => code !== '') : []
    return {
      status: 'missing',
      detail: `当前候选的配对性能测量还不能下结论（待补证${codes.length > 0 ? `：${codes.join('、')}` : ''}）：`
        + '错版、缺测、不可比或未绑定都不能算通过，也不能变成超阈'
    }
  }
  if (verdict.bound !== true) {
    return {
      status: 'missing',
      detail: '配对性能测量没有绑定到受信登记批次：未绑定的回放不能当交付证据，只能算待补证'
    }
  }
  if (verdict.usableAsDeliveryEvidence !== true) {
    return {
      status: 'missing',
      detail: '配对性能测量的结论没有标成可用的交付证据（绑定或结论状态对不上）：只能算待补证，不能算通过'
    }
  }
  if (verdict.synthetic === true || verdict.notRealMeasurement === true || verdict.targetMachineVerified !== true) {
    return {
      status: 'missing',
      detail: '配对性能测量是合成回放，不是目标机实测：它证明了判定链路，不能证明目标机性能；'
        + '合成样本即使计算通过也拦着目标机放行，目标机实测未验'
    }
  }
  return { status: 'pass', detail: '' }
}

/**
 * What still stops the paired measurement of this candidate, judged from the published records only.
 *
 * This is the pure consumption point: it never reads a file. An over-threshold verdict on complete,
 * comparable, same-version data bound to the trusted registration is a hard failure that no evidence
 * problem can override; a wrong version, an absent measurement, an unbound registration or a pair that
 * is not comparable stays pending evidence. A verdict that is not bound, or whose data is a synthetic
 * replay, is never reported as a verified measurement of a target machine.
 * @param slice - one Slice record
 * @param options - `{ policy, candidate, check }`; each defaults to the Slice's own record
 * @returns Chinese sentences, one per gap; empty when the frozen measurement is answered
 */
export function measurementBlockers(slice, options = {}) {
  const state = measurementStateOf(slice, options)
  return state.status === 'none' || state.status === 'pass' ? [] : [state.detail]
}

/**
 * The paired measurement of this candidate as server facts of one review grading round.
 *
 * The published verdict is a server-verified fact, not a Reviewer finding: an over-threshold failure is
 * a hard fact no choice can settle when the trusted registration bound it on complete, comparable,
 * frozen-version data, and every pending-evidence state (absent, wrong version, unbound, incomparable,
 * synthetic) is a missing fact. A Slice whose policy requires no measurement contributes nothing, so
 * the old generations keep their grading exactly as it was.
 * @param slice - one Slice record
 * @param options - `{ policy, candidate, check }`; each defaults to the Slice's own record
 * @returns the facts to group, in stable order; empty when the frozen measurement is answered
 */
export function measurementGradingFactsOf(slice, options = {}) {
  const state = measurementStateOf(slice, options)
  if (state.status === 'none' || state.status === 'pass') return []
  return [{
    id: 'measurement:paired',
    rootId: 'fact:measurement:paired',
    classification: state.status === 'hard' ? 'hard' : 'missing',
    detail: state.detail,
    evidenceRefs: []
  }]
}

/** The core's run record, rebuilt from one published entry and the measurement facts it carries. */
function coreRecordOf(entry, facts) {
  return {
    state: textOf(facts.state),
    clockSource: textOf(facts.clockSource),
    synthetic: facts.synthetic === true,
    notRealMeasurement: facts.notRealMeasurement === true,
    source: textOf(entry.source),
    outcome: textOf(entry.outcome),
    writeFrozen: entry.writeFrozen === true,
    independentRunner: entry.independentRunner === true,
    record: {
      runId: textOf(entry.run?.runId),
      runner: isPlainObject(entry.run?.runner) ? { ...entry.run.runner } : null,
      command: isPlainObject(entry.run?.command) ? { ...entry.run.command } : null,
      startedAt: textOf(entry.run?.startedAt),
      finishedAt: textOf(entry.run?.finishedAt),
      durationMs: entry.run?.durationMs ?? null,
      durationUnit: textOf(entry.run?.durationUnit),
      clock: isPlainObject(entry.run?.clock) ? { ...entry.run.clock } : null,
      artifacts: Array.isArray(entry.artifacts) ? entry.artifacts.map((item) => ({ ...item })) : [],
      originals: {
        root: textOf(entry.registration?.root),
        files: (Array.isArray(entry.originals) ? entry.originals : []).map((file) => ({
          role: textOf(file?.role),
          relative: textOf(file?.relative),
          sha256: textOf(file?.sha256).toLowerCase(),
          bytes: Number.isInteger(file?.bytes) ? file.bytes : null
        }))
      }
    },
    candidate: { ...facts.candidate },
    verification: { ...facts.verification }
  }
}

/** Whether one side's shared bytes are the same in every run that carries them. */
function sideBytesOf(runs, role) {
  const out = {}
  for (const run of runs) {
    const side = textOf(run.record.candidate?.side)
    const bytes = run.originals[role]
    if (side === '' || bytes === undefined) continue
    const digest = sha256Of(bytes)
    if (out[side] === undefined) {
      out[side] = { bytes, digest }
      continue
    }
    if (out[side].digest !== digest) return { problem: `同一侧的 ${role} 原件在两次运行之间不是同一份字节`, bytes: null }
  }
  return { problem: '', bytes: out }
}

/**
 * Re-measure the current candidate on site and publish the verdict.
 *
 * The order is fixed: the current state is read, the tree is verified against the last check, the
 * project authorization is asked, the trusted host answers the frozen rule bytes and the registered
 * pair, every published entry of that pair's batch is re-verified on site and its verified buffers are
 * handed to the core, and only then is the verdict published under the delivery write gate. The write
 * itself is a second module update: it asks the authorization gate again inside the lock, refuses every
 * window a cancelled call could still reach, re-reads the originals and the site before the rename, and
 * publishes nothing when the facts are the ones already stored.
 *
 * A new hard failure needs the frozen rule version, a registration bound to this candidate and no
 * problem of the bridge itself; an over-threshold figure computed on anything else is recorded as
 * pending evidence. A hard failure this binding already verified is never replaced by a later
 * evaluation, while an over-threshold record that was never bound is.
 *
 * Only the registered pair is evaluated, and all of it: a later registration of the same candidate is
 * therefore measured on its own, without the runs of an earlier batch, and the pair has to name every
 * run of its own batch, so no sample can be picked after the fact and no two batches can be spliced.
 * @param options - `{ moduleDir, sliceId, context, grantOf, verifySite, signal }`; `signal` is the host's
 *   abort signal of this call (`exec.signal`), or null
 * @returns `{ ok, skipped, reason, verdict, keptHard }`
 */
export async function refreshPairedMeasurement({
  moduleDir, sliceId, context = {}, grantOf = null, verifySite = null, signal = null
}) {
  const module = await readModule(moduleDir)
  const slice = findSlice(module, sliceId)
  // A damaged delivery record stops this write path exactly as it stops every other one: a verdict is
  // never published into a record this version cannot read, and nothing of the measurement is written.
  const damaged = deliveryProblemOf(slice)
  if (damaged !== null) fail(`${damaged}；这次没有写测量结论`)
  const policy = policyOf(slice)
  const frozen = frozenMeasurementOf(policy)
  if (frozen === null) return { ok: true, skipped: true, reason: 'no-frozen-measurement', verdict: null }
  const status = String(slice.status ?? '')
  if (TERMINAL_STATUSES.includes(status)) {
    return { ok: true, skipped: true, reason: 'slice-ended', verdict: verdictOf(slice) }
  }
  if (!OPEN_STATUSES.includes(status)) {
    return { ok: true, skipped: true, reason: 'slice-not-open', verdict: verdictOf(slice) }
  }
  const checks = Array.isArray(slice.checks) ? slice.checks : []
  const lastCheck = checks.length > 0 ? checks[checks.length - 1] : null
  if (lastCheck === null || !Number.isInteger(lastCheck.n) || lastCheck.n < 1) {
    return { ok: true, skipped: true, reason: 'no-check', verdict: verdictOf(slice) }
  }
  const n = lastCheck.n
  const candidate = candidateOf(slice)
  if (candidate === null) return { ok: true, skipped: true, reason: 'no-candidate', verdict: verdictOf(slice) }
  const policyId = textOf(policy.policyId)
  const planGeneration = generationOf(module)
  if (typeof grantOf !== 'function') fail('这次测量没有带上项目授权核对，不能把测量结论写成业务状态')

  const problems = []
  const entries = (Array.isArray(slice.deliveryV2?.evidence) ? slice.deliveryV2.evidence : [])
    .filter((entry) => isPlainObject(entry)
      && textOf(entry.candidateId) === textOf(candidate.candidateId)
      && textOf(entry.policyId) === policyId
      && entry.check === n
      && entryMeasurementOf(entry) !== null)

  const granted = await grantOf({ moduleDir, module, slice, context })
  if (textOf(granted?.problem) !== '') fail(String(granted.problem))
  const gate = granted?.gate ?? null
  if (gate === null || typeof gate.optionsOf !== 'function') {
    fail('当前工具实例没有可用的写入门，不能把测量结论写成业务状态')
  }
  if (typeof verifySite === 'function') await verifySite(module, slice, lastCheck, checks.length - 1)

  const seam = typeof context?.deliveryMeasurement === 'function' ? context.deliveryMeasurement : null
  let ruleBytes = null
  let pair = null
  if (seam === null) {
    problems.push('当前工具实例没有安装受信测量登记接缝（deliveryMeasurement），拿不到冻结规则字节和登记配对记录')
  } else {
    const answer = await seam({
      phase: 'measure', moduleDir, module, slice, sliceId, planGeneration,
      candidateId: textOf(candidate.candidateId), snapshotId: textOf(candidate.snapshotId),
      policyId, check: n, frozenRule: { ...frozen }
    })
    if (!isPlainObject(answer) || answer.state !== 'recorded') {
      problems.push(`主机这次答不出冻结规则和登记配对记录（${textOf(answer?.reason) || textOf(answer?.state) || '原因没写'}）`)
    } else {
      if (answer.rule?.bytes instanceof Uint8Array) ruleBytes = answer.rule.bytes
      else problems.push('主机没有交出冻结规则的字节')
      if (isPlainObject(answer.pair)) pair = answer.pair
      else problems.push('主机没有交出登记的配对记录')
    }
  }
  if (ruleBytes !== null && sha256Of(ruleBytes) !== frozen.sha256) {
    problems.push('主机交出的规则字节不是政策冻结的那一版（错版）')
  }
  // The frozen version of the rule is the only basis a threshold verdict may rest on: bytes of another
  // version are a pending-evidence fact even when the pair and every run registration agree with them.
  const frozenRuleBytes = ruleBytes !== null && sha256Of(ruleBytes) === frozen.sha256

  // Only the pair the trusted host registered is measured, and all of it: every run it lists, each one
  // bound to this candidate, to one registration batch and to the rule of the pair. Entries of another
  // batch stay in the record as history; they are never handed to the core and never rewritten.
  const pairRunIds = new Set()
  if (pair !== null) {
    for (const side of ['baseline', 'candidate']) {
      const listed = Array.isArray(pair.sides?.[side]?.runs) ? pair.sides[side].runs : []
      for (const item of listed) {
        const runId = textOf(item?.runId)
        if (runId !== '') pairRunIds.add(runId)
      }
    }
  }
  const runs = []
  const verifiedEntries = []
  for (const entry of entries) {
    if (!pairRunIds.has(textOf(entry.run?.runId))) continue
    const facts = entryMeasurementOf(entry)
    const reverified = await reverifyOriginalEvidence({ moduleDir, sliceId, entry })
    if (!reverified.ok) {
      for (const problem of reverified.problems) problems.push(`原件复核：${problem}`)
      continue
    }
    const originals = {}
    const originalsRefs = []
    let complete = true
    for (const file of reverified.files) {
      if (file.buffer === null) {
        problems.push(`原件 ${textOf(file.relative) || '（没写）'} 没有可用的已核字节`)
        complete = false
        continue
      }
      originals[textOf(file.role)] = file.buffer
      originalsRefs.push({
        role: textOf(file.role),
        relative: textOf(file.relative),
        sha256: textOf(file.sha256).toLowerCase(),
        registrationId: textOf(entry.registration?.registrationId)
      })
    }
    for (const role of TIMING_ROLES) {
      if (originals[role] === undefined) {
        problems.push(`运行 ${textOf(entry.run?.runId)} 没有 ${role} 原件`)
        complete = false
      }
    }
    if (!complete) continue
    verifiedEntries.push(entry)
    runs.push({ record: coreRecordOf(entry, facts), originals, originalsRefs })
  }

  // One pair is one registration batch under one registration root: runs of different batches can
  // never be spliced into one measurement.
  const batchIds = new Set(runs.map((run) => textOf(run.originalsRefs[0]?.registrationId)))
  const batchRoots = new Set(runs.map((run) => textOf(run.record.record.originals.root)))
  if (batchIds.size > 1 || batchRoots.size > 1) {
    problems.push('登记配对里的运行来自不同的登记批次或登记根：不能把不同批次拼成一次测量')
  }
  const registrationId = runs.length === 0 ? '' : textOf(runs[0].originalsRefs[0]?.registrationId)
  const registrationRoot = runs.length === 0 ? '' : textOf(runs[0].record.record.originals.root)
  // The pair has to name every run its own batch registered for this candidate: a pair that leaves
  // runs out would be a sample picked after the fact.
  if (registrationId !== '') {
    const leftOut = entries.filter((entry) => textOf(entry.registration?.registrationId) === registrationId
      && textOf(entry.registration?.root) === registrationRoot
      && !pairRunIds.has(textOf(entry.run?.runId)))
    if (leftOut.length > 0) {
      problems.push(`登记配对没有列出这一登记批次的全部运行（漏了 ${leftOut.map((entry) => textOf(entry.run?.runId)).join('、')}）：不能只挑一部分运行来测`)
    }
  }

  const artifacts = sideBytesOf(runs, 'build')
  const captures = sideBytesOf(runs, 'capture')
  if (artifacts.problem !== '') problems.push(artifacts.problem)
  if (captures.problem !== '') problems.push(captures.problem)

  const input = {
    ruleBytes,
    pair,
    runs,
    registration: registrationId === '' ? null : { registrationId, root: registrationRoot }
  }
  if (artifacts.bytes !== null) {
    input.artifacts = Object.fromEntries(Object.entries(artifacts.bytes).map(([side, item]) => [side, item.bytes]))
  }
  if (captures.bytes !== null) {
    input.captures = Object.fromEntries(Object.entries(captures.bytes).map(([side, item]) => [side, item.bytes]))
  }

  const result = evaluatePairedMeasurement(input)
  const bound = result.binding?.bound === true && problems.length === 0
  // A new hard failure needs the frozen rule version, a registration the trusted host bound this
  // candidate to and no problem of the bridge itself. An over-threshold figure the core computed on
  // wrong-version, unbound or incomplete input is pending evidence, never a hard failure.
  const hardEligible = bound && frozenRuleBytes && pair !== null
  const findings = [
    ...problems.map((detail) => ({ severity: 'missing', code: 'bridge-problem', detail })),
    ...result.findings.map((finding) => (hardEligible || finding.severity !== 'hard' ? finding : {
      severity: 'missing',
      code: textOf(finding.code),
      detail: `超阈只在错版、未绑定或不完整的输入上算出（${textOf(finding.detail)}）：按冻结规则不能下结论，只记待补证`
    }))
  ]
  const hard = codesOf(findings, 'hard')
  const missing = codesOf(findings, 'missing')
  const status2 = hard.length > 0 ? 'hard' : (missing.length > 0 ? 'missing' : 'pass')
  const synthetic = result.identity?.synthetic === true
    || result.identity?.notRealMeasurement === true
    || runs.some((run) => run.record.synthetic === true || run.record.notRealMeasurement === true)
  const at = typeof context?.now === 'function' ? String(context.now()) : new Date().toISOString()
  const verdict = {
    schema: MEASUREMENT_VERDICT_SCHEMA,
    coreSchema: MEASUREMENT_SCHEMA,
    pairId: textOf(result.identity?.pairId) || textOf(pair?.pairId),
    ruleId: frozen.ruleId,
    ruleVersion: frozen.ruleVersion,
    ruleSha256: frozen.sha256,
    candidateId: textOf(candidate.candidateId),
    snapshotId: textOf(candidate.snapshotId),
    policyId,
    check: n,
    planGeneration,
    registrationId: registrationId === '' ? null : registrationId,
    registrationRoot: registrationRoot === '' ? null : registrationRoot,
    status: status2,
    hard,
    missing,
    findings: findings.map((finding) => ({
      severity: textOf(finding.severity),
      code: textOf(finding.code),
      detail: textOf(finding.detail)
    })),
    bound,
    usableAsDeliveryEvidence: bound && status2 === 'pass',
    synthetic,
    notRealMeasurement: result.identity?.notRealMeasurement === true,
    targetMachineVerified: bound && status2 === 'pass' && !synthetic,
    runs: (Array.isArray(result.identity?.runs) ? result.identity.runs : []).map((run) => ({
      runId: textOf(run.runId),
      side: textOf(run.side),
      orderIndex: Number.isInteger(run.orderIndex) ? run.orderIndex : null,
      framesSha256: textOf(run.framesSha256) === '' ? null : textOf(run.framesSha256),
      measurementSha256: textOf(run.measurementSha256) === '' ? null : textOf(run.measurementSha256),
      logSha256: textOf(run.logSha256) === '' ? null : textOf(run.logSha256),
      originalsRefsVerified: run.originalsRefsVerified === true
    })),
    comparison: result.comparison === null ? null : {
      baselineMedianUs: result.comparison.baselineMedianUs,
      candidateMedianUs: result.comparison.candidateMedianUs,
      maxIncreasePct: result.comparison.maxIncreasePct,
      withinLimit: result.comparison.increase === null ? null : result.comparison.increase.withinLimit,
      allocation: result.comparison.allocation
    },
    at
  }

  // A hard verdict of this very binding is never washed away by a later evaluation: only a new
  // candidate, policy or check opens a new binding. What is kept is the hard failure that binding
  // verified on complete, bound, frozen-version data; an over-threshold record that was never bound to
  // the trusted registration is pending evidence and is replaced by the evaluation that is current.
  const previous = verdictOf(slice)
  const sameBinding = previous !== null
    && textOf(previous.candidateId) === verdict.candidateId
    && textOf(previous.policyId) === verdict.policyId
    && previous.check === verdict.check
    && textOf(previous.ruleSha256).toLowerCase() === verdict.ruleSha256
  const verifiedHard = sameBinding && textOf(previous.status) === 'hard' && previous.bound === true
  const keptHard = verifiedHard && verdict.status !== 'hard'
  const nextRecord = keptHard
    ? {
      ...previous,
      lastEvaluation: { status: verdict.status, at: verdict.at, hard: verdict.hard, missing: verdict.missing }
    }
    : verdict
  // A replay of the same version and the same originals publishes nothing: the stored record already says
  // exactly this, so the module is not written a second time.
  if (stableTextOf(comparableRecordOf(previous)) === stableTextOf(comparableRecordOf(nextRecord))) {
    return {
      ok: true,
      skipped: true,
      reason: 'unchanged',
      verdict: previous,
      next: verdict,
      keptHard,
      module
    }
  }

  const write = interruptedWriteOf({
    signal,
    mutate: (draft) => {
      const target = findSlice(draft, sliceId)
      // The binding is read again from the locked document: a candidate, policy or check that moved
      // between the evaluation and this write stops the write instead of publishing a verdict of
      // another binding.
      const lockedCandidate = candidateOf(target)
      const lockedPolicy = policyOf(target)
      const lockedChecks = Array.isArray(target.checks) ? target.checks : []
      const lockedCheck = lockedChecks.length > 0 ? lockedChecks[lockedChecks.length - 1] : null
      if (lockedCandidate === null || textOf(lockedCandidate.candidateId) !== verdict.candidateId
        || lockedPolicy === null || textOf(lockedPolicy.policyId) !== verdict.policyId
        || !Number.isInteger(lockedCheck?.n) || lockedCheck.n !== verdict.check) {
        fail('写前复核：锁内的候选、政策或检查轮次已经变了，这次测量结论不写')
      }
      target.deliveryV2.measurement = nextRecord
      return null
    },
    options: {
      beforeSelect: async () => {
        // The last look before the rename: the originals this evaluation was built on and the site are
        // read again, so an original replaced or a tree that moved after the evaluation stops the write
        // instead of publishing a verdict on stale bytes.
        for (const entry of verifiedEntries) {
          const again = await reverifyOriginalEvidence({ moduleDir, sliceId, entry })
          if (!again.ok) fail(`写前复核：${again.problems.join('；')}`)
        }
        if (typeof verifySite === 'function') await verifySite(module, slice, lastCheck, checks.length - 1)
      }
    },
    gate
  })
  const updated = await updateModule(moduleDir, module.revision, write.mutate, write.options)
  return {
    ok: true,
    skipped: false,
    reason: '',
    verdict: keptHard ? previous : verdict,
    next: verdict,
    keptHard,
    module: updated.module
  }
}
