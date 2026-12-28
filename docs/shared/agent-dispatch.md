# 子智能体派发与消息协作（Lead 必读）

> 读者：模块流程里的 Lead（主会话）。派 Designer / Tasker / Reviewer 之前读这一份。
> 本文只讲"任务怎么交出去、后续怎么继续对话"；任务内容与输出格式在各自的任务书里。

## 一句话结论

`subagent` 一返回名字，这一轮就该结束：子智能体干完活，结论会作为**新回合**自动送回；用 `wait_agent` 等子智能体只会一路等到超时，什么也不会发生。

## 工具真实语义

| 工具 | 真实语义 | 不要把它当成 |
| :--- | :--- | :--- |
| `subagent` | 派发即返回名字；子智能体可续聊；完成通知作为**新回合**到达 Lead | 把返回当「已完成」 |
| `send_message` | 投递即返回；运行中的子智能体在**下一步**消费，空闲的会开启新回合；`message delivered` 只表示投递成功 | 用它验证「子智能体已看过 / 已照做」 |
| `list_agents` | 只报 `running` / `inactive`；`inactive` 只是没在跑回合 | 把它当完成判据或成败信号 |
| `wait_agent` | 只等**用户**插话这类新输入到达 `next-step`；超时返回 `timedOut:true` | **禁止用它等子智能体完成** |
| `interrupt_agent` | 请求子智能体停止当前工作；之后仍可 `send_message` 续聊 | 用它当唯一的取消手段（非强杀） |

原因：子智能体的完成通知走 `next-turn`（会为 Lead 开启新回合），而 `wait_agent` 只看 `next-step`（用户插话那条队列）。两者不是同一条队列，所以等子智能体必然空转到超时。

## 派发协议

1. **派发类动作返回任务书**：`slice-start`、`design-confirm`、`review-render` 返回 `taskBookPath`（任务书文件）、`sha12`（任务书正文 SHA-256 的前 12 位，用来确认子智能体读到的是同一份）、`dispatchMessage`（三行短消息）、`handoff`（这一步的交接记录，形状见下一节），可能还有 `dispatchHint`（该调用哪个 subagent 实例，以及这次派发的有效路由和推理档位；实例支持按次选模型、且这条路由在当前会话允许时，这两项会照 `example` 真的当参数传下去，不是只写着看看——怎么判断见下面「模型与推理档位」）。新片的内置派发还带 `transport`：`'new'` 按 `dispatchHint.tool` 新派，`'continue'` 用 `send_message` 发给 `dispatchHint.name`；外部通道没有这个字段。
2. **派发**：调用 `dispatchHint.tool` 指的那个工具（没配实例时就是 `subagent`），`prompt` **原样用 `dispatchMessage`**；不要复制任务书全文——子智能体自己会 `read` 那个文件。名字按返回提示取（如 `designer-s03`、`tasker-s03`、`reviewer-s03-r1`）。
3. **结束回合**：派发完就把本轮收尾（一句话说明在等谁），**不要紧接着 `wait_agent`**。需要并发时，在同一个回合里连续或并发发起多个 `subagent` 调用（DSH 支持一次回合并发多个），全部派出后再收尾，不必等一个回来再派下一个。子智能体完成会自动开新回合，届时再调用回收结果的动作用（`design-ingest`、`check`、`review-ingest`；Designer 裁决用 `review-verify`）。
4. **中途补信息**：`send_message({ agent, message })` 后同样结束回合。运行中的子智能体在下一步收到；空闲的会被拉起来开新回合。
5. **修复轮**：新片有阻塞时 `review-ingest` 只把问题记到 `verifying`，你用 `review-verify`（不带 `verdicts`）让插件消费已收件证据；普通阻塞才开正式修复轮（派**新的** Fixer，`dispatchHint.transport: 'new'`，把 `dispatchMessage` 原样交给 `dispatchHint.tool`），同根争议或冲突转 Designer，证据不足或预算用尽就停。修复后 `check` 失败才续当前 Fixer（`'continue'`，用 `send_message` 发给 `dispatchHint.name`）；插件不设同一执行者的退回次数上限，只要用户预算允许就继续按返回续修，预算用完才停、由用户决定是否 `resolve` 加次数。`check` 失败带 `failureDelta`（仍失败 / 新增 / 已解决）；连续失败或出现新增失败时返回附非阻塞提醒：执行 Lead 可做只读代码勘察、复现和根因定位，技术 Lead 定技术裁决与修复方案，可续修、换人或问用户。旧片有 🔴 或必须修项时 Slice 停在 `verifying`，不等于照着清单改——先按 `docs/module/lead-guide.md` 第 6.5 节逐条实测核实，再用 `review-verify` 交结论和证据；还有 `confirmed` 的项时插件才写修复任务书，这时用 `send_message` 发给**同一个** Tasker。不要停下来问用户，也不要重新 `subagent` 同名。
6. **要打断**：`interrupt_agent`；打断后要它继续做，仍用 `send_message`。

### 任务书前部的执行指令

每份内置 Tasker 任务书（实现和修复）在标题后都有「执行指令（先看这里）」：只从已确认的 Slice、当前段、设计、范围、验证、修复清单和最低指导里摘出目标、改动位置、已知顺序和输入输出、禁止项、正反例、最小验证、何时停与返回物；缺少决定性事实时写明缺什么、先问 Lead，不用空占位补。它是短索引，完整契约仍在后面的各节。派发时仍然只发 `dispatchMessage` 的三行，不复制这段指令；已签发的任务书不会因为规则更新被重写。

派发前 Lead 先读这段：目标、改动范围、验收和停点有空白、含糊或互相冲突时，先补齐或问清再派，不要把“按设计稿自行判断”丢给 Tasker 猜。

- 正例：`只改 lib/a.js、test/a.test.js；createApi(input) 返回 {ok, value}；先判空再处理每一项；跑测试「unit」；需要改范围外或契约时停下写 scopeRequests；交回任务书指定的交付路径，replies 覆盖 S01-R1-1。`（第一页能定位改哪里、输入输出、按哪些顺序做、何时停。）
- 反例：`请按设计稿自行判断要改哪些文件、用什么验证、是否扩大范围，完成后交付。`（把授权和口径交给 Tasker 自定；没有改动位置、输入输出、顺序、最小验证和何时停，还重复整本书。）

任务书里还写明这一步要遵守的规范，给的都是解析后的绝对路径：

- 派 **Reviewer**：必读只有审查材料包——这一轮要用的共用审查规则、薄通用核心规则、命中的侧重文件要点和命中语言的核心规则都内联在里面；例外是命中的项目自定义语言标准，插件只能内联一句摘要，任务书里写明「必须读」。用户设定的审查标准（设置项 `reviewStandard`，默认 `docs/review/review-standard.md`；读不到就标注「缺失，请报告这个路径」）、`docs/coding/standard.md`（判架构、性能和交付纪律时以它为准）、共用审查规则全文和侧重文件原文都只列成按需查阅的绝对路径。
- 派 **Tasker**：`docs/patch-delivery/standard.md`（交付规范）、`docs/coding/standard.md`（设计原则、架构简洁、性能、diff 段序、交付要求）和 `docs/shared/plain-language.md`（用语规范）。
- 派 **Designer**：核心必读是 `docs/coding/standard.md`（设计稿要写清架构边界、接口契约与性能/安全约束）和 `docs/module/designer-guide.md`（架构聚焦、勘察止损、审查定档判据与 `design.json` / `design` 格式）；按需查阅是 `docs/diagrams/standard.md`（可被 `modules.diagrams.standardPath` 覆盖）、`docs/shared/plain-language.md` 与命中的语言专用标准。核心必读先读、按需查阅写到那部分再看，这样大项目里的设计启动不用先加载一长串文档。

`docs/coding/standard.md` 是**写代码那一侧**的同一份判据：Tasker 照着写，Reviewer 照着判，Designer 照着写接口边界和性能影响，三边引用同一份文件，不各写一套。

这一份协议只管**内置子智能体**。Designer 或 Reviewer 开着外部 CLI 时，那一步不用 `subagent`、也不用三行消息：派发类动作会额外返回 `externalDispatch`（`cli` 和 `args`），把 `args` 原样交给 `external_agent_run`，它成功返回的 `resultPath` 才是收件用的东西（设计交给 `design-ingest`，审查交给 `review-ingest`，Designer 技术裁决交给 `review-verify`）。外部角色不在团队任务板上认领任务，收件成功后由插件以 Lead 身份把这次派发的任务标完成；失败、取消或结果无效都只报错，重派由人明确再调一次派发动作。Tasker、修复轮和下一段始终走内置子智能体。外部派发与收件归签发会话：派发编号、参数与收件凭据绑定调用派发动作的那个会话（`slice-start` / `review-render` / `review-verify`），`external_agent_run` 与对应收件动作须由同一会话完成；技术根 `slice-start` 签发的首派外部 Designer 留在技术根同会话运行并 `design-ingest`，不能把 `externalDispatch` 或 `resultPath` 交给执行 Lead 跨会话运行；执行 Lead `review-render` 签发的外部 Reviewer 派发则留在该执行 Lead 同一会话收件。换会话或转交其他会话时现有核验按派发编号的会话归属拒绝，不会放宽。

## 交接字段与回执（Lead 只认路径和 `sha12`）

插件在有交接的动作返回里放一份交接记录，Lead 只认里面的路径和指纹，不认子智能体的自述：

| 字段 | 谁给 | 形状与用途 |
| :--- | :--- | :--- |
| `handoff` | 有交接的动作都带 | `{ role, artifactPath, sha12, schemaVersion: 1 }`：`role` 是这一步的交付方（`designer` 交设计稿，`tasker` 交实现或检查，`reviewer` 交审查结果，`lead` 交报告或被豁免的设计稿），`artifactPath` 是产物文件的绝对路径，`sha12` 是那个文件字节的前 12 位；设计被豁免、后台检查和没有交接的停下返回 `null` |
| `implPath` | `design-confirm`、`review-ingest`（收件后进入下一段）、`review-verify`（判定要修、或进入下一段时）、`resolve` 的修复轮返回，`check` 也认这个参数名 | Tasker 应该写的交付文件绝对路径；`resultPath`、`implPath`、`receipt.artifactPath` 是同一份文件的三个名字，同时传就必须指向同一个文件 |
| `codeReview` | `review-render` 返回、`review-ingest` 认 | `{ reviewPath, sha12? }`：这一轮审查结果文件；`sha12` 可以不带，带了就要和磁盘字节一致 |
| `findingsPath` + `findingsSha12` | `review-verify` 判定还有要修的项时、`resolve` 的修复轮返回，`check` 在修复轮认 | 本轮修复清单的绝对路径和它的指纹；`check` 只收正好是本轮那一份 |

三条原则：

1. **任务书只带路径，不内联正文**：派发消息只有三行——任务书路径、任务书指纹、照文件执行的提示；正文由子智能体自己 `read`，不要复制任务书，也不要改写。子智能体的回复同样只交路径和指纹，不把产物正文塞进消息。
2. **子智能体只回一个裸 JSON 回执**：必填 `status`、`role`、`artifactPath`、`artifactSha12`、`summary`，可带 `questions`、`findings`、`taskBookSha12`、`designPath`、`designMdSha12`。JSON 外面不写散文，也不用代码围栏包起来；`receipt` 参数就把这段原文交回插件。
3. **交接靠文件传递**：下一步的动作只从 `handoff`、`implPath`、`codeReview`、`findingsPath` 里取文件。说「做完了」不算数：文件要在规定目录里、指纹要和磁盘字节一致、内容要能过同一套校验，插件才收件并推进状态。

`receipt` 由 `design-ingest`、`check`、`review-ingest` 接收，可以是对象，也可以把子智能体回复的原文当字符串传；传了就按完整回执核对（字段、角色、目录、指纹、摘要和产物内容是否对得上），缺一项都不收。

## 名字与生命周期

- 建议命名：`designer-<sliceId 小写>`、`tasker-<sliceId 小写>`、`reviewer-<sliceId 小写>-r<轮次>`；新片正式修复用 `tasker-<段小写>-r<轮次>`（例如 `tasker-s01-r1`、`tasker-s02-b-r1`）。
- 新片正式修复每次新派一个 Fixer，`check` 失败续当前那个；旧片一个 Tasker 常驻到该片交付，修复轮续用它。
- `inactive` 不是死亡：`send_message` 会让它开新回合。
- 对同一角色同一片再派一次 `subagent` 会得到**第二个**子智能体；按互不重叠的文件 / 目录分工时可以并行，重叠文件或共享接口要串行或交给单一负责人，避免两边同时写同一文件。
- 换了新会话，上一个会话的子智能体不能续用；新派的子智能体读任务书、交付文件和审查结果就能接上，不依赖对话历史。

## 原生团队：技术根、执行 Lead 与二级成员

普通入口只有一棵会话树：技术根是用户唯一入口；执行 Lead 是技术根用 `subagent` 派出、经 `host-operation` 的 `start-confirmation`（已开工片的 `sliceId` + `executorName`）由本人确认绑定的一名真实一级、可续聊子智能体。原生双 Lead 下，切片前技术根就可用已配置的 `task` 低成本路由/档位派它只读勘察、起草阶段大纲（可委派低成本只读勘察；未受权不调 `slice_module`），技术根集中审定、本人批准；开片时复用同一成员。执行 Lead 在授权片内用原生 `subagent` / `send_message` 调度二级 Designer / Tasker / Reviewer / Fixer；二级成员**不调用 `slice_module`**，不改模块记录，不扩大任务书范围。

- **派发与续聊**：执行 Lead 按 `slice-start`、`design-confirm`、`review-render` 等返回的 `dispatchHint` 派发二级成员；初始派发用短名（如 `designer-s03`、`tasker-s03`），续聊用 DSH 完整路径 `<执行 Lead 的完整路径>/<子成员名>`，不要用短名去猜。执行 Lead 自己不能调 `slice-start`、`design-confirm` 等根保留动作，这些任务书由技术根签发后交回。

- **共享工作区与并发（执行 Lead 自主）**：同 Slice 内并发度、任务拆分、等待和汇总由执行 Lead 自主决定；DSH 支持一次回合并发多个 `subagent`。插件不设并发上限，不登记或管理并行帮手，不要求帮手各自建任务或交正式回执，也没有额外的 workstream、锁或并行开关。**主动提高并行度**：开始实现前先看设计范围和文件边界，能按互不重叠的文件 / 目录安全拆分时，尽量在一次回合内并发派多个 Tasker / 帮手，再统一收齐汇总；公共文件、共享接口或强依赖的改动串行或交给单一负责人；是否并发、拆几个由执行 Lead 判断，收益不大或冲突风险高时直接串行。共享工作区里注意不重叠文件、有依赖先等前置完成，写范围变化先重新核对——这些是分工建议，不是插件的硬性限制。全部写入者停手后再交回，整片统一检查；单个 Task 完成不等于整片验收。

- **单片交付**：仍由单个汇总 Tasker 交回一份 `resultPath`（或 `implPath`）+ `receipt`，不按每个小任务分别交付，也不新增按任务的交付协议；并行帮手不要求各自建任务或交正式回执。执行 Lead 统一 `check`、`review-render` 并集中独立审查。
- **并行与交付归属**：正式任务书、任务编号、`resultPath`/`implPath` 与 `receipt` 只给单个汇总 Tasker；并行的其他 Tasker / 帮手只拿按文件范围拆出的工作说明，不占这份任务号、不写同一 `resultPath`、不各自交汇总回执；改动汇总给汇总 Tasker 或执行 Lead。全部停写后由汇总 Tasker 统一交回一份交付（`filesTouched` 覆盖整片真实全部改动），再统一 `check` 与审查。并发度、拆分、等待和汇总由执行 Lead 自主决定；插件不设并发上限，不登记或管理并行帮手，也没有 workstream、锁或并行开关。
- **续聊中断**：先确认成员是否仍直属可续聊；`inactive` 可 `send_message` 续聊（原绑定继续有效）；确实失效才由技术根核实停写与用户改动、必要时 `revoke` 旧绑定后用同一 `sliceId` + 新 `executorName` 重新 `start-confirmation` 重授，不盲目重派。
- **整片审查模式（`reviewMode: 'whole-slice'`）**：多段 Slice 由技术根在 `design-confirm`（或 A1 / 跳设计的 `slice-start`）选定后，各段作为并行工作流一次实现：只有一份覆盖全部 parts 的实现任务书、一个 `resultPath` 和一份汇总 Tasker 交付；执行 Lead 可自行并行派多个 Tasker / 帮手，插件不设并发上限。不逐段 `review-render` / `review-verify` / 换下一段，最终只做一次整片 `check` 和一次 `review-render`；`reviewDeferred` 记录延后审查（不是跳过，也不是通过）。
- **技术 Lead 介入（DSH 原生工具，不是新动作）**：Tasker 反复失败、`check` 连续失败或出现新增失败时，执行 Lead 可先做只读代码勘察、复现和根因定位，把证据和可选方案交给技术 Lead；技术 Lead 负责技术裁决和最终修复方案。之后用 DSH 原生工具落实：`send_message` 把方案发给当前 Tasker / Fixer 续修，`subagent` 换新 Tasker / Fixer，`interrupt_agent` 停掉旧人，`schedule` 安排提醒；需要重新签发任务书就回技术根走 `slice-start`。插件不新增 `intervene` 动作，也不设同一执行者的退回次数上限；预算仍按用户设置。
- **外部证据的时机**：外部编译 / 测试证据不再阻止 `review-render`，缺证据时只给提示/warning；Agent 自行决定 `evidence-add` 的登记时机。最终 `report` 前必须登记齐，否则 `report` 仍拒绝出报告。

- **回根**：变更范围、重大风险、契约变化、设计确认、技术裁决、验收、跳过、排期、退回、重开等由执行 Lead 停下交回技术根；技术根按用户原话调用根保留动作并把新任务书交回。越界会被入口拒绝，不要绕过。

## 方案前的 research-only 子代理

讨论与规划阶段允许派 research-only 子代理查事实，它不是 Designer / Tasker，不给方案、不写代码。任务书必须要求它返回：相关 `file:line`、真实接口、调用方 / 影响面、已有测试与验证命令、未证实假设；缺项标「未核实」，不得用经验补齐。

Lead 回收后至少抽查一处关键结论的源码，再把证据分成「事实 / 推断 / 待决策」与用户讨论。没有证据卡时不给确定方案；不重复全面调研不等于不核验关键事实。

## 模型与推理档位

- 每次派发先解析出这次用的工具实例：设置里的 `subagentTools.<角色>` 写了就用它，没写就找工具表里可见的 `subagent_<角色>`，两者都没有才回落普通 `subagent`。
- 那个实例这次拿哪个模型，分三种情况，不要混成一种：
  1. **实例不支持按次选模型**（工具里没有 `provider` / `model` / `reasoning_effort` 这三个参数），或者这次没解析出有效路由：不带模型参数，模型按该实例的 `agentOptions` 决定；回落到普通 `subagent` 时继承父会话模型。
  2. **实例支持按次选模型、且这条路由在当前会话允许**：照 `dispatchHint.example` 把有效路由和推理档位作为参数传下去。有效路由是这次派发的路由（审查档位给了就用档位，没给才用角色设置），档位照同一条规则取。
  3. **实例支持按次选模型，但宿主拒绝了这条路由**：宿主直接报错，**不会**降级到实例默认。这时停下说明原因，不自动重试、也不换一个模型接着派，让用户去 profile 的 `subagent-model-selection-settings.config.allowedModels` 确认这条路由，或者新开一个会话。
- 「支持按次选模型」只说明工具声明了这三个参数（实例开了模型选择才会有），**不代表当前会话允许那条路由**：宿主会按会话白名单直接拒绝，原话是 `child LLM route "<provider>/<model>" is not allowed for this Session`。白名单是会话创建时的快照，之后不会追加。
- 声明值和实际生效的不一致时，以实际生效的为准：报告里如实写模型和档位，不静默降档、也不静默换模型。`dispatchHint` 里「这里声明的是 …」只是把设置里写的 `provider/model` 念一遍，没有点名声明值的那句只讲实例，别替它补一个模型。
- **审查档位先定基准、再算生效档位**：每档用哪个模型和推理档位由设置里的 `reviewTiers` 决定，`route` 空着就用 reviewer 角色，`effort` 空着就用 reviewer 角色的推理档位。`review-render` 再按统一规则算出这一轮真正生效的档位：实测补丁触及公开接口、头文件或共享布局时在基准档位上升一档且本轮不再下调（high 封顶）；第 2 轮起只审增量且没触及接口时降一档（light 为底），只降一档；其余保持基准。派发核对和 `dispatchHint` 都用生效档位的路由与推理档位，返回和审查记录里同时给 `tier`（生效档位）、`baseTier`（基准档位）和 `tierReason`。同一轮重派沿用记录里的档位，不重新计算、也不换模型；没有 `baseTier`、`tierReason` 的旧审查记录照常重派、收件和出报告。不要固定用某一个模型审查。
- **续聊不换模型**：`'continue'` 用 `send_message` 续给原执行者，不带模型参数、也不换档位；`list_agents` 里找不到续聊对象时停下说明「这次续聊对象不在了」，由调用方决定下一步，不自行换人、换角色，也不新派。
- **外部 CLI 只按档位换推理档位**：外部审查的模型仍用 `externalAgents.reviewer.model`；生效档位自己的 `reviewTiers.<档位>.effort` 非空时，`review-render` 把它写进 `externalDispatch.args.effortLevel`，并在运行前像核对模型一样核对它，Lead 改过或删掉都会拒绝启动。推理档位为空时参数里没有这个字段、也不回退内置 reviewer 的推理档位，和以前一样。AntiGravity 不接受 `max`，这一档配置成 `max` 时明确改用 `xhigh` 并在返回文字里写明，其他不支持的取值直接停下说明。
- **Reviewer 新派还是续聊**：新片同一段、同会话、同工具、同路由、同档位且不是独立终审时，复审可以续聊（`transport: 'continue'`）；新段、独立终审、不可复用或外部通道一律新派（外部永远新派）。旧片每轮都是新的审查者：内置按「段 + 轮次」新起名字派发、外部每次换新派发编号，不要用 `send_message` 让上一轮 Reviewer 接着审新一轮。上一轮的结论都只经材料包里的上一轮问题表和已关闭问题历史表传过去。同轮未收件时可以重派（内置和外部都支持），沿用原段、原轮次、原材料包和原档位；内置重派会给出一个带派发编号的新子智能体名字（同一 Lead 会话里同名子智能体起不来），看表也记这个名字；外部还会守住本轮首次登记的外部模型，设置里的模型改过就先停下说明；同一轮不能换交付通道（内置与外部互换要重新 check 开新的一轮）。
- **档位也管规则供给和探索上限**：轻档截侧重要点、给出更小的调用层数与检索次数上限；查不清时 Reviewer 按材料包里的合法退场写 `unverifiable` 交卷，不用为了证明安全全库漫游。
- **Opus（`claude-opus-5-5`）只审查、不写代码**，也不承担修复；修复和实现用 task 角色。
- 缺 `subagent` / `send_message` / `list_agents`，或映射的实例不可见时，停下说明原因，不降级。

## 催促提醒（`convergenceReminderMinutes`）

`convergenceReminderMinutes` 默认 20 分钟、允许 0–60，是插件自己的一张看表：内置子智能体派出去之后一直不交回，插件会在后面每次动作的返回里提醒 Lead，也会用宿主的 `schedule` 服务安排一条一次性到点提醒，到点主动叫醒 Lead 所在的会话。它只负责发现和提醒，不会自己去催、不会重派、也不会打断子智能体；进展仍然是 Lead 来问。`slice-start` 和 `review-render` 的返回里也带这个值，就是这次看表用的分钟数。

- **看表记录**：真正把任务书交给子智能体的那一次写操作，会在对应 Slice 上记一条 `dispatchWatch = { role, name, part, round, at }`——角色、子智能体名字、哪一段、第几轮、什么时候派出；安排到点提醒成功时再附一个 `scheduleId`。写的地点有七个：`slice-start` 派内置 Designer、`slice-start` 派外部 Designer、`design-confirm` 派 Tasker、`review-render` 派内置与外部 Reviewer、`review-render` 的重派、修复轮派 Tasker、下一段交给 Tasker。任务书写不进去时这条记录不写：没交出去的活不会变成看表，也就不会有假提醒。普通原生团队同样按这张看表派出、收件和提醒。
- **到点主动提醒**：内置派发在状态写好之后，用宿主的 `schedule` 服务安排一条一次性提醒，触发时刻是「派出时刻 + 设定分钟数」，投递到 Lead 自己的会话，并把 Lead 的会话编号作为操作方传进去，避免宿主往这个会话里塞无关的变更通知。提醒里写明模块目录、Slice 编号、子智能体名字、已经过了多少分钟、设定值，以及下一步是先看一眼状态还是直接用 `send_message` 问进展或重派。一次派发只安排一条；重派、修复轮、打回和下一段会先取消旧的再安排新的，同一个 Slice 不会同时留着两条有效提醒。外部 CLI 派发不安排到点提醒，只留一条不带 `scheduleId` 的看表。
- **每次动作都会检查**：`slice_module` 的统一入口在动作跑完之后读一遍看表。有超过设定时间的，就在返回的 `text` 最前面插一条 ⏰ 横幅，写明是哪个子智能体、什么时候派出、已经多少分钟没交回；同时给一个结构化字段 `overdue: { role, name, minutes, part, round }`。同时有几条超时时，横幅逐条列全，字段里放的是等得最久的那条的摘要。动作本身照常完成，横幅只增加信息。
- **`status` 有「在途派发」一行**：模块摘要里固定列出还等着子智能体的 Slice、是哪个子智能体、已经派出多久、有没有超时；没有在途就写「没有」，`convergenceReminderMinutes` 是 0 时每条后面标「超时提醒已关闭」。想知道现在卡在哪就调 `status`，不用等下一次动作带横幅。
- **收件时清表并取消提醒**：结果回来就清掉对应的那条看表，并取消它记着的到点提醒——`design-ingest` 按 `role` 清 Designer 的，`check` 按 `role` 加 `part` 清 Tasker 的，`review-ingest` 和 `review-verify` 按 `role` 加 `part` 加 `round` 清 Reviewer 的；豁免设计、外部证据作废在途审查和 `revert` 也会清掉对应的那条。只清对得上的那一条，别的角色、别的段、别的轮次照旧留着。取消只认 `module.json` 里的编号，插件重启、换了工具实例也能取消。`check` 重放一个旧段的交付文件时没有清掉当前段的看表，所以不会误取消正在跑的那个子智能体的提醒。只在等用户、没有真派发的分支既不建表也不清表。
- **退回被动横幅的几种情况**：宿主没有 `schedule` 服务、或安排时抛错、没返回编号时安排不上；提醒建好但编号写不回 `module.json` 时，插件会立刻把刚建的那条撤掉，避免留下没人能取消的提醒。这几种情况下派发都照常成功，动作返回的 `text` 最前面仍会插 ⏰ 横幅并带 `overdue` 字段，`status` 的「在途派发」行也照旧。
- **设为 0 是整条关闭，不是退回横幅**：设成 0 时不安排到点提醒，动作返回里也不插 ⏰ 横幅、不出 `overdue` 字段，也没有提醒句，具体见下面的「0 关闭」。
- **打回也算派发**：`check` 不通过把活打回 Tasker、外部证据退回、`resolve` 补发一次、`resolve` 派下一段，都是真的又交出去一次，同一次写操作会建一条新看表并安排新的到点提醒；返工一样会被催。
- **0 关闭**：设成 0 时整条机制关闭——不安排到点提醒、动作返回里不插横幅、不出 `overdue` 字段，派发返回里也不带那提醒句；`status` 的「在途派发」行照常显示，只是每条后面标「超时提醒已关闭」。之前在开启状态下遗留的旧提醒，重派时仍会被取消。
- **收到横幅之后怎么做**：先用 `list_agents` 核对目标，`inactive` 不等于完成，要结合完成通知或结果产物判断；不要因为状态不明重复催促。目标仍在跑、又没有结论时，只补一条最重要的收尾要求，不复述任务书、不扩大范围；已有结论就要求它立即按原格式交付。看表每个 Slice 只有一条，收件时由插件取消提醒并清掉，不需要自己记着取消。
- **这一问和审查者的交付方式配成一对**：**进展由 Lead 来问，Reviewer 不主动推中途消息**。审查者只在全部核实项走完、结论定型后一次性交付，中途的进展、局部发现和初步判断都不发 `send_message`；Lead 的追问（不管是被横幅提醒起来的，还是自己想到的）也只是催这一次完整交付，不是让它把半截结论拆开汇报。

## 什么时候才可以用 `wait_agent`

只有一种：问题已经交给**用户**、本轮没有别的可做，等用户回话。此时 `timedOut:true` 属正常，直接结束回合即可，不要拿它当子智能体的等待手段。
