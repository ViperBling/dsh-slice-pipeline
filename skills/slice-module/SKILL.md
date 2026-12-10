---
name: slice-module
description: 模块流程：讨论定型、阶段大纲、逐个 Slice 设计、实现、检查、审查、修复、出报告；状态在 module.json，用 slice_module 工具推进
whenToUse: 开发或修 Bug 要走模块流程时加载：用户说"开个模块""出大纲""做下一个 Slice""看看进度"，或新会话要接着做某个模块
---

# slice-module —— 模块流程

## 这个 Skill 干什么

开发或修 Bug 都走同一条路：先把模块讨论定型，Designer 出阶段大纲，用户批准；之后一个 Slice 一个 Slice 地做，每个 Slice 由用户触发。状态全部记在模块目录的 `module.json` 里，跨会话有效。

你是 Lead：只讨论、记录决定、派发子智能体、看插件的检查结果。**不直接改代码**，代码只由 Tasker 改；设计稿和报告正文也由子智能体写。

## 开工前要有什么

- **默认使用子智能体团队**：团队成员共享工作目录，任务写在团队任务板上。团队模式没开时，插件会在派发类动作里以 Lead（根会话）身份自动打开，并在返回文字里写明"已为本会话打开团队模式"；只有自动打开失败时才停下来提示用户，不要自己想办法绕过。
- 需要 `subagent`、`send_message`、`list_agents` 工具；缺工具就停下报告，不要降级成自己干活。
- 每个动作都带模块目录：`moduleDir`（绝对路径），或只带 `module`（模块名，配 `projectRoot` 或插件设置里的备用模块根目录）；两个都传时以 `moduleDir` 为准。模块默认就在项目仓库的 `AIOut/<模块名>` 里。
- **新会话先调 `status`**：看契约版本、每个 Slice 的状态、下一步建议。上一个会话没做完的任务会按需重建到任务板上；上一个会话的子智能体不能续用，重新派即可。

## 模块级：只做一次

1. 和用户讨论：目标、非目标、验收方法、硬约束。用户确认一条就用 `decide` 记一条（原文、理由、用户原话），得到 D 编号。
2. 让 Designer 写阶段大纲：每个 Slice 写清交付什么、怎么验收、依赖、规模；不写 `file:line`（轮到这个 Slice 时按当时的代码再写）。大纲 JSON 要放在模块目录里。
3. `outline-ingest` 导入大纲：编号必须从 `S01` 起连续、依赖只能指向前面的 Slice、每个 Slice 都要有验收方法。
4. 和用户确认后 `outline-approve`（记用户原话）。批准后大纲不能再改；方向变了要重排所有 TODO，就用 `replan`（旧模块归档、在原目录重开，Slice 编号从第一片重新开始）。
5. 用户说"做 S03"时才进入下一个 Slice。

## 每个 Slice：固定顺序

1. `slice-start`：插件建好任务链（设计稿 → 实现 → 审查）、写出 Designer 任务书。想先和用户看本片六个类别的覆盖情况，就先带 `preview: true` 调一次（只算覆盖，不写任务书、不改状态、不扣派发次数），缺哪类用 `decide` 补录，再正式开工。把返回的派发消息原样交给 `dispatchHint.tool` 指定的工具实例。
2. Designer 交回后 `design-ingest`：插件校验设计稿，把需要用户决定的问题列出来。
3. 和用户逐条讨论；用户确认后 `design-confirm`（可带新决定列表和用户原话；风险是 high 时还必须带 `highRiskConfirmed: true`）。插件拍基线快照、写出 Tasker 任务书。
4. 把任务书派给 Tasker。Tasker 交回后 `check`：插件生成 patch、做机器检查、跑编译和测试。
5. 检查通过后 `review-render` 生成审查材料包和 Reviewer 任务书，派 Reviewer。材料包自带这一轮要用的规则（共用审查规则、命中侧重的要点、命中语言的核心规则）和本轮生效档位（基准档位与升档、降档规则由插件算），除命中的项目自定义语言标准外，它是 Reviewer 的唯一必读；交回后 `review-ingest`。
6. 有 🔴 或"必须修"的问题：Slice 停在 `verifying`，你逐条实测验证后调 `review-verify` 交结论和证据（`result` 三选一：`confirmed` 复现了要修、`refuted` 复现不了关掉、`downgrade` 降成 🟡）；**还有 `confirmed` 的项时**插件才写修复任务书，用 `send_message` 发给**同一个** Tasker，它改完再 `check`、再出下一轮审查。
7. 审查通过后 `report` 生成阶段报告；用户验收后 `accept`——验收就是这一片完成，提交由用户自己决定（提交后可选 `submitted` 登记）；整个模块结束用 `close`。

## 怎么派发

- 派发类动作会返回 `taskBookPath`、`sha12`、`dispatchMessage`，可能还有 `dispatchHint`（该调用哪个工具实例：设置里 `subagentTools` 指定，否则按 `subagent_<角色>` 约定自动找，都没有才是 `subagent`）。这个实例支持按次选模型、且这条路由在当前会话允许时，照 `dispatchHint.example` 传有效路由和推理档位；否则以该实例的 `agentOptions` 为准（回落 `subagent` 时继承父会话模型）。两处不一致时以实际生效的为准，报告里如实写；被拒就停下说明，不要换模型。`dispatchMessage` **原样**交给 `dispatchHint.tool`；不要复制任务书全文、不要改写。
- 派发完就结束这一轮，子智能体完成会以新回合通知你。**不要用 `wait_agent` 等子智能体**（它只等用户插话）。
- 补信息、修复轮都用 `send_message` 发给同一个子智能体；修复轮不要重新 `subagent` 同名。
- 子智能体派出后由插件看表：超过 `convergenceReminderMinutes`（默认 20 分钟，0 关闭）还没交回，插件会用宿主的 `schedule` 到点主动叫醒你并说明该用 `send_message` 问进展还是重派；之后每次动作返回的 `text` 最前面也会插 ⏰ 横幅并带 `overdue` 字段，`status` 的「在途派发」行随时能看还有谁在跑、跑了多久。收件时插件按角色、段和轮次自动取消提醒、清掉看表，你不需要自己掐时间，也不用记着取消；宿主没有 `schedule` 服务或提醒安排失败时退回只在这些返回里出现的被动横幅。外部 CLI 派发不安排到点提醒。

## 回执、豁免和轻量通道

- **回执是 JSON**：子智能体最后只回一个裸 JSON 对象，必填 `status`、`role`、`artifactPath`、`artifactSha12`、`summary`，外面不写散文、不用代码围栏；`design-ingest` / `check` / `review-ingest` 用 `receipt` 参数把原文交回插件核对。交接只认动作返回的 `handoff`（`role`、`artifactPath`、`sha12`）和文件本身。
- **豁免要用户原话**：`slice-start` 带 `waiveDesign: true` 和 `userQuote` 才跳过 Designer；`decide` 带 `waiveDesign: true` 是逐模块豁免，带 `false` 是撤销。豁免只免「派 Designer」：设计稿、`design-ingest`、`design-confirm`、基线、检查和审查照常走，不降级。
- **轻量通道**：用户明确说单次小改动不进流水线时才用——不建模块、没有 `module.json` 和基线，`check` / `review-render` / `revert` 都用不了，也不计入模块统计；改动照样交子智能体做，验证情况如实报告。

## 外部 CLI 的两个角色

- `externalAgents.designer` 或 `externalAgents.reviewer` 开着外部 CLI 时，那一步不派 `subagent`：`slice-start` / `review-render` 会返回 `externalDispatch.cli` 和一份 `args`，把 `args` 原样交给 `external_agent_run`。
- 成功返回的 `resultPath` 是唯一能收件的东西：设计交给 `design-ingest`，审查交给 `review-ingest`。不要自己拼路径、不要复制文件、不要改任务书；目录外、别轮、已收件、没有宿主凭据的结果都不收。
- 外部角色不认领任务：插件收件成功后以你的身份把这次派发对应的团队任务标完成。
- 失败、超时、取消、设置改了或结果无效都只报错，不会自动换 CLI，也不会退回内置子智能体；什么时候重派由人决定，重派会换新派发编号并让旧编号作废。
- Tasker 的实现、修复和下一段始终走内置子智能体；外部审查发现的问题也发给同一个 Tasker。

## 用户说停、要重来、要结束时

- 停一片：`abandon`（带用户原话）。不需要检查通过、也不需要提交，**不动工作区**；patch、快照、报告都留着，日后想退回还能用 `revert`。
- 方向或计划变了、要重排所有 TODO：`replan`（带用户原话）。旧模块整体归档到 `<模块目录>/.archive/<时间>/`，原目录建干净的新模块，Slice 编号从第一片重新开始；旧的 D 编号决定、Slice 历史、设计豁免随旧模块归档，新方向先 `decide` 记下来；重开后内置子智能体名字带代次，内置 Designer / Tasker / Reviewer 的交付都要带回执（任务书指纹要对上本代），旧计划的交付进不来；外部 CLI 仍用宿主收件凭据。
- 结束模块：`close`（带用户原话）。还有 Slice 没做完就直接带 `force: true`，插件把它们记为放弃再结束，同样不动工作区；快照库默认保留，确认不要才带 `purgeSnapshots: true`。结束之后只能 `status` / `close` / `replan` / `submitted`。
- 只有用户明确说了才做这三件事，不要自己判断"反正做不完"就替用户结束或放弃；反过来，用户说了就当场落终态，不要要求用户先补检查、先提交。

## 什么时候停下问用户

- 契约要变（接口、行为或非目标），或审查发现必须改契约。
- 修复轮次或派发次数达到预算上限。
- 修满预算仍有 🔴 或"必须修"的问题。
- 高风险改动，或执行中改到了设计稿没声明的接口文件。
- 要改场景或资产文件、文件已在别的模块的 CL 里。
- 编译失败且看起来是编辑器占用了文件。
- 退回某个 Slice 时有冲突。
- 缺工具，或映射的实例不可见。
- 改了设计范围外的文件、又不是 Tasker 申请过的。
- Tasker 反驳审查意见、审查者两轮都不接受，需要用户裁决。

## 不能做的事

- 不执行 `git commit` / `p4 submit`，不 `stash`、不 `checkout --`、不 `reset`；改动留在工作区，提交只由用户做。
- 不直接改代码、不代写设计稿、不代写报告正文。
- 子智能体不调用 `slice_module`；任务书里写明这一点。
- 编号只在讨论和记录里用，不要写进代码、注释、测试名或日志。

## 详细说明

注入块里给出两份文档的绝对路径：`Lead 流程说明`（流程细节、设置项、换会话）和 `动作参考`（每个动作的参数和返回）。按绝对路径读取，读不到就报告路径，禁止 `find /` 或扫描盘符。
