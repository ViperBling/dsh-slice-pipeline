---
name: slice-pipeline
description: 单 Slice 开发流水线：Lead 逐阶段编排（可插话）或一次跑完；一次只跑一片，下一片由用户触发
whenToUse: 需求已收敛要跑流水线：用户说“跑 slice-pipeline”“先出计划”“做第 N 片”“看第一轮 patch 再给意见”
---

# slice-pipeline —— Slice Pipeline 流水线

**运行模型：一次只跑一片，下一片由用户触发。** 每片独立可回退；没有跨 Slice 循环——循环等于自动开启下一片。

两条路径共用同一套 prompt、规范与角色配置，**不要手写阶段 prompt**：
- **逐阶段（默认）**：`agentDispatchMode='subagent'`，Lead 用 `subagent` / `send_message` 按 ①–⑧ 逐步调用；禁止用 `plan-only` / `slice` 或未渲染的 direct design/review 让 Workflow 执行 Agent。
- **批处理（仅显式选择）**：用户明确要求无人值守且插件配置 `agentDispatchMode='workflow'` 时，才用 `plan-only` / `slice` 或 direct design/review。

## 外部 Agent（可选）
注入 args 的 `externalAgents.<role>.enabled=true` 时：design 改走 `renderDesign:true` → `external_agent_run`（role=designer，promptPath/promptSha12/schema（=render 返回的 outputSchema）/cwd/outDir）→ `codeDesign:{resultPath}`；review 改走 `renderReview:true`（带 `external`）→ `external_agent_run`（role=reviewer）→ `codeReview:{resultPath}`。进度看 BetterSidebar 的 `Claude` tab；失败只报用户、不静默降级；批处理 `plan-only`/`slice` 会直接报错。若 `external_agent_run` 不在工具列表，停下报告注册问题，不要用 `subagent`/`subagent_claude_code` 代跑。**外部 CLI 走 `~/.claude/settings.json`，不是 DSH `routes.designer`；结果带 `external`/`routeSource=claude-cli`，不要把它当成同一 DSH 路由或与既有切片直接对比。**

## 前置检查（每次运行前）
1. `slice_pipeline_run` 可用，且正文末尾有 `## 当前插件配置（由 dsh-slice-pipeline 注入）` 与 ```json args 块。注入块写「未注册」时把原因原样转述；缺注入块或 `workflow` 也不可用时停下，不要换工具硬跑。
2. 走逐阶段前确认 Lead 有 `subagent` / `send_message` / `list_agents`；缺少任一工具就停下报告，不得静默降级 Workflow。确需批处理时，先让用户把 `agentDispatchMode` 改为 `workflow`。

## 运行方式（首选）
- 调用 `slice_pipeline_run`，**只传工具参数**；不要读脚本、不要读注入的 args JSON 来拼工具参数；`render-*` 的 `dispatchMessage` 原样转交 tasker（任务书正文已在 `taskBookPath`），不改写；超大任务书同理、不截断。
- 批处理（仅 `agentDispatchMode='workflow'`）：`plan-only` 前台；`slice` 建议 `run_in_background: true`，完成后 `job_output` 复述 `status`/`detail`；中断后先加载 `slice-workspace-recovery` 确认状态。

## 逐阶段协议 ①–⑧

| # | 做什么 | 调用 / 关键返回 |
| :--- | :--- | :--- |
| ① | 先代码勘察，再与用户讨论（不派 Designer/Tasker） | Lead 或 research-only 子代理先按规划规范「1.1」出证据卡（`file:line`、接口、调用方、验证命令、未证实假设），Lead 抽查关键源码；证据不足不给方案。再按轮次追问：每轮只问「前置已定」的问题、每题附推荐答案，frontier 空后写 `discussionDigest` |
| ② | 出方案（designer 同轮出 brief） | `mode='design'` + `renderDesign:true` + `requirement` + `discussionDigest` → `taskBookPath`/`sha12`/`dispatchMessage` → `subagent`（fresh，`designer-<task>`）→ 回 plan JSON（每片含 `research` 与 `brief`）→ `mode='design'` + `codeDesign:{...}`（不必重传需求）→ 宿主落 `design.json`+`plan.json`+`out-of-scope.md`，只回 `designRef`/路径/切片清单/`warnings`/`notYetSpecifiedCount`/`outOfScopeCount`，`nextAction=ask-user` |
| ②c | 用户批准（Lead 不写 plan.json） | `plan.json` 已由宿主在 ② 落盘（顶层带 `designRef`）；Lead 只用 `designRef`/`designPath` 做溯源核对，不读写 plan 内容 |
| ②d | **本片讨论（每片必做，不派 agent）** | 同 ① 的轮次法讨论本片方案/边界/取舍；结论对象作为 `discussion` 参数交给 `render-implement`（宿主合并进 `plan.json`），`openQuestions` 清空才继续 |
| ③ | **brief 由 designer 在 ② 同轮产出（Lead 不写）** | `slices[i].brief = {sliceId,architecture,details,outOfScope,openQuestions?}`；`details` 含 `file:line` 与验证命令并引用 ≥2 个 research 符号、`outOfScope` 必须显式（可空数组）；缺字段 `warnings` 点名 → 重派 designer 补齐 |
| ③b | 渲染任务书并起 tasker | `mode='render-implement'` + `sliceId`（`planFile` 可省，宿主用 `<outDir>/plan.json`）+ `discussion` → 宿主校验 `designRef`/切片一致性/brief 引用 research，回 `taskBookPath`/`sha12`/`dispatchMessage`/`implPayloadPath` → `subagent`（fresh，名字 `tasker-<sliceId>`，`prompt` 原样用 `dispatchMessage`） |
| ③d | **机械预检**（不过不进审查） | 见下；结果作为 ⑤ 的 `preflight` |
| ④ | **用户看第一轮 patch 给意见** | `userFeedback` |
| ⑤ | 首轮全量审查（Lead 侧盲审） | `mode='review'` + `renderReview:true` + `round=1` + `implPath`（tasker 交的 payload 路径）→ `taskBookPath`/`sha12`/`dispatchMessage` → `subagent`（fresh，**禁止 fork**，名字 reviewer-r1）→ 子智能体写 `<outDir>/reviews/<sliceId>-review-r1.payload.json`，只回 `{"reviewPath":"…"}` → `mode='review'` + `codeReview:{reviewPath}` → `redCount`/`reviewAlignment`/`nextAction` |
| ⑥ | 回**同一个** tasker 修 | `mode='render-fix'` + `implPath` + `findingsPath`（review 落盘文件）→ `send_message` 发新的 `dispatchMessage`（不重派 tasker）；再机械预检 |
| ⑦ | 复审（默认增量） | `renderReview:true` + `round=2..maxFixRounds+1` → 同一 subagent 流程（`dispatchMessage`、写 payload、回 `reviewPath`、`codeReview:{reviewPath}` 回收）；只审「上一轮 findings 状态 + 修复 delta + 调用链影响面」，材料不足/契约变更/符号>6 且影响面不封闭时自动升级全量 → `deliver`/`send-fix`/`review-again` |
| ⑧ | 交付 | 按 `slice-patch-delivery` 三件套 |

- `design` 的 `nextAction` **恒为 `ask-user`**：`openQuestions` 非空或用户未批准，不得进入实现；任何 `ask-user` 都必须回到用户。design 成功宿主落 `<outDir>/design.json` + `<outDir>/plan.json`，回包只给 `designRef`/`designPath`/`planPath`/切片清单（`planOmitted=true`，不含 plan 正文）；缺 brief 的切片进 `warnings`。design 还会产出 `notYetSpecified`（迷雾）与 `outOfScope`（不做 + 理由），后者由宿主写进 `outDir` 上一级的 `out-of-scope.md`：新任务设计前先读，别重复讨论已被拒绝的方案。**未实现项**：⑧ 自动清理（`render-cleanup`）与 ③d 机械预检自动化为暂手工。批处理 `slice` 的复审仍是全量（增量只对逐阶段路径生效）。
- **tasker 常驻、每片一个**：用 `subagent`（fresh，名字 `tasker-<sliceId>`；派发参数按 `dispatchHint` 走：`modelSelectionExposed=false` 就**整组省略**、按默认跑并如实报档位，true 才成组传）派发 implement；fix 用 `send_message` 回同一个 tasker，复用其上下文；⑧ 后结束。任务书要求 tasker 把 payload 写进 `implPayloadPath`、只回 `{"implPath":…,"sha12":…}`（Lead 不搬 JSON 正文）；后续一律用 `implPath`/`findingsPath` 回收。成员共享同一工作目录：按文件/模块切分写入范围。
- **每片讨论门禁（硬校验）**：`render-implement` / `render-fix`（round=1）与批处理 `slice` 都校验 `slices[i].discussion`——缺记录 / 未 `userConfirmed` / 无决策又无豁免 → 直接报错；`openQuestions` 非空 → `ask-user`，不渲染任务书。字段 `{sliceId, understanding, decisions:[{topic,decision,reason}], rejected:[{option,reason}], openQuestions:[], userConfirmed:true}`；用户明说这片不用讨论时写 `waiver:{byUser:true, quote:"原话"}`。

## 归档阶段（不启用）

`planReview`（设计/计划审查）与 `briefReview`（brief 方案审查）已归档：阶段表不含，配置或 `stages` 出现会被剔除并 `warn`；重新启用需从 `ARCHIVED_STAGES` 移除并恢复默认阶段表。

## 角色与模型

| 阶段 | 模块 | 角色 |
| :--- | :--- | :--- |
| `design` | planning | `designer` |
| `codeReview`、`fix` 复审 | review | `reviewer` |
| `implement`、`fix`（**仅批处理**） | patchDelivery | `task` |

**逐阶段用 `subagent` 派发**（fresh 上下文）：tasker 取 `roles.task`，reviewer 取 `roles.reviewer`；render 结果的 `dispatchHint` 已带 role 的 provider/model/effort 与**宿主探测结论**（`modelSelectionExposed`）——一次成组传（只传 `reasoning_effort` 会被拒）；`false` 就整组省略、用 profile 默认并写明实际档位，`null` 先试成组、报 disabled 再省略。**审查必须 `subagent`，禁止 `subagent_fork`**（继承会话会破坏盲审）。仅显式 `agentDispatchMode='workflow'` 的批处理走 workflow `agent()`（不支持 effort）。
**派发纪律（硬规则）**：`subagent` 派发后**立即结束回合**等完成通知，禁止用 `wait_agent` 等子代理；补信息/修复只 `send_message` 同一子代理，不复述任务书全文。非 External design/review 还要按回包 `convergenceReminder` 启动后台计时（`convergenceReminderMinutes` 默认 20、0–60、0 关闭），到点由 Lead 检查并注入收敛消息，完成取消；External/tasker 不启用。工具语义见 `docs/shared/agent-dispatch.md`。

## 工具参数

| 字段 | 用于 | 说明 |
| :--- | :--- | :--- |
| `mode` | 全部 | `plan-only`/`slice`/`design`/`review`/`render-implement`/`render-fix`（brief 由 designer 同轮产出，Lead 无 agent 模式） |
| `requirement` / `discussionDigest` | `plan-only`、`design` | 需求非空；digest 写任务级讨论结论。**每片讨论不放这里**——写进 `plan.json` 的 `slices[i].discussion` |
| `planFile` / `briefFile` | `brief`、`review`、`render-*` | `planFile` 宿主读入，brief 从 `slices[i].brief` 取；`briefFile` 仅兼容（不一致报错） |
| `sliceId` | `slice`、`brief`、`review`、`render-*` | 本片 id |
| `impl` | `review`、`render-fix` | 上一轮 tasker 的结构化 JSON |
| `findings`/`round`/`userFeedback` | `review`、`render-fix` | `round≥1`；`round=1` 可空串，之后必填 |
| `patchPath`/`docPath`/`preflight` | `review` | 路径须在 `outDir` 下；`preflight` 为预检结果 |
| `reviewScope` / `renderReview` / `codeReview` | `review` | `auto`（默认）/ `full` / `incremental`；`renderReview:true` 只出任务书；`codeReview:<json>` 只消费子智能体结果（互斥） |
| `runContext` | `brief`、`review`、`render-*` | 上一调用返回值，原样回传；冲突报错 |
| `workspace`/`outDir`/`taskName`/`repoRoot`、`maxFixRounds`/`stages`/`maxSlices`、`dryRun`/`run_in_background` | 全部 | 覆盖注入配置（`null` 视为未给）；`dryRun` 只回 args 与脚本指纹 |

`roles`/`modules`/`reviewStandardPath`/`reasoningEfforts`/`agentDispatchMode`/`convergenceReminderMinutes` 由宿主注入，**不要传，传了会被拒绝**；前四项之外的这两个配置在插件设置页修改。

**机械预检**（③→⑤、⑥→⑦ 之间由 Lead 执行，不过不进审查）：`git apply --check`、`--reverse`、`git diff --check`；仓库不是 git 时用备份哈希 + 文件清单核对。

## 结果解读

- 汇报必须引用工具结果的 `routes`（每阶段实际 role 与 provider/model）与 `scriptId`，不得凭记忆；`reviewStandardConfirmed` 一并报。
- `review`：`deliver` 无 🔴；`send-fix` 有残留 🔴 走 ⑥；`review-again` 审查 agent 失败查子会话；`fixExhausted=true` 时 `nextAction='ask-user'`，把残余 🔴 报用户，不静默继续。`category="over-fix"` 的 finding 属硬门禁：必须最小化修复或用户明确豁免，不能只记"接受理由"。`renderReview:true` 返回任务书（`taskBookPath`/`sha12`/`dispatchMessage`/`reasoningEffort`）并生成审查包；子智能体写 `payload.json` 后只回 `{"reviewPath":…}`，`codeReview:{reviewPath}` 由宿主读文件、写 canonical，不派 agent。
- 批处理：`plan-only` → `{ plan, routes, … }`（默认只跑 design，无 planReview）；`slice` → 含 `patchPath`/`docPath`/`redCount`/`fixRounds`/`reverted` 等。`reverted` 异常时加载 `slice-workspace-recovery`。
- 批处理 `slice` 的 `brief` 步骤不派 agent：从 `plan.json` 的 `slices[i].brief` 投影；缺失时返回 `ok:false, stage:'brief'`，提示主会话先补 brief，**不要**回退到旧流程重跑。
- `review` 附带 `reviewScope`（实际范围）、`upgradeReason`（升级原因）、`previousFindings`（round>=2 逐条状态）；round>=2 的 `reviewAlignment=null` 属正常（对账式复审不再有盲审段），不得当作"未盲审"问题。round=1 仍看 `reviewAlignment` 与 `blindFindings`/`withdrawn`：`blindFindingCount=null` 或 `unlabeled>0` 必须说明。`reviewPackage.skipped=true` 时说明原因——本次回退为按路径读取；包落在 `<outDir>/reviews/<sliceId>-package-r<round>.md`（`docMode=trimmed` 表示薄文档只含 1–3 节），round 结果落在 `<sliceId>-review-r<round>.json`，reviewer 的传输文件是 `<sliceId>-review-r<round>.payload.json`（不是 canonical）。
- `reviewStandardConfirmed=false`（含 `ok:false, stage:'design'`）：子代理读到的规范路径与配置不一致，**必须说明**；`null` 表示未确认。主会话职责：机械预检、审查报告落盘、闭环时同步主计划与索引。

## 手工内联回退

仅在工具不可用或用户明确要求时使用：

1. 注入块缺失且用户要求无注入继续时：从本 Skill 的 `<skill_resources>` Base directory 读 `pipeline.yml`/`model-roles.example.yml`/`slice-pipeline.js`（绝不按 cwd）；读不到就报告确切路径，**禁止 find /** 或扫描盘符。
2. `read` 注入块「workflow 脚本」行的绝对路径，内容原样作为 `workflow` 工具的 `script` 传入；**禁止改写、简化或重排脚本**。
3. `args` = 注入 JSON + 运行参数；审查规范由子代理按绝对路径读取，不要读内容再传 `args.reviewStandard`。

## 依赖报错

脚本在首次 `agent()` 前抛 `required plugin modules are unavailable`，逐条列模块、阶段与原因（`disabled`/`missingDoc <路径>`/`not provided`）。**不得绕过**：引导用户启用模块或修正路径，或经同意后用 `stages` 移除对应阶段并说明；可先 `dryRun` 看 args。
