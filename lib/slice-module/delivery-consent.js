/**
 * Project trial consent of the team delivery protocol: which project a module really belongs to, what
 * the host approval of one enable / disable decision looks like, and which protocol a first real start
 * may install.
 *
 * This file is pure on purpose. It imports nothing from the plugin, so `module-doc.js` (which the
 * store, the layout probe and the delivery contract all reach) can ask it which generation a Slice
 * belongs to without creating an import cycle. Every fact that needs disk, git or the host is handed
 * in by the caller: the caller owns the probes, the question, the answer and the state write.
 *
 * Three separate questions live here:
 *
 * - `sliceProtocolGenerationOf` classifies one stored Slice into `none` (no `deliveryV2` field at
 *   all), `v2` (the supported protocol record) or `broken` (a field this version cannot read). The
 *   rules mirror `deliveryProblemOf` of `delivery-contract.js`; the isolated test cross-checks that
 *   the two never disagree, because a display that calls a damaged record "new protocol" would be a
 *   false statement about a record the flow itself refuses.
 * - the consent ledger: only a decision that carries a complete structured `deliveryConsent` record
 *   written by an approved `decide` counts. An ordinary decision, an ordinary `replaces` and any
 *   natural-language text never change it, so a plain replacement can neither revive a disabled
 *   authorization nor take an enabled one away.
 * - `startSelectionOf` answers what one `slice-start` may do with a stored Slice. An in-flight
 *   protocol is never changed: a Slice that already runs the protocol keeps it, an old Slice that
 *   already started keeps its own protocol, a damaged marker stops the call, and only a Slice that
 *   never really started may install the protocol through an explicit choice.
 */

export const CONSENT_SCHEMA = 1

/** The two modes one consent decision may carry. */
export const CONSENT_MODES = Object.freeze(['team-v2', 'legacy'])

/** The only actions that accept a `deliveryMode` parameter at all. */
export const CONSENT_ACTIONS = Object.freeze(['decide', 'slice-start'])

/** The human operations one host may ask about, beside the project trial consent itself. */
export const LEAD_OPERATIONS = Object.freeze([
  'start-confirmation', 'revoke', 'rollback', 'design-confirmation', 'acceptance'
])

/** The only delivery protocol schema this version understands. */
const DELIVERY_SCHEMA = 1

/** Fields that mark a policy written by this version's resolver, beside the legacy four-field shape. */
const POLICY_PROVENANCE_FIELDS = ['commands', 'sources', 'relaxations', 'writeAreas', 'ruleBasis']

function isPlainObject(value) {
  return value !== null && typeof value === 'object' && !Array.isArray(value)
}

/** The trimmed text of a field, or an empty string when it is not a string. */
function textOf(value) {
  return typeof value === 'string' ? value.trim() : ''
}

/** Whether one candidate record has every field its identity is computed from. */
function candidateShapeValid(candidate) {
  if (!isPlainObject(candidate)) return false
  return textOf(candidate.candidateId) !== ''
    && textOf(candidate.snapshotId) !== ''
    && textOf(candidate.policyId) !== ''
}

/** Whether one stored standard-matching basis has the shape the resolver writes. */
function policyRuleBasisValidOf(basis) {
  if (!isPlainObject(basis) || !isPlainObject(basis.profiles)) return false
  if (!Array.isArray(basis.profiles.path) || !Array.isArray(basis.profiles.ext)
    || !Array.isArray(basis.standards)) return false
  const ruleOk = (rule) => isPlainObject(rule)
    && textOf(rule.glob) !== ''
    && typeof rule.standard === 'string'
    && rule.standard.trim() !== ''
  if (!basis.profiles.path.every(ruleOk) || !basis.profiles.ext.every(ruleOk)) return false
  return basis.standards.every((item) => isPlainObject(item)
    && textOf(item.key) !== ''
    && /^[0-9a-fA-F]{64}$/.test(textOf(item.version)))
}

/** Whether one policy carries a provenance field this version cannot read completely. */
function policyShapeBroken(policy) {
  if (!isPlainObject(policy)) return true
  const hasProvenance = POLICY_PROVENANCE_FIELDS.some((key) => Object.hasOwn(policy, key))
  if (!hasProvenance) return false
  if (!Array.isArray(policy.commands) || !Array.isArray(policy.sources)
    || !Array.isArray(policy.relaxations)
    || !(policy.writeAreas === null || Array.isArray(policy.writeAreas))
    || !policyRuleBasisValidOf(policy.ruleBasis)) return true
  return false
}

/**
 * Which generation one stored Slice belongs to, judged from its own `deliveryV2` field only.
 *
 * `none` means the field is absent, which is what every older Slice looks like; it says nothing about
 * `reviewFlow`, so a convergence Slice that never carried a delivery record stays `none` here and is
 * told apart by the caller. `broken` is every shape this version cannot read, including `null`, an
 * unknown schema and a damaged policy: such a Slice is never shown or treated as an old one.
 * @param slice - one Slice record of the module document
 * @returns `'none'`, `'v2'` or `'broken'`
 */
export function sliceProtocolGenerationOf(slice) {
  if (!isPlainObject(slice) || !Object.hasOwn(slice, 'deliveryV2')) return 'none'
  const record = slice.deliveryV2
  if (!isPlainObject(record)) return 'broken'
  if (record.schema !== DELIVERY_SCHEMA) return 'broken'
  if (!isPlainObject(record.policy) || textOf(record.policy.policyId) === '') return 'broken'
  const requirements = record.policy.requirements
  if (!isPlainObject(requirements) || !Array.isArray(requirements.checks)
    || !Array.isArray(requirements.rules) || !Array.isArray(requirements.evidence)) return 'broken'
  if (!Array.isArray(record.tasks) || !Array.isArray(record.attempts)
    || !Array.isArray(record.evidence) || !Array.isArray(record.decisions)) return 'broken'
  if (policyShapeBroken(record.policy)) return 'broken'
  if (Object.hasOwn(record, 'policyHistory') && !Array.isArray(record.policyHistory)) return 'broken'
  if (Object.hasOwn(record, 'candidateHistory') && !Array.isArray(record.candidateHistory)) return 'broken'
  if (record.candidate !== null && !candidateShapeValid(record.candidate)) return 'broken'
  return 'v2'
}

/**
 * Read the optional `deliveryMode` parameter of one action.
 *
 * The parameter is only meaningful on `decide` (enable or stop the trial) and on `slice-start`
 * (explicitly choose the protocol for a first real start). Any other action carrying it is refused
 * instead of ignoring it, and `slice-start` accepts only the explicit choice: it has no "old"
 * spelling, because leaving the parameter out is how the old path is taken.
 * @param params - the tool parameters
 * @param action - the action this call runs
 * @returns `{ present, mode, problem }`; `problem` is a Chinese sentence or ''
 */
export function deliveryModeParamOf(params, action) {
  const raw = params?.deliveryMode
  if (raw === undefined || raw === null) return { present: false, mode: '', problem: '' }
  if (!CONSENT_ACTIONS.includes(action)) {
    return {
      present: true,
      mode: '',
      problem: `参数 deliveryMode 只用于 decide（启用或停用项目试用）和 slice-start（显式选择新交付协议开工），`
        + `这次动作是 ${String(action)}；没有接受这个参数，也没有改状态`
    }
  }
  if (typeof raw !== 'string' || !CONSENT_MODES.includes(raw)) {
    return {
      present: true,
      mode: '',
      problem: `参数 deliveryMode 只能是 ${CONSENT_MODES.join(' / ')} 之一；不传就不碰项目试用`
    }
  }
  if (action === 'slice-start' && raw !== 'team-v2') {
    return {
      present: true,
      mode: '',
      problem: 'slice-start 的 deliveryMode 只接受 team-v2（显式选择新交付协议开工）；'
        + '要按原协议开工就不要传这个参数，这次没有改状态'
    }
  }
  return { present: true, mode: raw, problem: '' }
}

/**
 * Why one stored consent record cannot be used, or '' when it is complete.
 * @param record - the `deliveryConsent` value of one decision
 * @returns a Chinese sentence, or ''
 */
export function consentRecordProblemOf(record) {
  if (!isPlainObject(record)) return '这条决定带的项目试用授权记录不是对象'
  if (record.schema !== CONSENT_SCHEMA) {
    return `这条决定带的项目试用授权记录是 ${String(record.schema ?? '没写')} 版，这个插件只认 ${CONSENT_SCHEMA} 版`
  }
  if (!CONSENT_MODES.includes(record.mode)) return '这条决定带的项目试用授权记录没有可用的启停模式'
  if (!Number.isSafeInteger(record.approvedRevision) || record.approvedRevision < 1) {
    return '这条决定带的项目试用授权记录没有核准时的模块版本'
  }
  const project = record.project
  if (!isPlainObject(project)) return '这条决定带的项目试用授权记录没有项目绑定'
  if (textOf(project.moduleName) === '' || textOf(project.moduleDir) === '') {
    return '这条决定带的项目试用授权记录没有模块名或真实模块目录'
  }
  if (!Number.isSafeInteger(project.planGeneration) || project.planGeneration < 1) {
    return '这条决定带的项目试用授权记录没有计划代次'
  }
  const workspace = project.workspace
  if (!isPlainObject(workspace) || textOf(workspace.name) === '' || textOf(workspace.vcs) === ''
    || textOf(workspace.hostRoot) === '') {
    return '这条决定带的项目试用授权记录没有工作区名称、版本控制或真实根'
  }
  if (!Array.isArray(project.roots) || project.roots.length === 0) return '这条决定带的项目试用授权记录没有真实根集合'
  for (const root of project.roots) {
    if (!isPlainObject(root) || textOf(root.name) === '' || textOf(root.vcs) === '' || textOf(root.root) === '') {
      return '这条决定带的项目试用授权记录的根集合里有条目缺名称、版本控制或真实根'
    }
  }
  const hostCall = record.hostCall
  if (!isPlainObject(hostCall) || textOf(hostCall.callId) === '' || textOf(hostCall.questionId) === '') {
    return '这条决定带的项目试用授权记录没有宿主调用引用'
  }
  if (textOf(record.at) === '') return '这条决定带的项目试用授权记录没有答复时间'
  return ''
}

/**
 * Whether one decision entry belongs to the project trial consent ledger instead of the business
 * contract.
 *
 * The structured fact is the presence of the `deliveryConsent` field, which only an approved `decide`
 * writes and which `consentStateOf` already reads as a ledger entry whether or not the record is
 * complete. A record that exists but cannot be read stays a ledger entry here too, so a damaged
 * authorization can never leak into the decisions a Slice has to obey or into the version its work is
 * bound to; the ledger itself reports such a record as `broken` and the flow stops.
 * @param decision - one decision entry of `contract.decisions`
 * @returns true when the entry is a project trial consent record
 */
export function isConsentDecisionOf(decision) {
  return isPlainObject(decision) && Object.hasOwn(decision, 'deliveryConsent')
}

/**
 * The project trial consent that is in force for this module document.
 *
 * Only the newest decision that carries a `deliveryConsent` field counts, and only when that record is
 * complete. Ordinary decisions never carry the field, and the ordinary `replaces` chain is not
 * consulted at all: a plain replacement can therefore neither revive an authorization that was
 * stopped nor silently take an enabled one away. A record that exists but cannot be read is reported
 * as `broken` instead of being read as "no authorization".
 * @param module - the module document
 * @returns `{ state, mode, decisionId, record, problem }`; `state` is `'none'`, `'enabled'`,
 *   `'disabled'` or `'broken'`
 */
export function consentStateOf(module) {
  const decisions = Array.isArray(module?.contract?.decisions) ? module.contract.decisions : []
  let latest = null
  for (const decision of decisions) {
    if (!isPlainObject(decision) || !Object.hasOwn(decision, 'deliveryConsent')) continue
    latest = decision
  }
  if (latest === null) return { state: 'none', mode: null, decisionId: '', record: null, problem: '' }
  const decisionId = textOf(latest.id)
  const problem = consentRecordProblemOf(latest.deliveryConsent)
  if (problem !== '') return { state: 'broken', mode: null, decisionId, record: null, problem }
  const record = latest.deliveryConsent
  return {
    state: record.mode === 'team-v2' ? 'enabled' : 'disabled',
    mode: record.mode,
    decisionId,
    record,
    problem: ''
  }
}

/**
 * The project facts one consent decision is anchored to.
 *
 * Everything here comes from the caller's real probes (the git top level, the real module directory),
 * never from a parameter, a name or a fallback directory.
 * @param options - `{ moduleName, moduleDir, planGeneration, workspaceName, vcs, hostRoot, roots }`
 * @returns the binding object stored in the consent record
 */
export function projectBindingOf({
  moduleName = '', moduleDir = '', planGeneration = 1, workspaceName = '', vcs = 'git', hostRoot = '',
  roots = []
} = {}) {
  return {
    moduleName: textOf(moduleName),
    moduleDir: textOf(moduleDir),
    planGeneration: Number.isSafeInteger(planGeneration) && planGeneration >= 1 ? planGeneration : 1,
    workspace: { name: textOf(workspaceName), vcs: textOf(vcs), hostRoot: textOf(hostRoot) },
    roots: (Array.isArray(roots) ? roots : []).map((root) => ({
      name: textOf(root?.name), vcs: textOf(root?.vcs), root: textOf(root?.root)
    }))
  }
}

/** The two bindings compared field by field, in a fixed order. */
function bindingFieldsOf(binding) {
  const project = isPlainObject(binding) ? binding : {}
  const workspace = isPlainObject(project.workspace) ? project.workspace : {}
  const roots = Array.isArray(project.roots) ? project.roots : []
  return {
    moduleName: textOf(project.moduleName),
    moduleDir: textOf(project.moduleDir),
    planGeneration: Number.isSafeInteger(project.planGeneration) ? project.planGeneration : null,
    workspaceName: textOf(workspace.name),
    workspaceVcs: textOf(workspace.vcs),
    workspaceHostRoot: textOf(workspace.hostRoot),
    roots: roots.map((root) => `${textOf(root?.name)}|${textOf(root?.vcs)}|${textOf(root?.root)}`).join(';')
  }
}

/**
 * Why a stored consent binding is not the project this call really works on, or '' when it is.
 *
 * A same-named module in another directory, a module that moved to a fallback root and a plan
 * restarted by `replan` all differ here, so none of them inherits an authorization.
 * @param stored - the `project` value of the consent record
 * @param current - the binding the caller's probes produced now
 * @returns a Chinese sentence, or ''
 */
export function bindingProblemOf(stored, current) {
  const left = bindingFieldsOf(stored)
  const right = bindingFieldsOf(current)
  if (left.moduleName !== right.moduleName) return `模块名不同（授权是 ${left.moduleName || '没写'}，现在是 ${right.moduleName || '没写'}）`
  if (left.moduleDir !== right.moduleDir) return `模块真实目录不同（授权是 ${left.moduleDir || '没写'}，现在是 ${right.moduleDir || '没写'}）`
  if (left.planGeneration !== right.planGeneration) {
    return `计划代次不同（授权是 ${left.planGeneration ?? '没写'}，现在是 ${right.planGeneration ?? '没写'}）`
  }
  if (left.workspaceName !== right.workspaceName || left.workspaceVcs !== right.workspaceVcs) {
    return `工作区名称或版本控制不同（授权是 ${left.workspaceName || '没写'}/${left.workspaceVcs || '没写'}，`
      + `现在是 ${right.workspaceName || '没写'}/${right.workspaceVcs || '没写'}）`
  }
  if (left.workspaceHostRoot !== right.workspaceHostRoot) {
    return `工作区真实根不同（授权是 ${left.workspaceHostRoot || '没写'}，现在是 ${right.workspaceHostRoot || '没写'}）`
  }
  if (left.roots !== right.roots) return '工作区的真实根集合和授权时不一样'
  return ''
}

/**
 * Why this tool instance may not ask the host for a project trial approval, or '' when it may.
 *
 * The approval capability is installed only by the composition that builds the tool; no request
 * field, environment variable or role can turn it on. Without it an explicit `deliveryMode` is
 * refused instead of being recorded as if the user had agreed.
 * @param options - `{ context, exec }`
 * @returns a Chinese sentence, or ''
 */
export function consentCapabilityProblemOf({ context = {}, exec = {} } = {}) {
  if (!isPlainObject(context?.deliveryConsent) || typeof context.deliveryConsent.ask !== 'function') {
    return '当前工具实例没有安装受信的项目试用审批能力（deliveryConsent）'
  }
  if (textOf(exec?.callId) === '') return '宿主没有给出本次调用的 callId，没法把答复绑到这次提问'
  if (!isPlainObject(exec?.agent) || textOf(exec.agent.id) === '') {
    return '拿不到当前根会话身份，宿主没法核对这次审批'
  }
  return ''
}

/**
 * Whether this tool instance has the trusted project-trial choice capability installed.
 *
 * The capability is the trusted host approval seam that only the composition building this tool can
 * pass in; no request field, environment variable or role can install it. An instance that has it
 * offers the explicit choice, and from then on leaving the parameter out never installs the protocol
 * by itself.
 * @param context - action context
 * @returns true when the trusted consent seam is installed
 */
export function consentChoiceInstalledOf(context = {}) {
  return isPlainObject(context?.deliveryConsent) && typeof context.deliveryConsent.ask === 'function'
}

/**
 * The real root session behind this call, judged by the host's own session service.
 *
 * The caller identity in the request only says who claims to call; the host's `subagents.rootOf` says
 * which root session really owns this call. A delegated or child session answers a different root, and
 * a host that cannot answer leaves the question open: neither may authorize a project trial decision or
 * an explicit protocol choice, so both are refused instead of asked about.
 * @param options - `{ context, exec }`
 * @returns `{ problem, caller, root }`; `problem` is a Chinese sentence or ''
 */
export async function consentCallerOf({ context = {}, exec = {} } = {}) {
  const agent = isPlainObject(exec?.agent) ? exec.agent : null
  if (agent === null || textOf(agent.id) === '') {
    return { problem: '拿不到当前根会话身份，宿主没法核对这次项目试用授权', caller: null, root: null }
  }
  const service = context?.subagents
  if (service === null || service === undefined || typeof service.rootOf !== 'function') {
    return {
      problem: '宿主没有提供会话归属服务（subagents.rootOf），无法核实这次调用是不是当前根会话发起的',
      caller: agent,
      root: null
    }
  }
  let root = null
  try {
    root = await service.rootOf(agent)
  } catch {
    return { problem: '宿主没能回答这次调用属于哪个根会话，先核实调用者再继续', caller: agent, root: null }
  }
  const rootId = textOf(root?.id) || textOf(root?.session?.id)
  if (rootId === '' || rootId !== textOf(agent.id)) {
    return {
      problem: '这次调用不是当前根会话发起的：子智能体或委派调用不能替根会话做项目试用授权',
      caller: agent,
      root: null
    }
  }
  return { problem: '', caller: agent, root }
}

/**
 * Why this tool instance could not really run a Slice on the delivery protocol, or '' when it could.
 *
 * Installing the protocol without the pieces that make it usable would leave a Slice that can neither
 * register a dispatch nor write business state, so the explicit choice is refused up front instead.
 * @param context - action context
 * @returns a Chinese sentence, or ''
 */
export function startCapabilityProblemOf(context = {}) {
  if (context?.deliveryPilot !== true) {
    return '当前工具实例没有由受信组合打开交付协议（deliveryPilot）'
  }
  if (typeof context?.deliveryAttemptStart !== 'function'
    || typeof context?.deliveryArtifactProvenance !== 'function') {
    return '当前工具实例没有安装受控派发适配（deliveryAttemptStart / deliveryArtifactProvenance）'
  }
  if (typeof context?.deliveryAuthorization !== 'function') {
    return '当前工具实例没有安装按项目核对生效授权的判据（deliveryAuthorization）'
  }
  return ''
}

/**
 * The one non-timed approval question that authorizes one enable / disable decision.
 *
 * The question names the project, the scope, the direction and the version, and its two labels are
 * specific to this decision, so an answer borrowed from another purpose cannot match. The host call
 * id is the question id, which is what ties an answer to exactly this call.
 * @param options - `{ module, moduleDir, binding, revision, mode, decisionId, callId, text, reason,
 *   userQuote }`
 * @returns the single approval question in the host `userQuestions.ask` shape
 */
export function consentQuestionOf({
  module = null, moduleDir = '', binding = null, revision = 0, mode = '', decisionId = '', callId = '',
  text = '', reason = '', userQuote = ''
} = {}) {
  const project = isPlainObject(binding) ? binding : {}
  const workspace = isPlainObject(project.workspace) ? project.workspace : {}
  const roots = Array.isArray(project.roots) ? project.roots : []
  const enabling = mode === 'team-v2'
  const approveLabel = enabling ? '同意在这个项目启用团队交付协议试用' : '同意停用这个项目的团队交付协议试用'
  const rejectLabel = enabling ? '暂不启用这个项目的团队交付协议试用' : '暂不停用这个项目的团队交付协议试用'
  const detail = [
    `模块：${String(module?.module ?? '')}（${textOf(moduleDir)}）`,
    `计划代次：${Number.isSafeInteger(project.planGeneration) ? project.planGeneration : '没写'}`,
    `项目工作区：${textOf(workspace.name)}（${textOf(workspace.vcs)}），真实根 ${textOf(workspace.hostRoot)}`,
    `真实根集合：${roots.map((root) => `${textOf(root?.name)}=${textOf(root?.root)}`).join('；') || '没写'}`,
    `当前版本：${revision}（写入后成为 ${revision + 1}）`,
    `本次决定：${decisionId}`,
    `启停方向：${enabling ? '启用（只影响以后新开的片）' : '停用（只影响以后新开的片，在途的片不改）'}`,
    `范围：只限这个模块的这个计划；不传到别的模块、同名目录或重新规划后的新计划`,
    '本次决定正文（完整，不截断）：',
    String(text ?? ''),
    `决定理由：${String(reason ?? '')}`,
    `用户原话：${String(userQuote ?? '')}`,
    '',
    '只有明确同意才会写入这条结构化授权决定；弃答、拒绝、中断、委派调用或期间现场变化都不写、不复用。'
  ].join('\n')
  return {
    id: callId,
    header: '项目试用授权',
    question: enabling
      ? '是否同意在这个项目、这个模块、这个计划上启用团队交付协议试用（只对以后新开的片生效）？'
      : '是否同意停用这个项目的团队交付协议试用（只对以后新开的片生效，在途的片不改）？',
    detail,
    options: [
      {
        label: approveLabel,
        description: enabling
          ? '同意并写入这次结构化授权决定；以后新开的片才可以显式选择新交付协议'
          : '同意并写入这次停用决定；以前写下的授权记录保留，在途的片不改'
      },
      {
        label: rejectLabel,
        description: '不写这条决定，项目试用状态保持原样'
      }
    ],
    intent: { kind: 'approval', approve: approveLabel, reject: rejectLabel }
  }
}

/**
 * Read the answer to the one approval question strictly.
 *
 * The answer has to name that exact question once, with exactly one of its own two labels and no
 * extra text. A missing, extra, duplicated, foreign, pending or custom answer authorizes nothing.
 * @param question - the one approval question this call asked
 * @param answer - the host answer object
 * @returns `{ approved, problem }`
 */
export function consentAnswerOf(question, answer) {
  if (!isPlainObject(answer) || !Array.isArray(answer.answers)) {
    return { approved: false, problem: '宿主返回的审批答复格式不对；不写授权决定' }
  }
  if (answer.pending === true) {
    return { approved: false, problem: '审批没有在本次调用里完成（没有返回明确答复）；不写授权决定' }
  }
  if (answer.answers.length === 0) {
    return { approved: false, problem: '审批没有回答本次问题（弃答）；不写授权决定' }
  }
  if (answer.answers.length !== 1) {
    return { approved: false, problem: '审批答复必须只对应本次唯一问题的一条回答（多答无效）；不写授权决定' }
  }
  const item = answer.answers[0]
  if (!isPlainObject(item) || item.id !== question.id) {
    return { approved: false, problem: '审批答复不是针对本次唯一问题；不写授权决定' }
  }
  const custom = item.custom
  if (custom !== undefined && custom !== null && (typeof custom !== 'string' || custom.trim() !== '')) {
    return { approved: false, problem: '审批答复带了额外文字，不是这道审批问题的明确选项；不写授权决定' }
  }
  if (!Array.isArray(item.selected) || item.selected.length !== 1) {
    return { approved: false, problem: '审批答复必须明确二选一，不能多选、空选或自相矛盾；不写授权决定' }
  }
  const chosen = item.selected[0]
  if (chosen === question.intent.approve) return { approved: true, problem: '' }
  if (chosen === question.intent.reject) {
    return { approved: false, problem: '用户没有同意这次项目试用授权；不写授权决定' }
  }
  return { approved: false, problem: '审批答复选择了这道问题没有提供的选项（不能借用别的用途的答复）；不写授权决定' }
}

/**
 * A human-readable refusal when the host approval call itself failed or was interrupted.
 * @param error - the thrown value
 * @returns a Chinese sentence
 */
export function consentAskFailureOf(error) {
  const code = typeof error?.code === 'string' ? error.code : ''
  const message = String(error?.message ?? error ?? '').trim()
  const suffix = message === '' ? '' : `（${message}）`
  if (code === 'DELEGATED_CALLER') {
    return '宿主认为这次调用来自委派/子智能体，不能替当前活根会话审批；不写授权决定'
  }
  if (code === 'CALLER_NOT_LIVE') {
    return '调用者不是当前活的根会话，宿主拒绝了这次人工审批；不写授权决定'
  }
  if (code === 'ASK_ABORTED' || code === 'ASK_CANCELLED' || code === 'ASK_TIMED_OUT') {
    return `审批没有拿到明确同意${suffix}；不写授权决定`
  }
  return `宿主没能完成这次项目试用审批${suffix}；不写授权决定`
}

/**
 * The structured record one approved consent decision stores.
 * @param options - `{ mode, binding, revision, callId, questionId, at }`
 * @returns the `deliveryConsent` value
 */
export function consentRecordOf({ mode = '', binding = null, revision = 0, callId = '', questionId = '', at = '' } = {}) {
  return {
    schema: CONSENT_SCHEMA,
    mode: textOf(mode),
    project: isPlainObject(binding) ? binding : {},
    approvedRevision: revision,
    hostCall: { callId: textOf(callId), questionId: textOf(questionId) },
    at: textOf(at)
  }
}

/**
 * The one non-timed approval question that authorizes one human operation on one project.
 *
 * The question names the real project, the module, the plan generation, the registered workspace
 * roots, the operation, its scope and the object version, and its two labels belong to this
 * operation only, so an answer borrowed from another purpose cannot match. The operation id is the
 * question id, which is what ties an answer to exactly this request.
 * @param options - `{ kind, operationId, binding, moduleDir, module, sliceId, revision, executorName }`
 * @returns the single approval question in the host `userQuestions.ask` shape, or null for an
 *   operation this version does not ask about
 */
export function leadOperationQuestionOf({
  kind = '', operationId = '', binding = null, moduleDir = '', module = null, sliceId = '', revision = 0,
  executorName = ''
} = {}) {
  const labels = {
    'start-confirmation': {
      header: '指定执行 Lead 并开工确认',
      question: '是否同意由这个技术根的直接一级、可续聊子智能体作为这一片的执行 Lead，在本人确认的范围内接手常规推进？',
      approve: '同意指定这个执行 Lead 并开工确认',
      reject: '暂不指定这个执行 Lead'
    },
    revoke: {
      header: '整计划撤权（撤销全部人工授予）',
      question: '是否同意对这个模块、这个计划做整计划撤权：撤销这个模块、这个计划当前的全部人工授予（包括所有片的执行 Lead 开工确认和模块级授权，不是只撤某一片）？撤销只收回授权，本宿主立即不再按原授予放行；进行中的写者需按实际状态核对，不会自动停止进程。',
      approve: '同意整计划撤权（撤销这个模块、这个计划的全部人工授予）',
      reject: '暂不撤销'
    },
    rollback: {
      header: '退回授权',
      question: '是否同意给这个项目一次单独授权的退回？',
      approve: '同意这个项目单独授权的退回',
      reject: '暂不授权退回'
    },
    'design-confirmation': {
      header: '设计确认',
      question: '是否同意这个项目这一片、针对当前版本的设计确认？',
      approve: '同意这个项目的设计确认',
      reject: '暂不确认设计'
    },
    acceptance: {
      header: '验收确认',
      question: '是否同意这个项目这一片、针对当前版本的验收？',
      approve: '同意这个项目的验收',
      reject: '暂不验收'
    }
  }[kind]
  if (labels === undefined) return null
  const project = isPlainObject(binding) ? binding : {}
  const workspace = isPlainObject(project.workspace) ? project.workspace : {}
  const roots = Array.isArray(project.roots) ? project.roots : []
  // Revocation is always whole-plan, even when a compatible Slice-scoped request named one Slice: the
  // question must never read as if only that Slice's grants would be taken back.
  const scopeText = kind === 'revoke'
    ? '这个模块的这个计划的全部授予（整计划撤权，不是只撤某一片）'
    : (textOf(sliceId) === '' ? '这个模块的这个计划' : `这个模块的这个计划里的 ${textOf(sliceId)}`)
  const detail = [
    `模块：${String(module?.module ?? '')}（${textOf(moduleDir)}）`,
    `计划代次：${Number.isSafeInteger(project.planGeneration) ? project.planGeneration : '没写'}`,
    `项目工作区：${textOf(workspace.name)}（${textOf(workspace.vcs)}），真实根 ${textOf(workspace.hostRoot)}`,
    `真实根集合：${roots.map((root) => `${textOf(root?.name)}=${textOf(root?.root)}`).join('；') || '没写'}`,
    `操作：${labels.header}（${textOf(operationId)}）`,
    `范围：${scopeText}`,
    ...(kind === 'start-confirmation'
      ? [`执行 Lead：${textOf(executorName) || '没写'}（必须是你这个根会话的直接一级、可续聊子智能体）`]
      : []),
    `当前版本：${revision}`,
    '',
    '只有明确同意才会记下这次操作；弃答、拒绝、中断、委派调用或期间现场变化都不记、不复用。'
  ].join('\n')
  return {
    id: textOf(operationId),
    header: labels.header,
    question: labels.question,
    detail,
    options: [
      { label: labels.approve, description: '同意并记下这次操作；范围只限上面写明的项目、模块、计划和版本' },
      { label: labels.reject, description: '不记这次操作，现状保持原样' }
    ],
    intent: { kind: 'approval', approve: labels.approve, reject: labels.reject }
  }
}
/**
 * What one `slice-start` may do with the protocol of this Slice.
 *
 * `continue`: the Slice already carries a readable protocol record, so it keeps it whatever the
 * caller asked for. `old`: no record and no explicit choice, which is the path every existing Slice
 * takes. `install`: a Slice that never really started and explicitly chose the protocol. `refuse`:
 * every other combination, including a damaged marker and an explicit choice on a Slice that already
 * started.
 * @param options - `{ slice, requested, started }`; `started` is the caller's `sliceHasStarted`
 * @returns `{ kind, problem }`; `problem` is a Chinese sentence when `kind` is `refuse`
 */
export function startSelectionOf({ slice = null, requested = false, started = false } = {}) {
  const generation = sliceProtocolGenerationOf(slice)
  if (generation === 'broken') {
    return {
      kind: 'refuse',
      problem: '这一片的交付标记读不出来（不是第 1 版或记录已经损坏）：先核对 module.json，'
        + '不要按旧流程继续，也不要让旧版本插件打开它'
    }
  }
  if (generation === 'v2') return { kind: 'continue', problem: '' }
  if (!requested) return { kind: 'old', problem: '' }
  if (started) {
    return {
      kind: 'refuse',
      problem: '这一片已经真实开工过，在途的协议不改：不能现在换成新交付协议，也不能靠这次开工迁移；'
        + '这次没有改状态、没有扣派发'
    }
  }
  if (slice?.status !== 'planned' || slice?.reviewFlow === 2) {
    return {
      kind: 'refuse',
      problem: `只有从未真实开工的 planned 片才能首次选择新交付协议（这一片现在是 ${String(slice?.status ?? '未知')}）；`
        + '这次没有改状态、没有扣派发'
    }
  }
  return { kind: 'install', problem: '' }
}
