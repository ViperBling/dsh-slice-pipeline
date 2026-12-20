import { REVIEW_TIER_KEYS, WORKFLOW_MODES } from '../config.js'
import { toCanonicalDefinition } from '../tool-schema.js'
import { ATTEMPT_OPS, deliveryAttempt, dispatchDependencyProblemOf } from './delivery-attempt.js'
import {
  decide, init, outlineApprove, outlineIngest, status
} from './module-actions.js'
import { evidenceAdd } from './evidence-actions.js'
import { abandon, replan } from './lifecycle-actions.js'
import { DECISION_KINDS } from './module-doc.js'
import { resolveModuleDir } from './module-root.js'
import { revert } from './revert-actions.js'
import { close, resolve, reviewIngest, reviewRecover, reviewRender, reviewVerify, submitted } from './review-actions.js'
import {
  accept, check, designConfirm, designIngest, report, scopeAdd, sliceStart
} from './slice-actions.js'
import { isTeamDelivery } from './delivery-contract.js'
import { p4Settings } from './p4.js'
import { settingsProblem } from './delivery-p4.js'
import { assertDispatchDependenciesIntact, deliveryProtocolCallOf, firstStartReviewFlowOf } from './slice-actions.js'
import { readModule } from './store.js'
import { advanceSkipped, skip, unskip, upgrade } from './workflow-actions.js'
import { dispatchOverdueText, dispatchWatchReportOf } from './taskbook.js'

/**
 * Why this call may not touch the P4 workspace of the Slice it names, or null when it may.
 *
 * A Slice that already runs the delivery protocol never falls back to the old P4 path: an instance
 * without the isolated exercise switch stops here, before the action runs, so no P4 command is sent.
 * An instance with the switch stops as well when the command is not an explicitly injected absolute
 * binary that carries every identity anchor.
 * @param doc - module document
 * @param sliceId - Slice the call names
 * @param context - action context
 * @param options - `{ action, params }` of this call; a first start that leaves the protocol parameter
 *   out under the trusted choice capability does not install the protocol and keeps the old P4 path
 * @returns a Chinese sentence, or null
 */
function p4EntryRefusalOf(doc, sliceId, context, { action = '', params = {} } = {}) {
  const slices = Array.isArray(doc?.slices) ? doc.slices : []
  const slice = slices.find((item) => item?.id === sliceId)
  if (slice === undefined) return null
  const workspaces = doc?.workspaces !== null && typeof doc?.workspaces === 'object' ? doc.workspaces : {}
  const workspace = workspaces[slice.workspace]
  if (workspace?.vcs !== 'p4') return null
  const installed = isTeamDelivery(slice)
  if (context?.deliveryPilot !== true) {
    // Only a Slice that already runs the protocol is stopped here; the two older generations keep
    // their own path in an instance without the switch.
    return installed
      ? `${sliceId} 已经在跑 V2 交付协议，但这次调用没有打开隔离试验开关：不能退回旧的 P4 路径`
        + '（旧的会自己建 CL、写说明、转移文件），请用带开关的实例，或先把这个片的协议状态核实清楚'
      : null
  }
  if (!installed && firstStartReviewFlowOf(slice) !== 2) return null
  if (!installed && !deliveryProtocolCallOf({ context, slice, action, params })) return null
  return settingsProblem(p4Settings(workspace, context?.p4))
}

/** Name of the module tool registered with the host. */
export const SLICE_MODULE_TOOL = 'slice_module'

/** Every action name the tool accepts; the parameter table is fixed by this list. */
export const ACTION_NAMES = [
  'init', 'status', 'decide', 'outline-ingest', 'outline-approve',
  'skip', 'unskip', 'upgrade',
  'slice-start', 'design-ingest', 'design-confirm', 'scope-add', 'check',
  'review-render', 'review-ingest', 'review-verify', 'review-recover', 'resolve', 'report', 'accept', 'submitted', 'close',
  'abandon', 'replan', 'evidence-add', 'delivery-attempt', 'revert'
]

/** One build / test command entry inside a workspace. */
const COMMAND_ITEM = {
  type: 'object',
  additionalProperties: true,
  properties: {
    name: { type: 'string' },
    command: { type: 'string' },
    cwd: { type: 'string' },
    timeoutMinutes: { type: 'integer' },
    external: { type: 'boolean' },
    paths: { type: 'array', items: { type: 'string' } },
    parallel: { type: 'boolean' },
    reuse: { type: 'boolean' },
    inputs: { type: 'array', items: { type: 'string' } },
    observations: { type: 'boolean' }
  }
}

const PARAMETERS = {
  action: {
    type: 'string',
    required: true,
    enum: ACTION_NAMES,
    description: '要执行的动作：模块级动作 init / status / decide / outline-ingest / outline-approve / '
      + 'skip / unskip / upgrade（跳过阶段、撤销跳过、换流程模式）/ '
      + 'replan（归档当前模块后在原目录重新开始），'
      + 'Slice 流程动作 slice-start / design-ingest / design-confirm / scope-add / check / '
      + 'review-render / review-ingest / review-verify / review-recover / resolve / report / accept / submitted / close / '
      + 'abandon（用户决定放弃这一片，不动工作区）/ evidence-add，'
      + '交付尝试记录 delivery-attempt（只在隔离练习里可用，见这个动作的条目），'
      + '退回动作 revert'
  },
  workflow: {
    type: 'string',
    enum: WORKFLOW_MODES,
    description: '可选（init / upgrade）：流程模式。init 不传时按插件设置 defaultWorkflow（缺省投影回到 C）：'
      + 'auto 由一次设计决定 A2/B/C，A1 跳过设计和确认直接实现，A2 一次精简设计，B 标准设计需确认，C 完整流程。'
      + 'upgrade 用它换模式，必须同时带 userQuote；已完成的基线、验收和跳过记录不会被重做'
  },
  stages: {
    type: 'array',
    items: { type: 'string' },
    description: '要跳过的阶段（skip 必填，init 可作预设）：alignment / outline / outline-approve / design / '
      + 'design-confirm / baseline / implementation / build / test / check / review / verify / fix / recheck / report / accept。'
      + '已到的阶段立即生效，还没到的只登记；recheck 指修完复审（不跳机器检查）'
  },
  skipScope: {
    type: 'string',
    enum: ['once', 'slice', 'module'],
    description: '可选（skip / init）：跳过范围，默认 once（只这一次，到那一步时消费，绝不泄漏到下一轮）；'
      + 'slice 这一片一直有效（必须带 sliceId）；module 整个模块一直有效。已经用掉的历史不会授权下一次'
  },
  skipId: { type: 'string', description: '可选（unskip）：要撤销的跳过记录编号，形如 K 加两位数字；也可以用 stages 指定阶段' },
  focus: { type: 'string', description: '可选（init / slice-start）：这一片的代码侧重，默认 plugin-dev' },
  reviewTier: {
    type: 'string',
    enum: REVIEW_TIER_KEYS,
    description: '可选（init / slice-start）：审查档位 high / standard / light；不传按审查设置'
  },
  style: {
    type: 'string',
    enum: ['brief', 'full'],
    description: '可选（report）：不传时写完整版（旧模块默认输出不变，等同于 full）；要简报就传 brief。'
      + '短版也要写清跳过、未验证和未解决项'
  },
  moduleDir: {
    type: 'string',
    description: '可选：模块目录的绝对路径，例如 D:/repo/AIOut/<模块名>；'
      + '传了它就以它为准，不传时按 projectRoot（init 也可用主工作区）或插件设置里的备用模块根目录推导'
  },
  module: {
    type: 'string',
    description: '模块名（模块目录的最后一级）；配合 projectRoot 定位 <项目>/AIOut/<模块名>，'
      + '传了 moduleDir 时以 moduleDir 为准'
  },
  projectRoot: {
    type: 'string',
    description: '可选：项目目录的绝对路径。传 module 时按 <projectRoot>/AIOut/<module> 定位；'
      + 'init 不传时自动取 workspaces 里主工作区的根目录。git 项目可以传仓库里的任意子目录，'
      + 'P4 项目必须传 init 时登记的精确工作区根目录'
  },
  primaryWorkspace: {
    type: 'string',
    description: '可选（仅 init）：多工作区模块里默认承载项目内模块目录的主工作区名字；省略时取第一个工作区'
  },
  sliceId: { type: 'string', description: 'Slice 编号，形如 S 加两位数字（abandon 必填）' },
  title: { type: 'string', description: '模块标题（init 必填；replan 可选，不给就沿用旧模块的）或大纲里某个 Slice 的标题' },
  goal: { type: 'string', description: '模块目标（init 必填；replan 可选，不给就沿用旧模块的）' },
  text: { type: 'string', description: '决定原文（decide 必填），一字不改地记下来' },
  reason: {
    type: 'string',
    description: '做这个决定的理由（decide 必填）；abandon 时可选填一句放弃的原因'
  },
  userQuote: {
    type: 'string',
    description: '用户确认时的原话（decide、outline-approve、review-recover、revert、abandon、replan、close 等动作必须记下）'
  },
  force: {
    type: 'boolean',
    description: '可选（close）：用户明确说结束、但还有 Slice 没做完时传 true。插件会把这些 Slice 记为放弃并结束模块，'
      + '不动工作区、不要求提交；不传就先停下来问用户'
  },
  purgeSnapshots: {
    type: 'boolean',
    description: '可选（close）：确认不要旧证据时传 true 删掉模块的 .snapshots。force 关闭默认保留快照库，'
      + '以便还能 revert 取证；已经结束的模块也可以用这个参数单独清掉快照库'
  },
  waiveDesign: {
    type: 'boolean',
    description: '可选：设计豁免开关。slice-start 传 true 且带 userQuote（或已有模块级豁免）时跳过 Designer 派发；'
      + 'decide 传 true 打开模块级豁免、传 false 撤销。豁免只跳过 Designer 派发，design-ingest、基线、检查和审查照常走'
  },
  preview: {
    type: 'boolean',
    description: '可选（slice-start）：传 true 时只算本片的对齐情况，返回 alignment、alignmentTable 和 needsUser，'
      + '不写任务书、不改 Slice 状态、不占派发次数、不建任务板；缺哪几类就用 decide 带对应的 kind 补录，'
      + '补齐后再不带 preview 调一次 slice-start 正式开工'
  },
  receipt: {
    type: 'json',
    description: '可选：子智能体交回的 JSON 回执（对象，或把原文当字符串传）。design-ingest / check / review-ingest 用它收件；'
      + '必须只包含一个裸 JSON 对象。必填 status、role、artifactPath、artifactSha12、summary；'
      + '可选 findings、questions、taskBookSha12、designPath、designMdSha12；delivery-attempt 的 receive 还可用'
      + ' attemptId、policyId、planGeneration 与登记记录交叉核对'
  },
  implPath: {
    type: 'string',
    description: '可选：Tasker 交付文件的绝对路径（check 用），和 resultPath、receipt.artifactPath 是同一份文件的三个名字；'
      + '同时传多个时必须指向同一个文件'
  },
  codeReview: {
    type: 'object',
    additionalProperties: true,
    properties: {
      reviewPath: { type: 'string' },
      sha12: { type: 'string' }
    },
    description: '可选：Reviewer 审查结果路径（review-ingest 用），和 resultPath、receipt.artifactPath 是同一份文件的三个名字；'
      + '其中的指纹字段是文件字节 SHA-256 的前 12 位小写十六进制'
  },
  findingsPath: {
    type: 'string',
    description: '可选：本轮修复清单的绝对路径（check 修复轮用），必须正好是 <模块目录>/<Slice>/<段>-R<轮>-issues.json'
  },
  findingsSha12: {
    type: 'string',
    description: '可选：修复清单文件字节 SHA-256 的前 12 位小写十六进制，和 findingsPath 一起传'
  },
  replaces: { type: 'string', description: '可选：这条决定替换的旧决定编号，形如 D 加两位数字' },
  outlinePath: { type: 'string', description: '阶段大纲 JSON 文件的绝对路径，文件必须放在模块目录里面' },
  resultPath: {
    type: 'string',
    description: '绝对路径。check 用 Tasker 的交付文件；设计或审查走外部 CLI 时，design-ingest / '
      + 'review-ingest 用它接 external_agent_run 返回的那个 resultPath，不能换成别的文件；'
      + 'delivery-attempt 的 receive 传的路径必须是这条尝试登记时给出的原件目的地'
  },
  nonGoals: { type: 'array', items: { type: 'string' }, description: '模块的非目标（init 可选；replan 可选，不给就沿用旧模块的）' },
  acceptance: { type: 'array', items: { type: 'string' }, description: '模块的验收标准（init 可选；replan 可选，不给就沿用旧模块的）' },
  kind: {
    type: 'string',
    enum: DECISION_KINDS,
    description: '可选（decide）：这条决定属于哪一类，取值 goal / non-goal / acceptance / constraint / '
      + 'edge-case / scope / other；不传就按没有分类存。goal、non-goal、acceptance、constraint 这四类要在 '
      + 'slice-start 之前对齐，edge-case、scope 只是建议，other 不算覆盖'
  },
  deliveryMode: {
    type: 'string',
    enum: ['team-v2', 'legacy'],
    description: '可选，只用于 decide 和 slice-start。decide 传 team-v2 表示请宿主就「在这个项目启用团队交付协议试用」'
      + '问一次非计时审批，legacy 表示停用（只影响以后新开的片，在途的片不改）；两种都要求 affects 省略或为空、'
      + '不带 waiveDesign 和 replaces，模式没变化就不问也不写。slice-start 只接受 team-v2，表示这一片从未真实开工、'
      + '显式选择新交付协议开工；其它动作带这个参数会被拒绝。当前工具实例没有安装受信审批能力时，显式传它会被拒绝，'
      + '不会无声降级成普通决定'
  },
  affects: { type: 'array', items: { type: 'string' }, description: '可选：这条决定影响的 Slice 编号' },
  paths: {
    type: 'array',
    items: { type: 'string' },
    description: '可选：工作区相对路径。scope-add 用它在基线里补范围；init / slice-start 用它给直接开始的这一片定范围；'
      + 'skip 跳设计时用它给出实现范围（设计要求分片停下时也可以这么回答）'
  },
  userOwned: {
    type: 'array',
    items: { type: 'string' },
    description: '可选：用户确认是自己的范围外改动（check 用，必须同时给 userQuote）'
  },
  workspaces: {
    type: 'array',
    items: {
      type: 'object',
      additionalProperties: true,
      properties: {
        name: { type: 'string' },
        vcs: { type: 'string', enum: ['git', 'p4'] },
        root: { type: 'string' },
        p4: {
          type: 'object',
          additionalProperties: true,
          properties: {
            client: { type: 'string' },
            port: { type: 'string' },
            user: { type: 'string' }
          }
        },
        pchHeaders: { type: 'array', items: { type: 'string' } },
        build: { type: 'array', items: COMMAND_ITEM },
        tests: { type: 'array', items: COMMAND_ITEM }
      }
    },
    description: '工作区列表，1 到 4 个（init 必填）；每项含 name、vcs（git 或 p4）、root、build、tests，'
      + 'p4 工作区可以再加 p4（client、port、user）和 pchHeaders（预编译头文件名），root 必须是绝对路径'
  },
  decisions: {
    type: 'array',
    items: { type: 'object', additionalProperties: true },
    description: '可选：设计确认时要一起记下的决定列表'
  },
  confirmedItems: {
    type: 'array',
    items: { type: 'object', additionalProperties: true },
    description: '可选：验收时逐条确认的内容'
  },
  highRiskConfirmed: { type: 'boolean', description: '可选：风险等级是高时，必须传 true 表示用户已确认' },
  full: {
    type: 'boolean',
    description: '可选：review-render 要求这一轮审查按全量做；check 表示末次全量验收——忽略 paths 范围过滤，'
      + '但不覆盖用户跳过的 build / test 阶段。被跳过的 build/test 不执行；跳过的检查只采集当前改动'
      + '（passed 为 null），不能当成通过'
  },
  all: { type: 'boolean', description: '可选：一次处理所有已验收的 Slice（submitted 用）' },
  verdicts: {
    type: 'array',
    items: { type: 'object', additionalProperties: true },
    description: '可选（review-verify，仅旧片）：每个还待核实的阻塞项一条结论，形如 [{ id, result, evidence }]，'
      + '必须正好覆盖这一轮还没交结论的那些项：少一条、多一条、同一条写两遍都会被拒。'
      + '已经交过的结论留在问题上，不必重交；一条都不剩时可以不传这个参数。'
      + 'result 四选一：confirmed（自己跑过，复现了，确实要修）、'
      + 'refuted（有证据证明不成立，才关掉；复现不了不算证伪）、'
      + 'downgrade（能复现但后果不严重，降级成 🟡、不再算阻塞项）、'
      + 'unverified（测不了或条件不足：保留问题、记进模块待办、报告里明示未核实，不自动驳回）；'
      + 'evidence 必填且不能是空串，写实际跑的命令、输出、缺的环境或确切的代码位置。'
      + '新片（reviewFlow=2）不接手写 verdicts：技术结论来自 Reviewer 已收件的证据，'
      + '必要时由插件派 Designer 技术裁决，直接调用 review-verify 按插件提示推进即可'
  },
  choices: {
    type: 'object',
    additionalProperties: true,
    properties: {
      generation: { type: 'integer', required: true },
      candidateId: { type: 'string', required: true },
      part: { type: 'string', required: true },
      round: { type: 'integer', required: true },
      evidenceVersion: { type: 'string', required: true },
      items: {
        type: 'array',
        required: true,
        items: {
          type: 'object',
          additionalProperties: true,
          properties: {
            groupId: { type: 'string', required: true },
            outcome: { type: 'string', enum: ['fix', 'accept', 'backlog'], required: true },
            reason: { type: 'string', required: true }
          }
        }
      }
    },
    description: '可选（review-verify，只用于走团队交付协议的新片）：一次提交当前轮全部待选普通组的取舍。'
      + '只收对象 { generation, candidateId, part, round, evidenceVersion, items }，'
      + '每项只收 { groupId, outcome, reason }；outcome 只能是 fix、accept 或 backlog，reason 不能为空。'
      + '必须正好覆盖本轮全部待选普通组：漏组、重复、混入硬项/缺证/争议/线索、旧轮、错候选或旧证据版、'
      + '多余字段、空理由都整批拒绝。fix 只记承诺，accept 是接受现状（不是已修或误报），backlog 写可追踪待办；'
      + '决定人、时间和来源由服务端记录，不能由参数提供；同一批重送不重复写，改值拒绝。'
      + 'choices 只用于 review-verify，且不能和 verdicts、receipt、resultPath 等旁路同传'
  },
  redispatch: {
    type: 'boolean',
    description: '可选（review-verify）：只在已派发但还没收件的 Designer 技术裁决上，显式请求换一份新的派发凭据。'
      + '必须先确认原来的任务已经停下（外部 one-shot 失败后没有别的路）；仍按一次派发计入预算。'
      + '新片由插件按回执/裁决推进时用，不需要新增动作'
  },
  issueOutcomes: {
    type: 'array',
    items: { type: 'object', additionalProperties: true },
    description: '可选：每个问题怎么处理（resolve 用），形如 [{ id, outcome }]，outcome 是 fix、user-rejected 或 backlog；'
      + '这是你逐条裁决，只加修复轮次不算裁决：没给结论的阻塞项在 resolve 之后仍要先核实'
  },
  addFixRounds: { type: 'integer', description: '可选：给这一段加几轮修复次数（resolve 用）' },
  addDispatches: { type: 'integer', description: '可选：给这一段加几次派发次数（resolve 用）' },
  leakExceptions: {
    type: 'array',
    items: { type: 'string' },
    description: '可选：编号检查要跳过的例外（decide 用），写包含编号的完整写法；不能直接写编号本身'
  },
  run_in_background: {
    type: 'boolean',
    description: '可选：编译和测试在后台跑（check 用），默认在前台跑；跑完会通知你'
  },
  evidenceKind: {
    type: 'string',
    enum: ['build', 'test', 'screenshot', 'capture', 'manual'],
    description: '证据种类（evidence-add 必填）：编译、测试、截图、抓帧、手动证据'
  },
  name: {
    type: 'string',
    description: '工作区里 external: true 的那一项的名字（evidence-add 登记编译或测试时必填）'
  },
  by: {
    type: 'string',
    enum: ['lead', 'user'],
    description: '证据是谁给的（evidence-add 必填）：Lead 转交 / 用户手动'
  },
  passed: { type: 'boolean', description: '外部编译或测试是否通过（evidence-add 用）' },
  output: { type: 'string', description: '外部编译或测试的原始输出（evidence-add 用，by: lead 时必填）' },
  files: {
    type: 'array',
    items: { type: 'string' },
    description: '截图或抓帧文件的绝对路径列表（evidence-add 用）'
  },
  caption: { type: 'string', description: '截图或抓帧画的是什么、改前还是改后（evidence-add 用）' },
  source: { type: 'string', description: '可选：证据的来源说明（evidence-add 用）' },
  op: {
    type: 'string',
    enum: ATTEMPT_OPS,
    description: '交付尝试记录的动作（delivery-attempt 必填）：register 登记一次派发、started 记录宿主确认的启动、'
      + 'receive 收一次产物、cancel 关闭一次尝试、reconcile 按记录重建视图；'
      + 'started 和 receive 只认宿主给出的运行身份，拿不出就分别按「不明」和「待核实」处理，不去猜'
  },
  taskId: {
    type: 'string',
    description: '交付任务编号（delivery-attempt 的 register 必填）：同一目标延续用同一个编号，重新派发换尝试编号而不换任务编号'
  },
  attemptId: {
    type: 'string',
    description: '交付尝试编号（delivery-attempt 的 started / receive / cancel 必填，reconcile 可选）：'
      + '由插件在登记时生成，重试不要自己造号'
  },
  requestId: {
    type: 'string',
    description: '这次登记的重试键（delivery-attempt 的 register 必填）：同一个键重试会复用原来的尝试编号，'
      + '内容不一致会被拒绝'
  },
  role: { type: 'string', description: '可选（delivery-attempt 的 register）：这次派发给哪个角色，例如 tasker / reviewer / designer' },
  stage: {
    type: 'string',
    description: '可选（delivery-attempt 的 register）：这次派发属于哪一步。不传就按这一片当前状态推出'
      + '（design / implementation / fix / review / recheck / verify）；传了必须和推出的相符'
  },
  part: { type: 'string', description: '可选（delivery-attempt 的 register）：这次派发属于哪一段；不分段的片不传' },
  round: { type: 'integer', description: '可选（delivery-attempt 的 register）：这次派发属于第几轮；没有轮次就不传' },
  taskBookPath: {
    type: 'string',
    description: '可选（delivery-attempt 的 register）：这次派出的任务书绝对路径；传了就按文件实际字节核对指纹；'
      + '两个参数要么都传、要么都不传'
  },
  taskBookSha12: {
    type: 'string',
    description: '可选（delivery-attempt 的 register）：这次任务书字节 SHA-256 的前 12 位小写十六进制；'
      + '传了就按文件实际字节核对指纹；两个参数要么都传、要么都不传'
  },
  session: {
    type: 'string',
    description: '可选（delivery-attempt 的 register）：登记这次尝试的会话；必须是调用这次动作的会话，'
      + '别的会话会被拒绝，取不到调用方时才用这个参数'
  },
  channel: { type: 'string', description: '可选（delivery-attempt 的 register）：这次派发的渠道，默认 builtin，外部 CLI 用 external' }
}

const OUTPUT_SCHEMA = { type: 'object', additionalProperties: true }

let toolStatus = { ok: false, reason: 'not attempted' }

/** Snapshot of the last registration attempt, for diagnostics and logging. */
export function sliceModuleToolStatus() {
  return { ...toolStatus }
}

/** Handlers owned by this file and the Slice flow module. */
function defaultHandlers() {
  return {
    init,
    status,
    decide,
    'outline-ingest': outlineIngest,
    'outline-approve': outlineApprove,
    skip, unskip, upgrade,
    'slice-start': sliceStart,
    'design-ingest': designIngest,
    'design-confirm': designConfirm,
    'scope-add': scopeAdd,
    check,
    'review-render': reviewRender,
    'review-ingest': reviewIngest,
    'review-verify': reviewVerify,
    'review-recover': reviewRecover,
    resolve,
    report,
    accept,
    submitted,
    close,
    abandon,
    replan,
    'evidence-add': evidenceAdd,
    'delivery-attempt': deliveryAttempt,
    revert
  }
}

/** Call a factory when it is a function, otherwise return the value as is. */
function resolveValue(factory, fallback) {
  if (typeof factory === 'function') return factory()
  return factory === undefined ? fallback : factory
}

/**
 * The dispatch watch table of the module this call works on. A document that cannot be read only means
 * there is nothing to remind the Lead about: the check may never turn an action into a failure.
 * @param moduleDir - the module directory this call resolved
 * @param config - plugin config
 * @param now - clock value from the tool context
 * @returns `dispatchWatchReportOf()` result, empty when the module has no readable document yet
 */
async function watchReportOf(moduleDir, config, now) {
  try {
    const module = await readModule(moduleDir)
    return { report: dispatchWatchReportOf(module, config, now), module }
  } catch {
    return { report: { limit: 0, watches: [], overdue: [] }, module: null }
  }
}

/**
 * Put the overdue banner in front of an answer. The watch table is read after the action ran, so an
 * action that has just taken a result back never reports the delivery it cleared as still silent.
 * Nothing is dispatched or cancelled here: the banner only tells the Lead what to do.
 * @param answer - the action result
 * @param moduleDir - the module directory this call resolved
 * @param context - action context (`config`, `now`)
 * @param observe - optional `{ metrics, preModule, action, getNotifiedRevision }` reusing the
 *   pre-action and post-action reads for uninstrumented handlers without extra disk I/O
 * @returns the same result with `overdue` set and the banner at the top, or the result untouched
 */
async function withOverdueDispatch(answer, moduleDir, context, observe = null) {
  if (answer === null || typeof answer !== 'object') return answer
  const { report, module: postModule } = await watchReportOf(moduleDir, context.config, context.now())
  if (observe !== null && postModule !== null && observe.preModule !== null
    && postModule.revision !== observe.preModule.revision
    && observe.getNotifiedRevision() < postModule.revision) {
    try {
      observe.metrics.onModuleCommitted?.({
        moduleDir,
        preModule: observe.preModule,
        postModule,
        at: context.now(),
        action: observe.action
      })
    } catch {
      /* non-blocking observer errors must never alter tool execution */
    }
  }
  if (report.overdue.length === 0) return answer
  const first = report.overdue[0]
  const banner = report.overdue.map((item) => dispatchOverdueText(item, report.limit)).join('\n')
  const text = typeof answer.text === 'string' ? answer.text : ''
  return {
    ...answer,
    // The Lead often reads only the first lines, so the banner goes first; the field repeats the same
    // facts for a caller that wants them without parsing the sentence.
    overdue: { role: first.role, name: first.name, minutes: first.minutes, part: first.part, round: first.round },
    text: text === '' ? banner : `${banner}\n\n${text}`
  }
}

/**
 * Merge a refused progress hand-off into an action's own answer.
 *
 * A final re-verification that refused inside the supervisor wrote nothing and applied no skip, so the
 * action's own answer stays exactly as it is - including a dispatch it already prepared. Only the
 * refusal and its reason are added, and they are never gated on `changed`: a refusal reports
 * `changed: false` precisely because nothing was written.
 * @param answer - the action's own answer
 * @param progressed - what the progress supervisor returned
 * @returns the answer with the refusal and its reason, or the answer itself when nothing was refused
 */
function withAdvanceBlocked(answer, progressed) {
  if (answer === null || typeof answer !== 'object') return answer
  const blocked = Array.isArray(progressed?.blocked) ? progressed.blocked : []
  if (blocked.length === 0) return answer
  const note = typeof progressed.text === 'string' && progressed.text !== '' ? progressed.text : ''
  const text = typeof answer.text === 'string' ? answer.text : ''
  return {
    ...answer,
    advanceBlocked: blocked,
    ...(note === '' ? {} : { text: text === '' ? note : `${note}\n\n${text}` })
  }
}

/**
 * Build the `slice_module` tool.
 * @param options - host supplies `pluginRoot`, config/teams/tools/schedule factories and an optional
 *   clock; `p4` is the test seam that replaces the p4 command line; `deliveryPilot` is the isolated
 *   test seam of the delivery protocol (never a request parameter, never an environment variable);
 *   `submissionIdentity` is the host seam that answers who really handed a result in, for the delivery
 *   protocol (`{ channel, moduleDir, sliceId, part, round, check, resultPath }` → reviewer name or null);
 *   neither seam is a request parameter and neither is read from the environment
 *   `deliveryAttemptStart` is the optional host seam that answers whether one delivery attempt really
 *   started (`{ moduleDir, sliceId, taskId, attemptId, op }` → `'started'` / `'not-started'` /
 *   `'unknown'`, or `{ state, run }` with the run identity the host saw). It is never installed by the
 *   plugin itself: a regular session has no witness, so every start is judged unknown and the
 *   reservation stays; only an isolated exercise or an explicit future host wiring passes it in
 *   `deliveryAuthorization` is the optional host seam that judges a delivery write against the caller and
 *   the root the host saw, the normalized project/module, the Slice, plan generation, policy and the
 *   effective authorization record (`facts` → `'authorized'` / `'unauthorized'` / `'unknown'`). It has to
 *   be synchronous and free of side effects because the same judgement runs inside the module write.
 *   A regular session installs none, so every delivery write is refused as unverifiable.
 *   `deliveryPolicyAuthorization` is the optional host seam that judges one policy update that reaches
 *   outside the original approval (changed project rules, commands or risk): it binds the same module,
 *   plan generation, Slice, previous policy ID, exact next policy ID and the module revision the write
 *   replaces, and returns `'authorized'` / `'unauthorized'` / `'unknown'`. A regular session installs
 *   none, so any policy change beyond a verifiable first match is refused instead of refreshed.
 *   `deliveryExternal` is the optional external-channel adapter of the same isolated exercise: the
 *   trusted composition that installs it also hands it to `external_agent_run`, and a registration of
 *   an external dispatch is then bound to that dispatch. A regular session passes none, so a
 *   `channel: external` registration or receipt is refused instead of being recorded as a built-in
 *   delivery; old-flow Slices and plain direct external calls are unaffected.
 *   `deliveryArtifactProvenance` is the optional host seam that answers whether one handed-in result is
 *   the original the host saw that attempt's run publish (`facts` → `'matched'` / `'mismatch'` /
 *   `'unknown'`). A regular session installs none, so a result stays pending instead of being booked
 *   from a file that merely sits at the registered destination
 *   `deliveryWriteEvidence` is the optional host seam that observes the actual write boundary of a
 *   built-in dispatch (permissions, tools, real write roots, output/cache, probes and release facts)
 *   when another writer may share the module's write area. A regular session installs none, so a
 *   second writer is refused instead of being admitted by a caller claim or a team-board entry
 *   `deliveryIntegrationEvidence` is the optional trusted host seam that proves several received
 *   same-step branches really were integrated into this exact check snapshot. A regular session installs
 *   none, so a delivery standing for more than one executor is refused instead of being treated as a
 *   merge from file names, timestamps or a self-reported marker
 *   `deliveryGuidance` is the optional trusted construction seam of that same isolated exercise: it
 *   answers the structured minimum-guidance fields and verified situation facts for one Tasker
 *   dispatch (`facts` → `{ guidance, facts }`). It is never a request parameter and a regular session
 *   installs none, so production rows can only come from the formal records and missing fields stop the
 *   dispatch instead of being filled with a template; the seam may add missing structured fields or
 *   verified stop facts but can never lower the frozen policy risk or override a recorded requirement
 *   `deliveryRoute` is the optional trusted route seam of the isolated pilot: the trusted composition
 *   builds it from its route classification plus the host's real tool/model-selection services. The
 *   receipt path asks it for the actual route observations and current permission snapshot; without it
 *   a receipt cannot be accepted as a compliant route result
 *   `deliveryChoice` is the optional trusted host approval seam: an object whose `ask(request)` follows
 *   the host `userQuestions.ask` contract for one non-timed approval question. Only the trusted
 *   composition that builds this tool can install it; no request field, environment variable,
 *   instruction or role can turn it on. A regular installation passes none, so a V2 contract stop cannot
 *   be released from a bare `affects` decision; the stop stays in place instead of being cleared.
 *   `deliveryOriginalEvidence` is the optional trusted execution-record seam of the controlled run: it
 *   answers the registered original execution of one external verification command (run identity, real
 *   runner, command, exit status, trusted clock, artifacts and the registration root of the originals).
 *   It is never a request parameter, never read from the environment and never installed by the
 *   plugin's own registration, so a regular session can only be refused instead of turning a
 *   self-reported result into a controlled run
 *   `deliveryMeasurement` is the optional trusted measurement seam of the same controlled run: it
 *   answers the frozen measurement rule identity before any run exists (`phase: 'freeze'`) and the
 *   frozen rule bytes plus the registered pair of the current candidate at measurement time
 *   (`phase: 'measure'`). It is never a request parameter and never installed by the plugin's own
 *   registration, so a regular session has no measurement requirement at all
 *   `deliveryStrongReview` is the optional trusted seam of the independent strong review: it answers the
 *   facts of one built-in review hand-over (`{ channel, moduleDir, sliceId, part, round, check,
 *   resultPath, resultSha12, participantNames }` → `{ scope, stage, identityRef, run, participants,
 *   reads, requiredReads, originals }` or null). Only the trusted composition that builds this tool can
 *   install it, and only the plugin writes what it answers into the review record. A regular session
 *   installs none, so no round carries strong facts and a high-risk policy keeps its strong gap.
 *   `deliveryConsent` is the separate trusted host approval seam of the project trial consent: an
 *   object whose `ask(request)` follows the same host `userQuestions.ask` contract for one non-timed
 *   approval question, bound to the calling agent, its signal and this call's id. Only the trusted
 *   composition that builds this tool can install it, and a regular installation passes none, so an
 *   explicit `deliveryMode` is refused instead of being recorded as if the user had agreed.
 * @returns `{ definition }` in the author-facing schema dialect
 */
export function createSliceModuleTool({
  pluginRoot,
  getConfig,
  getTeams,
  getTools,
  getJobs,
  getSchedule,
  getSubagents,
  p4,
  p4Trusted,
  now,
  clock: customClock,
  metrics,
  deliveryPilot,
  deliveryChoice,
  deliveryConsent,
  deliveryExternal,
  submissionIdentity,
  deliveryStrongReview,
  deliveryAttemptStart,
  deliveryAuthorization,
  deliveryPolicyAuthorization,
  deliveryArtifactProvenance,
  deliveryWriteEvidence,
  deliveryIntegrationEvidence,
  deliveryGuidance,
  deliveryRoute,
  deliveryOriginalEvidence,
  deliveryMeasurement,
  handlers
} = {}) {
  const table = { ...defaultHandlers(), ...(handlers ?? {}) }
  const clock = typeof now === 'function' ? now : () => new Date().toISOString()
  // Only the trusted composition that builds this tool can install the approval seam; no request can
  // turn it on. A regular installation passes none, so no contract stop is released by a bare decision.
  const choiceService = deliveryChoice !== null && typeof deliveryChoice === 'object'
    && !Array.isArray(deliveryChoice) && typeof deliveryChoice.ask === 'function'
    ? deliveryChoice
    : undefined
  // The project trial consent uses its own trusted approval seam, so the existing contract-stop
  // release keeps exactly the behaviour it has.
  const consentService = deliveryConsent !== null && typeof deliveryConsent === 'object'
    && !Array.isArray(deliveryConsent) && typeof deliveryConsent.ask === 'function'
    ? deliveryConsent
    : undefined
  // The project-trial parameter is only published by an instance that can really honour it: without
  // the trusted consent seam an explicit `deliveryMode` is refused, so the ordinary registration must
  // not advertise a switch it cannot serve. A request that still sends it keeps being refused.
  const exposedParameters = consentService === undefined
    ? Object.fromEntries(Object.entries(PARAMETERS).filter(([key]) => key !== 'deliveryMode'))
    : PARAMETERS

  async function execute(params = {}, exec = {}) {
    const action = typeof params.action === 'string' ? params.action : ''
    if (!ACTION_NAMES.includes(action)) {
      throw new Error(`slice_module：参数 action 必须是 ${ACTION_NAMES.join(' / ')} 之一`)
    }
    const handler = table[action]
    if (typeof handler !== 'function') {
      throw new Error(`slice_module：动作 ${action} 这个动作还没有实现`)
    }
    const rawMetrics = resolveValue(metrics, undefined)
    let closedCheckModule = null
    let notifiedRevision = 0
    const trackedMetrics = rawMetrics
      ? {
        onModuleCommitted: (payload) => {
          const prevNotified = notifiedRevision
          const postRev = payload?.postModule?.revision
          if (Number.isSafeInteger(postRev) && postRev > notifiedRevision) notifiedRevision = postRev
          const preRev = payload?.preModule?.revision
          const effectivePayload = closedCheckModule !== null
            && prevNotified <= closedCheckModule.revision
            && Number.isSafeInteger(preRev)
            && preRev > closedCheckModule.revision
            ? { ...payload, preModule: closedCheckModule }
            : payload
          return rawMetrics.onModuleCommitted?.(effectivePayload)
        },
        recordExecutions: (...args) => rawMetrics.recordExecutions?.(...args),
        recordLeadWork: (...args) => rawMetrics.recordLeadWork?.(...args),
        recordArtifacts: (...args) => rawMetrics.recordArtifacts?.(...args),
        registerRoleDispatch: (...args) => rawMetrics.registerRoleDispatch?.(...args),
        recordRounds: (...args) => rawMetrics.recordRounds?.(...args),
        clearModule: (...args) => rawMetrics.clearModule?.(...args)
      }
      : undefined
    const context = {
      exec,
      config: resolveValue(getConfig, {}),
      // Live availability readers for the last synchronous gate of an unpublished registration. The
      // entry snapshot above stays in force for ordinary checks, so started attempts and original
      // receipts are never retroactively refused because a later preference snapshot replaced it.
      currentConfigOf: typeof getConfig === 'function' ? getConfig : undefined,
      currentToolsOf: typeof getTools === 'function' ? getTools : undefined,
      teams: resolveValue(getTeams, undefined),
      tools: resolveValue(getTools, undefined),
      jobs: resolveValue(getJobs, undefined),
      // The host scheduler is optional on purpose: a host without it keeps every passive reminder this
      // tool has always had, and a dispatch is never refused because the at-a-time reminder is missing.
      schedule: resolveValue(getSchedule, undefined),
      // The host's own session service: the delivery protocol asks it who really calls, never the
      // request. A host without it leaves that question unanswerable, which the protocol treats as a stop.
      subagents: resolveValue(getSubagents, undefined),
      p4: resolveValue(p4, undefined),
      // The trusted verifiers of the strict P4 read: only a caller that builds the tool itself can
      // install them, and without them an empty opened table and a missing `#have` stay unproven.
      p4Trusted: resolveValue(p4Trusted, undefined),
      pluginRoot,
      now: clock,
      clock: resolveValue(customClock, undefined),
      metrics: trackedMetrics,
      // The isolated exercise of the delivery protocol: only a caller that builds the tool itself can
      // turn it on, so no request can opt itself into a protocol the host has not opened.
      deliveryPilot: deliveryPilot === true,
      // The separate trusted approval seam of the V2 contract-stop release. Only the host builder can
      // install it; without it a bare affects decision cannot clear a contract stop.
      deliveryChoice: choiceService,
      // The trusted approval seam of the project trial consent; without it an explicit `deliveryMode`
      // is refused instead of being written as an ordinary decision.
      deliveryConsent: consentService,
      // The external-channel adapter of the same isolated exercise: it holds the volatile publication
      // credential and the trusted project-authorization judgement the external tool also uses. A
      // regular installation passes none, so an external dispatch is never accounted by guess.
      deliveryExternal: deliveryExternal !== null && typeof deliveryExternal === 'object'
        ? deliveryExternal
        : undefined,
      // Who really handed a result in cannot come from the request: the child's answer proves which file
      // it wrote, never who wrote it. The host that saw the hand-over answers this seam instead, so an
      // unattested round is recorded without a reviewer instead of with the planned dispatch name.
      submissionIdentity: typeof submissionIdentity === 'function' ? submissionIdentity : undefined,
      // The same boundary for dispatch start: only the host that saw the dispatch may answer whether it
      // really started, and a host that cannot answer leaves the reservation in place.
      deliveryAttemptStart: typeof deliveryAttemptStart === 'function' ? deliveryAttemptStart : undefined,
      // The trusted facts of one built-in review hand-over (stable identity, real run, actual reads).
      // Without it no round carries strong facts, so a high-risk policy keeps its strong-review gap.
      strongReviewFacts: typeof deliveryStrongReview === 'function' ? deliveryStrongReview : undefined,
      // Who is authorized to book work for this project cannot come from the request either: the host
      // judges the real caller and root against the project, the Slice, the plan and the policy. The
      // judgement has to be synchronous because the module write calls it again inside the lock.
      deliveryAuthorization: typeof deliveryAuthorization === 'function' ? deliveryAuthorization : undefined,
      // Whether one policy change outside the original approval is authorized is likewise a host fact,
      // judged synchronously against the exact previous and next policy, Slice, plan and revision.
      deliveryPolicyAuthorization: typeof deliveryPolicyAuthorization === 'function'
        ? deliveryPolicyAuthorization
        : undefined,
      // Whether these exact bytes were really published by this execution is a host record, not a
      // property of the file: without that seam a receipt stays pending and never becomes a result.
      deliveryArtifactProvenance: typeof deliveryArtifactProvenance === 'function'
        ? deliveryArtifactProvenance
        : undefined,
      // How this dispatch could write is observed by the trusted host, never taken from request flags
      // such as `isolated` or `readOnly`: without that seam a second writer in the same write area is
      // refused, and a read-only parallel run needs the host to prove the actual permissions and tools.
      deliveryWriteEvidence: typeof deliveryWriteEvidence === 'function' ? deliveryWriteEvidence : undefined,
      // Whether several branches were really integrated into this snapshot is a trusted host fact: without
      // it a multi-executor delivery is refused instead of inferring a merge from file names or clocks.
      deliveryIntegrationEvidence: typeof deliveryIntegrationEvidence === 'function'
        ? deliveryIntegrationEvidence
        : undefined,
      // Structured minimum guidance and verified stop facts come from the trusted composition, never
      // from the model request. Without it the entries still assemble what the formal records hold and
      // stop on the missing fields; the seam can only add, never lower the risk or rewrite a record.
      deliveryGuidance: typeof deliveryGuidance === 'function' ? deliveryGuidance : undefined,
      // The trusted route seam of the isolated pilot: holder of the capability classification and the
      // actual route evidence; a regular installation passes none, so no receipt passes route proof.
      deliveryRoute: deliveryRoute !== null && typeof deliveryRoute === 'object'
        ? deliveryRoute
        : undefined,
      // The trusted execution-record seam of one external verification command: it answers the
      // registered original execution (runner, command, exit status, trusted clock, artifacts and the
      // registration root of the originals). Only the composition that builds this tool can install
      // it, and the plugin's own registration never does, so a regular session cannot turn a
      // self-reported result into a controlled run.
      deliveryOriginalEvidence: typeof deliveryOriginalEvidence === 'function'
        ? deliveryOriginalEvidence
        : undefined,
      // The trusted measurement registration seam: it answers the frozen rule identity at the start of a
      // Slice and the frozen rule bytes plus the registered pair at measurement time. Only the
      // composition that builds this tool can install it, so a regular session carries no measurement.
      deliveryMeasurement: typeof deliveryMeasurement === 'function' ? deliveryMeasurement : undefined
    }
    if (action !== 'init' && typeof params.primaryWorkspace === 'string' && params.primaryWorkspace.trim() !== '') {
      throw new Error('slice_module：参数 primaryWorkspace 只用于 init')
    }
    // Only the two actions that own the project trial mode accept the parameter; every other action
    // would otherwise ignore it silently and look like it accepted a mode change.
    if (params.deliveryMode !== undefined && params.deliveryMode !== null
      && action !== 'decide' && action !== 'slice-start') {
      throw new Error('slice_module：参数 deliveryMode 只用于 decide（启用或停用项目试用）'
        + `和 slice-start（显式选择新交付协议开工），这次动作是 ${action}；没有接受这个参数，也没有改状态`)
    }
    // A choice batch is only ever read by `review-verify`; every other action would otherwise ignore it
    // silently and look like it accepted ordinary-group choices.
    if (params.choices !== undefined && action !== 'review-verify') {
      throw new Error(`slice_module：参数 choices 只用于 review-verify 的普通组取舍，这次动作是 ${action}；没有接受这个参数，也没有改状态`)
    }
    // How the call named the module directory decides which consistency checks init runs.
    const moduleDirSource = typeof params.moduleDir === 'string' && params.moduleDir.trim() !== ''
      ? 'moduleDir'
      : (typeof params.projectRoot === 'string' && params.projectRoot.trim() !== '' ? 'projectRoot' : 'init')
    // One place turns `module` or `moduleDir` into the directory every action works with; the actions
    // themselves keep reading `moduleDir` exactly as before.
    const call = { ...params, moduleDir: await resolveModuleDir(params, context.config) }
    // One spelling of the Slice id is used by the gates and by the action itself: a padded id would let
    // the gate read one Slice and the write land on another.
    if (typeof call.sliceId === 'string') call.sliceId = call.sliceId.trim()
    // A finished module does not go on being developed. Only reading its state, restarting it, closing it
    // and registering an already-made commit stay available; anything that advances work has to go through
    // `replan` first, which archives the old plan instead of mixing two plans in one document.
    const CLOSED_ALLOWED_ACTIONS = ['init', 'status', 'close', 'replan', 'submitted', 'revert']
    if (!CLOSED_ALLOWED_ACTIONS.includes(action)) {
      try {
        closedCheckModule = await readModule(call.moduleDir)
        if (typeof closedCheckModule?.closedAt === 'string' && closedCheckModule.closedAt !== '') {
          throw new Error(`${'slice_module：'}这个模块已经结束（${closedCheckModule.closedAt}）；`
            + '要继续开发请用 replan 重新规划，只看状态用 status')
        }
      } catch (error) {
        if (/^slice_module：这个模块已经结束/.test(String(error?.message ?? ''))) throw error
        // A module that cannot be read here is the action's own error to report.
      }
    }
    // A Slice whose dependency ended without delivering (taken back or given up) must not keep advancing on
    // the strength of the user's old decision. Reading the module here, before the action runs, gives every
    // advancing action the same sentence: talk to the user, then `resolve` to stop waiting for those
    // dependencies, or `abandon` / `replan`.
    const DEPENDENCY_GATED_ACTIONS = [
      'design-ingest', 'design-confirm', 'check', 'review-render', 'review-ingest', 'review-verify', 'report',
      'delivery-attempt'
    ]
    // Only registering a dispatch needs the start prerequisites. Taking a receipt for an attempt this
    // record already holds, settling it and rebuilding the view close or repair work that already
    // happened, so a dependency that was taken back must not block them.
    const startGated = action === 'delivery-attempt'
      ? typeof params.op === 'string' && params.op.trim() === 'register'
      : true
    if (startGated && DEPENDENCY_GATED_ACTIONS.includes(action) && typeof call.sliceId === 'string') {
      try {
        const doc = await readModule(call.moduleDir)
        // One implementation of the dependency rule: the delivery action runs the same judgement again
        // inside its write, so a dependency taken back after this entrance check still stops it.
        const problem = dispatchDependencyProblemOf(doc, call.sliceId)
        if (problem !== null) throw new Error(`${'slice_module：'}${problem}`)
        // A dependency whose P4 delivery no longer matches its last check is not an intact delivery
        // either, and a Slice that already started never passes `slice-start` again: the same re-proof
        // runs here for the actions that advance it. The work tree of the dependency is not compared,
        // because this Slice may already carry its own legitimate changes. Nothing is written when
        // this stops the action.
        await assertDispatchDependenciesIntact(call.moduleDir, doc, call.sliceId, context)
      } catch (error) {
        if (/^slice_module：/.test(String(error?.message ?? ''))) throw error
        // A module that cannot be read here is the action's own error to report.
      }
    }
    // A Slice that already runs the delivery protocol in a P4 workspace never falls back to the old P4
    // path: the call stops here, before the action runs, so no P4 command is sent at all.
    if (typeof call.sliceId === 'string' && call.sliceId.trim() !== '') {
      try {
        const doc = await readModule(call.moduleDir)
        const problem = p4EntryRefusalOf(doc, call.sliceId, context, { action, params })
        if (problem !== null) throw new Error(`${'slice_module：'}${problem}`)
      } catch (error) {
        if (/^slice_module：/.test(String(error?.message ?? ''))) throw error
        // A module that cannot be read here is the action's own error to report.
      }
    }
    // A skip the user registered earlier is applied the moment its stage becomes due. The progress
    // supervisor runs around the action instead of inside each stage action, so one place owns the
    // status hand-off and the stage actions keep writing only what they really produced.
    const advanceOptions = {
      sliceId: typeof call.sliceId === 'string' && call.sliceId.trim() !== '' ? call.sliceId.trim() : null
    }
    // `preview` is the one call that must not change anything at all: it answers a question about the
    // alignment only, so the supervisor is not run around it either.
    const previewOnly = action === 'slice-start' && params.preview === true
    // `delivery-attempt` only records dispatches and their receipts: it is not a stage, so the progress
    // supervisor must not run around it and no skip may be applied because of it.
    const nonAdvancing = action === 'delivery-attempt'
    // A choice batch is one complete decision of the Lead over the current ordinary groups. A real batch
    // advances due skip rules inside its own write, so the progress supervisor below finds nothing left
    // to do and adds no second version. A replayed/no-op batch (`changed:false`) is different: it must
    // not consume a pending skip or write anything, so the supervisor is skipped for that reply only.
    // The overdue banner is still shown by `withOverdueDispatch` below (display only).
    const choicesCall = action === 'review-verify' && params.choices !== undefined
    // A final re-verification that refused inside the supervisor wrote nothing and applied no skip, so its
    // reason has to be said in the answer instead of being dropped. `status` runs the supervisor before
    // its summary, so that refusal is carried over to the answer that is built afterwards.
    let statusBlocked = null
    if (!previewOnly && !nonAdvancing && action === 'status') {
      // `status` renders the state, so it is advanced before the summary is built.
      const before = await advanceSkipped(call.moduleDir, advanceOptions, context)
      if (Array.isArray(before?.blocked) && before.blocked.length > 0) statusBlocked = before
    }
    let answer = await handler(call, { ...context, moduleDirSource })
    if (statusBlocked !== null) answer = withAdvanceBlocked(answer, statusBlocked)
    const choicesReplay = choicesCall && answer !== null && typeof answer === 'object' && answer.changed === false
    if (!previewOnly && !nonAdvancing && !choicesReplay && action !== 'status' && answer !== null && typeof answer === 'object') {
      const progressed = await advanceSkipped(call.moduleDir, advanceOptions, context)
      if (Array.isArray(progressed?.blocked) && progressed.blocked.length > 0) {
        // Nothing was written and no skip was applied, so the action's own answer - including a dispatch
        // it already prepared - is still the truth; only the refusal and its reason are added.
        answer = withAdvanceBlocked(answer, progressed)
      } else if (progressed.changed && typeof progressed.text === 'string' && progressed.text !== '') {
        const text = typeof answer.text === 'string' ? answer.text : ''
        // The action answered before the supervisor applied a skip that became due, so the next step in
        // that answer may already be over. The note goes first and says which one to trust, so the Lead
        // is never pointed at a dispatch or a stage that is skipped now.
        const lead = `${progressed.text}\n（这次动作返回时写的下一步可能已经过时；以上面的进度衔接为准）`
        // A dispatch this action had already prepared is not handed out any more: the progress note is
        // the real state, so its hand-off fields would point at a child the skip just voided.
        answer = {
          ...answer,
          ...(answer.handoff === undefined && answer.dispatchMessage === undefined
            ? {}
            : { handoff: null, dispatchMessage: null, dispatchHint: null }),
          progress: {
            changedSlices: Array.isArray(progressed.slices) ? progressed.slices : []
          },
          text: text === '' ? progressed.text : `${lead}\n\n${text}`
        }
      }
    }
    const observe = rawMetrics && !previewOnly && !nonAdvancing && !CLOSED_ALLOWED_ACTIONS.includes(action)
      ? {
        metrics: rawMetrics,
        preModule: closedCheckModule,
        action,
        getNotifiedRevision: () => notifiedRevision
      }
      : null
    return withOverdueDispatch(answer, call.moduleDir, context, observe)
  }

  return {
    definition: {
      name: SLICE_MODULE_TOOL,
      description: '维护 Slice 模块的状态文件 module.json，并生成给人看的 module.md；按 action 执行模块级和 Slice 流程动作',
      parameters: exposedParameters,
      output: {
        schema: OUTPUT_SCHEMA,
        render: (args, value) => {
          const text = String(value?.text ?? '')
          const pending = value?.pendingChoices
          // The response field stays on the value for programmatic callers, but the model only sees the
          // rendered text. A response that carries the read-only pending-choice list renders it as one
          // compact JSON block (complete, no truncation, no default outcome); legacy responses render
          // exactly their old text.
          if (pending === null || typeof pending !== 'object' || Array.isArray(pending)) {
            return [{ type: 'text', text }]
          }
          const label = '普通组取舍清单（完整、不截断、无默认选择；可直接据此组批）：'
          const list = `${label}\n${JSON.stringify(pending)}`
          return [{ type: 'text', text: text === '' ? list : `${text}\n\n${list}` }]
        }
      },
      execute
    }
  }
}

/**
 * Register `slice_module` with the host tool registry.
 * Registration never probes team/tool services; failures only record the reason.
 * @param ctx - Cordis context providing `tools.register` and `get`
 * @param options - `pluginRoot`, the config factory, and the optional host seams of an explicitly
 *   installed isolated delivery pilot (`deliveryPilot`, `deliveryAttemptStart`, `deliveryArtifactProvenance`,
 *   `deliveryAuthorization`, `deliveryExternal`, `deliveryWriteEvidence`, `deliveryIntegrationEvidence`,
 *   `deliveryRoute`).
 *   The default plugin passes none, so no delivery record is written, every start is unknown, no
 *   reservation is spent or released on a guess, a second writer in the same write area is refused, and
 *   a delivery standing for several branches is not treated as integrated by guess. The project trial
 *   consent seam (`deliveryConsent`) is not passed here either, so an explicit `deliveryMode` is
 *   refused in a regular installation instead of being recorded as an ordinary decision.
 * @returns a disposer; a no-op when registration fails
 */
export function registerSliceModuleTool(ctx, {
  pluginRoot, getConfig, metrics, deliveryPilot, deliveryExternal, deliveryAttemptStart,
  deliveryArtifactProvenance, deliveryAuthorization, deliveryWriteEvidence, deliveryIntegrationEvidence,
  deliveryRoute
} = {}) {
  try {
    const { definition } = createSliceModuleTool({
      pluginRoot,
      getConfig,
      getTeams: () => ctx.get?.('agentTeams'),
      getTools: () => ctx.get?.('tools'),
      getJobs: () => ctx.get?.('jobs'),
      getSchedule: () => ctx.get?.('schedule'),
      getSubagents: () => ctx.get?.('subagents'),
      metrics,
      // The isolated pilot is only opened by the trusted caller that passes its adapter: the plugin's
      // default registration passes none of these, so no delivery write is judged authorized by guess.
      deliveryPilot: deliveryPilot === true,
      deliveryExternal,
      deliveryAttemptStart,
      deliveryArtifactProvenance,
      deliveryAuthorization,
      deliveryWriteEvidence,
      deliveryIntegrationEvidence,
      deliveryRoute
    })
    const dispose = ctx.tools.register(toCanonicalDefinition(definition))
    toolStatus = { ok: true, reason: 'registered' }
    return dispose
  } catch (error) {
    toolStatus = { ok: false, reason: String(error && error.message || error) }
    return () => {}
  }
}
