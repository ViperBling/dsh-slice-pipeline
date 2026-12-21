# dsh-slice-pipeline

面向 **DeepSeek Harness (DSH)** 的模块开发流程插件。它把一次开发拆成"模块 → 阶段大纲 → 一个 Slice 一个 Slice 地做"：每片按所选流程模式从设计、实现、检查、审查、修复到报告都由 Lead 用子智能体团队推进，也可以按用户要求跳过阶段；状态记在模块目录的 `module.json` 里，改动一直留在工作区，提交只由用户自己做。

## 三个 Skill

| Skill | 模块键 | 职责 |
| :--- | :--- | :--- |
| `slice-module` | `sliceModule` | 模块流程：讨论定型、阶段大纲、逐个 Slice 设计、实现、检查、审查、修复、出报告；状态在 `module.json` |
| `slice-review` | `review` | 单独审查：不走模块流程时审代码、Diff 或设计，给分级问题和证据；codegraph 检索约定也在这里 |
| `slice-diagrams` | `diagrams` | 设计、计划或分析文档的 Mermaid 配图 |

## 流程

```mermaid
flowchart TB
  DISCUSS["模块讨论定型<br/>决定记成 D 编号"]:::lead --> OUTLINE["Designer 出阶段大纲"]:::agent
  OUTLINE --> APPROVE{"用户批准？"}:::user
  APPROVE -->|"要改"| OUTLINE
  APPROVE -->|"批准"| WAIT["等用户触发下一个 Slice"]:::user
  WAIT --> DESIGN["Designer 读当前代码写设计稿"]:::agent
  DESIGN --> CONFIRM{"用户确认设计？"}:::user
  CONFIRM -->|"要改"| DESIGN
  CONFIRM -->|"确认"| BASELINE["插件拍基线、生成 Tasker 任务书"]:::plugin
  BASELINE --> IMPL["Tasker 实现"]:::agent
  IMPL --> CHECK["插件检查：patch、编号、按配置的编译 / 测试"]:::plugin
  CHECK -->|"不通过"| IMPL
  CHECK -->|"通过"| REVIEW["Reviewer 审查"]:::agent
  REVIEW --> FINDINGS{"插件判定阻塞<br/>新片按规则，旧片先核实"}:::plugin
  FINDINGS -->|"新片有：插件判定后派新 Fixer"| FIX["新 Fixer 修复<br/>check 失败续当前 Fixer"]:::agent
  FINDINGS -->|"旧片有：Lead 实测后 confirmed"| FIX
  FINDINGS -->|"同根两次失败或争议"| ARB["Designer 技术裁决<br/>每段至多一次"]:::agent
  ARB -->|"要修"| FIX
  FIX --> CHECK
  FINDINGS -->|"没有"| REPORT["插件出阶段报告"]:::plugin
  REPORT --> ACCEPT{"用户验收？"}:::user
  ACCEPT -->|"通过"| DONE["这一段完成<br/>提交由用户决定"]:::user
  classDef user fill:#fde68a,stroke:#b45309
  classDef lead fill:#bfdbfe,stroke:#1d4ed8
  classDef agent fill:#bbf7d0,stroke:#15803d
  classDef plugin fill:#e5e7eb,stroke:#374151
```

关键点：这张图是 `C` 模式且没有跳阶段的完整流程，其他模式或跳过后的实际步骤以插件返回的下一步为准。修完之后先回到"插件检查"，不是直接复审——检查会按工作区配置的验证命令跑；`paths` 不命中或用户跳过编译 / 测试时，这一轮没有新的编译测试结论，报告会写明，不是每轮都跑编译。图里的 🔴 或必须修项不直接照单派修：新片由插件按规则判定阻塞，正式修复派新 Fixer，修复后按检查、冻结用例和机器资格决定免派 Reviewer、只复核剩余还是继续修；旧片才由 Lead 逐条实测核实，只有 `confirmed` 的项触发修复轮，驳回、降级和未核实项写进报告或待办。

- **团队是默认工作方式**：Lead 派 Designer / Tasker / Reviewer，任务写在团队任务板上。团队模式没开时，插件在派发类动作里以 Lead 身份自动打开，并在返回文字里注明；只有自动打开失败才停下提示用户。
- **流程模式可自适应**：新建模块可以用 `init` 的 `workflow` 选 `A1` / `A2` / `B` / `C` / `auto`（不传取设置 `defaultWorkflow`，默认 `auto`）。A1 不派 Designer 直接实现；A2 只做一次精简设计并自动推进（风险是 `high` 时仍要先让用户确认风险）；B 是标准设计但要用户确认；auto 由一次设计决定走 A2、B 还是 C；C 是完整流程。旧模块没有模式，仍按完整流程走。
- **阶段可以按用户要求跳过**：`skip` 带 `stages` 和用户原话，范围可选 `once` / `slice` / `module`。C 的大纲 / 批准也能跳；A1 或跳设计只省设计和确认，不默认跳基线、测试或审查。跳过不等于通过：跳 `check` 只收集真实改动（可审查）；跳审查 / 核实 / 修复时单段或末段才去报告，多段还有下一段时经 `review-render` 接下一段实施；跳报告才可直接验收；撤销用 `unskip`，换模式用 `upgrade`。
- **Lead 不改代码**：Lead 只讨论、调用 `slice_module` 记录决定和状态、派发子智能体、看检查结果。代码只由 Tasker 改，设计稿和报告由子智能体写。
- **证据由插件产生**：编译和测试命令由插件按工作区配置和 `paths` / `parallel` / `reuse` / `inputs` 规则运行，记录命令、退出码和日志；Agent 自述不算证据，末次全量验收用 `check.full: true`。人工实现不默认免验证：有基线时照常跑机器检查，只是不要求交付文件；只有用户跳过 `check` 或没有基线时才只读收集，报告不声称通过。审查材料里的普通测试改动只留摘要，高风险或可疑的测试与产品代码保留完整内容、不折叠。
- **审查分档**：按每个 Slice 的侧重选 high / standard / light，每档的模型和推理档位在设置里配；派发用的工具实例支持按次选模型、且这条路由在当前会话允许时照原样传下去，否则由该实例的 `agentOptions` 决定。
- **审查怎么收住**：新片初审全面、复审只看原目标和直接回归，初审遗漏默认进模块待办；阻塞按根因合并，按 L1 修复方案 → L2 算法与反例 → L3 只读建议补丁逐级收紧；同根两次失败、方案矛盾或架构判断不了时派一次 Designer 技术裁决（每段至多一次）。正式修复每轮派新 Fixer，`check` 失败续当前 Fixer；机器验收只认工作区 `tests` 里 `observations: true` 的命令按行打印的结构化观察行，证据不足转定向复核，重大风险或 Reviewer 给了完整补丁时须独立复核。旧片按原约定收尾，不迁移、不回填。
- **交付协议分三代、试用不是默认开的**：更早的存量旧片、在途的旧审查协议片（只有 `reviewFlow: 2`、没有交付记录）和真正有效的 V2 片（交付协议记录可读）分开列，旧的审查版号不是 V2 身份；交付标记读不出来的标待核实，先核对 `module.json`，不按旧流程继续，也不让旧版本插件打开它。
- **签任务书不等于登记，登记也不等于真实启动**（只对跑正式受控内置 V2 的片，不泛指所有 V2）：`delivery-attempt` 登记过才有在途尝试，宿主核实过运行身份才算已启动。旧两代照旧写看表、安排提醒和重派，在途写者没被证实退出前不能直接重派。
- **受控写入中途硬中断时以状态为准**：没写进状态就不算开工、不派实现人、不扣派发，残留的基线引用和任务书不会被当成已发布的结果；重新核验后重试，旧签发不会自动变成有效签发。
- **项目试用授权和显式选择只在装了受信审批能力的隔离安装里可用**：停用只阻止以后新开的片，在途的片和旧两代不迁移；它不是设置项、环境变量或模型参数，默认安装不提供。
- **模块目录得是某个已登记工作区里的项目内真实目录**：含 P4 工作区的项目只有实际走 V2 / 显式 `team-v2` 时才逐区过严格资格：每个 P4 区要有受信身份解析器（含 `openedOwners` / `emptyOpened` 等完整解析能力）和显式注入的绝对路径命令，以及经 `verifyP4PendingCl` 预登记并绑定 `preRegistered` 的 pending CL；缺任何一项都在发出第一条命令前停，一条命令都不发，不退化成纯 Git。旧混合模块（尚无 `deliveryV2`、也没有预登记绑定）在显式 `decide deliveryMode:'team-v2'` 时，可由受信端口 `deliveryWorkspaces.pendingChanges` 给出候选 pending CL，先补登记一致绑定、再按新版本重核资格并走原本人审批：补登记与授权是两步，候选不是用户传号或手填；普通 `decide`、停用、已启用重复调用不补登记、不读 P4，损坏或与候选不一致的绑定、带旧归属 `files` 的裸号一律拒绝，拒批最多留下已核绑定、不写授权。旧混合模块未选 V2、`slice-start` 省略 `deliveryMode` 时仍走旧路（不写 `deliveryV2`、不迁移、零 P4 命令）。服务端归属核不上时此前只发过只读查询，同样停。严格路径不自动建 CL，普通旧路不改；受信端口只有 `connected` 时才交给工具，缺解析器、不受信来源或声明 `realP4Enabled: true` 都是零命令、`unqualified`。
- **未验证的按未验证写**：插件实跑、宿主核实的运行身份和已归档原件算证据；V2 片由受信运行记录能力按同一候选、同一检查和同一政策收下并归档的外部编译 / 测试原件也算实跑证据（不是外部审查），手动或转交登记本身、自述和隔离回放都不算。
- **预算**：旧片默认每个 Slice 最多修 2 轮、最多派发 10 次，在设置里改。新片按模式固定——`B` / `C` 是 2 次常规修复加 1 次有条件专家补修轮，`A2` 是 1+1，`A1` 是 1+0（`auto` 按落定模式）；+1 是修复轮，不是 Designer 技术裁决次数，裁决每段最多一次、单独计。设置上限更低时按更低的来，降到模式常规轮数以下就不再保留这次补修轮。耗尽时普通问题转待办，核心或重大项未解就停下问用户。
- **验收即完成，用户说了算**：`accept` 之后这一片就结束了，提交 Git / P4 由用户自己决定，插件不催、也不把提交当完成条件；用户说停一片用 `abandon`、方向变了重排用 `replan`（归档旧模块后原目录重开）、说结束用 `close`（还有没做完的带 `force: true`）。这些动作都只用用户原话触发，且都不动用户的工作区。

## 安装

```sh
# 本地目录
dsh plugin --profile refactor add C:\path\to\dsh-slice-pipeline

# GitHub
dsh plugin --profile refactor add github:<you>/dsh-slice-pipeline

# npm（发布后）
dsh plugin --profile refactor add dsh-slice-pipeline
```

`refactor`、`dsh-tui`、`headless` 与自定义 profile 用上面的 `dsh plugin`。`desktop` profile 的插件管理走 Desktop 内置命令/UI，npm CLI 会拒绝。

安装后重启 profile，并用 `dsh --profile refactor --dump-config` 确认组合层出现插件行。

卸载：

```sh
dsh plugin --profile refactor remove dsh-slice-pipeline
```

## 配置

角色固定为 `default` / `designer` / `task` / `reviewer`，provider/model 选项来自 DSH 当前实际配置。

| 角色 | 用来做什么 |
| :--- | :--- |
| `default` | 没有单列角色时的默认模型 |
| `designer` | 阶段大纲、Slice 设计稿、制图 |
| `task` | 实现、修复、诊断排查 |
| `reviewer` | 代码审查 |

设置项（都可以在设置页或 dsh-tui 里改）：

| 设置 | 默认值 | 作用 |
| :--- | :--- | :--- |
| `roles.<角色>` | `deepseek-official/deepseek-flash` | 各角色该用的模型路由；派发用的工具实例支持按次选模型、且这条路由在当前会话允许时照原样传下去，否则以该实例的 `agentOptions` 为准 |
| `subagentTools.<角色>` | 空 | 可选覆盖：`designer` / `task` / `reviewer` 各派往哪个子智能体工具实例；留空时按 `subagent_<角色>` 约定自动找，找不到才用普通 subagent（继承父会话模型） |
| `reasoningEfforts.<角色>` | 空 | 各角色派发时的推理档位，空 = 模型默认；只在按次选模型、且会话允许那条路由时传下去 |
| `defaultWorkflow` | `auto` | 新模块不传 `init.workflow` 时用的流程模式；`auto` 由第一次设计决定走 A2、B 还是 C |
| `designerEfforts.<模式>` | A2 `medium`、B `high`、C `xhigh` | 每种模式派 Designer 时的推理档位，空 = 模型默认；`auto` 的一次设计按 B 档；旧模块仍用 `reasoningEfforts.designer` |
| `reviewTiers.<档位>.route` | 空 | 该审查档位该用的模型；空 = 跟随 reviewer 角色，`review-render` 把它同时用于派发摘要和派发参数，能不能真传下去取决于实例是否按次选模型以及当前会话的白名单 |
| `reviewTiers.<档位>.effort` | high `max`、standard 空、light `medium` | 该档位的推理档位；空 = 跟随 reviewer 角色 |
| `aiOutRoot` | 空 | 备用模块根目录（`~/` 表示用户主目录）；模块默认建在项目自己的仓库里，这里只给不在任何仓库里的模块用 |
| `focusDir` | 空 | 用户自己的侧重文件目录 |
| `codeProfiles` | 3 条路径规则 + 每种语言扩展名一条 | 按路径和扩展名分派侧重与语言标准的规则，写法是 `glob => 侧重 \| 标准`；路径规则优先于扩展名规则，`none` 表示这条不套标准 |
| `focusRules` | 7 条 | 旧项，仍兼容但建议迁移：只有 `codeProfiles` 还是默认值时才生效，写法是 `glob => 侧重名` |
| `budget.fixRounds` | 2 | 每个 Slice 最多修几轮 |
| `budget.dispatches` | 10 | 每个 Slice 最多派发几次 |
| `snapshotWarnMB` | 500 | 快照库超过多少 MB 时 `status` 提醒；0 = 不提醒 |
| `p4CodeExtensions` | 代码扩展名白名单 | P4 下允许 check out 的代码文件类型 |
| `plainWords` | 20 个词 | 报告和设计稿的用语检查词表 |
| `convergenceReminderMinutes` | 20 | 内置 Designer / Tasker / Reviewer 派出后多少分钟还没交回，宿主就用 `schedule` 到点主动提醒 Lead 用 `send_message` 问进展或重派；收件自动取消，外部 CLI 派发不安排；0 关闭，宿主没有 `schedule` 服务或安排失败时退回原来的 ⏰ 横幅 |
| `reviewStandard` | `docs/review/review-standard.md` | 单独审查时给审查者的指南 |
| `modules.<模块>.enabled` | true | 是否加载对应 Skill |
| `externalAgents.<角色>.*` | 关闭 | 两个外部角色各自保存 `enabled` / `cli`（`claude` 或 `antigravity`）/ `model`；开了的那个角色在切片流程里改走本机 CLI |

### 设置入口

- **dsh-tui**：`/settings` → **Slice Pipeline**，按模块分页。
- **Desktop / Web**：**设置 → Slice Pipeline**，与插件通用设置是同级入口。原来的「设置 → 插件 → Slice Pipeline」页签已经去掉，不会出现两个入口。

### 开发统计入口

- **左侧导航「开发统计」**：在主区域打开统计页，查看当前工作区里已有模块的开发时间、检查、返工与材料。
- **工作区右键或「···」菜单 →「查看开发统计」**：打开同一个页面，并直接选中被点击的工作区。

统计页只读模块自己已经记下的记录、宿主私有目录里按计划保存的新片过程证据和材料大小：不扫会话日志、不补写历史切片记录、也不因附属保存失败而拦住正常开发动作。新开工的切片会按工作区、目录与计划代次分文件异步记录真实命令子进程耗时、Lead 流程耗时、等待用户关口、明确空闲状态与材料字节数，并按派发的任务书把内置和外部的 Designer、Tasker、Reviewer 的模型执行对上阶段、段和逻辑轮次：初审与修复、修复后的复审分别单列，只有已核验的修复交付和审查收件才算完成轮次，取消、重派和重复收件不抬高轮次；返工耗时只取同批可证实的修复与复审执行区间，给出它占已证实执行时间的比例。页面区分「历史记录」「实时采集」「混合来源」，并展示未开始、进行中、已结束（未验收）、已验收及各阶段执行明细；缺数据的数字显示「—」，只能算出部分的合计标「部分数据」（并区分证据未收全与简表行数裁剪）；没有模块和读不出来是两种不同的提示。切换同一工作区里的会话不会改变已选工作区、模块和统计范围。设置入口和两个统计入口都不依赖订阅插件。

模块详情页还有一节「旧版对照」，用于把在用流程的质量、有效工时和投入放在一起看，不改动任何交付行为。同一模块的片按样本来源（真实生产、模拟、来源不明、坏标记）、交付协议（更早协议、`reviewFlow 2`、V2）和范围、风险、负载、验收四项口径分组：来源、协议或口径不同的片不会合成一个数，也不跨协议或跨来源算差值。V2 只认这一片自己可读的交付协议记录；记录在但读不出来的单独成组，不并进旧协议，也不并进 `reviewFlow 2`。**本版真实统计入口不会把样本判成真实生产**：实时采集（`live-capture`）、宿主核实（`host-verified`）、宿主测量（`host-measurement`）只作为证据码保留，样本仍归「来源不明」；`bound: true` 只有在 `schema: 1`、`coreSchema: 1` 且候选、政策与状态齐全可读时才记为 `host-measurement` 证据，残缺或错版的绑定判定不记为 `host-measurement`（没有其他宿主事实时归「来源不明 / 没有实时证据」），即使完整可读且带 `targetMachineVerified: true` 也只算宿主证据、不算整片生产环境正证。没有独立可信来源标签的样本一律归「来源不明」，不进「真实生产」或首次通过分母；真实详情路由下 `origins.production` 与首次通过分母都为 0。纯聚合正例（显式传入 production 样本的测试）只验证公式与聚合口径，不是线上实绩；只有来源为真实生产的组才按生产组展示，模拟（含脚本模型、模拟测量）、来源不明和带损坏标记的样本各自成组，只在组内展示观测值，标「不计入真实生产」，不能用来推算生产收益。每组列出：样本数；首次通过（片里每个必需的段都各自取第一份交付，它的检查要真通过、首次审查也不能因此返工；分母是有完整结果且首候选可核对的片，无法确认首候选、未结束、跳过必需项和缺证分别单列）；本组证据覆盖（执行证据完整、部分、缺失各几份，资源证据几份有数，首次通过分母）；已完成的修复轮次、待办和验收后问题；各样本墙钟之和、有效工时（区间并集）、等待用户、空闲、未知时间，以及初审与复审各自的执行用时。重叠的工作按时间并集算，资源按强模型、低成本模型、未归类和外部运行分别累计调用次数、累计运行时间、token 与有据可查的费用；真实命令子进程单列一栏「命令运行」，只给运行次数和累计运行时间，不算模型调用、不进上面任何一档，也没有 token 和费用（显示「—」并注明没有用量和报价证据，不写成 0）。按角色（Lead、Designer、Tasker、Reviewer、无法归类）另列一份投入：内置调用次数、外部运行次数、累计运行时间、输入/输出 token 与费用；角色只按采集记录里真实写下的角色归类，不按配置、时间或模型名猜，命令也不计入任何角色。每组顶部有「样本来源与证据覆盖」汇总：纳入样本数、四类来源数、证据完整度、资源证据覆盖，以及仅统计真实生产的首次通过覆盖。每个数字都带「几份样本有数」的覆盖数，缺项显示「—」、只算出下限的标「部分」；没有样本时只写「还没有可对照的样本」，不显示 0% 或任何提效数字；这一节只并列展示，不泛算差值，也不据此宣称提效。旧宿主返回没有这些新字段时，统计页照常显示原来的分组和数字：不把缺失来源当成真实生产，也不把未知当成 0。

老记录只按老证据算：命令实跑区间取自验证记录，等待取自已关闭的等待关口，初审/复审的执行区间和模型调用则要新片按计划采集后才有，读不到就显示「—」并写明覆盖数，不写 0、不按时间戳差推导、也不估算引擎节省。旧记录没有实时来源证据，按「来源不明」单独成组；本版的实时采集、宿主核实、宿主测量和无标签样本也只保留证据码、同样归「来源不明」，都不进入真实生产样本或首次通过分母。采集有缺口时，已经看到的那几次调用仍然列出，但标「部分」说明只是下限，不当成测全。采集侧只把宿主已提交的模型用量和真实 provider/model 记进边车，并按用户给角色配的模型路由区分强模型和低成本模型；没有路由就不猜，归到「未归类」。外部 CLI 按真实运行边界算运行次数，自己累计运行时间和 token；费用只累计 runner 自己报告、来源一致的 USD（不是账单），没有报价就显示「—」而不是算成没运行，AntiGravity 的窗口比例不入账；外部的一次运行也不当成一次模型调用。

### 生效方式

- 设置保存后，下一次调用 `slice_module` 就按新值执行，不需要重启。
- 模型路由例外：会话白名单是会话创建时的快照，新路由不在里面时要新开一个会话，宿主会直接拒绝不在白名单里的路由。
- 修改 `lib/` 或 `cordis.patch.yml` 后，需要完整重启 Desktop / dsh-tui。
- 修改 `docs/` 或 `SKILL.md` 后，下一次 Skill 加载或新会话生效。

## 使用

前置条件：目标 profile 启用插件；配置好模型路由，并按约定命名各角色的子智能体实例（`subagent_designer` / `subagent_task` / `subagent_reviewer`）即可自动生效，名字不按约定时才需要写 `subagentTools`；模型要么写在这些实例的 `agentOptions` 里，要么让实例接受按次传 `provider` / `model` / `reasoning_effort` 且这条路由在当前会话的白名单里；工作区是 Git 仓库或 P4 工作区（一个模块可以有 1 到 4 个）；本机有 `git`，P4 工作区还需要本机 `p4` 命令和可用的子智能体工具。

1. 用户说"开个模块"或"接着做某个模块"，加载 `slice-module`。
2. 新会话先调 `slice_module` 的 `status` 看状态和下一步；新模块从 `init` 开始。
3. 和用户讨论、用 `decide` 记录决定，并在 `init` 时定流程模式（`workflow`）；C 模式让 Designer 写阶段大纲，`outline-ingest` 导入、用户批准后 `outline-approve`，非 C 模式直接建好 S01。用户要求跳过某个阶段时用 `skip` 记下原话和范围。
4. 用户说做某个 Slice 时，按 `docs/module/lead-guide.md` 里的调用顺序推进：`slice-start` → `design-ingest` →（B / C）`design-confirm` →（A2 收件自动推进）`check` → `review-render` → `review-ingest` → `report` → `accept`（验收即完成；提交后可选 `submitted` 登记）；跳过的阶段按 `status` 给出的下一步走（可审查 / 可报告 / 可验收 / 已结束未验收）；用户说停、要重排、要结束时分别用 `abandon` / `replan` / `close`。
5. 每次派发都只把工具返回的三行消息交给子智能体，任务书正文留在文件里；派发完结束这一轮，不要用 `wait_agent` 等子智能体。
6. 子智能体不调用 `slice_module`；所有动作只由 Lead 调用。

交付协议的人工操作只在接了受信宿主的安装里可用：升级技术根会话、正式开工确认、撤权和单独授权退回由 `host-operation` 发起，各自取得本人确认。没接受信端口的安装照常按旧默认运行，`status` 只多一段只读诊断。受信环境在同一进程里用 `lib/slice-module/delivery-composition.js` 的 `createTrustedDeliveryComposition` 接上这些端口；真实宿主证明不了的端口会列成阻塞项，不会用替身冒充。严格 P4 与混合项目的逐区核验只在隔离受信入口的试验里接入：默认入口仍拒绝，真实 P4 仍禁止，离线模拟与假 P4 不是生产授权，真实 P4 / 混合主链尚未现场验收。

### V2.1 剩余能力：使用方式与验收边界

这一轮补上严格 P4 / Git+P4 混合项目的逐区核验、严格逐件回退、分代统计和只读模块摘要；连同上一批的动态排期、挂起插队、隔离并写和单写整合，使用方式与缺口如下。**这些都还没有在真实桌面、真实宿主机、真实 P4 或真实模型上现场验收**：离线夹具、隔离模拟和手算样例只能证明对应规则和拒绝路径，不等于生产可用。

- **开发统计（既有页面，不是工作区 C）**：从左侧导航「开发统计」或工作区菜单「查看开发统计」打开同一个既有页面。模块详情「旧版对照」现在按来源、协议和四项口径分组：真实生产、模拟、来源不明和坏标记各自成组，只有来源为真实生产的组进入首次通过分母；但本版真实统计入口不把实时采集、宿主核实、宿主测量或无标签样本判成真实生产（只保留证据码、归「来源不明」），真实详情路由里 `origins.production` 与首次通过分母都是 0，纯聚合手算正例不是线上实绩；模拟、脚本模型和坏记录只作组内观测，标「不计入真实生产」，不能用来推算生产收益。每组另列证据覆盖、分角色投入和命令累计运行；`wallMs` 是各样本墙钟之和，有效工时是区间并集，命令和模型资源是累计投入，不能混读。未知和缺成本显示「—」并写明几份样本有数，只有完整清单证实的 0 才是 0；空样本不显示 0% 或提效。旧宿主返回没有这些字段时页面照旧显示，不把缺失来源当真实生产，也不把未知当 0。合成手算样例、纯聚合公式与客户端静态渲染已离线核对，不代表线上实绩；真实桌面页面没有现场实跑。
- **只读模块摘要（`status` 的 `progress` 与 `hostSummary`）**：新交付协议的模块在 `status` 末尾多一段「模块进度（只读摘要）」，并在返回里带 `progress`：协议计数、授权与能力、工作区、各片的签发 / 登记 / 启动 / 收件、挂起与下一步，只根据正式模块记录和 `hostSummaryFactsOf` 白名单净化后的宿主事实得出，不派发、不登记、不写入、不唤醒、不读会话正文；只读摘要不改旧流程模块的输出。新投影只保留结构化代码、布尔和固定文案，不回显诊断自由文本、路径、其他模块 scope 的未结操作、挂起 / 就绪原文、审批编号或异常详情；原有 `hostReport` 与旧 `status.text` 原样保留用于旧排查，不属于净化投影。`status` 另带 `hostSummary`（不含 `rootId`、`sessionId`、`authorizations`、`relay`、`installId`、`hostId`、能力内部事实和原件路径）。`delivery-composition` 子路径导出 `moduleProgressSummaryOf` / `hostSummaryFactsOf` / `workspaceModuleGroupsOf`；宿主实例 `readSummary({ moduleDir })` 只回净化摘要，失败只给笼统原因、不回退原始诊断或会话，`readWorkspaceGroups` 纯透传。`workspaceModuleGroupsOf` 用合成 Workspace/Session 标识离线演算了模块分组；**当前 Desktop 的原工作区列表没有模块父行插入点，真实工作区 C 界面仍未接、未做界面实跑验收**；不替换侧栏、不新增第三会话，也不拿统计页或摘要冒充 C。
- **宿主诊断与受信入口**：默认入口仍然零授权、零受信端口、零 P4 命令：不授权、不挂受控事件组；P4 / 混合区在 `status` 里准确报 `unqualified`，受控 V2 动作被拒绝，设置、请求参数和环境变量都不能提供端口或权限。只有另行获准的隔离环境通过包的独立子路径 `dsh-slice-pipeline/delivery-composition` 的 `createTrustedDeliveryComposition(ctx, options)` 显式装配 `deliveryWorkspaces` / `deliveryRevert` / `deliveryMeasurement` 等受信端口，缺端口就拒绝并列出阻塞项；模拟平台仍固定 `mode: 'isolated-simulation'`、`realP4Enabled: false`、`realP4Allowed: false`，声明 `realP4Enabled: true` 会被拒绝且不会传给工具；受信端口只有 `connected` 的完整解析能力才进入工具上下文，缺 `openedOwners` / `emptyOpened` / 身份解析器、不受信来源或声明真实 P4 都零 P4 命令、`unqualified`，不降级为纯 Git。撤权走停止损失时同模块同代的已存授权绑定优先、不先等 P4，仍要本人确认、独立复核和停写请求，跨代或异模块的绑定不复用。模拟平台和隔离夹具的结果不是生产授权，不解锁真实 P4、日用环境或真实审批。真实 DSH 本人审批、真实模型和实际档位、真实宿主执行权限与持久权威仍未实测。根入口仍保持原 7 项导出，没有新增工具动作或参数。
- **严格 P4 与混合项目逐区核验**：只在隔离受信入口的试验里对实际走 V2 / 显式 `team-v2` 的片生效；旧混合模块未选 V2 时 `slice-start` 仍走旧路，不写 `deliveryV2`、不迁移、零 P4 命令。不新增工具动作、参数或设置；纯 Git 模块原路不变，不因缺 P4 端口受阻。每个 P4 工作区先核可信绝对程序、获准只读范围、服务端 / 用户 / 客户端 / 字符集 / 映射、项目用 `verifyP4PendingCl` 预登记绑定的 pending CL（`preRegistered`，旧路裸 `cls.<区>.number` 不算）与文件归属；旧混合模块在显式 `decide deliveryMode:'team-v2'` 时可由受信 `deliveryWorkspaces.pendingChanges` 补登记绑定，再按新版本重核资格并走原本人审批（两步，候选不是用户传号；普通 `decide`、停用、重复启用不补登记也不读 P4，损坏绑定或带旧归属 `files` 的裸号拒绝）。Git 区与 P4 区分开取证，写进正式报告末尾「附：多工作区逐区证据」（`report` 返回同一份 `workspaces` 只读对象）。实际走 V2 时任一 P4 区缺资格就整块混合项目拒绝，Git 片也不放行、不降级为纯 Git；默认或他人 CL、映射变化、根外文件和读回失败都会拒绝，不回退 PATH、不猜空表、不创建或抢占 CL。恢复（`resume`）先向本人确认并在交权前异步重核；已 `released` 的交权不重复 `release`，最终生效前在锁内对同操作号、同封条、同片的挂起记录做同步同版重核（版本须为锁内刚核验的准确版本，并对计划 / 协议代次、原授权与撤权状态、工作区与 P4 绑定、逐区资格含 P4 View 映射与打开表摘要做基线比对），缺同步事实、版本漂移或资格失败就拒绝并保持挂起；`status` 与撤权不因 P4 资格读失败而不可用。真实 P4 沙箱、真实 Git+P4 混合主链和真实审批仍未现场验收；View 映射漂移拒绝与已让位 `suspended` 正常恢复只在离线假 P4 + 真实工具入口的定向探针里通过（8/8、7/7），不替代真实 P4 验收；P4 默认单写，同 CL 不并写，缺独立 client / CL / 真实写区 / 构建区证据时不承诺并行。
- **严格逐件回退**：只对 V2 交付片生效，旧流程片和未走严格路径的既有 `revert` 行为不变。V2 片所在模块含 P4 / 混合工作区，或在受信入口装了逐件授权端口 `deliveryRevert` 时走严格逐件模式；缺 `deliveryRevert` 时严格 P4 / 混合回退拒绝（不影响旧 legacy 回退），端口不可调用时也拒绝、不退回普通回退，真实产品默认入口不启用真实 P4，只有隔离受信入口的试验里才真正放行。严格模式按件核对映射、归属与执行前后证据，遇到归属变化、撤权、超时或读回不确定立刻停下，不把 Slice 记为已退回，原状态、候选和检查保持原样；`slice.revertPartial` 和返回里记 `items[]`（`state: 'processed' | 'pending' | 'unknown'`、`outcome`、`reason`、`commandSent`、`local`、`before`/`after` 证据）、`stop: { kind: 'revoked' | 'changed' | 'timeout' | 'unknown', reason, at }`、`journalPath`（`<moduleDir>/<sliceId>/<sliceId>-revert-journal.json`）与恢复材料；超时停在当前项记 `unknown`（`commandSent` 可能为 false），后续项 `pending`，归属漂移当前项 `pending` 且 `commandSent: false`，`status` 的「退回没有做完」提示自动出现。逐件档案 `<sliceId>-revert-journal.json` 还参与只读判定（`absent` / `conflict` / `unsettled` / `closed` / `clean-cancel`）：`unsettled` 或 `conflict` 会挡本片及直接依赖的自动跳过和推进入口，`status` 只答不回写、不消费跳过，并给出只读摘要 `revertJournalBlocked`（仅状态与计数，无路径或原文）；`slice-start preview` 与 `delivery-attempt` 的 `receive` / `cancel` / `reconcile` 不挡；`close` / `replan` 经工具入口在 blocking 时拒绝；`closed`（终态匹配）、`clean-cancel`（仅取消专用阶段且未写未发、各项保持初态、同请求号）和 `absent` 不挡，有效干净取消后同代后续新检查从头预检；旧版逐件档案缺 `requestId` / `planGeneration` / `patchSha256` 的档案按冲突拒绝，不迁移、不补字段。返回提示不要重放（`ok:false`、`needsUser:true`、`strict:true`），再次调用从 journal 续办：已处理项只重核、不重发命令，待处理 / 未知项按现状续办，未知核实不清就保持未知，全部核实完成才写 `reverted` 并清掉 `revertPartial`。仅用 `offline-simulated` 的离线假 P4、模拟受信端口、内存端口和临时 Git 快照验证过，真实 P4 / 宿主授权 / 写区门 / 混合联调 / 桌面 / 模型 / 部署未现场验收；未结回退档案存在时，`close` 拒绝清理、`replan` 拒绝搬档，快照和旧目录材料都保留；清快照在目录锁内复核档案并先改名隔离再删，重排也在同一把目录锁内完成搬档与失败恢复。受控提交（`submitted`）也只在隔离受信入口按同版已提交证明逐片判定：同一 client / user 的 CL 确为 `submitted`（`pending` 不算）、冻结检查归属的每个文件列在该 CL 自己的 `Files` 里、映射不重叠且与预登记 / 冻结检查 CL 同号、空 opened 须显式证明；它不证明版本内容。只有带自己开工授予 / 执行根的片可写，批里合格片照写、被拒片逐片给原因并留住引用，锁内撤权整批 `rejected` 零写；旧两代仍按原只读核对与提示，不套用严格证明；退回未结 / 冲突的片逐片拒提交。
- **动态排期、挂起与单写整合**（上一批已交付）：`schedule` 只对未开工片预览/确认插入、追加、移动、改依赖，改计划不换计划代次；`suspend` / `resume` 的插队片必须用事先登记的非主区独立 Git 工作区，停写未证实不放行，迟到件只作历史；分路整合由未参与分路写入的独立整合者在预登记独立区按共同基准单写合并，新候选重新冻结并重新整片强审。详见 `docs/module/actions.md` 与 `docs/module/lead-guide.md` 6.8；真实宿主停写观察、跨进程竞争和真实模型现场仍未验收。

## 迁移到新机器

1. 在新机器安装同一版本的 `dsh-slice-pipeline`。
2. 先备份新机器上已有的 `~/.dsh/AGENTS.md`（如果有），再用本包的 `docs/global-agents-entry.md` 全文替换它（Windows：`C:\Users\<你>\.dsh\AGENTS.md`），作为全局轻量入口。
3. 重新配置四个角色的 provider/model 和各档审查设置；模型路由与机器相关，不能照搬。`roles` 与 `reviewTiers` 里的值能不能真的传下去，看第 4 步那个实例是否支持按次选模型、以及这条路由是否在当前会话的白名单里；不满足时以实例的 `agentOptions` 为准，需要时新开一个会话。
4. 在新机器 profile 里按约定注册各角色的子智能体实例：`subagent_designer` / `subagent_task` / `subagent_reviewer`，模型写进实例的 `agentOptions`，或让实例接受按次传 `provider` / `model` / `reasoning_effort`；名字就是约定名，插件会自动按角色找到它们，不用改设置。实例名不按约定时才需要把名字写进设置项 `subagentTools` 的 `designer` / `task` / `reviewer`。
5. 模块目录不需要集中搬：新模块默认建在各自项目里（`<仓库顶层>/AIOut/<模块名>`），老模块留在原地，调用时用 `moduleDir` 显式指过去；确实要把一批不在仓库里的老模块集中放，再在设置里填备用模块根目录 `aiOutRoot`。

## 回滚

1. 卸载新版本，装回 `0.13.0` 的包，完整重启 DSH。
2. 用迁移前的备份恢复 `~/.dsh/AGENTS.md`，避免全局入口指向已经不存在的 Skill；没有备份时，用 0.13.0 包里的 `docs/global-agents-entry.md` 取旧版全文。这份模板不包含你自己加过的内容。
3. 旧插件不认识的模块目录可以留在磁盘上：`module.json` 是纯数据，不会被旧插件改写；需要旧流程时按旧包的使用说明操作。
4. 回滚后如果还要用旧插件，把 profile 和模型路由恢复到旧配置。

## 包内结构

npm 包只包含 `package.json` 的 `files` 白名单；`test/`、`AIOut/` 不进包。host 代码在 `lib/`，模块工具的核心在 `lib/slice-module/`。

```text
dsh-slice-pipeline/
├─ package.json
├─ cordis.patch.yml
├─ README.md / LICENSE
├─ lib/
│  ├─ index.js              # host 入口：Skill provider、slice_module 与 external_agent_run、三条 claude-* 路由、统计查询路由、tui 设置
│  ├─ client.js             # Desktop / Web 设置页 + 开发统计页 + BetterSidebar 进度 tab
│  ├─ config.js             # 配置 schema、模块定义、默认值和解析小工具
│  ├─ paths.js              # 文档路径解析
│  ├─ inject.js             # Skill 正文注入：配置摘要和模块文档路径
│  ├─ skills.js             # Skill 发现与加载
│  ├─ tui.js                # dsh-tui 设置分区
│  ├─ review-package.js     # patch 解析小工具（stripCr、diffHeaderPath、parsePatchStats）
│  ├─ external-agent.js     # external_agent_run 工具 + 进度事件 + 按角色选执行器
│  ├─ external-cli-discovery.js  # 双 CLI 自动发现、故障隔离与白名单投影
│  ├─ antigravity-cli.js    # AntiGravity 发现、模型清单与只读 ACP runner
│  ├─ antigravity-model-map.js    # 模型族 / 推理档位归纳（host、tui、设置页共用）
│  ├─ claude-sdk.js         # Claude Agent SDK 惰性安装与只读 one-shot runner
│  ├─ tool-schema.js        # 参数 / 输出 schema 方言转换
│  ├─ slice-metrics/        # 开发统计：只读查询路由、归属核对、新片过程证据异步收集与存储、统计计算
│  └─ slice-module/         # 模块工具本体
│     ├─ tool.js            #   slice_module 工具定义、动作表和参数校验
│     ├─ module-actions.js  #   init / status / decide / outline-ingest / outline-approve
│     ├─ slice-actions.js   #   slice-start / design-ingest / design-confirm / scope-add / check / report / accept
│     ├─ workflow.js        #   流程模式、跳过规则和设计推理档位（纯策略，不读写状态）
│     ├─ workflow-actions.js #  skip / unskip / upgrade 与跳过到点时的进度衔接
│     ├─ verification.js    #   验证命令的范围过滤、并行与证据复用
│     ├─ review-workflow.js #   审查侧的跳过、作废与问题收尾
│     ├─ review-material.js #   产品优先的审查材料分类
│     ├─ convergence.js     #   根因归组、阻塞判定与按模式的修复预算策略
│     ├─ observations.js    #   结构化观察值、冻结断言与修前修后比较
│     ├─ arbitration.js     #   Designer 技术裁决的派发、收件与核对
│     ├─ delivery-*.js      #   交付协议 V2：受信宿主、双根、隔离写区、挂起、排期、整合与只读摘要
│     ├─ delivery-p4.js     #   严格 P4 身份与预登记 pending CL 核验（仅隔离受信入口）
│     ├─ delivery-workspaces.js # Git / P4 逐区资格与可追溯证据
│     ├─ delivery-revert.js #   严格逐件回退、中断保留与续办（仅隔离受信入口）
│     ├─ delivery-progress.js # 只读模块进度摘要与工作区分组合成
│     ├─ store.js           #   module.json 读写（带版本号、先写临时文件再改名）
│     ├─ module-doc.js      #   生成给人看的 module.md
│     ├─ ids.js             #   S / D 编号规则和已用编号
│     ├─ leak.js            #   编号泄漏检查
│     ├─ patch-order.js     #   patch 文件段排序
│     ├─ snapshot-git.js    #   私有快照库（只读工作区）
│     ├─ git.js             #   只读 git 命令封装
│     ├─ run-command.js     #   编译 / 测试命令和日志
│     ├─ report.js          #   阶段报告和用语检查
│     ├─ taskbook.js        #   Designer / Tasker / Reviewer 任务书
│     ├─ board.js           #   团队任务板
│     ├─ dispatch-check.js  #   派发前检查（工具、模型、团队模式）
│     ├─ budget.js          #   预算和停下记录
│     ├─ focus.js           #   侧重文件和按路径选侧重
│     └─ fs-utils.js        #   路径和原子写入小工具
├─ skills/
│  ├─ slice-module/         # 模块流程 Skill
│  ├─ slice-review/         # 单独审查 Skill
│  └─ slice-diagrams/       # 制图 Skill
└─ docs/
   ├─ INDEX.md
   ├─ global-agents-entry.md
   ├─ module/               # Lead 流程、动作参考、Designer 指南
   ├─ coding/               # 通用编写标准与按语言分的语言标准（C 族 / C# / Shader）
   ├─ patch-delivery/       # 补丁交付总则与按语言分流的入口
   ├─ review/               # 单独审查指南
   ├─ diagrams/             # 制图规范
   └─ shared/               # 语言规范、派发协作、外部 CLI 排错
```

## 外部 Agent 通道

Designer 与 Reviewer 各自选择本机 CLI，互不影响：

| 项 | 取值 | 说明 |
| :--- | :--- | :--- |
| `externalAgents.<角色>.enabled` | true / false | 该角色是否允许直接调用 `external_agent_run` |
| `externalAgents.<角色>.cli` | `claude` / `antigravity` | 只影响该角色；切换不清空模型 |
| `externalAgents.<角色>.model` | 模型 id | 留空 = 用该 CLI 的原生默认模型 |

- 两个 CLI 都由插件自动发现，不需要手填可执行文件路径；设置页同时显示安装状态和发现不到的原因。
- AntiGravity 的模型来自 `agy models` 第一列的真实模型 id；设置页按模型族分组，档位只列该族真的有的那些，例如 `Gemini 4 Neon` + `High` 保存为 `gemini-4-neon-high`。不存在的组合会明确提示，不会换成别的模型。
- AntiGravity 在 ACP 会话里把基础模型与 `thought_level` 分开设置：`gemini-4-neon-xhigh` 会拆成 `gemini-4-neon` + `xhigh`。`externalAgents.effortLevel` 对 Claude 和 AntiGravity 都生效，非空时显式覆盖模型后缀；AntiGravity 当前只接受 `low/medium/high/xhigh`，`max` 或未知档位会明确拒绝，不会降档。
- 保存的模型暂时不在清单里、清单为空或发现失败时，界面保留原字符串并标出来，不擅自改写；执行时再按 ACP 实际公布的基础模型和档位分别校验。
- 如果 AntiGravity 会话没有公布模型或 `thought_level` 选择项，或没有请求的模型/档位，任务在启动前就明确失败，既不忽略配置，也不会自动换通道。
- 执行严格只读：AntiGravity 走 `agy acp --stdio`，插件在工具执行前逐个允许或拒绝，而且只选一次性的“允许这一次”，不会给出永久授权。读文件和搜索类工具放行；shell 只放行经过分词和逐程序、逐选项校验的只读白名单命令，重定向、串联、未知程序、写入及无法证明只读的命令一律拒绝。Claude 仍用工具白名单加只读 bash 规则。
- 模型与推理档位要分别等 ACP 回执确认确实应用后才发任务；回执缺字段、模型漂移或档位不一致都在发任务前直接失败。空模型和空档位不改配置，按会话原生值执行。
- 进度 tab、任务视图和历史列表按事件里记录的实际 CLI 标出 Claude 或 AntiGravity；无法识别时显示“外部 Agent”，不再默认写成 Claude。
- 结果是 JSON 对象并再用调用方 schema 校验（host 侧 `ajv`）；失败只报错，不会改走另一个 CLI，也不会退回 DSH 子智能体。

## 版本要点

- **0.16.0**：用户决定权落成动作，收尾不再绑提交。① 新增 `abandon`：用户说停就停一片，不需要检查通过或提交，不动工作区、不删证据，patch/快照/报告保留，之后仍可 `revert`；下游已开工的片改成等你决定，可用 `resolve` 解除。② 新增 `replan`：方向或计划变了要重排所有 TODO 时，把旧模块整体归档到 `<模块目录>/.archive/<时间>/` 并在同一目录建干净的新模块（Slice 编号从第一片重新开始，`replannedFrom` 留痕），不碰工作区与 P4 旧 CL；旧的 D 编号决定和设计豁免随旧模块归档；新模块带 `planGeneration`，内置子智能体名字、任务书正文和收件要求都按代区分：内置交付只收带回执、且任务书指纹要对上本代，旧计划的交付进不来；外部 CLI 仍用宿主收件凭据。③ `close` 改按终态判断并支持 `force: true`：还有 Slice 没做完也能按用户的话结束，把这些片记为放弃并写进 `closedWith`；快照库默认保留（确认不要才加 `purgeSnapshots: true`，删除时先隔离再删，不会误删重启后的新基线），已结束的模块只允许 `status` / `close` / `replan` / `submitted`。④ `accept` 就是完成标志：`submitted` 降级为可选登记（记 `commit`、清快照引用，状态仍是已验收），文档、流程图和 `status` 的下一步都不再把提交当收尾；`revert` 会拒绝已登记提交的片。
- **0.15.0**：模块默认放进各自的仓库。① 模块目录改成 `<项目仓库真实 git 顶层>/AIOut/<模块名>`，`aiOutRoot` 默认改成空，只在模块不在任何仓库里时当备用根目录用。② `slice_module` 新增两个参数：`projectRoot`（项目目录的绝对路径，可选）和 `primaryWorkspace`（工作区名，只给 `init` 用，会写进 `module.json`）；`init` 不传 `projectRoot` 时取主工作区，定位优先级是 `moduleDir` > `projectRoot` 或主工作区加 `module` > `aiOutRoot` 加 `module` > 明确报错并说明该补哪个参数。③ `init` 在项目内建模块时自动幂等写仓库自己的 `.git/info/exclude`（`/AIOut/<模块名>/`），写完当场复核隔离，返回 `exclude: { changed, path, rule, problem?, fallbackIgnored? }`；P4 工作区不写 `.p4ignore`，改查 `p4 opened`。④ 快照把仓库里认出来的模块目录整段排除在 patch 之外，`check` 与 `review-render` 会重新核对隔离是否还成立。
- **0.14.0**：改成模块流程。① 工具从 `slice_pipeline_run` 换成 `slice_module`，按 `action` 区分模块级和 Slice 级动作；状态只在模块目录的 `module.json` 里，跨会话有效。② 六个 Skill 收成三个：`slice-module`、`slice-review`、`slice-diagrams`。③ 任务书和指纹由插件生成，Lead 只转发三行派发消息；子智能体不调用工具。④ 每个 Slice 由插件拍基线快照、生成 patch、做编号检查并运行编译测试；审查按侧重分档，修复轮由 🔴 和必须修的问题触发，预算到上限就停下。⑤ 设置页新增模块根目录、审查分档、侧重规则、预算、快照提醒、P4 白名单、用语词表；删掉旧的阶段、修订轮数和执行方式设置。⑥ 一个 Slice 的改动可以整份退回（`revert`）；设计确认和检查时会提示同一个工作区里其他模块改过的同一批文件；Git 之外还能用 P4 工作区（模块 CL、多工作区、外部编译证据）。⑦ 默认使用子智能体团队，团队模式没开时插件自动打开。
- **0.14.0 外部通道（同版本内补齐）**：Designer 与 Reviewer 可各自选择 Claude Code 或 AntiGravity；新增双 CLI 自动发现路由 `/plugins/dsh-slice-pipeline/external-cli-discovery`，按模型族与推理档位归纳 AntiGravity 模型，AntiGravity 走 `agy acp --stdio` 的只读执行器并在 host 侧用 `ajv` 校验结构化结果；进度、结果文件和历史记录标出实际 CLI。切片流程也已接通：Designer 与 Reviewer 各自按角色设置走外部 CLI，`slice-start` / `review-render` 直接给出可原样转交的 `external_agent_run` 参数，结果由 `design-ingest` / `review-ingest` 收件；每次派发有独立目录、任务书指纹和宿主写的收件凭据，失败只报错不换路；Tasker、修复和下一段仍走内置子智能体。
- **0.13**：Lead 只负责分发；设计与切片说明由 designer 同轮产出，任务书和结果都走文件路径。
- **0.12**：Designer / Reviewer 可切到本机 Claude Code；外部执行严格只读、失败不降级。
