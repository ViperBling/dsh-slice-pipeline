/**
 * Evidence grading, same-root grouping, evidence version and ordinary-group choices of the delivery
 * review protocol.
 *
 * This file is pure: the callers collect every fact from the trusted module, host and original files
 * and pass them in; nothing here reads disk, queries identities, dispatches, writes a store or trusts a
 * finding's colour, role, self-reported `passed` flag or any natural-language claim. The five classes
 * are ordered by proven consequence: `hard` > `missing` > `dispute` > `ordinary` > `lead`.
 *
 * Protocol boundary: a Slice only enters these functions with `deliveryV2.schema === 1`; an old
 * protocol or a damaged delivery record is refused instead of being read as an old flow.
 */

import { createHash } from 'node:crypto'

/** The only delivery protocol schema this file reads. */
const DELIVERY_SCHEMA = 1

/** The five finding classes, ordered from the highest proven risk to a mere clue. */
export const FINDING_CLASSES = Object.freeze(['hard', 'missing', 'dispute', 'ordinary', 'lead'])

/** The three choices the Lead may make for one ordinary group. */
export const CHOICE_OUTCOMES = Object.freeze(['fix', 'accept', 'backlog'])

/**
 * The structured basis of the one hard verdict that is a confirmed major risk of the delivery.
 *
 * A hard verdict reached through a failed command or a failed rule is a verification failure, not a
 * new risk of the candidate. The basis is written beside the human sentence so a consumer never has
 * to read the Chinese text to tell the two apart.
 */
export const MAJOR_RISK_BASIS = 'major-risk'

/** The human reading of {@link MAJOR_RISK_BASIS}; display only, never a judgement input. */
const MAJOR_RISK_DETAIL = '重大风险具备真实入口、可达条件、预期与实际差异、后果和当前原件'

const CLASS_RISK = Object.freeze({ lead: 0, ordinary: 1, dispute: 2, missing: 3, hard: 4 })
const DEFAULT_OUTCOMES = Object.freeze(['fix', 'accept', 'backlog'])
const BATCH_FIELDS = Object.freeze(['generation', 'candidateId', 'part', 'round', 'evidenceVersion', 'items'])
const ITEM_FIELDS = Object.freeze(['groupId', 'outcome', 'reason'])
const DECISION_KIND = 'ordinary-choice'
const DECISION_SOURCE = 'review-verify.choices'
const PREFIX = 'slice_module：'

/** The entrances a finding may name; the same five kinds `issues.js` stores as a clue. */
const ENTRY_KINDS = Object.freeze(['tool-action', 'teammate-receipt', 'external-result', 'user-input', 'existing-data'])
/** The four reachability levels; `contrived` still needs a reachable path, `unreachable` does not. */
const REACHABILITY_KINDS = Object.freeze(['certain', 'conditional', 'contrived', 'unreachable'])
/** Reachability that proves a real major risk; a contrived path alone is only a clue. */
const MAJOR_REACHABLE_KINDS = Object.freeze(['certain', 'conditional'])
const VERIFIED_IDENTITY_SOURCE = 'host-identity'
/** The two placeholder failure lines a stopped check writes; they are not verified failures. */
const STOPPED_FAILURE_PLACEHOLDER = '检查被手动停止'
const STOPPED_FAILURE_NAMED_PREFIX = `${STOPPED_FAILURE_PLACEHOLDER}：`

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

function fail(message) {
  const text = String(message)
  throw new Error(text.startsWith(PREFIX) ? text : `${PREFIX}${text}`)
}

/** Plain JSON copy, the same shape `module.json` stores. */
function cloneOf(value) {
  return JSON.parse(JSON.stringify(value))
}

/** JSON text with object keys sorted, for stable digests independent of insertion order. */
function stableTextOf(value) {
  if (Array.isArray(value)) return `[${value.map((item) => stableTextOf(item)).join(',')}]`
  if (isPlainObject(value)) {
    return `{${Object.keys(value).sort().map((key) => `${JSON.stringify(key)}:${stableTextOf(value[key])}`).join(',')}}`
  }
  if (value === undefined) return 'null'
  return JSON.stringify(value)
}

function digestOf(value) {
  return createHash('sha256').update(stableTextOf(value)).digest('hex')
}

function compareText(left, right) {
  return left < right ? -1 : (left > right ? 1 : 0)
}

function sortedUnique(values) {
  return [...new Set(values)].sort(compareText)
}

/** One requirement check as `{ kind, name }`, or null when it names no command. */
function checkItemOf(value) {
  if (isPlainObject(value)) {
    const kind = textOf(value.kind)
    const name = textOf(value.name)
    if (name === '') return null
    return { kind: kind === 'build' || kind === 'test' ? kind : '', name }
  }
  const text = textOf(value)
  if (text === '') return null
  const colon = text.indexOf(':')
  if (colon > 0) {
    const kind = text.slice(0, colon)
    const name = text.slice(colon + 1)
    if ((kind === 'build' || kind === 'test') && name !== '') return { kind, name }
  }
  return { kind: '', name: text }
}

/** Requirements normalized from a policy or a server context, keeping only the known fields. */
function normalizeRequirements(value) {
  const source = isPlainObject(value) ? value : {}
  const checks = []
  const seenChecks = new Set()
  for (const raw of Array.isArray(source.checks) ? source.checks : []) {
    const item = checkItemOf(raw)
    if (item === null) continue
    const key = `${item.kind}\u0000${item.name}`
    if (seenChecks.has(key)) continue
    seenChecks.add(key)
    checks.push(item)
  }
  const rules = []
  const seenRules = new Set()
  for (const raw of Array.isArray(source.rules) ? source.rules : []) {
    if (!isPlainObject(raw)) continue
    const id = textOf(raw.id)
    if (id === '' || seenRules.has(id)) continue
    seenRules.add(id)
    rules.push({ id, version: textOf(raw.version) })
  }
  const evidence = []
  for (const raw of Array.isArray(source.evidence) ? source.evidence : []) {
    const kind = textOf(raw)
    if (kind === '' || evidence.includes(kind)) continue
    evidence.push(kind)
  }
  return { checks, rules, evidence }
}

/** The Chinese label of one required command, including its stage when known. */
function checkLabelOf(item) {
  const name = textOf(item?.name)
  const stage = textOf(item?.kind)
  if (stage === 'build') return `编译命令「${name}」`
  if (stage === 'test') return `测试命令「${name}」`
  return `命令「${name}」`
}

function isTeamDeliveryRecord(slice) {
  return isPlainObject(slice) && isPlainObject(slice.deliveryV2) && slice.deliveryV2.schema === DELIVERY_SCHEMA
}

/** Whether one candidate record has the identity fields this protocol binds. */
function candidateShapeValid(candidate) {
  return isPlainObject(candidate)
    && textOf(candidate.candidateId) !== ''
    && textOf(candidate.snapshotId) !== ''
    && textOf(candidate.policyId) !== ''
}

/**
 * Why a delivery record present on a Slice cannot be used, or null when it can.
 * @param slice - one Slice record
 * @returns a Chinese sentence, or null
 */
function deliveryRecordProblemOf(slice) {
  if (!isPlainObject(slice) || !Object.hasOwn(slice, 'deliveryV2')) return null
  const record = slice.deliveryV2
  if (!isPlainObject(record)) {
    return '这一片的交付记录不是可读的对象，读不出它按哪一版协议工作；先核对 module.json'
  }
  if (record.schema !== DELIVERY_SCHEMA) {
    const shown = typeof record.schema === 'number' || typeof record.schema === 'string'
      ? String(record.schema) : '没写'
    return `这一片的交付记录是 ${shown} 版协议，这个插件只认 ${DELIVERY_SCHEMA} 版；不要按旧流程继续，也不要让旧版本插件打开它`
  }
  if (!isPlainObject(record.policy) || textOf(record.policy.policyId) === '') {
    return '这一片的交付记录里没有可用的开工政策（policy.policyId），记录已经损坏；先核对 module.json'
  }
  if (!isPlainObject(record.policy.requirements) || !Array.isArray(record.policy.requirements.checks)
    || !Array.isArray(record.policy.requirements.rules) || !Array.isArray(record.policy.requirements.evidence)) {
    return '这一片的交付政策里必需项的形状不对（checks / rules / evidence），记录已经损坏；先核对 module.json'
  }
  if (!Array.isArray(record.tasks) || !Array.isArray(record.attempts)
    || !Array.isArray(record.evidence) || !Array.isArray(record.decisions)) {
    return '这一片的交付记录里任务、尝试、证据或决定不是列表，记录已经损坏；先核对 module.json'
  }
  if (record.candidate !== null && !candidateShapeValid(record.candidate)) {
    return '这一片记下的候选编号、快照或政策对不上，候选记录已经损坏；先核对 module.json'
  }
  return null
}

function candidateOf(slice) {
  if (!isTeamDeliveryRecord(slice)) return null
  const candidate = slice.deliveryV2.candidate
  return candidateShapeValid(candidate) ? candidate : null
}

function policyOf(slice) {
  if (!isTeamDeliveryRecord(slice)) return null
  return isPlainObject(slice.deliveryV2.policy) ? slice.deliveryV2.policy : null
}

// ---------------------------------------------------------------------------
// Finding claims and server-verified facts
// ---------------------------------------------------------------------------

function normalizedFindingOf(finding) {
  const raw = isPlainObject(finding) ? finding : {}
  const entryRaw = textOf(raw.entry).toLowerCase()
  const reachabilityRaw = textOf(raw.reachability).toLowerCase()
  const failureRaw = isPlainObject(raw.failureCondition) ? raw.failureCondition : {}
  return {
    issue: textOf(raw.issue),
    impact: textOf(raw.impact),
    evidence: textOf(raw.evidence),
    triggerPath: textOf(raw.triggerPath),
    entry: ENTRY_KINDS.includes(entryRaw) ? entryRaw : null,
    entryProvided: entryRaw !== '',
    reachabilityRaw,
    reachability: REACHABILITY_KINDS.includes(reachabilityRaw) ? reachabilityRaw : null,
    failureCondition: {
      when: textOf(failureRaw.when),
      actual: textOf(failureRaw.actual),
      expected: textOf(failureRaw.expected)
    }
  }
}

function normalizedCheckLinksOf(raw) {
  const list = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw])
  const links = []
  const seen = new Set()
  for (const item of list) {
    let kind = ''
    let name = ''
    if (typeof item === 'string') {
      const text = textOf(item)
      const colon = text.indexOf(':')
      if (colon > 0) {
        kind = text.slice(0, colon)
        name = text.slice(colon + 1)
      } else {
        name = text
      }
    } else if (isPlainObject(item)) {
      kind = textOf(item.kind)
      name = textOf(item.name)
    }
    if (kind !== 'build' && kind !== 'test') kind = ''
    if (name === '') continue
    const key = `${kind}\u0000${name}`
    if (seen.has(key)) continue
    seen.add(key)
    links.push({ kind, name })
  }
  return links
}

function normalizedRuleLinksOf(raw) {
  const list = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw])
  const links = []
  const seen = new Set()
  for (const item of list) {
    let id = ''
    let version = ''
    if (typeof item === 'string') {
      id = textOf(item)
    } else if (isPlainObject(item)) {
      id = textOf(item.id)
      version = textOf(item.version)
    }
    if (id === '') continue
    const key = `${id}\u0000${version}`
    if (seen.has(key)) continue
    seen.add(key)
    links.push({ id, version })
  }
  return links
}

function normalizedMissingLinksOf(raw) {
  const list = Array.isArray(raw) ? raw : (raw === undefined || raw === null ? [] : [raw])
  const details = []
  for (const item of list) {
    if (typeof item === 'string') {
      const text = textOf(item)
      if (text !== '') details.push(text)
      continue
    }
    if (!isPlainObject(item)) continue
    const requirement = textOf(item.requirement) || textOf(item.need) || textOf(item.id)
    const detail = textOf(item.detail)
    if (requirement !== '' && detail !== '') details.push(`${requirement}：${detail}`)
    else if (requirement !== '') details.push(requirement)
    else if (detail !== '') details.push(detail)
  }
  return details
}

/** Verification records of the current check only: stale records and another check never count. */
function currentVerificationsOf(check) {
  if (!isPlainObject(check) || !Number.isInteger(check.n)) return []
  const list = Array.isArray(check.verifications) ? check.verifications : []
  return list.filter((entry) => (
    isPlainObject(entry)
    && entry.stale !== true
    && entry.check === check.n
  ))
}

function isFailedVerification(entry) {
  if (!isPlainObject(entry)) return false
  if (entry.cancelled === true || entry.skipped === true) return false
  if (entry.timedOut === true) return true
  return Number.isInteger(entry.exitCode) && entry.exitCode !== 0
}

function isProvenPassVerification(entry) {
  if (!isPlainObject(entry)) return false
  return entry.skipped !== true && entry.cancelled !== true && entry.timedOut !== true
    && entry.exitCode === 0 && entry.passed === true
}

function isNotDueVerification(entry) {
  return isPlainObject(entry) && entry.skipped === true && textOf(entry.skipSource) === 'paths'
}

function exitDescriptionOf(entry) {
  if (entry?.timedOut === true) return '超时'
  if (entry?.cancelled === true) return '被手动停止'
  if (Number.isInteger(entry?.exitCode)) return `退出码 ${entry.exitCode}`
  return '没有可核对的退出码'
}

function skipDescriptionOf(entry) {
  if (!isPlainObject(entry)) return '记录不可读'
  if (entry.cancelled === true) return '被手动停止'
  if (entry.timedOut === true) return '超时'
  if (entry.skipped === true) {
    return `被跳过（${textOf(entry.skipReason) || textOf(entry.skipSource) || '没有说明'}）`
  }
  if (!Number.isInteger(entry.exitCode)) return '没有可核对的退出码'
  if (entry.exitCode !== 0) return `退出码 ${entry.exitCode}`
  if (entry.passed !== true) return '退出码为 0 但记录没有给出通过'
  return ''
}

/** Whether one failure line is a stop placeholder: the bare text or `检查被手动停止：<command>`. */
function isStoppedPlaceholderFailureOf(line) {
  const text = textOf(line)
  return text === STOPPED_FAILURE_PLACEHOLDER || text.startsWith(STOPPED_FAILURE_NAMED_PREFIX)
}

/** The state of one command in the current check, judged from actual results rather than `passed`. */
function checkStateOf(context, link) {
  const kind = textOf(link?.kind)
  const name = textOf(link?.name)
  if (name === '') return { state: 'unverified', detail: '引用的命令缺少名字' }
  const required = normalizeRequirements(context.requirements).checks
    .some((item) => item.kind === kind && item.name === name)
  const label = checkLabelOf({ kind, name })
  const check = isPlainObject(context.check) ? context.check : null
  if (check === null) {
    return required
      ? { state: 'missing', detail: `必需${label}还没有当前检查记录` }
      : { state: 'unverified', detail: `没有当前检查记录能证明${label}` }
  }
  const where = Number.isInteger(check.n) ? `第 ${check.n} 次检查` : '最后一次检查'
  const entries = currentVerificationsOf(check)
    .filter((entry) => textOf(entry.kind) === kind && textOf(entry.name) === name)
  const failed = entries.find(isFailedVerification)
  if (failed !== undefined) {
    return { state: 'hard', detail: `${where}的${label}失败（${exitDescriptionOf(failed)}）` }
  }
  if (check.skipped === true || check.stopped === true) {
    return {
      state: 'missing',
      detail: `${where}${check.skipped === true ? '被跳过' : '被停下'}，${label}没有结论`
    }
  }
  if (entries.length === 0) {
    return required
      ? { state: 'missing', detail: `必需${label}这一轮没有运行记录` }
      : { state: 'unverified', detail: `${label}这一轮没有运行记录` }
  }
  if (entries.some(isProvenPassVerification)) return { state: 'pass', detail: '' }
  if (entries.every(isNotDueVerification)) return { state: 'not-due', detail: '' }
  const reason = entries.map(skipDescriptionOf).find((item) => item !== '') || '缺少可核对的通过结果'
  return {
    state: 'missing',
    detail: `${required ? '必需' : ''}${label}这一轮没有有效结果：${reason}`
  }
}

/** Current verified originals, indexed by their stable reference string. */
function currentOriginalMapOf(context) {
  const map = new Map()
  for (const raw of Array.isArray(context.originals) ? context.originals : []) {
    const ref = textOf(raw?.ref)
    if (ref === '') continue
    const normalized = normalizedCurrentOriginalOf(context, raw)
    if (normalized === null) continue
    const entry = map.get(ref)
    if (entry === undefined) {
      map.set(ref, { originals: [normalized], ambiguous: false })
      continue
    }
    entry.originals.push(normalized)
    if (entry.originals.some((item) => bindingKeyOf(item) !== bindingKeyOf(entry.originals[0]))) {
      entry.ambiguous = true
    }
  }
  return map
}

/**
 * One current original, or null when it is not bound to the current candidate, check, part and round.
 * An original that names another candidate, check, commit, part or round is not evidence for this round.
 */
function normalizedCurrentOriginalOf(context, raw) {
  if (!isPlainObject(raw)) return null
  const ref = textOf(raw.ref)
  const sha12 = textOf(raw.sha12) || textOf(raw.sha256)
  const candidateId = textOf(raw.candidateId)
  const contextCandidate = textOf(context.candidateId)
  if (ref === '' || sha12 === '' || candidateId === '') return null
  if (contextCandidate === '' || candidateId !== contextCandidate) return null
  if (textOf(raw.snapshotId) !== '' && textOf(context.snapshotId) !== ''
    && textOf(raw.snapshotId) !== textOf(context.snapshotId)) return null
  const check = isPlainObject(context.check) ? context.check : null
  let normalizedCheck = null
  if (Number.isInteger(raw.check)) {
    if (check === null || !Number.isInteger(check.n) || raw.check !== check.n) return null
    normalizedCheck = raw.check
  }
  const commit = textOf(raw.commit)
  if (commit !== '' && (check === null || textOf(check.commit) !== commit)) return null
  const part = textOf(raw.part)
  if (part !== '' && textOf(context.part) !== part) return null
  const round = Number.isInteger(raw.round) ? raw.round : null
  if (round !== null && (!Number.isInteger(context.round) || context.round !== round)) return null
  return { ref, sha12, conclusion: textOf(raw.conclusion).toLowerCase() }
}

function bindingKeyOf(original) {
  return `${original.ref}@${original.sha12}`
}

/** Resolve reference strings against current originals; anything stale or unknown is reported invalid. */
function resolveCurrentRefs(context, rawRefs) {
  if (rawRefs === undefined || rawRefs === null) return { bindings: [], invalid: [] }
  if (!Array.isArray(rawRefs)) return { bindings: [], invalid: [String(rawRefs)] }
  const map = currentOriginalMapOf(context)
  const bindings = []
  const seen = new Set()
  const invalid = []
  for (const raw of rawRefs) {
    const ref = textOf(raw)
    if (ref === '') {
      invalid.push(String(raw))
      continue
    }
    const entry = map.get(ref)
    if (entry === undefined || entry.ambiguous) {
      invalid.push(ref)
      continue
    }
    const original = entry.originals[0]
    const key = bindingKeyOf(original)
    if (seen.has(key)) continue
    seen.add(key)
    bindings.push(original)
  }
  return { bindings, invalid }
}

/** Current verified original bindings of one verified check original reference, when supplied. */
function currentCheckBindingKeys(context) {
  const check = isPlainObject(context.check) ? context.check : null
  const refs = []
  if (textOf(check?.originalRef) !== '') refs.push(check.originalRef)
  if (Array.isArray(check?.originalRefs)) refs.push(...check.originalRefs)
  if (refs.length === 0) return []
  const resolved = resolveCurrentRefs(context, refs)
  return sortedUnique(resolved.bindings.map(bindingKeyOf))
}

function ruleLinkStateOf(context, link) {
  const rules = Array.isArray(context.rules) ? context.rules.filter(isPlainObject) : []
  const fact = rules.find((item) => textOf(item.id) === link.id && textOf(item.version) === link.version) ?? null
  const filesOf = (value) => sortedUnique((Array.isArray(value) ? value : (value instanceof Set ? [...value] : []))
    .map(textOf).filter((item) => item !== ''))
  const applicableFromBasis = context?.ruleFiles instanceof Map
    ? filesOf(context.ruleFiles.get(link.id) ?? [])
    : []
  // A rule whose old failure files are all back at the baseline and which hits zero current changed files
  // was proven not applicable by the caller from verified facts; it is neither a pass nor a missing gap.
  if (context?.notApplicableRules instanceof Set && context.notApplicableRules.has(textOf(link.id))) {
    return { state: 'not-applicable', detail: '', evidenceRefs: [], files: [], applicableFiles: applicableFromBasis }
  }
  if (fact === null) {
    const required = normalizeRequirements(context.requirements).rules
      .some((item) => item.id === link.id && item.version === link.version)
    return {
      state: required ? 'missing' : 'unverified',
      detail: required ? `硬规则「${link.id}」这一轮没有依据` : `硬规则「${link.id}」没有可核对的结果`,
      evidenceRefs: [],
      files: [],
      applicableFiles: applicableFromBasis
    }
  }
  const files = filesOf(fact.files)
  const recordedApplicable = filesOf(fact.applicableFiles)
  const applicableFiles = recordedApplicable.length > 0 ? recordedApplicable : applicableFromBasis
  const refs = resolveCurrentRefs(context, fact.evidenceRefs)
  const keys = sortedUnique(refs.bindings.map(bindingKeyOf))
  const result = textOf(fact.result)
  if (result === 'failed') {
    if (refs.bindings.length === 0 || refs.invalid.length > 0) {
      return {
        state: 'missing', detail: `硬规则「${link.id}」的失败结论缺少当前可复核原件`,
        evidenceRefs: keys, files, applicableFiles
      }
    }
    return {
      state: 'hard',
      detail: textOf(fact.detail) || `硬规则「${link.id}」实证失败`,
      evidenceRefs: keys,
      files,
      applicableFiles
    }
  }
  if (result === 'passed') {
    if (refs.bindings.length === 0 || refs.invalid.length > 0) {
      return {
        state: 'missing', detail: `硬规则「${link.id}」的通过结论缺少当前可复核原件`,
        evidenceRefs: keys, files, applicableFiles
      }
    }
    return { state: 'pass', detail: '', evidenceRefs: keys, files, applicableFiles }
  }
  return {
    state: 'missing',
    detail: textOf(fact.detail) || `硬规则「${link.id}」这一轮没有可核对的结果`,
    evidenceRefs: keys, files, applicableFiles
  }
}

/** One finding path normalized for same-cause comparison; never used for fuzzy matching. */
function conflictPathOf(value) {
  return textOf(value).replace(/\\/g, '/').replace(/^\.\//, '').replace(/^\/+/, '')
}

/** Evidence text compared as rendered code: whitespace differences never make two snippets differ. */
function conflictEvidenceNormOf(value) {
  return textOf(value).replace(/\s+/g, ' ').trim()
}

/** A code quote shorter than this is a fragment, never a basis for pairing two originals. */
const CONFLICT_QUOTE_MIN_LENGTH = 8
/** Code-like evidence has a symbol or at least two tokens; a bare word such as `return` is not code. */
const CONFLICT_CODE_SYMBOL = /[()[\]{};,=+\-*/%<>!&|?.]/
/** Operators whose failure is a zero divisor; only the right operand is relevant to the guard. */
const CONFLICT_ZERO_DIVISOR_OPS = new Set(['/', '%'])
/** Comparison operators a simple zero-excluding condition may use. */
const CONFLICT_COMPARE_OPS = new Set(['==', '!=', '<', '<=', '>', '>='])
/** Words that name syntax rather than the data a guard and a failure line have in common. */
const CONFLICT_CODE_WORDS = new Set([
  'auto', 'bool', 'break', 'case', 'catch', 'char', 'class', 'const', 'continue', 'default', 'delete', 'do',
  'double', 'else', 'enum', 'explicit', 'extern', 'false', 'float', 'for', 'friend', 'goto', 'if', 'inline',
  'int', 'long', 'namespace', 'new', 'null', 'nullptr', 'operator', 'private', 'protected', 'public', 'return',
  'short', 'signed', 'sizeof', 'static', 'struct', 'switch', 'template', 'this', 'throw', 'true', 'try',
  'typedef', 'typename', 'union', 'unsigned', 'using', 'virtual', 'void', 'volatile', 'while'
])

/** Mask comments and quoted literals with spaces, keeping every offset so positions stay comparable. */
function conflictCodeMaskOf(value) {
  const raw = String(value ?? '')
  let out = ''
  let index = 0
  while (index < raw.length) {
    const char = raw[index]
    if (char === '/' && raw[index + 1] === '/') {
      while (index < raw.length && raw[index] !== '\n') {
        out += ' '
        index += 1
      }
      continue
    }
    if (char === '/' && raw[index + 1] === '*') {
      out += '  '
      index += 2
      while (index < raw.length && !(raw[index] === '*' && raw[index + 1] === '/')) {
        out += raw[index] === '\n' ? '\n' : ' '
        index += 1
      }
      if (index < raw.length) {
        out += '  '
        index += 2
      }
      continue
    }
    if (char === '"' || char === '\'') {
      const quote = char
      out += ' '
      index += 1
      while (index < raw.length && raw[index] !== quote) {
        if (raw[index] === '\\' && index + 1 < raw.length) {
          out += '  '
          index += 2
          continue
        }
        out += raw[index] === '\n' ? '\n' : ' '
        index += 1
      }
      if (index < raw.length) {
        out += ' '
        index += 1
      }
      continue
    }
    out += char
    index += 1
  }
  return out
}

/** Normalize one identifier/member chain: whitespace around `.`, `->` or `::` never changes the access. */
function conflictChainOf(raw) {
  return String(raw ?? '').replace(/\s*(\.|->|::)\s*/g, '$1')
}

/** Whether a plain identifier is only a language keyword, never a data access. */
function conflictKeywordChainOf(chain) {
  return !chain.includes('.') && !chain.includes('->') && !chain.includes('::') && CONFLICT_CODE_WORDS.has(chain)
}

/**
 * Whether an identifier starts right after a `.` or `->` that the chain regex could not absorb (for
 * example after `arr[i]` or `foo()`). Such a tail is part of a larger access, never a complete access on
 * its own; treating it as one would let a bare field name match an unrelated guard.
 */
function conflictMemberTailOf(masked, start) {
  let index = start - 1
  while (index >= 0 && /\s/.test(masked[index])) index -= 1
  if (index < 0) return false
  if (masked[index] === '.') return true
  return masked[index] === '>' && index > 0 && masked[index - 1] === '-'
}

/** Complete access chains (identifier, `a.b`, `p->x`) in code, with keywords dropped. */
function conflictAccessChainsOf(value) {
  const masked = conflictCodeMaskOf(value)
  const chains = []
  for (const match of masked.matchAll(/(?<![A-Za-z0-9_])[A-Za-z_][A-Za-z0-9_]*(?:\s*(?:\.|->|::)\s*[A-Za-z_][A-Za-z0-9_]*)*/g)) {
    const chain = conflictChainOf(match[0])
    if (conflictMemberTailOf(masked, match.index)) continue
    if (conflictKeywordChainOf(chain)) continue
    chains.push(chain)
  }
  return chains
}

/** Lex one code line (or guard text) into access chains, numbers, keywords and operators with offsets. */
function conflictCodeTokensOf(value) {
  const masked = conflictCodeMaskOf(value)
  const tokens = []
  let index = 0
  while (index < masked.length) {
    const char = masked[index]
    if (/\s/.test(char)) {
      index += 1
      continue
    }
    const rest = masked.slice(index)
    const access = /^[A-Za-z_][A-Za-z0-9_]*(?:\s*(?:\.|->|::)\s*[A-Za-z_][A-Za-z0-9_]*)*/.exec(rest)
    if (access !== null) {
      const raw = access[0]
      const chain = conflictChainOf(raw)
      const tail = conflictMemberTailOf(masked, index)
      const keyword = !tail && conflictKeywordChainOf(chain)
      tokens.push({
        kind: tail ? 'member' : (keyword ? 'keyword' : 'access'),
        text: chain,
        start: index,
        end: index + raw.length
      })
      index += raw.length
      continue
    }
    const number = /^(?:0[xX][0-9A-Fa-f]+|\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[uUlLfF]*/.exec(rest)
    if (number !== null) {
      tokens.push({ kind: 'number', text: number[0], start: index, end: index + number[0].length })
      index += number[0].length
      continue
    }
    const multi = ['<<=', '>>=', '->', '<<', '>>', '<=', '>=', '==', '!=', '&&', '||', '+=', '-=', '*=', '/=', '%=', '&=', '|=', '^=', '++', '--', '::']
      .find((op) => rest.startsWith(op))
    if (multi !== undefined) {
      tokens.push({ kind: 'op', text: multi, start: index, end: index + multi.length })
      index += multi.length
      continue
    }
    tokens.push({ kind: 'op', text: char, start: index, end: index + 1 })
    index += 1
  }
  return tokens
}

/** Index of the bracket closing the one at `openIndex`, or -1 when the line is unbalanced. */
function conflictBracketEndOf(tokens, openIndex, open, close) {
  let depth = 0
  for (let index = openIndex; index < tokens.length; index += 1) {
    if (tokens[index].text === open) depth += 1
    else if (tokens[index].text === close) {
      depth -= 1
      if (depth === 0) return index
    }
  }
  return -1
}

/**
 * One operand of a failure operation: a complete access, a literal or a parenthesized group, with its
 * span, the complete access chains it mentions and whether it is a single plain access (optionally
 * parenthesized). Anything else is not a simple operand.
 */
function conflictOperandOf(tokens, index, direction) {
  let cursor = index
  let plain = true
  if (direction > 0) {
    while (cursor < tokens.length && tokens[cursor].kind === 'op'
      && ['+', '-', '!', '~', '*', '&'].includes(tokens[cursor].text)) {
      plain = false
      cursor += 1
    }
  }
  const token = tokens[cursor]
  if (token === undefined) return null
  if (token.kind === 'access') return { start: token.start, end: token.end, accesses: [token.text], plain }
  if (token.kind === 'number') return { start: token.start, end: token.end, accesses: [], plain: false }
  if (token.kind !== 'op' || !['(', '[', ')', ']'].includes(token.text)) return null
  if (token.text === '(' || token.text === '[') {
    const closeText = token.text === '(' ? ')' : ']'
    const closeIndex = conflictBracketEndOf(tokens, cursor, token.text, closeText)
    if (closeIndex < 0) return null
    const inside = tokens.slice(cursor + 1, closeIndex)
    return {
      start: token.start,
      end: tokens[closeIndex].end,
      accesses: inside.filter((item) => item.kind === 'access').map((item) => item.text),
      plain: token.text === '(' && plain && inside.length === 1 && inside[0].kind === 'access'
    }
  }
  const openText = token.text === ')' ? '(' : '['
  let depth = 0
  let openIndex = -1
  for (let step = cursor; step >= 0; step -= 1) {
    if (tokens[step].text === token.text) depth += 1
    else if (tokens[step].text === openText) {
      depth -= 1
      if (depth === 0) {
        openIndex = step
        break
      }
    }
  }
  if (openIndex < 0) return null
  const inside = tokens.slice(openIndex + 1, cursor)
  const base = openIndex > 0 && tokens[openIndex - 1].kind === 'access' ? tokens[openIndex - 1] : null
  return {
    start: base === null ? tokens[openIndex].start : base.start,
    end: token.end,
    accesses: [
      ...(base === null ? [] : [base.text]),
      ...inside.filter((item) => item.kind === 'access').map((item) => item.text)
    ],
    plain: false
  }
}

/**
 * The failure operations on one reviewed line: division/modulo/arithmetic, indexing, calls and unary
 * dereference. Each site records its span and the complete access chains it operates on, so a guard has
 * to name one of those exact chains and a quote has to select exactly one site on a multi-operation line.
 * For division and modulo the relevant access is only the right divisor; the other operations keep the
 * accesses on both sides. A plain divisor also records its single access chain so a zero guard can be
 * matched against it; a compound divisor expression is never proven nonzero by a guard on one term.
 * This is deterministic lexical analysis, not a compiler or a semantic reachability proof.
 */
function conflictFailureSitesOf(lineText) {
  const tokens = conflictCodeTokensOf(lineText)
  const sites = []
  const seen = new Set()
  const addSite = (key, kind, start, end, accesses, extra = {}) => {
    if (seen.has(key)) return
    seen.add(key)
    sites.push({
      key,
      kind,
      start,
      end,
      operandAccesses: [...new Set(accesses)],
      relevantAccesses: [...new Set(Array.isArray(extra.relevantAccesses) ? extra.relevantAccesses : accesses)],
      ...(extra.zeroDivisor === true ? { zeroDivisor: true } : {}),
      ...(extra.zeroDivisor === true ? { zeroDivisorAccess: textOf(extra.zeroDivisorAccess) } : {})
    })
  }
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind !== 'op') continue
    if (token.text === '[') {
      const closeIndex = conflictBracketEndOf(tokens, index, '[', ']')
      if (closeIndex < 0) continue
      const base = index > 0 && tokens[index - 1].kind === 'access' ? tokens[index - 1] : null
      const inside = tokens.slice(index + 1, closeIndex)
      const relevant = [
        ...(base === null ? [] : [base.text]),
        ...inside.filter((item) => item.kind === 'access').map((item) => item.text)
      ]
      addSite(`index:${token.start}`, 'index', base === null ? token.start : base.start,
        tokens[closeIndex].end, relevant, { relevantAccesses: relevant })
      continue
    }
    if (['+', '-', '*', '/', '%', '<<', '>>', '&', '|', '^'].includes(token.text)) {
      const left = conflictOperandOf(tokens, index - 1, -1)
      if (left !== null) {
        const right = conflictOperandOf(tokens, index + 1, 1)
        if (right !== null) {
          const zeroDivisor = CONFLICT_ZERO_DIVISOR_OPS.has(token.text)
          const relevant = zeroDivisor ? right.accesses : [...left.accesses, ...right.accesses]
          addSite(`binary:${token.text}:${token.start}`, 'binary', left.start, right.end,
            [...left.accesses, ...right.accesses], {
              relevantAccesses: relevant,
              ...(zeroDivisor
                ? {
                  zeroDivisor: true,
                  zeroDivisorAccess: right.plain && right.accesses.length === 1 ? right.accesses[0] : ''
                }
                : {})
            })
        }
        continue
      }
      if (token.text === '*') {
        const right = conflictOperandOf(tokens, index + 1, 1)
        if (right !== null) addSite(`deref:${token.start}`, 'deref', token.start, right.end, right.accesses)
      }
      continue
    }
    if (token.text === '(' && index > 0 && tokens[index - 1].kind === 'access') {
      const callee = tokens[index - 1]
      const closeIndex = conflictBracketEndOf(tokens, index, '(', ')')
      if (closeIndex < 0) continue
      const inside = tokens.slice(index + 1, closeIndex)
      addSite(`call:${token.start}`, 'call', callee.start, tokens[closeIndex].end, [
        callee.text, ...inside.filter((item) => item.kind === 'access').map((item) => item.text)
      ])
    }
  }
  return sites
}

/** Strip one fully enclosing pair of parentheses from a token list, repeatedly. */
function conflictUnwrapTokensOf(tokens) {
  let list = tokens
  while (list.length >= 2 && list[0].kind === 'op' && list[0].text === '('
    && list[list.length - 1].kind === 'op' && list[list.length - 1].text === ')') {
    const close = conflictBracketEndOf(list, 0, '(', ')')
    if (close !== list.length - 1) break
    list = list.slice(1, -1)
  }
  return list
}

/** The single complete access chain a token list names (optionally parenthesized), or null. */
function conflictPlainAccessOf(tokens) {
  const list = conflictUnwrapTokensOf(tokens)
  if (list.length !== 1 || list[0].kind !== 'access') return null
  return list[0].text
}

/** The numeric value of one literal token list, or null when it is not a plain number. */
function conflictNumberLiteralOf(tokens) {
  let list = conflictUnwrapTokensOf(tokens)
  if (list.length === 0) return null
  let sign = 1
  if (list.length === 2 && list[0].kind === 'op' && (list[0].text === '-' || list[0].text === '+')
    && list[1].kind === 'number') {
    sign = list[0].text === '-' ? -1 : 1
    list = list.slice(1)
  }
  if (list.length !== 1 || list[0].kind !== 'number') return null
  const raw = list[0].text
  const hex = /^(0[xX][0-9A-Fa-f]+)[uUlL]*$/.exec(raw)
  const decimal = /^(\d+(?:\.\d+)?(?:[eE][+-]?\d+)?)[uUlLfF]*$/.exec(raw)
  const body = hex !== null ? hex[1] : (decimal !== null ? decimal[1] : null)
  if (body === null) return null
  const value = Number(body)
  return Number.isFinite(value) ? sign * value : null
}

/** Whether `0 <literal>` (or `<literal> 0`) satisfies one comparison operator. */
function conflictCompareAtZeroOf(op, literal, literalLeft) {
  const [left, right] = literalLeft ? [literal, 0] : [0, literal]
  if (op === '==') return left === right
  if (op === '!=') return left !== right
  if (op === '<') return left < right
  if (op === '<=') return left <= right
  if (op === '>') return left > right
  if (op === '>=') return left >= right
  return false
}

/**
 * Whether a condition mixes several predicates or arithmetic that this lexical guard model cannot
 * decide. Such conditions stay hard instead of being guessed into a zero guard.
 */
function conflictConditionComplexOf(tokens) {
  let depth = 0
  for (const token of tokens) {
    if (token.kind !== 'op') continue
    if (token.text === '(' || token.text === '[') {
      depth += 1
      continue
    }
    if (token.text === ')' || token.text === ']') {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth === 0 && ['&&', '||', '?', ':', ',', '&', '|', '^'].includes(token.text)) return true
  }
  return false
}

/**
 * The condition predicates of one quoted guard text, taken only from the top-level `if`, `while` and
 * `assert` heads. Branch bodies and nested conditions never become guard predicates.
 * @param preText - normalized code quoted before the declared failure line
 * @returns `{ keyword, text }` items; `text` is the condition inside the matching parentheses
 */
function conflictGuardConditionsOf(preText) {
  const masked = conflictCodeMaskOf(preText)
  const conditions = []
  let index = 0
  let braceDepth = 0
  while (index < masked.length) {
    const char = masked[index]
    if (char === '{') {
      braceDepth += 1
      index += 1
      continue
    }
    if (char === '}') {
      braceDepth = Math.max(0, braceDepth - 1)
      index += 1
      continue
    }
    if (braceDepth === 0 && (index === 0 || !conflictWordCharOf(masked[index - 1]))) {
      const keyword = /^(if|while|assert)\b/.exec(masked.slice(index))
      if (keyword !== null) {
        let cursor = index + keyword[0].length
        while (cursor < masked.length && /\s/.test(masked[cursor])) cursor += 1
        if (masked[cursor] === '(') {
          let depth = 0
          let end = -1
          for (let step = cursor; step < masked.length; step += 1) {
            if (masked[step] === '(') depth += 1
            else if (masked[step] === ')') {
              depth -= 1
              if (depth === 0) {
                end = step
                break
              }
            }
          }
          if (end >= 0) {
            conditions.push({ keyword: keyword[1], text: masked.slice(cursor + 1, end) })
            index = end + 1
            continue
          }
        }
      }
    }
    index += 1
  }
  return conditions
}

/**
 * The plain access chains a simple condition clearly excludes from being zero.
 *
 * An early-exit condition (`if` / `while`) excludes zero when the condition holds at zero: `x == 0`,
 * `x <= 0`, `x < 1`, `1 > x`, `!x`. An `assert` excludes zero when the condition fails at zero:
 * `assert(x != 0)`, `assert(x > 0)`, `assert(x)`. Comparable `x >= 0`, `x != 5` also hold at zero,
 * while `x != 0`, `x > 0`, `x >= 1`, `x == 1`, `x < 0` and a bare `if (x)` do not exclude zero.
 * Compound conditions and compound operands are left for the conservative path and never returned.
 * @param condition - condition text inside one guard head
 * @param options - `{ assertion }`; true for `assert`, false for an early-exit head
 * @returns complete access chains the condition excludes zero for
 */
function conflictZeroGuardAccessesOf(condition, { assertion = false } = {}) {
  const tokens = conflictUnwrapTokensOf(conflictCodeTokensOf(condition))
  if (tokens.length === 0 || conflictConditionComplexOf(tokens)) return []
  if (tokens[0].kind === 'op' && tokens[0].text === '!') {
    const access = conflictPlainAccessOf(tokens.slice(1))
    if (access === null) return []
    // `!x` is true at zero: an early exit catches zero, an assertion of it allows zero instead.
    return assertion ? [] : [access]
  }
  const bare = conflictPlainAccessOf(tokens)
  if (bare !== null) {
    // A bare access is false at zero: only `assert(x)` keeps zero from continuing past it.
    return assertion ? [bare] : []
  }
  let splitAt = -1
  let depth = 0
  for (let index = 0; index < tokens.length; index += 1) {
    const token = tokens[index]
    if (token.kind !== 'op') continue
    if (token.text === '(' || token.text === '[') {
      depth += 1
      continue
    }
    if (token.text === ')' || token.text === ']') {
      depth = Math.max(0, depth - 1)
      continue
    }
    if (depth === 0 && CONFLICT_COMPARE_OPS.has(token.text)) {
      if (splitAt >= 0) return []
      splitAt = index
    }
  }
  if (splitAt <= 0 || splitAt >= tokens.length - 1) return []
  const op = tokens[splitAt].text
  const leftTokens = tokens.slice(0, splitAt)
  const rightTokens = tokens.slice(splitAt + 1)
  const leftAccess = conflictPlainAccessOf(leftTokens)
  let access = null
  let holdsAtZero = false
  if (leftAccess !== null) {
    const number = conflictNumberLiteralOf(rightTokens)
    if (number === null) return []
    access = leftAccess
    holdsAtZero = conflictCompareAtZeroOf(op, number, false)
  } else {
    const number = conflictNumberLiteralOf(leftTokens)
    if (number === null) return []
    access = conflictPlainAccessOf(rightTokens)
    if (access === null) return []
    holdsAtZero = conflictCompareAtZeroOf(op, number, true)
  }
  return (assertion ? !holdsAtZero : holdsAtZero) ? [access] : []
}

/**
 * Accesses a quoted guard's condition predicates establish, split into the generic predicate accesses
 * and the subset that really excludes zero for a division/modulo divisor.
 * @param preText - normalized code quoted before the declared failure line
 * @returns `{ guardAccesses, zeroGuardAccesses }`
 */
function conflictGuardAccessesOf(preText) {
  const guardAccesses = new Set()
  const zeroGuardAccesses = new Set()
  for (const condition of conflictGuardConditionsOf(preText)) {
    const tokens = conflictCodeTokensOf(condition.text)
    if (conflictConditionComplexOf(tokens)) continue
    for (const chain of conflictAccessChainsOf(condition.text)) guardAccesses.add(chain)
    for (const access of conflictZeroGuardAccessesOf(condition.text, {
      assertion: condition.keyword === 'assert'
    })) {
      guardAccesses.add(access)
      zeroGuardAccesses.add(access)
    }
  }
  return { guardAccesses: [...guardAccesses], zeroGuardAccesses: [...zeroGuardAccesses] }
}

/** Whether a character can be part of an identifier or number, for quote-boundary checks. */
function conflictWordCharOf(char) {
  return /[A-Za-z0-9_]/.test(char)
}

/**
 * Real code quotes contained in one evidence string, located in one reviewed hunk.
 *
 * The evidence may be pure code, a code quote inside an explanation, or a file/line description followed
 * by the quote. Only substrings that actually occur in the reviewed hunk count; a bare word such as
 * `return` or a fragment cut through an identifier/number is not a quote. Each returned quote records
 * the real reviewed lines it covers so the caller can check its declared failure point and path.
 * @param evidence - the raw `finding.evidence` text
 * @param hunkLines - `{ line, text }` of the reviewed hunk in line order
 * @returns quotes `{ text, lines, startLine, endLine, coveredText, hunkStart, segments }`, never fuzzy
 *   or semantic; `hunkStart` is the offset of the quote in the normalized hunk text
 */
function conflictCodeQuotesOf(evidence, hunkLines) {
  const evidenceNorm = conflictEvidenceNormOf(evidence)
  if (evidenceNorm === '' || !Array.isArray(hunkLines) || hunkLines.length === 0) return []
  const normLines = hunkLines.map((item) => conflictEvidenceNormOf(item.text))
  const intervals = []
  let hunkNorm = ''
  for (let index = 0; index < normLines.length; index += 1) {
    if (index > 0) hunkNorm += ' '
    const start = hunkNorm.length
    hunkNorm += normLines[index]
    if (hunkNorm.length > start) {
      intervals.push({ line: Number(hunkLines[index].line), start, end: hunkNorm.length })
    }
  }
  if (hunkNorm === '') return []
  const hunkLength = hunkNorm.length
  const evidenceLength = evidenceNorm.length
  let previous = new Uint32Array(evidenceLength + 1)
  const found = []
  for (let i = 1; i <= hunkLength; i += 1) {
    const current = new Uint32Array(evidenceLength + 1)
    for (let j = 1; j <= evidenceLength; j += 1) {
      if (hunkNorm[i - 1] !== evidenceNorm[j - 1]) continue
      const length = previous[j - 1] + 1
      current[j] = length
      if (length < CONFLICT_QUOTE_MIN_LENGTH) continue
      const runEnds = i === hunkLength || j === evidenceLength
        || hunkNorm[i] !== evidenceNorm[j]
      if (!runEnds) continue
      let start = i - length
      let end = i
      while (start < end && hunkNorm[start] === ' ') start += 1
      while (end > start && hunkNorm[end - 1] === ' ') end -= 1
      if (end - start < CONFLICT_QUOTE_MIN_LENGTH) continue
      if (start > 0 && conflictWordCharOf(hunkNorm[start - 1]) && conflictWordCharOf(hunkNorm[start])) continue
      if (end < hunkLength && conflictWordCharOf(hunkNorm[end]) && conflictWordCharOf(hunkNorm[end - 1])) continue
      const text = hunkNorm.slice(start, end)
      if (!CONFLICT_CODE_SYMBOL.test(text) && text.includes(' ') === false) continue
      const covered = intervals.filter((interval) => interval.start < end && interval.end > start)
      if (covered.length === 0) continue
      const lines = covered.map((interval) => interval.line)
      const segments = covered.map((interval) => {
        const from = Math.max(start, interval.start)
        const to = Math.min(end, interval.end)
        return {
          line: interval.line,
          start: from - interval.start,
          end: to - interval.start,
          text: hunkNorm.slice(from, to)
        }
      })
      const coveredText = hunkLines
        .filter((item) => lines.includes(Number(item.line)))
        .map((item) => textOf(item.text))
        .join(' ')
      found.push({
        text,
        lines,
        startLine: Math.min(...lines),
        endLine: Math.max(...lines),
        coveredText,
        hunkStart: start,
        segments
      })
    }
    previous = current
  }
  const unique = new Map()
  for (const quote of found) {
    const key = `${quote.text}\u0000${quote.lines.join(',')}`
    if (!unique.has(key)) unique.set(key, quote)
  }
  return [...unique.values()]
}

/**
 * The enclosing block scope of every offset in the normalized reviewed hunk.
 *
 * Braces are counted in masked code only, so a brace in a comment or literal never changes scope.
 * Every `{` creates a distinct scope node, and two offsets share a node only when the exact same
 * sequence of blocks encloses them. A quote starting inside a branch therefore keeps that branch's
 * scope instead of looking top-level just because the brace opening it lies before the quote.
 * A closing brace with no opening brace inside the hunk is a block boundary too: it starts a fresh
 * root scope, so code before and after an unmatched close never share a block. Without this a narrow
 * patch that starts inside an outer block but includes the block's closing brace would treat a guard
 * before that brace as same-level with a failure after it.
 * @param hunkLines - `{ line, text }` of the reviewed hunk in line order
 * @returns `{ scopeAt, startOfLine }`; `scopeAt` returns one shared node per identical block scope
 */
function conflictHunkScopesOf(hunkLines) {
  const normLines = hunkLines.map((item) => conflictEvidenceNormOf(item.text))
  const text = normLines.join(' ')
  const masked = conflictCodeMaskOf(normLines.join('\n')).replace(/\n/g, ' ')
  const lineStarts = new Map()
  let offset = 0
  for (let index = 0; index < normLines.length; index += 1) {
    if (index > 0) offset += 1
    if (normLines[index] !== '') lineStarts.set(Number(hunkLines[index].line), offset)
    offset += normLines[index].length
  }
  const scopes = new Array(text.length)
  let current = { parent: null }
  for (let index = 0; index < text.length; index += 1) {
    scopes[index] = current
    if (masked[index] === '{') {
      current = { parent: current }
    } else if (masked[index] === '}') {
      // Unmatched by an opening brace inside this hunk: a fresh root keeps the two sides apart.
      current = current.parent !== null ? current.parent : { parent: null }
    }
  }
  return {
    startOfLine: (line) => lineStarts.get(line) ?? -1,
    scopeAt: (position) => (position >= 0 && position < scopes.length ? scopes[position] : null)
  }
}

/** File paths and line numbers an evidence explanation explicitly names. */
function conflictLocationClaimsOf(evidence) {
  const raw = String(evidence ?? '')
  const files = []
  const lines = []
  const filePattern = /(?:[A-Za-z]:)?(?:[\w@.+-]+[\\/])*[\w@.+-]+\.(?:c|cc|cpp|cxx|mm|h|hh|hpp|hxx|cs|js|mjs|cjs|ts|tsx|jsx|py|go|rs|java|kt|swift|shader|hlsl|cginc|compute|json|md|ya?ml|txt|log|patch|diff)\b/gi
  let match
  while ((match = filePattern.exec(raw)) !== null) {
    const file = match[0]
    files.push(file)
    const after = raw.slice(match.index + file.length)
    const lineSuffix = /^:(\d+)(?![0-9])/.exec(after)
    if (lineSuffix !== null) lines.push(Number(lineSuffix[1]))
  }
  for (const pattern of [
    /第\s*(\d+)\s*行/g,
    /(?:^|[^A-Za-z0-9_])(?:line|row)\s*#?\s*(\d+)/gi,
    /(?:^|[^A-Za-z0-9_])L(\d+)(?![A-Za-z0-9_])/g
  ]) {
    let lineMatch
    while ((lineMatch = pattern.exec(raw)) !== null) lines.push(Number(lineMatch[1]))
  }
  return { files: [...new Set(files)], lines: [...new Set(lines)] }
}

/** Whether a file named in evidence identifies the same changed file as the finding. */
function conflictFileClaimMatches(claimed, expected) {
  const left = conflictPathOf(claimed)
  const right = conflictPathOf(expected)
  if (left === '' || right === '') return false
  if (left === right) return true
  return left.endsWith(`/${right}`) || right.endsWith(`/${left}`)
}

/**
 * The structured, checkable facts of one Reviewer finding, or null when any of them is missing.
 *
 * A conflict participant must make a complete claim: file/line, category, real entrance, trigger path,
 * expected/actual difference, consequence and evidence. Free-text prose such as `issue`, `fix` or the
 * evidence wording is not an identity key; colors and self-reported flags are never read. The matching
 * anchor itself is the reviewed code location (file, hunk, entrance), built in `conflictAnchorEntryOf`.
 * @param finding - one raw finding of a received review original
 * @returns normalized facts, or null when the finding cannot be a verifiable conflict claim
 */
function conflictRootFactsOf(finding) {
  if (!isPlainObject(finding)) return null
  const file = conflictPathOf(finding.file)
  const line = Number.isInteger(finding.line) ? finding.line : null
  const category = textOf(finding.category)
  const entry = textOf(finding.entry).toLowerCase()
  const triggerPath = textOf(finding.triggerPath)
  const impact = textOf(finding.impact)
  const failure = isPlainObject(finding.failureCondition) ? finding.failureCondition : {}
  const when = textOf(failure.when)
  const actual = textOf(failure.actual)
  const expected = textOf(failure.expected)
  if (file === '' || line === null || line < 1 || category === '' || !ENTRY_KINDS.includes(entry)
    || triggerPath === '' || impact === '' || when === '' || actual === '' || expected === ''
    || textOf(finding.evidence) === '') {
    return null
  }
  return { file, line, category, entry, triggerPath, impact, when, actual, expected }
}

/** `reachable` for certain/conditional, `unreachable` for unreachable, empty for anything else. */
function conflictConclusionOf(finding) {
  const reachability = textOf(finding?.reachability).toLowerCase()
  if (MAJOR_REACHABLE_KINDS.includes(reachability)) return 'reachable'
  if (reachability === 'unreachable') return 'unreachable'
  return ''
}

/**
 * One finding's verifiable common failure point and code evidence in the reviewed patch.
 *
 * The anchor is the reviewed failure point (file, hunk, declared line and real entrance). Both sides
 * must name the same failure point, and each side must carry an actual code quote from that hunk: a
 * reachable claim has to quote its failure line, while an unreachable claim may quote the failure line
 * or a conditional guard before it whose condition predicate really concerns a relevant access of that
 * failure line. Only the condition inside a top-level `if`/`while`/`assert` head counts as a predicate;
 * an access mentioned in the branch body is never a guard. A division or modulo guard additionally has
 * to exclude a zero value for the right divisor (a simple zero/threshold condition), never for the left
 * numerator or for an unrelated field.
 * A quoted guard only counts when its quote starts in the same original block scope as the failure
 * operation: a zero check quoted from inside a branch never covers a division outside that branch,
 * while a real early return in the same block still covers it.
 * The quoted code is lexically checked against the reviewed line: a quote must select exactly one
 * failure operation on a line with several of them (the entire line never selects one), and a guard is
 * compared by complete access chains (`state.percent` is not `state.count`, `left.size` is not
 * `right.size`, `state` is not `state.percent`), never by bare identifiers or explanation wording.
 * @param finding - one raw finding of a received review original
 * @param basis - `{ changedFiles, codeIndex }` built from the verified check patch
 * @returns `{ ...rootFacts, hunk, evidenceKey, anchorKey, conclusion, failureSite, guardAccesses,
 *   zeroGuardAccesses, wholeLineFailure }` or null
 */
function conflictAnchorEntryOf(finding, basis) {
  const facts = conflictRootFactsOf(finding)
  if (facts === null) return null
  const conclusion = conflictConclusionOf(finding)
  if (conclusion === '') return null
  const changed = basis?.changedFiles instanceof Set
    ? basis.changedFiles
    : new Set((Array.isArray(basis?.changedFiles) ? basis.changedFiles : []).map(conflictPathOf))
  if (!changed.has(facts.file)) return null
  if (basis?.codeIndex === null || typeof basis?.codeIndex?.get !== 'function') return null
  const code = basis.codeIndex.get(facts.file)
  if (!isPlainObject(code) || typeof code.lines?.get !== 'function') return null
  const lineInfo = code.lines.get(facts.line)
  if (!isPlainObject(lineInfo) || !Number.isInteger(lineInfo.hunk)) return null
  const hunkLines = [...code.lines.entries()]
    .filter(([, value]) => isPlainObject(value) && value.hunk === lineInfo.hunk)
    .map(([line, value]) => ({ line, text: textOf(value.text) }))
    .sort((left, right) => left.line - right.line)
  const quotes = conflictCodeQuotesOf(finding.evidence, hunkLines)
  if (quotes.length === 0) return null
  const claims = conflictLocationClaimsOf(finding.evidence)
  if (claims.files.some((file) => !conflictFileClaimMatches(file, facts.file))) return null
  const quoteLines = new Set(quotes.flatMap((quote) => quote.lines))
  if (claims.lines.some((line) => line !== facts.line && !quoteLines.has(line))) return null
  const lineNorm = conflictEvidenceNormOf(textOf(code.lines.get(facts.line)?.text))
  const lineSites = conflictFailureSitesOf(lineNorm)
  const hunkScopes = conflictHunkScopesOf(hunkLines)
  const failureStart = hunkScopes.startOfLine(facts.line)
  const failureScopes = new Set()
  if (failureStart >= 0) {
    for (const site of lineSites) {
      const scope = hunkScopes.scopeAt(failureStart + site.start)
      if (scope !== null) failureScopes.add(scope)
    }
    if (failureScopes.size === 0) {
      const scope = hunkScopes.scopeAt(failureStart)
      if (scope !== null) failureScopes.add(scope)
    }
  }
  const failureQuotes = quotes.filter((quote) => quote.lines.includes(facts.line))
  const coveredSites = new Map()
  let wholeLineFailure = false
  for (const quote of failureQuotes) {
    const segment = quote.segments.find((item) => item.line === facts.line)
    if (segment === undefined) continue
    if (segment.start === 0 && segment.end === lineNorm.length) wholeLineFailure = true
    for (const site of lineSites) {
      if (segment.start <= site.start && site.end <= segment.end) coveredSites.set(site.key, site)
    }
  }
  const failureSite = coveredSites.size === 1 ? [...coveredSites.values()][0] : null
  const lineRelevantAccesses = new Set()
  for (const site of lineSites) {
    for (const chain of site.relevantAccesses ?? site.operandAccesses ?? []) lineRelevantAccesses.add(chain)
  }
  const guardAccesses = new Set()
  const zeroGuardAccesses = new Set()
  for (const quote of quotes) {
    const preSegments = quote.segments.filter((item) => item.line < facts.line)
    if (preSegments.length === 0) continue
    // A guard quote is only a same-level early exit when it starts in the failure's original block;
    // a quote that begins inside a branch must not guard a failure outside that branch.
    if (failureScopes.size !== 1) continue
    const startScope = hunkScopes.scopeAt(quote.hunkStart)
    if (startScope === null || !failureScopes.has(startScope)) continue
    const preText = preSegments.map((item) => item.text).join(' ')
    const extracted = conflictGuardAccessesOf(preText)
    for (const chain of extracted.guardAccesses) guardAccesses.add(chain)
    for (const chain of extracted.zeroGuardAccesses) zeroGuardAccesses.add(chain)
  }
  const valid = conclusion === 'reachable'
    ? failureSite !== null
    : failureSite !== null || [...guardAccesses].some((chain) => lineRelevantAccesses.has(chain))
  if (!valid) return null
  const evidenceKey = JSON.stringify([...new Set(quotes.map((quote) => quote.text))].sort())
  return {
    ...facts,
    hunk: lineInfo.hunk,
    evidenceKey,
    conclusion,
    failureSite,
    guardAccesses: [...guardAccesses],
    zeroGuardAccesses: [...zeroGuardAccesses],
    wholeLineFailure,
    anchorKey: JSON.stringify([facts.file, lineInfo.hunk, facts.line, facts.entry])
  }
}

/**
 * Whether two opposite claims really describe the same failure point in the reviewed code.
 *
 * The reachable side has to select exactly one failure operation on the failure line. The unreachable
 * side either selects that very same site (both sides quoting the entire line of a multi-operation line
 * is rejected as too broad; the caller already rejects identical evidence text), or quotes a conditional
 * guard before the failure line whose condition predicate concerns a relevant access of the selected
 * failure operation. A guard for `state.count` never explains a `state.percent` division, `left.size`
 * never explains `right.size`, and `if (numerator == 0)` never explains a `numerator / divisor` division:
 * for division and modulo only the right divisor is relevant, and the guard predicate must be a simple
 * condition that really excludes zero for it (for example `divisor == 0`, `divisor <= 0`, `divisor < 1`,
 * `!divisor`, or `assert(divisor != 0)`; `divisor != 0` and `divisor > 0` do not exclude zero).
 * A quoted guard is only accepted when its quote starts in the same original block scope as the
 * failure operation, so a guard from another branch never explains it.
 * @param primaryEntry - the primary finding's anchor entry
 * @param secondaryEntry - the matching secondary finding's anchor entry
 * @returns true when the two code bases describe the same failure point
 */
function conflictPairEvidenceCompatible(primaryEntry, secondaryEntry) {
  const reachable = primaryEntry.conclusion === 'reachable' ? primaryEntry : secondaryEntry
  const unreachable = primaryEntry.conclusion === 'unreachable' ? primaryEntry : secondaryEntry
  if (reachable === null || unreachable === null) return false
  const reachableSite = reachable.failureSite
  if (reachableSite === null) return false
  const relevant = new Set(reachableSite.relevantAccesses ?? reachableSite.operandAccesses ?? [])
  if (unreachable.failureSite !== null) {
    if (reachable.wholeLineFailure && unreachable.wholeLineFailure) return false
    if (unreachable.failureSite.key !== reachableSite.key) return false
    const unreachableRelevant = new Set(
      unreachable.failureSite.relevantAccesses ?? unreachable.failureSite.operandAccesses ?? []
    )
    if (relevant.size === 0 || unreachableRelevant.size === 0) return false
    return [...relevant].some((chain) => unreachableRelevant.has(chain))
  }
  if (reachableSite.zeroDivisor === true) {
    const divisor = textOf(reachableSite.zeroDivisorAccess)
    if (divisor === '') return false
    return (Array.isArray(unreachable.zeroGuardAccesses) ? unreachable.zeroGuardAccesses : []).includes(divisor)
  }
  return (Array.isArray(unreachable.guardAccesses) ? unreachable.guardAccesses : [])
    .some((chain) => relevant.has(chain))
}

/**
 * Find two received review originals that state opposite reachability conclusions about the same
 * stable, verifiable code fact.
 *
 * A participating finding must be complete, name one reviewed failure point, and carry a real code
 * quote from that hunk whose lexical failure operation is unique and, for an unreachable claim, whose
 * guard (if any) has a condition predicate on one relevant access of that operation; for division and
 * modulo that access is the right divisor and the predicate must simply exclude zero for it. Branch
 * bodies, guards quoted outside the failure's original block, unrelated fields, the left numerator and
 * non-excluding conditions never pair, while a same-level true early return still does. Both sides must
 * point at the same failure point and entrance. The two sides' code quotes must differ: the same code
 * with only the reachability label flipped is not a conflict. Explanation wording is not an identity
 * key, and location words in it are checked against the reviewed code instead of trusted. More than one
 * opposite claim makes the drawing ambiguous and stops explicitly; neither colors nor self-reported
 * flags are read. Anything not clearly verifiable yields no pair, so the original hard/missing items
 * stay in place.
 * @param options - `{ findings, secondaries, basis }`; `secondaries` are
 *   `{ attemptId, taskId, findings }` of other verified received originals of the same round and book;
 *   `basis` carries `changedFiles` and `codeIndex` of the verified check patch
 * @returns `{ pairs, ambiguous, reason }`; each pair names both finding indexes, evidence and anchor
 */
export function conflictPairsOf({ findings = [], secondaries = [], basis = null } = {}) {
  const indexed = (list) => {
    const byAnchor = new Map()
    ;(Array.isArray(list) ? list : []).forEach((finding, index) => {
      const entry = conflictAnchorEntryOf(finding, basis)
      if (entry === null) return
      const key = entry.anchorKey
      const entries = byAnchor.get(key) ?? []
      entries.push({ index, conclusion: entry.conclusion, entry })
      byAnchor.set(key, entries)
    })
    return byAnchor
  }
  const primaryByAnchor = indexed(findings)
  const secondaryList = (Array.isArray(secondaries) ? secondaries : [])
    .filter(isPlainObject)
    .map((secondary) => ({ ...secondary, byAnchor: indexed(secondary?.findings) }))
  const pairs = []
  let ambiguousReason = ''
  for (const [key, primaries] of primaryByAnchor) {
    const matching = secondaryList
      .map((secondary) => ({ secondary, entries: secondary.byAnchor.get(key) ?? [] }))
      .filter((item) => item.entries.length > 0)
    if (matching.length === 0) continue
    const primaryConclusions = new Set(primaries.map((item) => item.conclusion))
    const secondaryConclusions = new Set(matching.flatMap((item) => item.entries.map((entry) => entry.conclusion)))
    const opposite = (primaryConclusions.has('reachable') && secondaryConclusions.has('unreachable'))
      || (primaryConclusions.has('unreachable') && secondaryConclusions.has('reachable'))
    if (!opposite) continue
    const sample = primaries[0].entry
    const where = `${sample.file}:${sample.line}（第 ${sample.hunk} 个改动块，入口 ${sample.entry}）`
    const ambiguous = (reason) => {
      if (ambiguousReason === '') ambiguousReason = reason
    }
    if (primaries.length !== 1 || primaryConclusions.size !== 1) {
      ambiguous(`${where} 这一轮的主审查原件里有不止一条可达性结论或同一事由的重复记录，`
        + '无法唯一绑定是哪一条问题形成了相反结论；重大风险安全停')
      continue
    }
    const primary = primaries[0]
    let oppositeCount = 0
    let realMatch = null
    for (const item of matching) {
      if (item.entries.length !== 1) {
        ambiguous(`${where} 的另一份审查原件（任务 ${textOf(item.secondary.taskId) || '没写'}）`
          + '在同一事由上有不止一条可达性结论，无法唯一确定相反对照；重大风险安全停')
        continue
      }
      const secondaryEntry = item.entries[0]
      if (secondaryEntry.conclusion === primary.conclusion) continue
      if (secondaryEntry.entry.evidenceKey === primary.entry.evidenceKey) continue
      if (!conflictPairEvidenceCompatible(primary.entry, secondaryEntry.entry)) continue
      oppositeCount += 1
      realMatch = { secondary: item.secondary, entry: secondaryEntry }
    }
    if (oppositeCount > 1) {
      ambiguous(`${where} 有不止一份相反结论的原件，无法唯一确定是哪两份构成争议；重大风险安全停`)
      continue
    }
    if (realMatch === null) continue
    const { secondary, entry: secondaryEntry } = realMatch
    pairs.push({
      rootKey: key,
      anchor: {
        file: primary.entry.file, hunk: primary.entry.hunk, line: primary.entry.line, entry: primary.entry.entry
      },
      primaryIndex: primary.index,
      primaryConclusion: primary.conclusion,
      primaryEvidence: textOf((Array.isArray(findings) ? findings : [])[primary.index]?.evidence),
      secondaryAttemptId: textOf(secondary.attemptId),
      secondaryTaskId: textOf(secondary.taskId),
      secondaryIndex: secondaryEntry.index,
      secondaryConclusion: secondaryEntry.conclusion,
      secondaryEvidence: textOf((Array.isArray(secondary.findings) ? secondary.findings : [])[secondaryEntry.index]?.evidence)
    })
  }
  if (ambiguousReason !== '') return { pairs: [], ambiguous: true, reason: ambiguousReason }
  return { pairs, ambiguous: false, reason: '' }
}

function conflictAssessmentOf(context, conflict) {
  if (!isPlainObject(conflict)) return { state: 'none', detail: '', evidenceRefs: [] }
  const rawRefs = Array.isArray(conflict.refs) ? conflict.refs : []
  const changesDecision = conflict.changesDecision === true
  const map = currentOriginalMapOf(context)
  const pair = []
  const invalid = []
  for (const raw of rawRefs) {
    const ref = textOf(raw)
    if (ref === '') {
      invalid.push(String(raw))
      continue
    }
    const entry = map.get(ref)
    if (entry === undefined || entry.ambiguous) {
      invalid.push(ref)
      continue
    }
    pair.push({ ref, original: entry.originals[0] })
  }
  const keys = sortedUnique(pair.map((item) => bindingKeyOf(item.original)))
  const twoDistinct = rawRefs.length === 2 && invalid.length === 0 && pair.length === 2
    && pair[0].ref !== pair[1].ref
  if (!twoDistinct) {
    return {
      state: changesDecision ? 'invalid' : 'none',
      detail: '冲突依据不是两份不同的当前原件',
      evidenceRefs: keys
    }
  }
  const left = pair[0].original.conclusion
  const right = pair[1].original.conclusion
  const opposite = (left === 'reachable' && right === 'unreachable')
    || (left === 'unreachable' && right === 'reachable')
  if (!opposite) return { state: 'not-opposite', detail: '两份原件的可达性结论并不相反', evidenceRefs: keys }
  if (!changesDecision) return { state: 'no-change', detail: '可核对的冲突不改变交付判断', evidenceRefs: keys }
  return { state: 'dispute', detail: '两份当前原件对可达性结论相反，且会改变交付判断', evidenceRefs: keys }
}

function majorRiskStateOf(info, resolvedLinks) {
  const anyFailure = info.failureCondition.when !== ''
    || info.failureCondition.actual !== '' || info.failureCondition.expected !== ''
  // A major-risk claim needs a concrete, falsifiable failure condition (the expected-vs-actual
  // difference). A non-empty impact - required on every finding - plus entry/reachability/trigger path
  // fields is only reachability context: such a finding stays an ordinary checkable item or a clue,
  // never a danger path missing links and never a hard major risk. Reachability stays a separate
  // condition: a concrete failure with an unreachable or contrived path is only a clue, and a concrete
  // failure that lacks a real entry/condition/consequence/current original is a missing gap.
  const danger = anyFailure
  const reachable = MAJOR_REACHABLE_KINDS.includes(info.reachability)
  const unreachable = info.reachability === 'unreachable'
  const contrived = info.reachability === 'contrived'
  const missingParts = []
  if (danger) {
    if (info.issue === '') missingParts.push('问题描述')
    if (info.entry === null) missingParts.push('真实入口')
    if (info.triggerPath === '') missingParts.push('触发路径')
    if (!reachable) missingParts.push('可达条件')
    if (info.failureCondition.when === '' || info.failureCondition.actual === ''
      || info.failureCondition.expected === '') missingParts.push('预期与实际差异')
    if (info.impact === '') missingParts.push('后果')
    if (resolvedLinks.bindings.length === 0) missingParts.push('当前可复核原件')
    if (resolvedLinks.invalid.length > 0) missingParts.push('有效的证据引用')
  }
  return { danger, unreachable, contrived, complete: danger && missingParts.length === 0, missingParts }
}

/**
 * Classify one finding from server-verified facts.
 *
 * The finding's colour, category, role, author and `passed` claim are never read. A linked failed
 * command or hard rule, or a complete major-risk path backed by a current original, is `hard`; a
 * required check/evidence/rule gap or a concrete danger path missing one link is `missing`; a verified
 * delivery-changing conflict between current originals is `dispute`; a checkable non-hard item whose
 * evidence cites only current/trusted originals is `ordinary`; everything without verifiable support
 * (including a contrived-only path or a citation mixing stale references) is only a `lead` clue.
 * @param finding - one finding object from the Reviewer's result
 * @param context - server-verified round facts (`check`, `requirements`, `originals`, `rules`, ...)
 *   and the `links` verified for this finding (`checks`, `rules`, `evidence`, `conflict`, `missing`)
 * @returns one of `hard`, `missing`, `dispute`, `ordinary`, `lead`
 */
export function classifyFinding(finding, context = {}) {
  return findingVerdictOf(finding, context).classification
}

/**
 * Detailed server classification of one finding: `{ classification, detail, evidenceRefs }`.
 * @param finding - one finding object from the Reviewer's result
 * @param context - server-verified round facts (`check`, `requirements`, `originals`, `rules`, ...)
 *   and the `links` verified for this finding
 * @returns `{ classification, detail, evidenceRefs }`
 */
export function findingVerdictOf(finding, context = {}) {
  return detailOfFinding(finding, isPlainObject(context) ? context : {})
}

function detailOfFinding(finding, context) {
  const info = normalizedFindingOf(finding)
  const links = isPlainObject(context.links) ? context.links : {}
  const rawEvidenceLinks = links.evidence === undefined || links.evidence === null
    ? []
    : (Array.isArray(links.evidence) ? links.evidence : [links.evidence])
  const resolvedLinks = resolveCurrentRefs(context, rawEvidenceLinks)
  const linkedKeys = sortedUnique(resolvedLinks.bindings.map(bindingKeyOf))
  const checkBindingKeys = currentCheckBindingKeys(context)
  const linkedChecks = normalizedCheckLinksOf(links.checks).map((link) => ({ link, state: checkStateOf(context, link) }))
  const linkedRules = normalizedRuleLinksOf(links.rules).map((link) => ({ link, state: ruleLinkStateOf(context, link) }))
  const linkedMissing = normalizedMissingLinksOf(links.missing)
  const conflict = conflictAssessmentOf(context, links.conflict)

  const detailOf = (classification, detail, extraRefs = [], basis = '') => ({
    classification,
    detail,
    evidenceRefs: sortedUnique([...linkedKeys, ...extraRefs]),
    ...(basis === '' ? {} : { basis })
  })

  // 1. hard: a verified command/rule failure first; a complete major risk with a current original is
  //    hard only while no verified conflict makes its reachability disputed (checked right after the
  //    independent hard failures and required gaps below). A finding without a concrete failure
  //    condition does not enter the major-risk path, even when its impact and path fields are filled.
  const failedCheck = linkedChecks.find((item) => item.state.state === 'hard')
  if (failedCheck !== undefined) return detailOf('hard', failedCheck.state.detail, checkBindingKeys)
  const failedRule = linkedRules.find((item) => item.state.state === 'hard')
  if (failedRule !== undefined) return detailOf('hard', failedRule.state.detail, failedRule.state.evidenceRefs)
  const risk = majorRiskStateOf(info, resolvedLinks)
  const missingCheck = linkedChecks.find((item) => item.state.state === 'missing')
  const missingRule = linkedRules.find((item) => item.state.state === 'missing')
  if (conflict.state === 'dispute') {
    // Independent hard failures (above) and required gaps or an incomplete danger path keep priority;
    // otherwise the two current originals make the reviewer-claimed reachability a dispute, not a
    // settled hard item. This is what keeps both primary orders on the same blocking outcome.
    if (missingCheck !== undefined) return detailOf('missing', missingCheck.state.detail, checkBindingKeys)
    if (missingRule !== undefined) return detailOf('missing', missingRule.state.detail, missingRule.state.evidenceRefs)
    if (linkedMissing.length > 0) return detailOf('missing', `缺少必需依据：${linkedMissing[0]}`)
    if (risk.danger && !risk.unreachable && !risk.contrived && !risk.complete) {
      const parts = risk.missingParts.length > 0 ? risk.missingParts.join('、') : '关键环节'
      return detailOf('missing', `具体危险路径缺少关键环节：${parts}`)
    }
    return detailOf('dispute', conflict.detail, conflict.evidenceRefs)
  }
  if (risk.complete) {
    // The structured basis is the machine fact; the sentence is only its human reading.
    return detailOf('hard', MAJOR_RISK_DETAIL, [], MAJOR_RISK_BASIS)
  }

  // 2. missing: required validation/evidence not delivered, or a danger path missing one link.
  if (missingCheck !== undefined) return detailOf('missing', missingCheck.state.detail, checkBindingKeys)
  if (missingRule !== undefined) return detailOf('missing', missingRule.state.detail, missingRule.state.evidenceRefs)
  if (linkedMissing.length > 0) {
    return detailOf('missing', `缺少必需依据：${linkedMissing[0]}`)
  }
  if (conflict.state === 'invalid') {
    return detailOf('missing', `${conflict.detail}；冲突缺当前原件，不能当争议也不能放行`, conflict.evidenceRefs)
  }
  if (risk.danger && !risk.unreachable && !risk.contrived) {
    const parts = risk.missingParts.length > 0 ? risk.missingParts.join('、') : '关键环节'
    return detailOf('missing', `具体危险路径缺少关键环节：${parts}`)
  }

  // 3. dispute: two current originals disagree and that changes the delivery judgement.
  if (conflict.state === 'dispute') {
    return detailOf('dispute', conflict.detail, conflict.evidenceRefs)
  }

  // 4. an unreachable or contrived danger claim is only a clue; it never opens a fix or an expert.
  if (risk.unreachable || risk.contrived) {
    return detailOf('lead', risk.contrived
      ? '可达性为 contrived（需要突破前置条件），没有真可达依据，只留待澄清线索'
      : '报告的可达性为不可达，只留待澄清线索')
  }

  // 5. ordinary: a checkable phenomenon, non-hard impact and a current/trusted reference.
  const checkable = info.issue !== '' && info.impact !== '' && info.evidence !== ''
  if (rawEvidenceLinks.length === 0) {
    return detailOf('lead', '没有来自当前审查或受信原件的可核依据，只留待澄清线索')
  }
  if (resolvedLinks.invalid.length > 0 || linkedKeys.length === 0) {
    return detailOf('lead', '引用的证据含过期或不当前项，不能作为普通取舍依据，只留待澄清线索')
  }
  if (checkable) {
    return detailOf('ordinary', '有可查现象、非硬性影响和当前/受信依据')
  }
  return detailOf('lead', '只有线索，没有可核对的依据')
}

// ---------------------------------------------------------------------------
// Same-root grouping
// ---------------------------------------------------------------------------

function linksForFindingOf(context, findings, index) {
  const source = context.linksByFinding
  if (Array.isArray(source)) return isPlainObject(source[index]) ? source[index] : {}
  if (isPlainObject(source)) {
    const direct = source[String(index)] ?? source[`f${index + 1}`]
    if (isPlainObject(direct)) return direct
  }
  if (isPlainObject(context.links) && Array.isArray(findings) && findings.length === 1) return context.links
  return {}
}

/**
 * Resolve one explicit `continues` reference through the trusted prior records of this part.
 *
 * Only a complete chain of records with the same part and generation whose rounds strictly descend
 * from the current round forms a trusted chain; a missing ancestor, a missing part/generation/round,
 * a cycle, a cross-part link, a same/future-round link or a non-descending link is not trusted and
 * the reference covers nothing. The returned history is a copy, so grouping never rewrites the prior
 * records. This is the single trusted continuation identity shared by grouping and prior-fact
 * resolution; a synthetic root id that is not a prior record is never trusted.
 * @param reference - the finding's `continues` value
 * @param context - `{ prior, part, round, generation }`
 * @returns `{ rootId, history }`, or null when the chain is not trusted
 */
export function trustedPriorChainOf(reference, context = {}) {
  const referenceId = textOf(reference)
  if (referenceId === '') return null
  const contextPart = textOf(context.part)
  const contextRound = Number.isInteger(context.round) ? context.round : null
  const contextGeneration = Number.isInteger(context.generation) ? context.generation : null
  if (contextPart === '' || contextRound === null || contextGeneration === null) return null
  const priorList = Array.isArray(context.prior) ? context.prior.filter(isPlainObject) : []
  const priorMap = new Map()
  for (const record of priorList) {
    const id = textOf(record.id)
    if (id !== '' && !priorMap.has(id)) priorMap.set(id, record)
  }
  let current = priorMap.get(referenceId)
  if (!isPlainObject(current)) return null
  const chain = []
  const seen = new Set()
  let limitRound = contextRound
  while (current !== undefined && current !== null) {
    const id = textOf(current.id)
    if (id === '' || seen.has(id)) return null
    if (textOf(current.part) !== contextPart) return null
    if (!Number.isInteger(current.generation) || current.generation !== contextGeneration) return null
    if (!Number.isInteger(current.round) || current.round >= limitRound) return null
    seen.add(id)
    chain.unshift(current)
    limitRound = current.round
    const nextReference = textOf(current.continues)
    if (nextReference === '') break
    const next = priorMap.get(nextReference)
    if (next === undefined) return null
    current = next
  }
  const oldest = chain[0]
  const labelled = chain.find((record) => textOf(record.rootId) !== '')
  const rootId = labelled === undefined ? textOf(oldest.id) : textOf(labelled.rootId)
  if (rootId === '') return null
  return { rootId, history: cloneOf(chain) }
}

/** Resolve a finding's explicit `continues` reference through the trusted prior records of this part. */
function trustedRootOf(finding, context) {
  return trustedPriorChainOf(finding?.continues, context)
}

function priorRiskOf(history) {
  let best = null
  for (const record of Array.isArray(history) ? history : []) {
    if (!isPlainObject(record)) continue
    const classification = textOf(record.classification)
    if (!FINDING_CLASSES.includes(classification)) continue
    const status = textOf(record.status)
    if (status !== '' && status !== 'open') continue
    if (best === null || CLASS_RISK[classification] > CLASS_RISK[best]) best = classification
  }
  return best
}

function mergeHistoryOf(existing, incoming) {
  const merged = Array.isArray(existing) ? [...existing] : []
  const seen = new Set(merged.filter(isPlainObject).map((record) => textOf(record.id)).filter((id) => id !== ''))
  for (const record of Array.isArray(incoming) ? incoming : []) {
    if (!isPlainObject(record)) continue
    const id = textOf(record.id)
    if (id !== '' && seen.has(id)) continue
    if (id !== '') seen.add(id)
    merged.push(cloneOf(record))
  }
  return merged
}

function baseAllowedOutcomesOf(context) {
  const raw = context.allowedOutcomes === undefined || context.allowedOutcomes === null
    ? DEFAULT_OUTCOMES
    : context.allowedOutcomes
  if (!Array.isArray(raw)) return []
  const set = new Set(raw.map(textOf))
  return CHOICE_OUTCOMES.filter((outcome) => set.has(outcome))
}

function trustedEvidenceOf(context, entry, kind) {
  if (!isPlainObject(entry)) return false
  // A trusted original of an external verification command keeps its `kind` as the command stage and
  // names the whole requirement id it answers in `requirement`. The match is the exact id, never a
  // prefix; the id itself has to be an external command requirement whose stage and name are the ones
  // the entry really ran, so a self-reported `requirement` can never answer `independent-review` or any
  // other category that is not an external command requirement.
  if (textOf(entry.kind) !== kind && !externalRequirementAnsweredOf(entry, kind)) return false
  const candidateId = textOf(context.candidateId)
  if (candidateId === '' || textOf(entry.candidateId) !== candidateId) return false
  if (entry.passed === false) return false
  if (textOf(entry.snapshotId) !== '' && textOf(context.snapshotId) !== ''
    && textOf(entry.snapshotId) !== textOf(context.snapshotId)) return false
  const check = isPlainObject(context.check) ? context.check : null
  if (Number.isInteger(entry.check)) {
    if (check === null || !Number.isInteger(check.n) || entry.check !== check.n) return false
  }
  if (textOf(entry.commit) !== '') {
    if (check === null || textOf(check.commit) !== textOf(entry.commit)) return false
  }
  if (textOf(entry.part) !== '' && textOf(entry.part) !== textOf(context.part)) return false
  if (Number.isInteger(entry.round)
    && (!Number.isInteger(context.round) || entry.round !== context.round)) return false
  if (textOf(entry.identitySource) !== VERIFIED_IDENTITY_SOURCE) return false
  if (kind === 'independent-review') {
    if (textOf(entry.reviewer) === '') return false
  }
  return true
}

/**
 * Whether one entry answers exactly one `external:<stage>:<name>` requirement with its own stage and
 * name. Anything else - a prefix, another stage, another name, or a category that is not an external
 * command requirement - is not an answer.
 * @param entry - one evidence entry
 * @param wanted - the required-evidence category the round asks about
 * @returns true only for that exact external requirement
 */
function externalRequirementAnsweredOf(entry, wanted) {
  const requirement = textOf(wanted)
  const prefix = 'external:'
  if (!requirement.startsWith(prefix)) return false
  if (textOf(entry.requirement) !== requirement) return false
  const rest = requirement.slice(prefix.length)
  const colon = rest.indexOf(':')
  if (colon <= 0) return false
  const stage = rest.slice(0, colon)
  const name = rest.slice(colon + 1)
  if ((stage !== 'build' && stage !== 'test') || name === '') return false
  return textOf(entry.kind) === stage && textOf(entry.name) === name
}

function checkFactsOf(context) {
  const facts = []
  const check = isPlainObject(context.check) ? context.check : null
  const checkKeys = currentCheckBindingKeys(context)
  if (check === null) {
    facts.push({
      id: 'check:missing', source: 'check', classification: 'missing',
      detail: '还没有当前检查记录，必需验证尚未提交', evidenceRefs: []
    })
    return facts
  }
  const where = Number.isInteger(check.n) ? `第 ${check.n} 次检查` : '最后一次检查'
  let hardFound = false
  for (const entry of currentVerificationsOf(check)) {
    if (!isFailedVerification(entry)) continue
    hardFound = true
    const kind = textOf(entry.kind) === 'test' ? 'test' : (textOf(entry.kind) === 'build' ? 'build' : '')
    const name = textOf(entry.name) || textOf(entry.command) || '命令'
    facts.push({
      id: `check:fail:${kind}:${name}`,
      source: 'check',
      classification: 'hard',
      detail: `${where}的${checkLabelOf({ kind, name })}失败（${exitDescriptionOf(entry)}）`,
      evidenceRefs: checkKeys
    })
  }
  const allFailureLines = Array.isArray(check.failures)
    ? check.failures.map(textOf).filter((line) => line !== '')
    : []
  // Only a really stopped check distinguishes its two stop placeholders. Other failure reasons,
  // mixed real command failures and every non-stopped record keep counting as hard failures.
  const failureLines = check.stopped === true
    ? allFailureLines.filter((line) => !isStoppedPlaceholderFailureOf(line))
    : allFailureLines
  if (failureLines.length > 0 && !hardFound) {
    hardFound = true
    facts.push({
      id: 'check:failures',
      source: 'check',
      classification: 'hard',
      detail: `${where}记录了失败：${failureLines.slice(0, 3).join('；')}`,
      evidenceRefs: checkKeys
    })
  }
  if (check.skipped === true || check.stopped === true) {
    if (hardFound) return facts
    facts.push({
      id: 'check:incomplete',
      source: 'check',
      classification: 'missing',
      detail: `${where}${check.skipped === true
        ? '被跳过了，只采集了材料，没有判定通过'
        : '被停下了，没有给出通过结论'}`,
      evidenceRefs: checkKeys
    })
    return facts
  }
  let requiredMissing = false
  for (const requirement of normalizeRequirements(context.requirements).checks) {
    const state = checkStateOf(context, requirement)
    if (state.state !== 'missing') continue
    requiredMissing = true
    facts.push({
      id: `check:missing:${requirement.kind}:${requirement.name}`,
      source: 'check',
      classification: 'missing',
      detail: state.detail,
      evidenceRefs: checkKeys
    })
  }
  if (!hardFound && !requiredMissing && check.passed !== true) {
    facts.push({
      id: 'check:verdict',
      source: 'check',
      classification: 'missing',
      detail: `${where}没有记录通过，也没有可核对的失败命令；不能当成通过`,
      evidenceRefs: checkKeys
    })
  }
  return facts
}

function ruleFactsOf(context) {
  const facts = []
  for (const requirement of normalizeRequirements(context.requirements).rules) {
    const state = ruleLinkStateOf(context, requirement)
    if (state.state === 'pass' || state.state === 'unverified' || state.state === 'not-applicable') continue
    facts.push({
      id: `rule:${requirement.id}`,
      rootId: `fact:rule:${requirement.id}`,
      source: 'rule',
      classification: state.state === 'hard' ? 'hard' : 'missing',
      detail: state.detail,
      evidenceRefs: state.evidenceRefs,
      ruleId: requirement.id,
      ruleVersion: requirement.version,
      files: Array.isArray(state.files) ? state.files : [],
      applicableFiles: Array.isArray(state.applicableFiles) ? state.applicableFiles : []
    })
  }
  return facts
}

function evidenceFactsOf(context) {
  const facts = []
  const requirements = normalizeRequirements(context.requirements)
  const pending = new Set(
    (Array.isArray(context.pendingEvidence) ? context.pendingEvidence : [])
      .map(textOf).filter((kind) => kind !== '')
  )
  // A category answered by its own server facts (the published paired-measurement verdict) is not looked
  // up on the evidence ledger here; those facts are grouped next to the other server facts.
  const factAnswered = new Set(
    (Array.isArray(context.factEvidenceKinds) ? context.factEvidenceKinds : [])
      .map(textOf).filter((kind) => kind !== '')
  )
  const list = Array.isArray(context.evidence) ? context.evidence : []
  for (const kind of requirements.evidence) {
    if (pending.has(kind) || factAnswered.has(kind)) continue
    const found = list.some((entry) => trustedEvidenceOf(context, entry, kind))
    if (found) continue
    facts.push({
      id: `evidence:${kind}`,
      source: 'evidence',
      classification: 'missing',
      detail: `必需证据「${kind}」不在当前候选`,
      evidenceRefs: []
    })
  }
  return facts
}

function conflictFactsOf(context, rootIdOfFinding = null) {
  const facts = []
  const conflicts = Array.isArray(context.conflicts) ? context.conflicts : []
  conflicts.forEach((conflict, index) => {
    if (!isPlainObject(conflict)) return
    const assessment = conflictAssessmentOf(context, conflict)
    if (assessment.state !== 'dispute' && assessment.state !== 'invalid') return
    const defaultRoot = assessment.state === 'dispute'
      ? `fact:conflict:${digestOf(assessment.evidenceRefs).slice(0, 12)}`
      : `fact:conflict:${digestOf(['invalid', index]).slice(0, 12)}`
    // A dispute belongs to the same root as the finding whose cause it judges, so the stored group
    // carries that finding's issue ids. An invalid reference never borrows a finding root: it must
    // stay an independent gap.
    const linkedRoot = assessment.state === 'dispute' && Number.isInteger(conflict.findingIndex)
      && typeof rootIdOfFinding === 'function'
      ? rootIdOfFinding(conflict.findingIndex)
      : ''
    facts.push({
      id: `conflict:${index + 1}`,
      rootId: textOf(conflict.rootId) || linkedRoot || defaultRoot,
      source: 'conflict',
      classification: assessment.state === 'dispute' ? 'dispute' : 'missing',
      detail: assessment.state === 'dispute'
        ? assessment.detail
        : `${assessment.detail}；冲突缺当前原件，不能当争议也不能放行`,
      evidenceRefs: assessment.evidenceRefs,
      ...(Array.isArray(conflict.basis) && conflict.basis.length > 0
        ? { conflictBasis: conflict.basis }
        : {})
    })
  })
  return facts
}

function defaultFactDetailOf(classification) {
  if (classification === 'hard') return '服务端已核事实判定为硬失败'
  if (classification === 'dispute') return '服务端已核事实判定为争议'
  return '服务端已核事实判定为缺证'
}

function explicitFactsOf(context) {
  const facts = []
  const list = Array.isArray(context.facts) ? context.facts : []
  for (const raw of list) {
    if (!isPlainObject(raw)) fail('服务端事实必须是对象')
    const classification = textOf(raw.classification)
    if (!['hard', 'missing', 'dispute'].includes(classification)) {
      fail(`服务端事实的分类只能是 hard、missing 或 dispute，收到「${classification || '空'}」`)
    }
    const rawRefs = raw.evidenceRefs === undefined || raw.evidenceRefs === null
      ? []
      : (Array.isArray(raw.evidenceRefs) ? raw.evidenceRefs : [raw.evidenceRefs])
    const resolved = resolveCurrentRefs(context, rawRefs)
    const bindings = sortedUnique(resolved.bindings.map(bindingKeyOf))
    let finalClass = classification
    let detail = textOf(raw.detail) || defaultFactDetailOf(classification)
    if (rawRefs.length > 0 && (resolved.invalid.length > 0 || bindings.length === 0)) {
      finalClass = 'missing'
      detail = `${detail}；引用的原件不当前或不可核`
    }
    const rawId = textOf(raw.id)
    const id = rawId !== '' ? rawId : `fact:${digestOf([classification, detail, rawRefs.map(textOf)]).slice(0, 12)}`
    facts.push({
      id,
      rootId: textOf(raw.rootId) || `fact:${id}`,
      source: 'server',
      classification: finalClass,
      detail,
      evidenceRefs: bindings
    })
  }
  return facts
}

/**
 * Group the round's findings and server facts by root, keeping the highest proven risk.
 *
 * Every finding is classified first. Same-root grouping only follows a finding's explicit `continues`
 * link through a complete chain of trusted prior records with the same part and generation and
 * strictly descending rounds; no wording, file or cause inference joins two records. Server facts
 * (failed checks, rules, missing evidence/commands,
 * current-original conflicts, explicit facts) always appear as groups, even when `findings` is empty, so
 * a hard machine failure needs no Reviewer finding to be expressed and can never be painted onto an
 * unrelated ordinary group. A group is `selectable` only when its highest proven class is `ordinary`
 * and the server allows at least one outcome; hard/missing/dispute/lead groups never enter a choices
 * batch. Prior records are preserved as copied history and are never rewritten.
 * @param findings - the Reviewer's findings array (may be empty)
 * @param context - server-verified round facts; per-finding links are under `linksByFinding` (array
 *   aligned with `findings`, or an object keyed by index / `f<n>`) or `links` for a single finding
 * @returns `{ groups }` with stable `groupId`, class, selectable flag, allowed outcomes, members,
 *   evidence bindings, copied prior history and a short Chinese reason
 */
export function groupFindings(findings = [], context = {}) {
  const round = isPlainObject(context) ? context : {}
  const rawFindings = Array.isArray(findings) ? findings : []
  const groupsById = new Map()
  const ensureGroup = (rootId, source) => {
    let group = groupsById.get(rootId)
    if (group === undefined) {
      group = { groupId: rootId, rootId, source, members: [], history: [], evidenceRefs: [] }
      groupsById.set(rootId, group)
    }
    return group
  }
  const rootIdByIndex = new Map()
  // A fresh root id is generated for a finding that continues nothing. It must never collide with a
  // trusted root of this round (a `continues` chain or a prior record) or with another fresh id: a
  // collision would silently merge an unrelated finding into that root's group and hand an open old
  // issue a second executable item just because of the finding's array position.
  const findingRoots = rawFindings.map((finding) => (isPlainObject(finding) ? trustedRootOf(finding, round) : null))
  const reservedRootIds = new Set(findingRoots
    .filter((root) => root !== null)
    .map((root) => textOf(root.rootId))
    .filter((id) => id !== ''))
  for (const prior of Array.isArray(round.prior) ? round.prior : []) {
    if (!isPlainObject(prior)) continue
    for (const key of ['rootId', 'id']) {
      const value = textOf(prior[key])
      if (value !== '') reservedRootIds.add(value)
    }
  }
  const nextFreshRootId = (index) => {
    let n = index + 1
    while (reservedRootIds.has(`finding:f${n}`)) n += 1
    const rootId = `finding:f${n}`
    reservedRootIds.add(rootId)
    return rootId
  }
  rawFindings.forEach((finding, index) => {
    if (!isPlainObject(finding)) return
    const links = linksForFindingOf(round, rawFindings, index)
    const detail = detailOfFinding(finding, { ...round, links })
    const root = findingRoots[index]
    const rootId = root === null ? nextFreshRootId(index) : root.rootId
    rootIdByIndex.set(index, rootId)
    const group = ensureGroup(rootId, 'finding')
    if (root !== null) group.history = mergeHistoryOf(group.history, root.history)
    const continues = textOf(finding.continues)
    group.members.push({
      findingId: `f${index + 1}`,
      index,
      classification: detail.classification,
      detail: detail.detail,
      evidenceRefs: detail.evidenceRefs,
      ...(textOf(detail.basis) === '' ? {} : { basis: textOf(detail.basis) }),
      ...(continues === '' ? {} : { continues, continuationTrusted: root !== null })
    })
    group.evidenceRefs = sortedUnique([...group.evidenceRefs, ...detail.evidenceRefs])
  })
  const facts = [
    ...checkFactsOf(round),
    ...ruleFactsOf(round),
    ...evidenceFactsOf(round),
    ...conflictFactsOf(round, (index) => rootIdByIndex.get(index) ?? ''),
    ...explicitFactsOf(round)
  ]
  for (const fact of facts) {
    const rootId = textOf(fact.rootId) || `fact:${fact.id}`
    const group = ensureGroup(rootId, fact.source)
    group.members.push({
      findingId: `fact:${fact.id}`,
      index: null,
      classification: fact.classification,
      detail: fact.detail,
      evidenceRefs: fact.evidenceRefs,
      ...(textOf(fact.ruleId) === '' ? {} : { ruleId: textOf(fact.ruleId) }),
      ...(textOf(fact.ruleVersion) === '' ? {} : { ruleVersion: textOf(fact.ruleVersion) }),
      ...(Array.isArray(fact.files) ? { files: sortedUnique(fact.files.map(textOf).filter((item) => item !== '')) } : {}),
      ...(Array.isArray(fact.applicableFiles)
        ? { applicableFiles: sortedUnique(fact.applicableFiles.map(textOf).filter((item) => item !== '')) }
        : {})
    })
    group.evidenceRefs = sortedUnique([...group.evidenceRefs, ...fact.evidenceRefs])
    if (Array.isArray(fact.conflictBasis) && fact.conflictBasis.length > 0) {
      group.conflictBasis = [...(Array.isArray(group.conflictBasis) ? group.conflictBasis : []), ...fact.conflictBasis]
    }
  }
  const baseAllowed = baseAllowedOutcomesOf(round)
  const groups = [...groupsById.values()].map((group) => {
    let classification = null
    let reason = ''
    for (const member of group.members) {
      if (classification === null || CLASS_RISK[member.classification] > CLASS_RISK[classification]) {
        classification = member.classification
        reason = member.detail
      }
    }
    const historyRisk = priorRiskOf(group.history)
    if (historyRisk !== null && (classification === null || CLASS_RISK[historyRisk] > CLASS_RISK[classification])) {
      classification = historyRisk
      reason = `同根历史仍有未决的 ${historyRisk} 项`
    }
    const finalClass = classification ?? 'lead'
    // A contract-category finding never enters ordinary-group choice: it belongs to the user's contract
    // decision, so the issued group carries no selectable outcome from the start.
    const contractGroup = group.members.some((member) => Number.isInteger(member.index)
      && textOf(rawFindings[member.index]?.category) === 'contract')
    const allowedOutcomes = finalClass === 'ordinary' && !contractGroup ? [...baseAllowed] : []
    return {
      groupId: group.groupId,
      rootId: group.rootId,
      classification: finalClass,
      selectable: finalClass === 'ordinary' && !contractGroup && allowedOutcomes.length > 0,
      allowedOutcomes,
      source: group.source,
      memberIds: group.members.map((member) => member.findingId),
      members: group.members,
      evidenceRefs: sortedUnique(group.evidenceRefs),
      history: group.history,
      reason,
      ...(Array.isArray(group.conflictBasis) && group.conflictBasis.length > 0
        ? { conflictBasis: group.conflictBasis }
        : {})
    }
  })
  return { groups }
}

// ---------------------------------------------------------------------------
// Evidence version
// ---------------------------------------------------------------------------

function currentCheckOf(slice) {
  const checks = Array.isArray(slice?.checks) ? slice.checks.filter(isPlainObject) : []
  const check = checks.length > 0 ? checks[checks.length - 1] : null
  return check !== null && Number.isInteger(check.n) ? check : null
}

/** The part the Slice is working on now, matching `usageKey`: `parts[currentPart].id`, else `slice.id`. */
function activePartOf(slice) {
  const parts = Array.isArray(slice?.parts) ? slice.parts : []
  const current = slice?.currentPart
  if (parts.length > 0 && Number.isInteger(current) && current >= 0 && current < parts.length) {
    const part = parts[current]
    const id = typeof part === 'string' ? textOf(part) : textOf(part?.id)
    if (id !== '') return id
  }
  return textOf(slice?.id)
}

function latestLiveReviewRoundOf(slice, part) {
  let best = null
  let record = null
  for (const review of Array.isArray(slice?.reviews) ? slice.reviews : []) {
    if (!isPlainObject(review)) continue
    if (textOf(review.part) !== part) continue
    if (review.invalidated === true || review.skipped === true) continue
    if (review.ingestedAt === null || review.ingestedAt === undefined) continue
    if (!Number.isInteger(review.round)) continue
    if (best === null || review.round > best) {
      best = review.round
      record = review
    }
  }
  return record === null ? null : { round: best, review: record }
}

function currentReviewForVersion(slice, { part, round, check }) {
  const matches = (Array.isArray(slice?.reviews) ? slice.reviews : []).filter((review) => (
    isPlainObject(review)
    && textOf(review.part) === part
    && Number.isInteger(review.round) && review.round === round
    && review.invalidated !== true
    && review.skipped !== true
    && review.ingestedAt !== null && review.ingestedAt !== undefined
  ))
  const review = matches.length > 0 ? matches[matches.length - 1] : null
  if (review === null) return null
  if (!Number.isInteger(review.check) || review.check !== check.n) return null
  if (textOf(review.commit) === '' || textOf(review.commit) !== textOf(check.commit)) return null
  const resultSha12 = textOf(review.resultSha12)
  if (resultSha12 === '') return null
  const rawSubmission = isPlainObject(review.submittedBy) ? review.submittedBy : null
  const submission = rawSubmission !== null && rawSubmission.verified === true
    ? { verified: true, reviewer: textOf(rawSubmission.reviewer), sha12: textOf(rawSubmission.sha12) }
    : { verified: false }
  return {
    part,
    round,
    check: review.check,
    commit: textOf(review.commit),
    mode: textOf(review.mode),
    resultSha12,
    submission
  }
}

function normalizedVerificationsOf(slice, checkN) {
  const normalized = []
  for (const entry of Array.isArray(slice?.verifications) ? slice.verifications : []) {
    if (!isPlainObject(entry) || entry.stale === true) continue
    if (!Number.isInteger(checkN) || !Number.isInteger(entry.check) || entry.check !== checkN) continue
    normalized.push({
      kind: textOf(entry.kind),
      name: textOf(entry.name),
      by: textOf(entry.by),
      check: Number.isInteger(entry.check) ? entry.check : null,
      passed: entry.passed === true ? true : (entry.passed === false ? false : null),
      exitCode: Number.isInteger(entry.exitCode) ? entry.exitCode : null,
      timedOut: entry.timedOut === true,
      cancelled: entry.cancelled === true,
      skipped: entry.skipped === true,
      skipSource: textOf(entry.skipSource),
      snapshot: textOf(entry.snapshot),
      patchSha256: textOf(entry.patchSha256)
    })
  }
  return normalized.sort((left, right) => compareText(stableTextOf(left), stableTextOf(right)))
}

function normalizedEvidenceEntriesOf(slice, candidateId) {
  const normalized = []
  for (const entry of Array.isArray(slice?.deliveryV2?.evidence) ? slice.deliveryV2.evidence : []) {
    if (!isPlainObject(entry) || textOf(entry.candidateId) !== candidateId) continue
    const requirement = textOf(entry.requirement)
    normalized.push({
      kind: textOf(entry.kind),
      candidateId: textOf(entry.candidateId),
      snapshotId: textOf(entry.snapshotId),
      check: Number.isInteger(entry.check) ? entry.check : null,
      commit: textOf(entry.commit),
      part: textOf(entry.part),
      round: Number.isInteger(entry.round) ? entry.round : null,
      reviewer: textOf(entry.reviewer),
      identitySource: textOf(entry.identitySource),
      reviewSha12: textOf(entry.reviewSha12),
      submissionSha12: textOf(entry.submissionSha12),
      passed: entry.passed === true ? true : (entry.passed === false ? false : null),
      // Only an entry that really names a requirement carries the field: every record written before it
      // existed keeps exactly the digest it had.
      ...(requirement === '' ? {} : { requirement })
    })
  }
  return normalized.sort((left, right) => compareText(stableTextOf(left), stableTextOf(right)))
}

function normalizedGroupsForVersion(groups) {
  if (!Array.isArray(groups)) fail('本轮分组记录不是列表，不能计算证据版')
  const seen = new Set()
  const normalized = []
  for (const group of groups) {
    if (!isPlainObject(group)) fail('本轮分组记录里有不是对象的条目，不能计算证据版')
    const groupId = textOf(group.groupId)
    if (groupId === '') fail('本轮分组记录缺少 groupId，不能计算证据版')
    if (seen.has(groupId)) fail(`本轮分组记录里 groupId 重复：${groupId}`)
    seen.add(groupId)
    const classification = textOf(group.classification)
    if (!FINDING_CLASSES.includes(classification)) {
      fail(`分组 ${groupId} 的分类无效：${classification || '空'}`)
    }
    if (typeof group.selectable !== 'boolean') fail(`分组 ${groupId} 缺少 selectable 标记`)
    const allowedSet = new Set()
    for (const outcome of Array.isArray(group.allowedOutcomes) ? group.allowedOutcomes : []) {
      const text = textOf(outcome)
      if (!CHOICE_OUTCOMES.includes(text)) fail(`分组 ${groupId} 的允许处置无效：${String(outcome)}`)
      allowedSet.add(text)
    }
    const allowedOutcomes = CHOICE_OUTCOMES.filter((outcome) => allowedSet.has(outcome))
    const memberIds = sortedUnique(
      (Array.isArray(group.memberIds) ? group.memberIds : []).map(textOf).filter((id) => id !== '')
    )
    const evidenceRefs = sortedUnique(
      (Array.isArray(group.evidenceRefs) ? group.evidenceRefs : []).map(textOf).filter((ref) => ref !== '')
    )
    const history = (Array.isArray(group.history) ? group.history : [])
      .filter(isPlainObject)
      .map((record) => ({
        id: textOf(record.id),
        rootId: textOf(record.rootId),
        part: textOf(record.part),
        round: Number.isInteger(record.round) ? record.round : null,
        generation: Number.isInteger(record.generation) ? record.generation : null,
        classification: textOf(record.classification),
        status: textOf(record.status),
        outcome: textOf(record.outcome),
        decisionId: textOf(record.decisionId)
      }))
      .sort((left, right) => compareText(stableTextOf(left), stableTextOf(right)))
    const versioned = {
      groupId,
      rootId: textOf(group.rootId) || groupId,
      classification,
      selectable: group.selectable,
      allowedOutcomes,
      memberIds,
      evidenceRefs,
      history
    }
    // New conflict groups bind full two-original evidence (paths, full fingerprints, conclusions and
    // evidence text) into the version. Old groups never carried it and keep the exact old digest.
    if (Array.isArray(group.conflictBasis) && group.conflictBasis.length > 0) {
      versioned.conflictBasis = digestOf(group.conflictBasis)
    }
    normalized.push(versioned)
  }
  return normalized.sort((left, right) => compareText(left.groupId, right.groupId))
}

/**
 * The published paired-measurement verdict as the evidence version sees it, or null when this Slice has
 * none.
 *
 * The clock fields are left out: a re-evaluation that changed no fact must not move the evidence version,
 * while a verdict that appears, changes status or loses its binding does. A Slice that never froze a
 * measurement contributes nothing, so its version stays exactly the one it was.
 * @param slice - one Slice record
 * @returns the verdict without `at` and without `lastEvaluation`, or null
 */
function versionedMeasurementOf(slice) {
  const record = isPlainObject(slice?.deliveryV2) ? slice.deliveryV2.measurement : null
  if (!isPlainObject(record)) return null
  const copy = { ...record }
  delete copy.at
  delete copy.lastEvaluation
  return copy
}

/**
 * Stable identifier of the evidence a choice batch is made on.
 *
 * The digest covers exactly the server-verified current references (generation, candidate, policy and
 * requirements, check anchors and command results, current review original and host submission
 * fingerprint, current evidence entries), the round's groups (identity, class, members, evidence
 * bindings, history summary) and the server-allowed outcomes of each group. It deliberately ignores
 * the module revision, clocks, status text, tasks/attempts/decisions and the machine issue mapping on
 * groups, so a replay and a decisions write do not move it while any real fact or allowed choice does.
 * @param slice - one Slice record with its current deliveryV2, checks, verifications, reviews and
 *   verify record; `options` may supply `generation` (module.planGeneration), `part`, `round`, `groups`
 * @param options - `{ generation, part, round, groups }`; generation has no default and must be supplied
 *   or already recorded; only the current active part and current-check verification records count
 * @returns lowercase hex SHA-256 digest
 */
export function evidenceVersionOf(slice, options = {}) {
  const opts = isPlainObject(options) ? options : {}
  if (!isPlainObject(slice) || !Object.hasOwn(slice, 'deliveryV2')) {
    fail('这一片没有交付协议记录（deliveryV2），不能计算证据版；旧协议继续走原有动作')
  }
  const problem = deliveryRecordProblemOf(slice)
  if (problem !== null) fail(problem)
  const candidate = candidateOf(slice)
  if (candidate === null) fail('这一片还没有冻结候选，不能确定这一轮的证据版')
  const policy = policyOf(slice)
  if (policy === null) fail('这一片的交付政策读不出来，不能确定证据版')
  if (textOf(candidate.policyId) !== textOf(policy.policyId)) {
    fail('当前候选不是按现在政策冻结的：先重新核对政策或重新 check 生成这一版政策的候选')
  }
  const check = currentCheckOf(slice)
  if (check === null) fail('还没有可用的检查记录，不能确定这一轮的证据版')
  if (textOf(check.commit) === '' || textOf(candidate.snapshotId) !== textOf(check.commit)) {
    fail('当前候选不是最后一次检查冻结的那一份：检查之后现场或候选又变了，先重新核对')
  }
  const verify = isPlainObject(slice.verify) ? slice.verify : null
  const generation = Number.isInteger(opts.generation)
    ? opts.generation
    : (Number.isInteger(verify?.generation)
      ? verify.generation
      : (Number.isInteger(slice.generation) ? slice.generation : null))
  if (!Number.isInteger(generation) || generation < 1) {
    fail('缺少计划代次（module.planGeneration），不能计算证据版')
  }
  const part = textOf(opts.part) || textOf(verify?.part)
  const round = Number.isInteger(opts.round)
    ? opts.round
    : (Number.isInteger(verify?.round) ? verify.round : null)
  if (part === '' || !Number.isInteger(round)) fail('缺少当前审查的段或轮次，不能确定证据版')
  if (part !== activePartOf(slice)) {
    fail(`当前活动段是 ${activePartOf(slice) || '空'}，不能按旧段 ${part} 计算证据版`)
  }
  const review = currentReviewForVersion(slice, { part, round, check })
  if (review === null) {
    fail('找不到这一轮与当前候选和检查对得上的已收件审查原件（或收件指纹缺失），不能确定证据版')
  }
  const groupsRaw = opts.groups !== undefined && opts.groups !== null
    ? opts.groups
    : (Array.isArray(verify?.groups) ? verify.groups : [])
  const measurement = versionedMeasurementOf(slice)
  const payload = {
    generation,
    candidate: {
      candidateId: textOf(candidate.candidateId),
      snapshotId: textOf(candidate.snapshotId),
      policyId: textOf(candidate.policyId)
    },
    policy: {
      policyId: textOf(policy.policyId),
      risk: textOf(policy.risk),
      requirements: normalizeRequirements(policy.requirements),
      budget: isPlainObject(policy.budget) ? policy.budget : {}
    },
    check: {
      n: check.n,
      runId: textOf(check.runId),
      commit: textOf(check.commit),
      patchSha256: textOf(check.patchSha256),
      passed: check.passed === true ? true : (check.passed === false ? false : null),
      stopped: check.stopped === true,
      skipped: check.skipped === true,
      failures: Array.isArray(check.failures) ? check.failures.map(textOf).filter((line) => line !== '') : [],
      verifications: normalizedVerificationsOf(slice, check.n)
    },
    review,
    evidence: normalizedEvidenceEntriesOf(slice, textOf(candidate.candidateId)),
    // The published paired-measurement verdict is a server fact of this round: a verdict that appears,
    // changes status or loses its binding moves the evidence version, while its clock fields do not.
    ...(measurement === null ? {} : { measurement }),
    groups: normalizedGroupsForVersion(groupsRaw)
  }
  return digestOf(payload)
}

// ---------------------------------------------------------------------------
// Ordinary-group choices
// ---------------------------------------------------------------------------

function normalizeBatchOf(batch) {
  if (!isPlainObject(batch)) fail('普通组取舍批次必须是一个对象')
  const extraBatch = Object.keys(batch).filter((key) => !BATCH_FIELDS.includes(key))
  if (extraBatch.length > 0) {
    fail(`普通组取舍批次只能包含 generation、candidateId、part、round、evidenceVersion、items 这六个字段，多出：${extraBatch.join('、')}`)
  }
  const missingBatch = BATCH_FIELDS.filter((key) => !Object.prototype.hasOwnProperty.call(batch, key))
  if (missingBatch.length > 0) fail(`普通组取舍批次缺少字段：${missingBatch.join('、')}`)
  if (!Number.isInteger(batch.generation)) fail('批次的 generation 必须是整数计划代次')
  if (textOf(batch.candidateId) === '') fail('批次的 candidateId 不能为空')
  if (textOf(batch.part) === '') fail('批次的 part 不能为空')
  if (!Number.isInteger(batch.round)) fail('批次的 round 必须是整数轮次')
  if (textOf(batch.evidenceVersion) === '') fail('批次的 evidenceVersion 不能为空')
  if (!Array.isArray(batch.items)) fail('批次的 items 必须是数组')
  const seen = new Set()
  const items = []
  batch.items.forEach((raw, index) => {
    const where = `批次第 ${index + 1} 项`
    if (!isPlainObject(raw)) fail(`${where}必须是对象`)
    const extraItem = Object.keys(raw).filter((key) => !ITEM_FIELDS.includes(key))
    if (extraItem.length > 0) {
      fail(`${where}只能包含 groupId、outcome、reason 三个字段，多出：${extraItem.join('、')}`)
    }
    const missingItem = ITEM_FIELDS.filter((key) => !Object.prototype.hasOwnProperty.call(raw, key))
    if (missingItem.length > 0) fail(`${where}缺少字段：${missingItem.join('、')}`)
    const groupId = textOf(raw.groupId)
    if (groupId === '') fail(`${where}的 groupId 不能为空`)
    if (seen.has(groupId)) fail(`批次里的 groupId 重复：${groupId}`)
    seen.add(groupId)
    const outcome = textOf(raw.outcome)
    if (!CHOICE_OUTCOMES.includes(outcome)) fail(`${where}的 outcome 只能是 fix、accept 或 backlog`)
    const reason = textOf(raw.reason)
    if (reason === '') fail(`${where}的 reason 不能为空`)
    items.push({ groupId, outcome, reason })
  })
  items.sort((left, right) => compareText(left.groupId, right.groupId))
  return {
    generation: batch.generation,
    candidateId: textOf(batch.candidateId),
    part: textOf(batch.part),
    round: batch.round,
    evidenceVersion: textOf(batch.evidenceVersion),
    items
  }
}

function isChoiceDecision(decision) {
  return isPlainObject(decision) && textOf(decision.kind) === DECISION_KIND
}

function decisionMatchesIdentity(decision, batch) {
  return Number.isInteger(decision.generation) && decision.generation === batch.generation
    && textOf(decision.candidateId) === batch.candidateId
    && textOf(decision.part) === batch.part
    && Number.isInteger(decision.round) && decision.round === batch.round
    && textOf(decision.evidenceVersion) === batch.evidenceVersion
}

function canonicalItemsOfDecisionRecords(records) {
  const byGroup = new Map()
  for (const record of records) {
    if (!isPlainObject(record)) return null
    const groupId = textOf(record.groupId)
    const outcome = textOf(record.outcome)
    const reason = textOf(record.reason)
    if (groupId === '' || !CHOICE_OUTCOMES.includes(outcome) || reason === '') return null
    if (byGroup.has(groupId)) return null
    byGroup.set(groupId, { groupId, outcome, reason })
  }
  return [...byGroup.values()].sort((left, right) => compareText(left.groupId, right.groupId))
}

function sameItemSet(left, right) {
  if (!Array.isArray(left) || !Array.isArray(right) || left.length !== right.length) return false
  return left.every((item, index) => (
    item.groupId === right[index].groupId
    && item.outcome === right[index].outcome
    && item.reason === right[index].reason
  ))
}

function latestChoiceVersionOf(slice, batch) {
  let latest = ''
  for (const decision of Array.isArray(slice?.deliveryV2?.decisions) ? slice.deliveryV2.decisions : []) {
    if (!isChoiceDecision(decision)) continue
    if (!Number.isInteger(decision.generation) || decision.generation !== batch.generation) continue
    if (textOf(decision.candidateId) !== batch.candidateId) continue
    if (textOf(decision.part) !== batch.part) continue
    if (!Number.isInteger(decision.round) || decision.round !== batch.round) continue
    latest = textOf(decision.evidenceVersion)
  }
  return latest
}

function reviewMatchesCurrentCheckOf(slice, review) {
  const check = currentCheckOf(slice)
  if (check === null || !isPlainObject(review)) return false
  if (!Number.isInteger(review.check) || review.check !== check.n) return false
  if (textOf(check.commit) === '' || textOf(review.commit) !== textOf(check.commit)) return false
  return true
}

function validateGroupsForChoices(groups) {
  if (!Array.isArray(groups)) fail('当前轮没有保存可取舍的普通组记录（verify.groups）；先核对收件记录')
  const byId = new Map()
  for (const group of groups) {
    if (!isPlainObject(group)) fail('当前轮的分组记录损坏：有一条不是对象')
    const groupId = textOf(group.groupId)
    if (groupId === '') fail('当前轮的分组记录损坏：缺少 groupId')
    if (byId.has(groupId)) fail(`当前轮的分组记录损坏：groupId 重复 ${groupId}`)
    const classification = textOf(group.classification)
    if (!FINDING_CLASSES.includes(classification)) {
      fail(`当前轮的分组记录损坏：分组 ${groupId} 的分类无效`)
    }
    if (typeof group.selectable !== 'boolean') {
      fail(`当前轮的分组记录损坏：分组 ${groupId} 缺少 selectable`)
    }
    if (!Array.isArray(group.allowedOutcomes)) {
      fail(`当前轮的分组记录损坏：分组 ${groupId} 缺少 allowedOutcomes`)
    }
    const allowedSet = new Set()
    for (const outcome of group.allowedOutcomes) {
      const text = textOf(outcome)
      if (!CHOICE_OUTCOMES.includes(text)) {
        fail(`当前轮的分组记录损坏：分组 ${groupId} 的 allowedOutcomes 含无效值`)
      }
      allowedSet.add(text)
    }
    const allowedOutcomes = CHOICE_OUTCOMES.filter((outcome) => allowedSet.has(outcome))
    if (group.selectable === true && (classification !== 'ordinary' || allowedOutcomes.length === 0)) {
      fail(`当前轮的分组记录损坏：分组 ${groupId} 标成待选，但分类或可选处置不允许`)
    }
    let decided = false
    if (group.decision !== undefined && group.decision !== null) {
      if (!isPlainObject(group.decision)) {
        fail(`当前轮的分组记录损坏：分组 ${groupId} 的 decision 不是对象`)
      }
      const outcome = textOf(group.decision.outcome)
      if (!CHOICE_OUTCOMES.includes(outcome)) {
        fail(`当前轮的分组记录损坏：分组 ${groupId} 的 decision 处置无效`)
      }
      decided = true
    }
    byId.set(groupId, { group, allowedOutcomes, decided })
  }
  return byId
}

function issueIdsForGroupOf(group) {
  const ids = []
  const add = (raw) => {
    const id = textOf(raw)
    if (id !== '' && !ids.includes(id)) ids.push(id)
  }
  for (const raw of Array.isArray(group?.issueIds) ? group.issueIds : []) add(raw)
  for (const member of Array.isArray(group?.members) ? group.members : []) {
    if (!isPlainObject(member)) continue
    if (Array.isArray(member.issueIds)) for (const raw of member.issueIds) add(raw)
    if (textOf(member.issueId) !== '') add(member.issueId)
  }
  return ids
}

/**
 * Apply one complete ordinary-group choice batch atomically to a Slice record.
 *
 * `batch` must contain exactly the six fields from the design (`generation`, `candidateId`, `part`,
 * `round`, `evidenceVersion`, `items`), and every item exactly `{ groupId, outcome, reason }`. The
 * current round is read from `slice.verify` (`part`, `round`, `generation`, `evidenceVersion`,
 * `groups`); the evidence version is recomputed with `evidenceVersionOf` from the live records and
 * must match both the batch and the saved version. Every selectable ordinary group of the current
 * round must be covered exactly once; missing, duplicate, unknown, already-decided, hard/missing/
 * dispute/lead groups, outcomes not currently allowed and blank reasons reject the whole batch with
 * no write. A stored batch for the same round/evidenceVersion is a pure replay (`changed: false`),
 * only while the batch belongs to the active part, the current candidate/check/review bindings still
 * match and (with `verify` present) the live evidence version still matches; a cleared verify keeps
 * the same-part replay through the active part and current check/review binding, while changed items,
 * an old round/version, a switched part or drifted live facts are refused. Identity, authorization,
 * persistence, todos and conflict re-read stay with the caller:
 * the batch cannot carry a decider, time, source, `verdicts` or any other field, and no `decidedBy`/
 * `at` is invented here.
 * @param slice - the current Slice record (never mutated)
 * @param batch - the strict six-field choices batch
 * @returns `{ nextSlice, changed }`; `changed: false` means the caller must not write the module
 */
export function applyChoices(slice, batch) {
  if (!isPlainObject(slice)) fail('这一片没有可读的交付记录，不能接收普通组取舍')
  if (!Object.hasOwn(slice, 'deliveryV2')) {
    fail('这一片没有交付协议记录（deliveryV2）：普通组取舍只用于走团队交付协议的片，旧协议继续走原有动作，choices 不接受旧片')
  }
  const recordProblem = deliveryRecordProblemOf(slice)
  if (recordProblem !== null) fail(recordProblem)
  const candidate = candidateOf(slice)
  if (candidate === null) fail('这一片还没有冻结候选，不能接收普通组取舍')
  const policy = policyOf(slice)
  if (policy === null || textOf(candidate.policyId) !== textOf(policy.policyId)) {
    fail('当前候选不是按现在政策冻结的：先重新核对政策或重新 check 生成这一版政策的候选')
  }
  if (!Array.isArray(slice.deliveryV2.decisions)) fail('交付记录里的 decisions 不是列表，记录已经损坏')
  if (slice.issues !== undefined && !Array.isArray(slice.issues)) {
    fail('这一片的 issues 不是列表，不能安全写回处置结果')
  }
  const currentCheck = currentCheckOf(slice)
  if (currentCheck === null) fail('当前没有可用的检查记录，不能确认取舍批次')
  if (textOf(currentCheck.commit) === '' || textOf(candidate.snapshotId) !== textOf(currentCheck.commit)) {
    fail('当前候选不是最后一次检查冻结的那一份：检查之后现场或候选又变了，先重新核对')
  }
  const normalized = normalizeBatchOf(batch)
  if (Number.isInteger(slice.generation) && slice.generation !== normalized.generation) {
    fail(`这一片的计划代次对不上：当前片是第 ${slice.generation} 代，批次写的是第 ${normalized.generation} 代`)
  }
  if (normalized.candidateId !== textOf(candidate.candidateId)) {
    fail(`候选对不上：当前冻结候选是 ${textOf(candidate.candidateId)}，批次写的是 ${normalized.candidateId}`)
  }
  const activePart = activePartOf(slice)
  if (activePart !== normalized.part) {
    fail(`这批取舍不属于当前活动段（当前段 ${activePart || '空'}，批次 ${normalized.part}）；切段后的旧批不接受`)
  }
  const decisions = slice.deliveryV2.decisions
  const identityMatches = decisions.filter((decision) => (
    isChoiceDecision(decision) && decisionMatchesIdentity(decision, normalized)
  ))
  const latestReview = latestLiveReviewRoundOf(slice, normalized.part)
  if (latestReview !== null && latestReview.round > normalized.round) {
    fail(`这批取舍属于旧轮（当前第 ${latestReview.round} 轮，批次第 ${normalized.round} 轮）`)
  }
  const verify = isPlainObject(slice.verify) ? slice.verify : null
  // A contract-category group is never an ordinary choice: reject the whole batch whenever an item
  // names one, before any replay or write. This also refuses a stored batch from an older release that
  // wrongly swallowed a contract item.
  const issueCategoryById = new Map((Array.isArray(slice.issues) ? slice.issues : [])
    .filter(isPlainObject).map((issue) => [textOf(issue.id), textOf(issue.category)]))
  const groupHasContractIssueOf = (group) => issueIdsForGroupOf(group)
    .some((id) => issueCategoryById.get(textOf(id)) === 'contract')
  const knownGroups = Array.isArray(verify?.groups)
    ? verify.groups
    : (Array.isArray(latestReview?.review?.grading?.groups) ? latestReview.review.grading.groups : [])
  const contractGroupIds = new Set(knownGroups
    .filter((group) => isPlainObject(group) && groupHasContractIssueOf(group))
    .map((group) => textOf(group.groupId)).filter((id) => id !== ''))
  const contractItems = normalized.items.filter((item) => contractGroupIds.has(item.groupId))
  if (contractItems.length > 0) {
    fail(`批次里的问题组含契约项（${contractItems.map((item) => item.groupId).join('、')}）：`
      + '契约变化交用户决定，不能进入普通取舍批次；整批拒绝，没有写任何状态')
  }

  // A stored batch for this exact identity is a replay; changed content or an old round/version is not.
  if (identityMatches.length > 0) {
    if (verify !== null) {
      if (textOf(verify.part) !== normalized.part || !Number.isInteger(verify.round)
        || verify.round !== normalized.round) {
        fail(`这批取舍不属于当前待取舍的轮次（批次 ${normalized.part} R${normalized.round}，当前 ${textOf(verify.part)} R${String(verify.round)}）`)
      }
      const replayGeneration = Number.isInteger(verify.generation)
        ? verify.generation
        : (Number.isInteger(slice.generation) ? slice.generation : null)
      if (replayGeneration === null) fail('当前轮没有记录计划代次，不能核对重放的批次')
      if (replayGeneration !== normalized.generation) {
        fail(`计划代次对不上：当前轮是第 ${replayGeneration} 代，批次写的是第 ${normalized.generation} 代`)
      }
      const storedVersion = textOf(verify.evidenceVersion)
      if (storedVersion === '') fail('当前轮没有保存证据版，不能核对重放的批次')
      if (storedVersion !== normalized.evidenceVersion) {
        fail(`这批取舍的证据版已经过期（当前 ${storedVersion.slice(0, 12)}，批次 ${normalized.evidenceVersion.slice(0, 12)}）；旧版不接受`)
      }
      if (latestReview === null || latestReview.round !== normalized.round) {
        fail(`找不到这批取舍对应的当前审查轮（批次第 ${normalized.round} 轮）；旧轮或未收件的批次不接受`)
      }
      if (!reviewMatchesCurrentCheckOf(slice, latestReview.review)) {
        fail('这批取舍对应的检查或候选已经变了，旧批不接受')
      }
      if (!Array.isArray(verify.groups)) {
        fail('重放时当前轮没有保存本轮分组（verify.groups），不能确认实时证据版')
      }
      const liveVersion = evidenceVersionOf(slice, {
        generation: replayGeneration, part: normalized.part, round: normalized.round, groups: verify.groups
      })
      if (liveVersion !== normalized.evidenceVersion) {
        fail(`实时证据版与这批取舍对不上（当前 ${liveVersion.slice(0, 12)}，批次 ${normalized.evidenceVersion.slice(0, 12)}）；检查、候选或原件已经变了，旧批不接受`)
      }
    } else {
      if (latestReview === null) {
        fail('找不到这批取舍对应的当前审查记录，不能确认重放的是当前轮；旧轮或未收件的批次不接受')
      }
      if (latestReview.round !== normalized.round) {
        fail(`这批取舍不属于当前审查轮（当前第 ${latestReview.round} 轮，批次第 ${normalized.round} 轮）`)
      }
      if (!reviewMatchesCurrentCheckOf(slice, latestReview.review)) {
        fail('这批取舍对应的检查或候选已经变了，旧批不接受')
      }
      const latestVersion = latestChoiceVersionOf(slice, normalized)
      if (latestVersion === '') fail('找不到这批取舍已保存的证据版，不能确认重放')
      if (latestVersion !== normalized.evidenceVersion) {
        fail(`这批取舍的证据版已经过期（当前 ${latestVersion.slice(0, 12)}，批次 ${normalized.evidenceVersion.slice(0, 12)}）；旧版不接受`)
      }
    }
    const storedItems = canonicalItemsOfDecisionRecords(identityMatches)
    if (storedItems === null) fail('交付记录里的普通组取舍记录损坏，不能重放；先核对 module.json')
    if (!sameItemSet(storedItems, normalized.items)) {
      fail('同一轮同一证据版的取舍已经记录过，重送内容不同；不能改值')
    }
    return { nextSlice: cloneOf(slice), changed: false }
  }

  // A first batch needs the current round and its stored grouping/version.
  if (verify === null) {
    fail('现在没有等待普通取舍的当前轮审查（没有 verify 记录）；旧轮、未收件或已推进的批次不接受')
  }
  const verifyGeneration = Number.isInteger(verify.generation)
    ? verify.generation
    : (Number.isInteger(slice.generation) ? slice.generation : null)
  if (verifyGeneration === null) fail('当前轮没有记录计划代次，不能核对取舍批次')
  if (verifyGeneration !== normalized.generation) {
    fail(`计划代次对不上：当前轮是第 ${verifyGeneration} 代，批次写的是第 ${normalized.generation} 代`)
  }
  if (textOf(verify.part) !== normalized.part) {
    fail(`段对不上：当前轮是 ${textOf(verify.part) || '空'}，批次写的是 ${normalized.part}`)
  }
  if (!Number.isInteger(verify.round) || verify.round !== normalized.round) {
    fail(`轮次对不上：当前轮是第 ${String(verify.round)} 轮，批次写的是第 ${normalized.round} 轮`)
  }
  if (latestReview === null || latestReview.round !== normalized.round) {
    fail(`找不到批次对应的当前已收件审查轮（批次第 ${normalized.round} 轮）`)
  }
  if (!Array.isArray(verify.groups)) {
    fail('当前轮没有保存可取舍的普通组记录（verify.groups）；先核对收件记录')
  }
  const groups = verify.groups
  const groupIndex = validateGroupsForChoices(groups)
  const currentVersion = evidenceVersionOf(slice, {
    generation: verifyGeneration, part: normalized.part, round: normalized.round, groups
  })
  if (normalized.evidenceVersion !== currentVersion) {
    fail('证据版对不上当前检查、候选、原件或本轮分组；请重新读取当前状态后再提交')
  }
  const storedVersion = textOf(verify.evidenceVersion)
  if (storedVersion === '') fail('当前轮没有保存证据版，不能核对取舍批次；先核对收件记录')
  if (storedVersion !== currentVersion) {
    fail('当前轮保存的证据版与当前检查、原件或分组不一致；先重新核对这一轮再提交')
  }

  const pendingIds = groups
    .filter((group) => group.selectable === true && !isPlainObject(group.decision)
      && !groupHasContractIssueOf(group))
    .map((group) => textOf(group.groupId))
    .sort()
  const incomingIds = normalized.items.map((item) => item.groupId)
  if (pendingIds.length === 0) {
    if (incomingIds.length === 0) return { nextSlice: cloneOf(slice), changed: false }
    for (const item of normalized.items) {
      const entry = groupIndex.get(item.groupId)
      if (entry === undefined) fail(`批次里的这些问题组不在本轮待取舍清单里：${item.groupId}`)
      if (entry.decided) fail(`问题组 ${item.groupId} 已经取舍过，同一轮不能改值；有实质新证据时重新开一轮`)
      fail(`问题组 ${item.groupId} 现在是 ${textOf(entry.group.classification)}，不能进入普通取舍批次`)
    }
  }
  if (normalized.items.length === 0) {
    fail(`这一轮还有 ${pendingIds.length} 个普通组待取舍，批次的 items 不能为空`)
  }
  const pendingSet = new Set(pendingIds)
  const incomingSet = new Set(incomingIds)
  const missing = pendingIds.filter((id) => !incomingSet.has(id))
  if (missing.length > 0) fail(`批次漏了这些待取舍的普通组：${missing.join('、')}`)
  const extra = incomingIds.filter((id) => !pendingSet.has(id))
  if (extra.length > 0) {
    const detail = extra.map((id) => {
      const entry = groupIndex.get(id)
      if (entry === undefined) return `${id}（不在本轮分组里）`
      if (entry.decided) return `${id}（已经取舍过，不能改值）`
      return `${id}（${textOf(entry.group.classification)}，不能进入普通取舍批次）`
    }).join('、')
    fail(`批次里的这些问题组不在本轮待取舍清单里：${detail}`)
  }
  for (const item of normalized.items) {
    const entry = groupIndex.get(item.groupId)
    if (!entry.allowedOutcomes.includes(item.outcome)) {
      fail(`问题组 ${item.groupId} 当前可选处置是 ${entry.allowedOutcomes.join('、') || '无'}，不能选 ${item.outcome}`)
    }
  }

  const batchId = digestOf({
    generation: normalized.generation,
    candidateId: normalized.candidateId,
    part: normalized.part,
    round: normalized.round,
    evidenceVersion: normalized.evidenceVersion
  })
  const decisionRecords = normalized.items.map((item) => ({
    kind: DECISION_KIND,
    decisionId: `choice:${batchId.slice(0, 12)}:${item.groupId}`,
    batchId,
    generation: normalized.generation,
    candidateId: normalized.candidateId,
    part: normalized.part,
    round: normalized.round,
    evidenceVersion: normalized.evidenceVersion,
    groupId: item.groupId,
    outcome: item.outcome,
    reason: item.reason,
    source: DECISION_SOURCE
  }))
  const decisionByGroup = new Map(decisionRecords.map((record) => [record.groupId, record]))
  const nextSlice = cloneOf(slice)
  nextSlice.deliveryV2.decisions = [
    ...(Array.isArray(nextSlice.deliveryV2.decisions) ? nextSlice.deliveryV2.decisions : []),
    ...decisionRecords
  ]
  const clonedGroups = Array.isArray(nextSlice.verify.groups) ? nextSlice.verify.groups : []
  nextSlice.verify = {
    ...nextSlice.verify,
    groups: clonedGroups.map((group) => {
      const record = decisionByGroup.get(textOf(group.groupId))
      if (record === undefined) return group
      return {
        ...group,
        decision: {
          decisionId: record.decisionId,
          batchId: record.batchId,
          outcome: record.outcome,
          reason: record.reason,
          evidenceVersion: record.evidenceVersion
        }
      }
    })
  }
  const issueUpdates = new Map()
  for (const record of decisionRecords) {
    for (const issueId of issueIdsForGroupOf(groupIndex.get(record.groupId).group)) {
      issueUpdates.set(issueId, record)
    }
  }
  if (issueUpdates.size > 0 && Array.isArray(nextSlice.issues)) {
    nextSlice.issues = nextSlice.issues.map((issue) => {
      if (!isPlainObject(issue)) return issue
      const record = issueUpdates.get(textOf(issue.id))
      if (record === undefined) return issue
      if (record.outcome === 'fix') {
        return {
          ...issue,
          status: 'open',
          outcome: null,
          choiceOutcome: 'fix',
          choiceGroupId: record.groupId,
          choiceReason: record.reason
        }
      }
      return {
        ...issue,
        status: 'closed',
        outcome: record.outcome === 'accept' ? 'accepted' : 'backlog',
        choiceOutcome: record.outcome,
        choiceGroupId: record.groupId,
        choiceReason: record.reason
      }
    })
  }
  return { nextSlice, changed: true }
}
