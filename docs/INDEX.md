# dsh-slice-pipeline 文档索引

> 适用范围：定位本插件的 3 个 Skill 和给人看的规范文档。
> 只按 Skill 注入的绝对路径读取；读不到时报告那个路径，禁止 `find /` 或扫描盘符。

## 模块、Skill 和默认文档

| 模块键 | Skill | 默认角色 | 默认文档 |
| :--- | :--- | :--- | :--- |
| `sliceModule` | `slice-module` | 无（Lead 自己调工具） | `docs/module/lead-guide.md`、`docs/module/actions.md`、`docs/module/designer-guide.md` |
| `review` | `slice-review` | `reviewer` | `reviewStandard` → `docs/review/review-standard.md` |
| `diagrams` | `slice-diagrams` | `designer` | `docs/diagrams/standard.md` |

- 默认文档路径和 `lib/config.js` 的 `MODULE_DEFS` 一致；`reviewStandard` 和 `modules.diagrams.standardPath` 可以在插件设置里覆盖，Skill 注入与流水线任务书都用解析后的绝对路径。
- 模块被禁用时对应 Skill 不再出现；`slice_module` 仍会照常加载（它只依赖 `tools`）。

## 文档清单

| 文档 | 给谁看 | 内容 |
| :--- | :--- | :--- |
| `docs/module/lead-guide.md` | 模块流程里的 Lead | 三处状态、流程模式（A1 / A2 / B / C / auto）、模块级和每个 Slice 的流程、跳过阶段与换模式、设计豁免、什么时候停下问用户、用户说停 / 要重排 / 要结束时怎么落终态、审查和预算、新片的审查范围和按根因升级、整片审查模式（`reviewMode: 'whole-slice'`）、失败差异与非阻塞提醒、技术 Lead 介入职责、外部证据时机、机器验收、Designer 技术裁决、旧片兼容收尾、编号规则、设置项、换会话怎么接上、原生团队（切片前 task 路由派执行 Lead 勘察/起草大纲、开片复用与绑定、并行交付归属、续聊中断重授）的最短调用链与限制、排期与挂起、读统计与只读摘要、未验边界、轻量通道 |
| `docs/module/actions.md` | 模块流程里的 Lead | `slice_module` 每个动作的调用时机、必填参数、返回什么、下一步；`reviewMode` 整片审查、`failureDelta` 失败差异、外部证据时机、新旧片的修复续派、机器验收和 Designer 技术裁决收件、人工操作请求 `host-operation`（`start-confirmation` + `executorName` 等）、原生团队与旧受控记录怎么读 |
| `docs/module/designer-guide.md` | Designer | 架构级最小勘察与勘察止损、阶段大纲怎么写、垂直切片和宽改、设计稿八个小节（第 4 项写架构边界与接口契约、第 7 项按三档判据定审查档位）和 `design.json` 格式、场景触发式的契约级编号要求怎么填、各流程模式下交什么（A2 精简 JSON、auto 决策 JSON）、技术裁决怎么判和怎么交，以及外部 CLI 通道同一套口径 |
| `docs/review/review-standard.md` | 单独审查时的 Reviewer | 什么时候用、codegraph 检索约定（第 2 节）、分级和必须修、每条问题怎么写、侧重文件与规则从哪来；模块流程里新片由 Reviewer 做技术核实，旧片仍由 Lead 实测 |
| `docs/coding/standard.md` | 模块流程的 Lead、Tasker、Designer、Reviewer | 跨领域共享的薄通用软件架构与交付底座：三层口径、架构与边界、通用工程纪律、架构简洁六条、复杂度与资源底线、按代码类型分流的语言标准入口、diff 段序与三条自证、交付三项要求、自检清单；运行时与编辑器的领域条款按侧重文件隔离、互不混读。Tasker 照着写、Reviewer 照着判架构 / 性能 / 交付纪律、Designer 照着写接口边界与性能影响 |
| `docs/coding/cpp.md` | 改、审、设计 C 族文件的人 | C 族文件（`.h` / `.hpp` / `.hxx` / `.hh` / `.inl` / `.c` / `.cc` / `.cpp` / `.cxx` / `.mm`）的代码放置与 include 顺序：内嵌类型先声明且新增项字典序、新增函数与变量按原有分块放、实现顺序 = 声明顺序、include 本类头文件在最上 + 三块分组 + 块内字典序；违反任一条 = 必须修，机械检查只覆盖其中三条 |
| `docs/coding/csharp.md` | 改、审、设计 `.cs` 文件的人 | C# 的职责拆分与文件组织：一文件一职责、大文件用 `partial` 按职责拆、命名空间与目录结构一致、`MonoBehaviour` 生命周期连续且顺序固定；明确不套用 C++ 的 include 顺序与声明字典序要求 |
| `docs/coding/shader.md` | 改、审、设计 `.shader` / `.hlsl` / `.cginc` / `.compute` 的人 | Shader 怎么写、怎么设计：GPU 开销与变体数量、移动端精度、改前改后证据、循环与分支要理由或改无分支写法、新 pass 与新关键字抽公共函数；审什么与分级看 `lib/slice-module/focus/shader.md` |
| `docs/patch-delivery/standard.md` | 实现和修复的 Tasker | 语言无关的补丁交付总则：改动只含源码变更、文件段顺序由插件排、交付 JSON 填报口径（含逐条举证的要求证据和附带的冲突记录），以及按语言分流的入口（C 族、C#、Shader 指向 `docs/coding/` 下的对应文档） |
| `docs/diagrams/standard.md` | 写文档配图的人 | Mermaid 用法和结构校验，禁止 ASCII 画框 |
| `docs/shared/plain-language.md` | 所有写给人看的文本的人 | 读者假设、术语和措辞、审查意见的三段写法、禁用词表 |
| `docs/shared/agent-dispatch.md` | 模块流程里的 Lead | `subagent` / `send_message` / `list_agents` / `wait_agent` 的真实语义、派发协议、交接字段和回执契约、名字和生命周期、技术 Lead 介入（DSH 原生工具）、整片审查模式的并行与单交付、外部证据时机 |
| `docs/shared/external-claude-cli-troubleshooting.md` | 用外部 Claude Code 通道的人 | 本机 CLI 的认证、模型和 thinking 环境问题，以及回退方式 |
| `docs/global-agents-entry.md` | 用户和维护者 | 用来替换 `~/.dsh/AGENTS.md` 的全局轻量入口模板，不由 Skill 正文加载 |

## 约定

- 每个 Skill 正文末尾都有注入块，列明当前配置摘要和它要读的文档绝对路径；按注入的路径读取。
- `lib/slice-module/focus/` 按领域隔离规则：`engine-runtime` 与 `shader` 属运行时域、`editor-tool` 属编辑器域，两域条款互不混读；`verify-tool` 与 `plugin-dev` 属通用域。
- 审查档位分两层：Designer 定基准档位，`review-render` 按实测接口变化和第 2 轮起的增量轮算出本轮生效档位；生效档位同时决定派发的模型与推理档位、材料包规则密度、探索上限和写 `unverifiable` 的合法交卷口径。三档策略表只在 `lib/slice-module/focus.js` 定义一处，材料包和两份 Reviewer 任务书的档位说明都由它生成。
- 审查材料包自带规则：`review-render` 把这一轮要用的共用审查规则、薄通用核心规则、命中侧重的要点和命中语言的核心规则内联进材料包，只放改动文件命中的那一侧领域；除命中且插件无法内联的项目自定义语言标准外，Reviewer 的必读只有材料包，其余标准文档都是按需查阅的绝对路径。
- 文档里的动作名、字段名一律写成行内代码；给人看的文字按 `docs/shared/plain-language.md` 写。
- 配图用 Mermaid，围栏首行必须是图类型关键字（规则见 `docs/diagrams/standard.md`）。
- 流程模式与跳过是模块自己的状态：`module.workflow` 记录 A1 / A2 / B / C / auto，`module.skipRules` 记录用户要求跳过的阶段和原话；旧模块没有模式时按完整流程走。跳过不写通过，`check` 被跳过只收材料（可审查）、审查被跳过只写报告（可报告）、报告被跳过才可直接验收（可验收）、验收被跳过是已结束未验收（只能 close）。报告默认完整版，显式 `style: 'brief'` 才写短版。
- 外部 Agent 工具 `external_agent_run` 和设置页里的外部 Agent 一组仍在：Designer 和 Reviewer 可以各自选 Claude Code 或 AntiGravity，`slice-start` / `review-render` 会直接给出这次派发要原样转交的参数，结果由 `design-ingest` / `review-ingest` 收件。没开的角色仍走内置子智能体，Tasker、修复和下一段始终走 DSH。
- 整片审查模式（可选）：多段设计可在 `design-confirm`（或 A1 / 跳设计的 `slice-start`）选 `reviewMode: 'whole-slice'`，全部 parts 作为并行工作流、一份覆盖全部 parts 的实现任务书、一个 `resultPath`、一份汇总交付，最终一次检查与整片审查；整片审查的补丁从本片初始基线到最终检查快照，清单和 `requirementEvidence` 覆盖全部 requirements；`reviewDeferred` 记录延后审查（不是跳过，也不是通过）；修复、复审、报告、验收和预算按整片一次计；默认 `per-part` 不变。详见 `docs/module/lead-guide.md` 6.2.1。
- 重试与技术 Lead 介入：插件不设同一执行者连续退回的次数上限，重试、换人、技术介入交回 DSH / Agent；预算只是用户设置的成本保护。`check` 失败给 `failureDelta`（仍失败 / 新增 / 已解决）与非阻塞提醒。技术 Lead 介入时，执行 Lead 可做只读代码勘察、复现和根因定位，技术 Lead 负责技术裁决和最终修复方案；之后用 DSH 原生工具 `send_message` 发方案续修、`subagent` 换人、`interrupt_agent` 停旧人、`schedule` 提醒，插件不新增 `intervene` 动作。
- 外部证据时机：外部编译 / 测试证据不再阻止 `review-render`（缺证据只给提示/warning）；登记时机由 Agent 决定；最终 `report` 前必须用 `evidence-add` 登记齐，缺证据时 `report` 仍会拒绝。
- 新片和旧片：新片是这次升级后首次开工的 Slice，按新流程固定协议；旧片是升级前已经开工、没有新流程记录的存量片，任务书、收件、核实和预算仍按原约定收尾，不迁移、不回填。重派、恢复、跨段和已开工后退回排期不换方式；旧模块里从未开工的排期用新流程。Designer 技术裁决只在新片使用，结果同样由 `review-verify` 收件。
- 原生团队（技术根 + 执行 Lead + 二级团队）：普通入口只有一棵会话树。用户说「使用双 Lead」时按此走。切片前技术根先用已配置的 `task` 低成本路由/档位派出并指定一名真实一级、可直接续聊的执行 Lead 只读勘察；C 模式（或需要阶段大纲时）由它起草阶段大纲（可委派低成本只读勘察；未受权不调 `slice_module`），技术根集中审定、本人批准，不让普通模式 Designer 重复起草。开片时复用同一成员，根 `slice-start` 签发首份任务书，并用 `host-operation` 的 `start-confirmation`（必带已开工片的 `sliceId` + `executorName`，本人确认）绑定；随后用 `send_message` 把 `taskBookPath`、`sha12` 和 `dispatchMessage` 交给执行 Lead（第一次签发交接）。执行 Lead 在授权片内只用 `status`、`design-ingest`、`check`、`review-render`、`review-ingest`、`review-verify`、`report`、`evidence-add`，派发并续聊二级 Designer / Tasker / Reviewer，整片统一检查、集中独立审查；二级不调用 `slice_module`。正式任务书、任务编号与 `resultPath`/`receipt` 只给单个汇总 Tasker，并行的其他 Tasker 只按文件分工、不占同一任务号、不写同一 `resultPath`。同 Slice 内并发度、拆分、等待和汇总由执行 Lead 自主决定；DSH 支持一次回合并发多个 `subagent`，插件不设并发上限、不登记或管理并行帮手、不要求帮手各自建任务或交正式回执，也没有 workstream、锁或并行开关；能按互不重叠文件 / 目录安全拆分时鼓励尽量并发派多个 Tasker / 帮手，公共文件、共享接口或强依赖串行或单负责人，是否并发由执行 Lead 判断，收益不大或冲突风险高可串行。设计确认、变更范围、重大风险、验收、跳过、排期、退回、重开等都由技术根处理；执行 Lead 不调用 `host-operation`、`design-confirm`、`accept`、`slice-start`、`scope-add`、`resolve` 等根保留动作。执行 Lead 续聊中断时先核对成员是否仍直属可续聊、实际停写与用户改动；`inactive` 可 `send_message` 续聊，确实失效才由根 `revoke` 旧绑定后用同一 `sliceId` + 新 `executorName` 重新 `start-confirmation` 重授，不盲目重派。完整步骤与拒绝码见 `docs/module/lead-guide.md` 6.7。
- 历史与旧记录：普通历史模块仍可用；正式旧双根 / `deliveryV2` 记录、损坏标记和已激活旧授权只保留并只读提示（诊断见 `status` 的 `hostReport.legacy`；非读动作返回 `LEGACY_V2_NOT_TAKEN_OVER`），不自动接管、迁移或清除；根可对旧授权发起 `host-operation` 的 `revoke` 止损，撤销后普通模块恢复可用；旧双根如何操作不再提供；物理挂起/让位只属于旧受控 V2 流程，普通入口会直接拒绝。普通原生团队复用原有普通 Tasker 任务书和单个汇总 Tasker 的一份 `resultPath` + `receipt`，不新增按任务交付协议。
- 只读诊断与摘要：普通安装的 `apply` 自动装配 live 宿主（本人见证、排期确认与回退安全、P4 只读保护、写区与原件保护），初始零授权；`status` 仍带 `hostReport`（只读诊断，新增 `nativeExecutors` 绑定列表与 `legacy` 只读提示，`canStartV2` 恒为 false）、净化的 `hostSummary` 与 `progress` 只读摘要。原工作区的模块分组视图已删除；不拿统计页或摘要冒充原工作区模块行。`status` 纯读，不推进跳过、不重建或写回任务板、不写模块记录。`delivery-composition` 子路径保留 `createTrustedDeliveryComposition`、`moduleProgressSummaryOf`、`hostSummaryFactsOf` 及 7 个纯计算/预检再导出（只作兼容/预检，不是授权、停写或接管证明；普通入口不装配分支整合或隔离写域）。
- P4 与混合工作区的只读边界：普通单根原生流程在 P4 工作区走普通 P4 CLI 读取路径（`p4 -ztag info`，与 `init` / `check` 的旧 P4 行为一致）。工作区记录必须在联网前带齐四个锚点（`client` / `port` / `user` / `charset`），原生 `p4` 从宿主 PATH 的绝对目录解析（不在工作区当前目录找同名程序）；缺锚点或找不到 `p4` 时，开工入口在发任何 P4 命令、弹任何确认之前就拒绝。锚点齐全后，`start-confirmation` 只读核对真实 `clientName` / `clientRoot` / `unicode`、user 身份与覆盖关系后只发原生开工确认；`port` 是显式连接入口，broker 下 `p4 info` 的 `serverAddress` 可与 `P4PORT` 不同、不直接比较。不依赖 `p4ClientPath`、live P4 受信端口或只读 P4 范围批准，不要求也不写旧 `preRegistered` pending CL。归属核验只读 `p4 info`、不新建或改写 CL。普通原生 P4 不再自动新建或管理模块 CL、不改 CL 描述、不要求固定 CL：复用文件在当前的旧 CL 就地改、不 reopen/迁移，新文件加入同一旧 CL 或 default（Lead 可指定沿用 CL）；Tasker 执行 `p4 edit` / `p4 add`，`check` 只核对改动文件已在任意 pending CL 或 default 打开，P4 代码扩展名限制保留；`revert` 只还原工作区内容、不自动改 P4 打开状态；`design-confirm` / `status` / `report` / `submitted` 不再依赖或显示模块 CL。旧受控 V2 / 隔离严格路径的预登记与模块 CL 规则不变，Git 流程不变。`p4ClientPath` 与 live P4 受信端口仍是严格 P4 / 旧受控路径与诊断能力：未配或未连通报 `unqualified`、只读开关 false；live 连通报 `live-host-user-approved`（只读启用，不代表真实 P4 已充分现场验收）；隔离模拟固定 `isolated-simulation` 且两开关 false。真实 P4 上的完整原生流程与 Git/P4 混合主链仍未充分现场验收。
- 统计口径与只读摘要：开发统计的 `detail.comparison` 按来源（真实生产、模拟、来源不明、坏标记）、协议和四项口径分组，只有带可信真实生产来源的组进首次通过分母；本版真实详情路由不把实时采集、宿主核实、宿主测量或无标签样本判成真实生产（只留证据码、归「来源不明」），`origins.production` 与首次通过分母都是 0，纯聚合正例不是线上实绩。`wallMs` 是各样本墙钟之和、`activeMs` 是有效区间并集，资源和命令按次累计，缺失保持 `null`/「—」不补 0；旧响应缺新字段照旧显示。
