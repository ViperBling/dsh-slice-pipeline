/**
 * Minimum guidance assessment for one delivery task or fix round.
 *
 * The inputs are trusted server-side context, never model parameters. This pure function does not
 * read files, call the host, parse free text or grant anything: it takes the higher of the frozen
 * policy risk floor and the verified actual impact risk as the effective tier, checks the structured
 * guidance fields that tier requires, and returns a short Chinese paragraph for the task book when the
 * guidance is complete.
 *
 * Blocked and retry facts come from verified records, not from the wording of the guidance:
 * - `facts.blocked`: truthy when the task is blocked; an object carries `blocker`, `checkedEvidence`
 *   and `openQuestion`. A blocked task always stops for the user, and missing parts are named.
 * - `facts.sameRootRetry`: truthy when the same root failed again; `principle` and `counterexamples`
 *   are added to the required fields without raising unrelated requirements.
 * - `facts.overBudget` / `facts.noSafeStep`: truthy when the commitment or budget is exceeded, or no
 *   safe small step remains; the call stops for the user even when the guidance is complete.
 *
 * Only fields required by the effective tier and the active facts are rendered, in a fixed order.
 * Other guidance fields are ignored, so approved commands, rule sources and optional suggestions stay
 * with the caller; content shape (no complete code, tests or patches) is checked by the caller too.
 *
 * @param {object} input - trusted server-side context
 * @param {'low'|'medium'|'high'} input.policyRisk - frozen policy risk floor (`slice.deliveryV2.policy.risk`)
 * @param {'low'|'medium'|'high'} [input.impactRisk] - verified actual impact risk; absent or blank means no raise
 * @param {object} [input.guidance] - structured fields (`goal`, `constraints`, `done`, `interfaces`, ...)
 * @param {object} [input.facts] - verified situation facts (`blocked`, `sameRootRetry`, `overBudget`, `noSafeStep`)
 * @returns {{ ok: boolean, tier: 'low'|'medium'|'high'|null, problems: string[], text: string }}
 */
export function assessDeliveryGuidance(input = {}) {
  const source = objectOf(input)
  const facts = objectOf(source.facts)
  const guidance = objectOf(source.guidance)
  const riskProblems = []
  const policyRisk = RISK_LEVELS.includes(source.policyRisk) ? source.policyRisk : ''
  if (policyRisk === '') {
    riskProblems.push('可信的冻结政策风险档位「policyRisk」无效或缺失（只能是 low、medium 或 high）')
  }
  const impactInput = typeof source.impactRisk === 'string' ? source.impactRisk.trim() : source.impactRisk
  const hasImpact = impactInput !== undefined && impactInput !== null && impactInput !== ''
  const impactRisk = hasImpact && RISK_LEVELS.includes(impactInput) ? impactInput : ''
  if (hasImpact && impactRisk === '') {
    riskProblems.push('实际影响风险档位「impactRisk」无效（只能是 low、medium 或 high）')
  }
  if (riskProblems.length > 0) return { ok: false, tier: null, problems: riskProblems, text: '' }
  const tier = RISK_LEVELS[Math.max(RISK_LEVELS.indexOf(policyRisk), RISK_LEVELS.indexOf(impactRisk))]
  const stops = stopProblemsOf(facts)
  if (stops.length > 0) return { ok: false, tier, problems: stops, text: '' }
  const entries = requiredEntriesOf(tier, facts)
  const missing = entries.filter((entry) => guidanceTextOf(guidance[entry.key]) === '')
  if (missing.length > 0) {
    return { ok: false, tier, problems: missing.map((entry) => entry.missing), text: '' }
  }
  const text = entries.map((entry) => `${entry.label}：${guidanceTextOf(guidance[entry.key])}`).join('；')
  return { ok: true, tier, problems: [], text: `${text}。` }
}

const RISK_LEVELS = ['low', 'medium', 'high']

const BASE_FIELDS = [
  ['goal', '目标'],
  ['constraints', '限制'],
  ['done', '完成条件']
]

const COMPLEX_FIELDS = [
  ['interfaces', '接口'],
  ['algorithm', '算法约束'],
  ['edgeInputs', '边界输入'],
  ['failureBranches', '失败分支']
]

const CRITICAL_FIELDS = [
  ['order', '执行顺序'],
  ['ownership', '资源所有权'],
  ['invariants', '不变量'],
  ['counterexamples', '反例'],
  ['measurement', '测量条件']
]

const RETRY_FIELDS = [
  ['principle', '原理'],
  ['counterexamples', '反例']
]

const BLOCKED_FIELDS = [
  ['blocker', '卡点'],
  ['checkedEvidence', '已查证据'],
  ['openQuestion', '最小待决问题']
]

function objectOf(value) {
  return value !== null && typeof value === 'object' ? value : {}
}

function guidanceTextOf(value) {
  if (typeof value !== 'string') return ''
  return value.trim().replace(/[。；;]+$/u, '')
}

function requiredEntriesOf(tier, facts) {
  const entries = []
  const add = (fields, missingPrefix) => {
    for (const [key, label] of fields) {
      if (!entries.some((entry) => entry.key === key)) {
        entries.push({ key, label, missing: `${missingPrefix}「${label}」` })
      }
    }
  }
  add(BASE_FIELDS, '缺少指导字段')
  if (RISK_LEVELS.indexOf(tier) >= 1) add(COMPLEX_FIELDS, '缺少复杂档指导字段')
  if (RISK_LEVELS.indexOf(tier) >= 2) add(CRITICAL_FIELDS, '缺少关键档指导字段')
  if (facts.sameRootRetry) add(RETRY_FIELDS, '同根再失败缺少指导字段')
  return entries
}

function stopProblemsOf(facts) {
  const problems = []
  if (facts.overBudget) problems.push('已超出承诺或预算：先停下并请用户决定，不要写任务书或派发')
  if (facts.noSafeStep) problems.push('没有可安全推进的小步：先停下并请用户决定，不要写任务书或派发')
  if (facts.blocked) {
    const report = objectOf(facts.blocked)
    const missing = BLOCKED_FIELDS.filter(([key]) => guidanceTextOf(report[key]) === '')
    if (missing.length > 0) {
      for (const [, label] of missing) problems.push(`卡住回报缺少「${label}」`)
      problems.push('任务已阻塞：先补齐卡住回报并请用户决定，不要写任务书或派发')
    } else {
      const parts = BLOCKED_FIELDS.map(([key, label]) => `${label}：${guidanceTextOf(report[key])}`).join('；')
      problems.push(`任务已阻塞：先停下并向用户报告（${parts}），用户答复前不要写任务书或派发`)
    }
  }
  return problems
}
