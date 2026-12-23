---
name: slice-module
description: 模块流程：讨论定型、阶段大纲、逐个 Slice 设计、实现、检查、审查、修复、出报告；可指定 A1/A2/B/C 模式或跳过阶段；状态在 module.json，用 slice_module 工具推进
whenToUse: 开发或修 Bug 要走模块流程时加载：用户说"开个模块""出大纲""做下一个 Slice""看看进度""使用双 Lead""用原生团队"，或新会话要接着做某个模块
---

# slice-module —— 模块流程

## 这个 Skill 干什么

开发或修 Bug 都走同一条路：先把模块讨论定型，按模式出大纲或直接开始；之后一个 Slice 一个 Slice 地做，每个 Slice 由用户触发。状态全部记在模块目录的 `module.json` 里，跨会话有效。

先和用户定流程模式（`init` 的 `workflow`，不传取设置 `defaultWorkflow`，默认 `auto`）：

- `C`：完整流程，先阶段大纲、再逐片设计确认。
- `A1`：不派 Designer，直接实现。
- `A2`：一次精简设计，收件后自动拍基线并派 Tasker，不逐条确认。
- `B`：标准设计，需要用户确认。
- `auto`：派一次设计，由结果决定走 A2、B 还是 C（选 C 只出待批准大纲）。

用户只说了"快速开发 / 尽快做"、没说不设计 → 记 `A2`；明确说"不要设计 / 不用设计稿"才 `A1`；没有表态就按设置走（默认 `auto`），不要为模式逐条追问。

你是 Lead：只讨论、记录决定、派发子智能体、看插件的检查结果。**不直接改代码**，代码只由 Tasker 改；设计稿和报告正文也由子智能体写；新片不替 Reviewer 做技术核实，也不手写问题结论。

## 开工前要有什么

- **默认使用子智能体团队**：团队成员共享工作目录，任务写在团队任务板上。团队模式没开时，插件会在派发类动作里以 Lead（根会话）身份自动打开，并在返回文字里写明"已为本会话打开团队模式"；只有自动打开失败时才停下来提示用户，不要自己想办法绕过。用户说"使用双 Lead""用原生团队 / 指定执行 Lead"时按 `docs/module/lead-guide.md` 6.7 走：切片前技术根就用已配置的 `task` 低成本路由/档位派一名真实一级、可直接续聊的执行 Lead，只读勘察、起草阶段大纲（可委派低成本只读勘察；未受 `start-confirmation` 授权前不调用 `slice_module`），技术根集中审定、本人 `outline-approve`；不要让普通模式 Designer 重复起草。开片时优先复用同一成员：根 `slice-start` 后用 `host-operation` 的 `start-confirmation`（已开工片的 `sliceId` + `executorName`）请本人确认绑定，再用 `send_message` 把 `taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint` 交给执行 Lead（第一次签发交接）。执行 Lead 在授权片内只做 `status`、`design-ingest`、`check`、`review-render`、`review-ingest`、`review-verify`、`report`、`evidence-add`，派发并续聊二级 Designer / Tasker / Reviewer；二级不调用 `slice_module`。并行 Tasker 只按文件范围分工，不占汇总 Tasker 的任务号或同一 `resultPath`；全部停写后由单个汇总 Tasker 交一份 `resultPath` + `receipt`。设计确认、变更范围、重大风险、验收、跳过、排期、退回、重开等回技术根；执行 Lead 不调用 `host-operation`、`design-confirm`、`accept`、`slice-start`、`scope-add`、`resolve` 等根保留动作。
- 需要 `subagent`、`send_message`、`list_agents` 工具；缺工具就停下报告，不要降级成自己干活。
- 每个动作都带模块目录：`moduleDir`（绝对路径），或只带 `module`（模块名，配 `projectRoot` 或插件设置里的备用模块根目录）；两个都传时以 `moduleDir` 为准。模块默认就在项目仓库的 `AIOut/<模块名>` 里。
- **新会话先调 `status`**：看契约版本、每个 Slice 的状态、下一步建议。上一个会话的子智能体不能续用，重新派即可。`status` 恒纯读：不推进跳过、不探测或打开团队模式、不重建或补办任务板、不写模块；正式旧双根 / `deliveryV2` 记录、损坏标记和已激活旧授权只读提示、不接管，普通历史模块仍可用。执行 Lead 换会话或不再是当前根直属可续聊成员时原绑定失效：先核实停写与用户改动，必要时 `revoke` 旧绑定后用同一 `sliceId` 重新指定成员并 `start-confirmation` 重授；换会话不是 `close`。残留（孤立）开工确认不会自动清理、不生效，同范围重新 `start-confirmation` 返回 `NATIVE_ORPHAN_START_HOLD` 时须本人经 `host-operation` 的 `revoke` 明确解除后再发起。

## 模块级：只做一次

1. 和用户讨论：目标、非目标、验收方法、硬约束。用户确认一条就用 `decide` 记一条（原文、理由、用户原话），得到 D 编号。讨论中途就定流程模式，或用户说了要跳哪些阶段，`init` 时一并记下（`workflow`、`stages` 加 `userQuote`）。
2. C 才需要阶段大纲：每个 Slice 写清交付什么、怎么验收、依赖、规模；不写 `file:line`（轮到这个 Slice 时按当时的代码再写）。大纲 JSON 要放在模块目录里。原生双 Lead 模式下（C 或需要阶段大纲时）由技术根在切片前用 `task` 低成本路由/档位派出的执行 Lead 只读勘察、起草大纲（可委派低成本只读勘察；未受权不调 `slice_module`），技术根集中审定后 `outline-ingest`、请本人 `outline-approve`；不要让普通模式 Designer 重复起草。普通模式（非双 Lead）仍由 Designer 写。非 C 不用大纲，`init` 已经建好 S01。
3. C：`outline-ingest` 导入大纲（编号从 `S01` 起连续、依赖只能指向前面的 Slice、每片都要有验收方法）；和用户确认后 `outline-approve`（记用户原话）。用户明确不要大纲或不要批准时，用 `skip` 跳过，不要自己省。
4. 批准后大纲不能再改；方向变了要重排所有 TODO，就用 `replan`（旧模块归档、在原目录重开，Slice 编号从第一片重新开始）。用户要换模式用 `upgrade`。
5. 用户说"做 S03"时才进入下一个 Slice。

## 每个 Slice：固定顺序

1. `slice-start`：技术根调用（执行 Lead 不能调用）。插件按模式建任务链、写任务书（C/B 派 Designer；A2 派精简设计；A1 或跳设计直接派 Tasker，这时要带 `paths` 给实现范围）。想先和用户看本片六个类别的覆盖情况，就先带 `preview: true` 调一次（只算覆盖，不写任务书、不改状态、不扣派发次数），缺哪类用 `decide` 补录；A1 或跳设计时缺类别只当提示。开片时优先复用切片前已派出的同一执行 Lead（未派出或已失效时按 `task` 路由/档位补派）；`slice-start` 后由技术根用 `host-operation` 的 `start-confirmation` 绑定它。A1 或跳设计直接进实现时可带 `reviewMode: 'whole-slice'`，让多段一次实现、整片审查（默认 `per-part` 仍逐段）。返回的 `taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint` 交给执行 Lead 派发（第一次签发交接）。
2. Designer 交回后 `design-ingest`：插件校验设计稿。B/C 下一步和用户确认；A2 收件后自动拍基线并派 Tasker，直接到第 4 步；auto 的设计结果会写明走 A2、B 还是 C（选 C 只出待批准大纲）。
3. B/C 和用户确认后 `design-confirm`（可带新决定列表和用户原话；多段设计可带 `reviewMode: 'whole-slice'` 做整片实现、整片一次审查，默认 `per-part` 仍逐段）；A2 通常自动推进，但它的风险是 `high` 时仍要先让用户确认风险，再带 `highRiskConfirmed: true` 调一次。用户跳过了设计确认时也调它，但不用 `userQuote`。插件拍基线快照、写出 Tasker 任务书。
4. 把任务书派给 Tasker。Tasker 交回后 `check`：插件生成 patch、做机器检查、跑编译和测试；新片修复后还会记录结构化观察值并比对冻结用例。用户跳过了 `check` 时仍调一次，但不跑命令、只收集真实改动，状态是"可审查"，不是通过。
5. 检查通过后 `review-render` 生成审查材料包和 Reviewer 任务书，派 Reviewer（缺外部编译 / 测试证据只提示、不拦审查；证据可在合适时机 `evidence-add`，`report` 前必须登记齐）；新片修复后先算机器验收：全过就直接收口、部分过只把剩余项和直接回归交 Reviewer 复核。材料包自带这一轮要用的规则和本轮生效档位（基准档位与升档、降档规则由插件算），除命中的项目自定义语言标准外，它是 Reviewer 的唯一必读；交回后 `review-ingest`。
6. 有 🔴 或"必须修"的问题：**新片**有阻塞时 `review-ingest` 只把问题记到 `verifying`，你按返回用 `review-verify`（不带 `verdicts`）让插件消费 Reviewer 已交回的结论；插件开修复轮会给修复清单（`findingsPath`、`findingsSha12`）、`implPath`、任务书和派发消息，按 `dispatchHint` 派新 Fixer（`transport: 'new'`），修复后 `check` 可带清单路径和指纹；你只派发、不写技术结论；修复后 `check` 失败会退回当前 Fixer 续修（`transport: 'continue'`，用 `send_message`），插件不设退回次数上限，只要用户预算允许就继续按返回续修；`check` 失败带 `failureDelta`（仍失败 / 新增 / 已解决）和非阻塞提醒——Tasker 反复失败或引入新问题时，执行 Lead 可做只读代码勘察、复现和根因定位，技术 Lead 定技术裁决与修复方案，再用 `send_message` 发方案、`subagent` 换人或 `interrupt_agent` 停旧人（插件不加 `intervene` 动作）；需要 Designer 裁决时在 `review-verify` 返回派发内容，内置交回传 `receipt`、外部传 `resultPath`，再按返回让插件核对。**旧片**（升级前已开工的存量片）仍由你逐条实测，`review-verify` 传 `verdicts`，`confirmed` 后 `send_message` 发给同一个 Tasker。用户跳过审查、核实或修复时：按段实施的多段 Slice 的非末段仍要调 `review-render` 接下一段，末段或整片审查模式才去报告；未解决项必须写清。
7. 审查通过后 `report` 生成阶段报告（默认完整版，用户明确要短版才传 `style: 'brief'`）；报告会分开写机器关项、定向复核、独立复核、Designer 裁决、未核实和待办。用户验收后 `accept`——验收就是这一片完成，提交由用户自己决定（提交后可选 `submitted` 登记）；整个模块结束用 `close`。用户跳过了报告就直接 `accept`；跳过了验收则状态是"已结束（未验收）"，不能用 `accept`，用 `close` 结束模块。

## 怎么派发

- 派发类动作会返回 `taskBookPath`、`sha12`、`dispatchMessage`，可能还有 `dispatchHint`（该调用哪个工具实例：设置里 `subagentTools` 指定，否则按 `subagent_<角色>` 约定自动找，都没有才是 `subagent`；内置派发还带 `transport`：`'new'` 按 `dispatchHint.tool` 新派，`'continue'` 用 `send_message` 发给 `dispatchHint.name`；外部通道没有 `transport`）。这个实例支持按次选模型、且这条路由在当前会话允许时，照 `dispatchHint.example` 传有效路由和推理档位；否则以该实例的 `agentOptions` 为准（回落 `subagent` 时继承父会话模型）。两处不一致时以实际生效的为准，报告里如实写；被拒就停下说明，不要换模型。`dispatchMessage` **原样**交给 `dispatchHint.tool`；不要复制任务书全文、不要改写。Tasker 的实现与修复任务书最前面有「执行指令（先看这里）」（目标、改动位置、已知顺序/输入输出、禁止项、正反例、最小验证、何时停与返回物），派发仍只把三行 `dispatchMessage` 原样交给工具，不复制任务书或那段指令；缺决定性事实 Tasker 先问 Lead。
- 派发完就结束这一轮，子智能体完成会以新回合通知你。**不要用 `wait_agent` 等子智能体**（它只等用户插话）。
- 补信息用 `send_message` 续聊；新片正式修复按 `dispatchHint.transport` 派：`'new'` 新派 Fixer，`'continue'` 续当前 Fixer；`'continue'` 只用 `send_message`、不换模型和档位，`list_agents` 里找不到续聊对象时停下说明「这次续聊对象不在了」，由调用方决定下一步，不换人、不换角色、不新派。旧片的修复仍用 `send_message` 发给同一个 Tasker，不要重新 `subagent` 同名。
- 子智能体派出后由插件看表：超过 `convergenceReminderMinutes`（默认 20 分钟，0 关闭）还没交回，插件会用宿主的 `schedule` 到点主动叫醒你并说明该用 `send_message` 问进展还是重派；之后每次动作返回的 `text` 最前面也会插 ⏰ 横幅并带 `overdue` 字段，`status` 的「在途派发」行随时能看还有谁在跑、跑了多久。收件时插件按角色、段和轮次自动取消提醒、清掉看表，你不需要自己掐时间，也不用记着取消；宿主没有 `schedule` 服务或提醒安排失败时退回只在这些返回里出现的被动横幅。外部 CLI 派发不安排到点提醒。

## 回执、跳过和轻量通道

- **回执是 JSON**：子智能体最后只回一个裸 JSON 对象，必填 `status`、`role`、`artifactPath`、`artifactSha12`、`summary`，外面不写散文、不用代码围栏；`design-ingest` / `check` / `review-ingest` 用 `receipt` 参数把原文交回插件核对（`review-verify` 只在 Designer 裁决收件时用）。交接只认动作返回的 `handoff`（`role`、`artifactPath`、`sha12`）和文件本身。
- **跳过阶段要用户原话**：用户说"跳过测试 / 审查 / 设计 / 验收"时调 `skip`，带 `stages`、`userQuote`，可选 `skipScope`（`once` 只这一次、`slice` 这一片、`module` 整个模块）。规则先登记，到那个阶段才生效；在途派发会被作废、旧结果不能再收。跳过不等于通过：没被要求跑的命令不跑，`check` 或无基线时只读收集、状态"可审查"但不是通过，报告写清未做和未解决项。跳审查 / 核实 / 修复时按段实施的多段 Slice 的非末段仍要走 `review-render` 接下一段，不直接去报告（整片审查模式不逐段审查）。C 的大纲 / 批准也能跳；A1 或跳设计只省设计和确认，不默认跳基线、测试或审查；只有用户明确跳 `baseline` 才无基线、跳 `build` / `test` 才不跑命令。撤销没用掉的跳过用 `unskip`，换流程模式用 `upgrade`，都要用户原话。`waiveDesign` 只是旧契约兼容入口，不要拿它顶替别的阶段。
- **轻量通道**：用户明确说单次小改动不进流水线时才用——不建模块、没有 `module.json` 和基线，`check` / `review-render` / `revert` 都用不了，也不计入模块统计；改动照样交子智能体做，验证情况如实报告。

## 外部 CLI 的两个角色

- `externalAgents.designer` 或 `externalAgents.reviewer` 开着外部 CLI 时，那一步不派 `subagent`：`slice-start` / `review-render` 会返回 `externalDispatch.cli` 和一份 `args`，把 `args` 原样交给 `external_agent_run`。外部派发编号与收件凭据绑定发起这次派发的会话：`external_agent_run` 与收件须同一会话完成；技术根 `slice-start` 签发的首派外部 Designer 归技术根同会话运行并 `design-ingest`，不能交执行 Lead 跨会话运行；执行 Lead `review-render` 签发的外部 Reviewer 归该执行 Lead 同会话收件。换会话要重新派发。
- 成功返回的 `resultPath` 是唯一能收件的东西：设计交给 `design-ingest`，审查交给 `review-ingest`，Designer 裁决交给 `review-verify`。不要自己拼路径、不要复制文件、不要改任务书；目录外、别轮、已收件、没有宿主凭据的结果都不收。
- 外部角色不认领任务：插件收件成功后以你的身份把这次派发对应的团队任务标完成。
- 失败、超时、取消、设置改了或结果无效都只报错，不会自动换 CLI，也不会退回内置子智能体；什么时候重派由人决定，重派会换新派发编号并让旧编号作废。
- Tasker 的实现、修复和下一段始终走内置子智能体；新片正式修复派新的 Fixer、check 失败续当前 Fixer，旧片修复发给同一个 Tasker；外部审查发现的问题同样按返回的 `dispatchHint` 派。

## 用户说停、要重来、要结束时

- 停一片：`abandon`（带用户原话）。不需要检查通过、也不需要提交，**不动工作区**；patch、快照、报告都留着，日后想退回还能用 `revert`（普通原生退回由技术根按用户原话、最后一次检查快照与冲突保护执行，不需要 `host-operation` 的 `rollback`；那只是旧受控遗留，不是前提或有效授权）。
- 方向或计划变了、要重排所有 TODO：`replan`（带用户原话）。旧模块整体归档到 `<模块目录>/.archive/<时间>/`，原目录建干净的新模块，Slice 编号从第一片重新开始；旧的 D 编号决定、Slice 历史、设计豁免随旧模块归档，新方向先 `decide` 记下来；重开后内置子智能体名字带代次，内置 Designer / Tasker / Reviewer 的交付都要带回执（任务书指纹要对上本代），旧计划的交付进不来；外部 CLI 仍用宿主收件凭据。
- 结束模块：`close`（带用户原话）。还有 Slice 没做完就直接带 `force: true`，插件把它们记为放弃再结束，同样不动工作区；快照库默认保留，确认不要才带 `purgeSnapshots: true`。结束之后只能 `status` / `close` / `replan` / `submitted`。
- 只有用户明确说了才做这三件事，不要自己判断"反正做不完"就替用户结束或放弃；反过来，用户说了就当场落终态，不要要求用户先补检查、先提交。

## 什么时候停下问用户

- 契约要变（接口、行为或非目标），或审查发现必须改契约。
- 修复轮次或派发次数达到预算上限（新片按模式上限，旧片按原预算和设置）；预算只是用户设置的成本保护，不是同一执行者的退回次数上限。
- 修满预算仍有 🔴 或"必须修"的问题。
- 高风险改动，或执行中改到了设计稿没声明的接口文件。
- 要改场景或资产文件；旧受控 strict P4 下文件已在别的模块的 CL 里（普通原生 P4 不限 CL，不因此停下）。
- 编译失败且看起来是编辑器占用了文件。
- 退回某个 Slice 时有冲突。
- 缺工具，或映射的实例不可见；认不出交付协议记录的旧版本工具实例遇到新片或坏标记时也停下，不发旧任务书、不退回旧流程。
- 改了设计范围外的文件、又不是 Tasker 申请过的。
- Tasker 反驳审查意见、审查者两轮都不接受：新片先按插件返回走 Designer 裁决（每段至多一次），仍定不了或旧片才交用户。

## 不能做的事

- 不执行 `git commit` / `p4 submit`，不 `stash`、不 `checkout --`、不 `reset`；改动留在工作区，提交只由用户做。
- 不直接改代码、不代写设计稿、不代写报告正文。普通原生团队按 `docs/module/lead-guide.md` 6.7：技术根保留用户动作、技术裁决和最终修复方案（`init`、`decide`、`skip` / `unskip`、`upgrade`、`schedule`、`suspend` / `resume`、`slice-start`、`design-confirm`、`scope-add`、`resolve`、`review-recover`、`accept`、`submitted`、`revert`、`replan`、`close`、`abandon`、`host-operation`），执行 Lead 只能在授权片内做常规动作，可做只读代码勘察、复现和根因定位；二级不调用 `slice_module`。普通路径不使用旧受控登记，单片交付复用单个汇总 Tasker 的一份 `resultPath` + `receipt`。正式旧双根 / `deliveryV2` 记录、损坏标记和已激活旧授权只保留并只读提示，不自动接管、迁移或清除；旧双根如何操作不再提供。真实桌面、真实模型、真人点击审批和真实 P4 仍未现场验收；未验证的按未验证写。
- 子智能体不调用 `slice_module`；任务书里写明这一点。
- 编号只在讨论和记录里用，不要写进代码、注释、测试名或日志。

## 详细说明

注入块里给出两份文档的绝对路径：`Lead 流程说明`（流程细节、设置项、换会话）和 `动作参考`（每个动作的参数和返回）。按绝对路径读取，读不到就报告路径，禁止 `find /` 或扫描盘符。
