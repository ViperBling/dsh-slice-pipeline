# 模块流程：Lead 指南

> 读者：模块流程里的 Lead（主会话）。这里讲状态记在哪、每个动作什么时候调、什么时候停下问用户；所有动作都通过 `slice_module` 工具调用。
> 这份文件的绝对路径由插件注入；读不到就报告路径，禁止 `find /` 或扫描盘符。

## 1. 三处状态各管什么

```mermaid
flowchart LR
  L["Lead"]:::lead -->|"每个动作都经过插件"| M["module.json<br/>契约、大纲、证据、CL、待办<br/>跨会话有效"]:::plugin
  M -->|"插件以 Lead 身份建任务、标完成"| T["团队任务板<br/>本会话的设计、实现、审查任务<br/>会话结束即失效"]:::lead
  M -->|"记录快照编号"| S["私有快照库<br/>每个工作区一个"]:::plugin
  S -->|"只读取"| W["用户的工作区<br/>Git 或 P4"]:::user
  classDef user fill:#fde68a,stroke:#b45309
  classDef lead fill:#bfdbfe,stroke:#1d4ed8
  classDef plugin fill:#e5e7eb,stroke:#374151
```

关键点：快照库对用户工作区只读；任务板和 `module.json` 说法不一致时，以 `module.json` 为准。

- **`module.json`**：唯一的状态来源。插件写，Lead 不直接改文件。里面记契约（目标、非目标、验收、决定）、阶段大纲、每个 Slice 的设计和证据、预算和停下原因。
- **团队任务板**：一个根会话和它派出的子智能体共用，新会话看不到。插件在派发类动作里直接建任务（设计稿 → 实现 → 审查），子智能体开工时认领、交付时标记完成。任务书里写任务编号。
- **私有快照库**：放在模块目录的 `.snapshots/` 下，用单独索引指向用户的工作区。每个 Slice 在确认设计时拍基线，每次检查拍一轮；patch 和轮次增量都由它算出。它不会改用户仓库的 `.git`。

## 2. 团队是默认的工作方式

开发或修 Bug 都默认使用 DSH 子智能体团队：Lead 派 Designer / Tasker / Reviewer，任务写在团队任务板上。团队模式没开时，插件在派发类动作里以 Lead（根会话）的身份自动打开，并在返回文字第一行写"已为本会话打开团队模式"。只有自动打开失败（调用方不是根会话、拿不到任务板服务、调用报错）时，才停下来提示用户去模型菜单里打开，不要自己想办法绕过。

`status` 不是派发类动作，不会自动打开团队模式；它只在文字里提示"下一次派发时会自动打开"。

## 3. 模块级：只做一次

```mermaid
flowchart LR
  A["用户提出一个模块<br/>开发或修 Bug 都一样"]:::user --> B["讨论定型<br/>决定记成 D01、D02……"]:::lead
  B --> C["Designer 出阶段大纲<br/>每片：交付什么、怎么验收、依赖、规模"]:::agent
  C --> D{"用户批准大纲？"}:::user
  D -->|"要改"| B
  D -->|"批准"| E["大纲生效<br/>等用户触发第一个 Slice"]:::plugin
  classDef user fill:#fde68a,stroke:#b45309
  classDef lead fill:#bfdbfe,stroke:#1d4ed8
  classDef agent fill:#bbf7d0,stroke:#15803d
  classDef plugin fill:#e5e7eb,stroke:#374151
```

关键点：大纲只写每个 Slice 的目标、验收、依赖和规模，不写 `file:line`；代码细节等轮到这个 Slice 时由 Designer 按当时的代码再写。

1. 和用户讨论目标、非目标、验收方法和硬约束。确认一条就用 `decide` 记一条（原文、理由、用户原话），得到新的 D 编号。
2. 让 Designer 写阶段大纲。当前没有单独的"生成大纲任务书"动作：直接给 Designer 派任务，要求交回一个 JSON 文件（放在模块目录里），每个 Slice 带 `id`、`title`、`delivers`、`acceptance`、`dependsOn`、`size`、`focus`；已经在大纲外做完的 Slice 可以写 `doneOutside`。
3. `outline-ingest` 导入大纲：编号必须从 `S01` 起连续，依赖只能指向前面的 Slice，每个 Slice 都要有验收方法。
4. 和用户确认后 `outline-approve`（记用户原话）。批准后大纲不能再导入新版本；要加 Slice 用 `decide` 记一条决定，再和用户商量排期。
5. 用户说"做 S03"时才进入下一个 Slice；不要自己连着开。

## 4. 每个 Slice：固定顺序

```mermaid
flowchart TB
  T["用户触发 S03"]:::user --> D1["Designer 读当前代码<br/>写设计稿"]:::agent
  D1 --> C1{"用户确认设计？"}:::user
  C1 -->|"要改"| D1
  C1 -->|"确认，新决定得到 D 编号"| B["插件拍基线快照<br/>生成 Tasker 任务书"]:::plugin
  B --> I["Tasker 实现"]:::agent
  I --> K["插件检查：patch、机器检查、编译测试"]:::plugin
  K -->|"不通过"| I
  K -->|"通过"| R["Reviewer 审查"]:::agent
  R --> G{"有 🔴 或必须修的问题？"}:::plugin
  G -->|"有"| F["Tasker 修，或附证据反驳"]:::agent
  F --> K
  G -->|"没有"| P["插件生成阶段报告"]:::plugin
  P --> U{"用户验收？"}:::user
  U -->|"提意见"| F
  U -->|"通过"| Z["用户自己提交<br/>插件不提交"]:::user
  classDef user fill:#fde68a,stroke:#b45309
  classDef agent fill:#bbf7d0,stroke:#15803d
  classDef plugin fill:#e5e7eb,stroke:#374151
```

关键点：修完之后先回到"插件检查"，不是直接复审——每一轮审查看到的都是插件刚编译测试过的那份代码。

一个 Slice 里 Lead 的调用顺序：

`slice-start` →（派 Designer）→ `design-ingest` →（和用户讨论）→ `design-confirm` →（派 Tasker）→ `check` → `review-render` →（派 Reviewer）→ `review-ingest` →［有 🔴 或必须修：`send_message` 给同一个 Tasker → `check` → `review-render` → 再派 Reviewer → `review-ingest`］→ `report` →（用户验收）→ `accept` →（用户自己提交后）`submitted`；模块结束用 `close`。

- 派发类动作返回任务书路径、指纹和一条三行的派发消息，可能还有 `dispatchHint`：里面的 `example` 照抄，`tool` 就是要调用的那个工具（没配实例时是 `subagent`）。把派发消息原样交给它，派完结束这一轮，不要用 `wait_agent` 等子智能体。
- 修复轮用 `send_message` 发给同一个 Tasker，不要重新派一个同名的。
- Designer、Reviewer 派出后，按 `convergenceReminderMinutes`（默认 20 分钟，0 关闭）到点用 `send_message` 问一句进展。
- 子智能体自己写设计稿、代码、报告和审查结果；Lead 不代写，也不直接改代码。

## 4.1 设计豁免（只按用户明确要求）

用户明确说不必派 Designer 时，才允许跳过这一步。没有用户原话就不许跳，也不要主动提议。

- **逐片豁免**：`slice-start` 带 `waiveDesign: true` 和 `userQuote`。插件不派子智能体、不写任务书、也不占派发次数，返回 `designTemplate`、`designMdTemplate`、`designPaths`，`handoff` 是 `null`。
- **逐模块豁免**：`decide` 带 `waiveDesign: true` 和 `userQuote`，打开模块级豁免并拿到 `W01` 这样的豁免编号；之后每片的 `slice-start` 不带原话也能跳过 Designer。撤销用 `decide` 带 `waiveDesign: false` 和 `userQuote`：只对后面的 Slice 生效，已经豁免过的片保留原记录，旧的那条进 `module.waiverHistory`。模块级豁免生效期间，仍可以对某一单片的 `slice-start` 带 `waiveDesign: false` 恢复派 Designer，旧的 `slice.waiver` 归档进 `waiverHistory`。
- **只免 Designer，不降级**：豁免跳过的只是「派 Designer」这一步。Lead 自己把模板填成真实范围（范围、验证命令、风险、待决定的问题都要写），写成 `design.md` 和 `design.json`，再照常 `design-ingest`（回执的 `role` 写 `lead`）和 `design-confirm`。基线快照、实现、检查、审查、报告一步都不能少——豁免不等于少写设计稿，更不等于跳过审查。
- **看得见**：`status` 会写「设计豁免：本模块已豁免 N 片（其中已退回 M 片：列出退回的片；模块级豁免：有 / 已撤销 / 无）」，退回的片也算在 N 里，所以括号里把它们点名；每个 Slice 的状态行标出「已豁免 Designer（逐片原话）」或「已豁免 Designer（引用模块豁免 W01）」；`module.md` 的状态列和 `report` 末尾的「附：设计豁免」写的是同一句话，还带着用户原话和时间。
- **和编号一样留痕**：豁免编号 `W01` 起往后排，只出现在讨论、记录和报告里，不要写进代码。

## 5. 什么时候停下问用户

需要用户决定时插件会写明原因；能记成停下状态的会改成"等你决定"，下一个会话用 `status` 能看到。

1. 契约要变：Tasker 在交付文件里提出、Designer 发现设计和契约冲突、审查发现必须改公共接口。
2. 预算用完：修复轮次或 Agent 派发次数达到上限。
3. 修满预算还有问题没解决：把剩余问题和每轮的修法交用户，不再开新一轮。
4. 碰到高风险改动：设计稿标了 high 风险时确认要用户明确同意；执行中改到设计稿没声明的接口文件也停下。
5. 要动场景或资产文件：列出来交用户处理。
6. 文件已经在别的模块的 CL 里。
7. 编译失败、看起来是编辑器占用了文件。
8. 退回某个 Slice 时有冲突。
9. 缺工具，或映射的实例不可见。
10. 改了设计范围外的文件、又不是 Tasker 申请过的：可能是用户自己在改，问一下。
11. Tasker 反驳审查问题、审查者两轮都不接受：由用户裁决。

## 6. 审查、修复和预算

- **🔴**：照此合入会出错的具体问题，必须写清触发路径（什么输入或操作、走到哪段代码、出什么错）。写不出触发路径的，插件改记为疑问，只写进报告，不触发修复。
- **必须修**：不论审查者标的是几级，下面三类都单列，和 🔴 一样触发修复轮：① 用户的硬要求（代码放置和 include 顺序、patch 文件段顺序；include 顺序只有 C 族才有，`.cs` 按功能模块划分、shader 按 GPU 预算，分别见 `docs/coding/cpp.md`、`docs/coding/csharp.md`、`docs/coding/shader.md`）；② 过度修复（为一个边界情况加通用机制、配置项、不可达的防御，或顺手重构问题之外的代码）；③ 编号泄漏（代码、注释、测试名、日志里出现 Slice 编号或决定编号）。
- **🟡 和 🟢**：已经因为 🔴 或必须修开了修复轮时，这一轮的 🟡 一起修；其余只写进报告，由用户决定要不要进待办。
- **修复轮上限**：默认每个 Slice 最多 2 轮修复、最多派发 10 次，都在设置里改。修满 2 轮后还有 🔴 或必须修的问题就停下。
- **审查档位**：按 Slice 的侧重选 high / standard / light；每档声明用哪个模型和推理档位在设置里配，空着就跟随 reviewer 角色；实际跑哪个模型以 Reviewer 实例的 `agentOptions` 为准。
- **问题结局**：修了、反驳成立、用户否决、转待办，都记进模块状态，用来以后调整检查项和档位。

## 7. 编号规则

| 写法 | 含义 | 谁给 |
| :--- | :--- | :--- |
| `S01`、`S02` | Slice，两位数字 | 大纲批准时按顺序给 |
| `S03-a`、`S03-b` | 同一个 Slice 再拆 | 用户同意拆分时给 |
| `S03-SE`、`S03-SP` | 同一个 Slice 的引擎侧、项目侧 | 设计稿发现两侧都要改时拆 |
| `S03-R1` | 第 1 轮审查和修复 | 插件按轮次给 |
| `S03-R1-2` | 第 1 轮审查的第 2 个问题 | 插件按严重程度排序后给 |
| `D01` | 用户的决定，两位数字 | `decide` 或 `design-confirm` 时给 |
| （不编号） | 没排期的问题放待办 | 排期时变成新的 S |

编号只用于讨论、记录和报告，不要写进代码、注释、测试名或日志；确实有正常代码需要用到相同写法时，用 `decide` 记一条例外。

## 8. 设置项

都在 Web / Desktop 设置页或 dsh-tui 的 Slice Pipeline 区里改；改完下一次调用就生效，不用重启。

| 设置 | 默认值 | 作用 |
| :--- | :--- | :--- |
| `roles.<角色>` | `deepseek-official/deepseek-flash` | designer / task / reviewer 各自该用的模型路由；是声明，落地靠该角色自动找到的工具实例（`subagent_<角色>`，设置里可覆盖） |
| `reasoningEfforts.<角色>` | 空 | 各角色派发时的推理档位，空 = 模型默认 |
| `subagentTools.<角色>` | 空 | 可选覆盖：留空时按 `subagent_<角色>` 约定自动找实例，找不到才回落普通 `subagent`（子会话模型跟随父会话，报告里要如实写实际模型） |
| `reviewTiers.<档位>.route` | 空 | 该审查档位声明的模型；空 = 跟随 reviewer 角色；实际以 Reviewer 实例的 `agentOptions` 为准 |
| `reviewTiers.<档位>.effort` | high `max`、standard 空、light `medium` | 该档位的推理档位；空 = 跟随 reviewer 角色 |
| `aiOutRoot` | 空 | 备用模块根目录；模块默认建在项目自己的仓库里（`<仓库顶层>/AIOut/<模块名>`），这里只给不在任何仓库里的模块用，`~/` 表示用户主目录 |
| `focusDir` | 空 | 用户自己的侧重文件目录，放在这里和模块目录 `focus/` 下的同名文件优先 |
| `codeProfiles` | 3 条路径规则 + 每种语言扩展名一条 | 按路径和扩展名分派侧重与语言标准的规则，写法是 `glob => 侧重 \| 标准`；路径规则优先于扩展名规则，`none` 表示这条不套标准 |
| `focusRules` | 7 条 | 旧项，仍兼容但建议迁移：只有 `codeProfiles` 还是默认值时才生效，写法是 `glob => 侧重名` |
| `budget.fixRounds` | 2 | 每个 Slice 最多修几轮 |
| `budget.dispatches` | 10 | 每个 Slice 最多派发几次 |
| `snapshotWarnMB` | 500 | 快照库超过多少 MB 时 `status` 提醒；0 = 不提醒 |
| `p4CodeExtensions` | `.cs`、`.shader` 等 | P4 下允许 check out 的代码文件扩展名 |
| `plainWords` | 20 个词 | 报告和设计稿的用语检查词表 |
| `convergenceReminderMinutes` | 20 | 派出 Designer / Reviewer 后多少分钟没交回就提醒 Lead 问一句；0 关闭 |
| `reviewStandard` | `docs/review/review-standard.md` | 审查标准路径：单独审查时的指南，派 Reviewer 时这个路径也写进任务书（读不到就标注缺失） |
| `modules.<模块>.enabled` | true | 是否加载对应 Skill |
| `externalAgents.<角色>.*` | 关闭 | 两个外部角色各自保存 `enabled` / `cli`（`claude` 或 `antigravity`）/ `model`；开了的那个角色在切片流程里改走本机 CLI |

## 8.1 外部 CLI 的两个角色

- `externalAgents.designer` 与 `externalAgents.reviewer` 各自有 `enabled`、`cli`、`model`；改一个角色不会动另一个角色。
- `cli` 只能取 `claude` 或 `antigravity`。切换 CLI 只改 `cli`，不清空 `model`；模型不属于新 CLI 时在设置页标出来，执行时按原值传递并明确失败。
- AntiGravity 的模型按模型族分组，档位只列该族真实存在的那些；保存值是 `agy models` 里的完整模型 id，例如 `Gemini 4 Neon` + `High` 存成 `gemini-4-neon-high`。不存在的组合要重新选，插件不会替你换模型或换档位。
- AntiGravity 在 ACP 会话里分别设置基础模型与 `thought_level`：完整模型 id 的档位后缀会拆开，`externalAgents.effortLevel` 非空时显式覆盖后缀，留空则用后缀或 ACP 原生档位。当前只接受 `low/medium/high/xhigh`，`max` 或未知档位会明确失败，不降档。模型与档位都要等回执确认，缺选择项、没有请求值或回执不一致都不会发任务，也不会换 CLI。
- 发现不到 CLI、模型清单为空或路由失败时，保存值原样保留；这时不要以为配置被改写了。
- 执行严格只读，失败只报错：不会静默改走另一个 CLI，也不会退回 DSH 子智能体。`external_agent_run` 仍只执行当前角色保存的那个 CLI。

### 外面的角色怎么跑一个 Slice

Designer 或 Reviewer 开着外部 CLI 时，Lead 的步骤还是那几步，只是中间换了一个工具。

1. `slice-start`（设计）和 `review-render`（审查）返回 `externalDispatch`，里面有 `cli` 和一份 `args`。把 `args` 原样交给 `external_agent_run`，一个字都不要改：里面的任务书路径、指纹、角色、Schema、工作目录和 `sliceDispatch` 都是插件登记过的，改了会在启动前被拒。
2. 长任务用进度面板看，必要时取消；执行失败、超时或结果不对，都是**停下来由你决定什么时候重派**，不会自己换路。
3. 成功返回的 `resultPath` 是唯一能收件的东西：设计传给 `design-ingest`，审查传给 `review-ingest`。不要自己拼路径、不要把别处的文件复制进派发目录——插件要核对这次派发的编号、任务书指纹、宿主写的收件凭据和文件内容，而且必须是那个返回文件本身（同一个目录同一个文件名，复制件、子目录副本和链接都不算），缺一条都不收，也不会推进状态或完成任务。收件要在发起这次派发的同一个会话里做；换了会话就重新派发。
4. 收件成功后，插件以你的身份把这次派发对应的团队任务标完成；外部角色不用认领任务，也收不到任务编号。任务板当场没标上时返回里会写原因：再调一次 `design-ingest` / `review-ingest`（或 `status`）只补办这个任务的完成，结果不会重收，结论也不会重算。
5. 要重派就明确再调一次派发动作：设计重新 `slice-start`，审查调 `review-render`（`reviewing` 里未收件的轮次会沿用原段、原轮次和原材料，只换新的派发编号和任务书）。每重派一次都占原派发预算，旧编号立刻作废。设置改过之后也一样，重新派发一次即可，插件不会拿旧参数追着新设置跑。
6. 审查重派把预算用完时，Slice 停在预算停下，并标明这一轮**没有收到结果**；用户同意加次数后用 `resolve`，状态回到 `reviewing`，原来的问题、计数和审查记录都不动，接着调 `review-render`。

内置路径不变：没开外部 CLI 的角色照旧用任务书加 `send_message`；Tasker 的实现、修复和下一段始终在内置子智能体里跑，审查发现的问题仍发给同一个 Tasker。

## 9. 换会话怎么接上

1. 新会话加载 Skill 后先调 `status`：看契约版本、每个 Slice 的状态、预算用量、下一步建议、快照库大小。
2. 上一个会话如果在一个 Slice 中途结束，`status` 会说明剩下的步骤，并把没做完的任务重建到新会话的任务板上；上一个会话的子智能体不能续用，重新派即可——新子智能体读任务书、交付文件和审查结果就能接上。
3. 推荐每个 Slice 一个新会话；同一个会话里做两个 Slice 不禁止，但上下文会更长。

## 10. 轻量通道（单次小改动不进流水线）

只有用户明确说要这样改（例如"这一下不用开模块"）时才走这条通道；Lead 自己觉得"这改动很小"不算数。

- **没有模块记录**：不 `init`，没有 `module.json`、没有大纲、没有基线快照、没有 `module.md`，也不在任务板上建任务链。
- **这些动作都用不了**：`check`、`review-render`、`review-ingest`、`revert`、`report`、`accept`、`submitted` 都以模块和 Slice 为前提；要让它们做的事，只有回到模块流程才有。
- **不计入模块统计**：这段改动不出现在任何模块的 Slice 列表、预算计数、快照库和阶段报告里，`status` 也看不到它。
- **交付要求不降**：改动照样留在用户的工作区、由用户自己提交；Lead 仍要如实报告验证情况，没跑编译或测试就写"未验证"，并说清改了哪些文件、怎么验的。小改动也交给子智能体做，不借这条通道绕开"Lead 不直接改代码"。
- **该回流水线的信号**：改动不止一处、要改接口或行为、要看证据或要审查、用户改口要留记录——就停下，按 `init` 建模块重新走。
