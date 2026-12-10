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

关键点：大纲只写每个 Slice 的目标、验收、依赖和规模，不写 `file:line`；等轮到这个 Slice 时，由 Designer 定架构边界、公开接口契约、性能与安全约束、风险与审查档位，具体实现细节留给 Tasker 按当时的代码决定。

## 3.1 讨论清单：按需求类型问全

讨论定型的目的是把「做什么、不做什么、怎么算做完、受什么限制」问清楚，不是聊到没话说就开大纲。

`decide` 用 `kind`（类别）标出每条决定属于哪一类。讨论定型时每条决定都带上它。覆盖表只统计六类有效决定（`goal` / `non-goal` / `acceptance` / `constraint` / `edge-case` / `scope`）；`other` 和没记类别的决定不算覆盖，会单独点出来。七种取值：

| `kind` | 中文含义 | 覆盖检查 |
| :--- | :--- | :--- |
| `goal` | 目标：这次要做成什么 | 必需 |
| `non-goal` | 非目标：这次明确不做什么 | 必需 |
| `acceptance` | 验收：怎么判断做完了 | 必需 |
| `constraint` | 硬约束：必须遵守的限制（接口、文件放置、兼容范围、性能上限、流程） | 必需 |
| `edge-case` | 边界情况：边界输入、失败和出错时怎么办 | 建议 |
| `scope` | 范围：会改到哪些目录、文件、调用方 | 建议 |
| `other` | 其他：不属于上面几类的记录 | 不算必需类别 |

按需求类型问下面这些必问项。每问出一条就用 `decide` 记一条：`text` 写决定原文，`reason` 写理由，`userQuote` 写用户原话，`kind` 写类别；同一个类别可以记多条。不带 `affects` 的决定算所有 Slice 的，带了 `affects` 只算它点名的那几片。

**新功能**

- 目标（`goal`）：做完以后用户能做什么、看到什么。
- 非目标（`non-goal`）：这次明确不做的部分，防止讨论中途扩大范围。
- 验收方法（`acceptance`）：怎么判断做完了——跑什么命令、看什么结果、要不要用户手动确认。
- 硬约束（`constraint`）：接口、文件放置、兼容范围、性能上限这些不能商量的限制。
- 边界与错误（`edge-case`）：空值、极端输入、失败和重试时分别怎么办。
- 影响面（`scope`）：会改到哪些目录、文件，哪些调用方跟着变。

**修 bug**

- 复现步骤（写进 `goal` 那条决定）：什么输入或操作会出错，出错时看到什么。
- 期望行为（`goal`）：改完以后应该是什么表现。
- 影响面（`scope`）：这个 bug 还能从哪些入口触发，哪些调用方跟着改。
- 是否要回归测试（`acceptance`）：要不要补一条测试守住这个 bug，补在哪个文件。
- 硬约束（`constraint`）：不能动的接口、不能顺手重构的范围。
- 非目标（`non-goal`）：这次不顺手做的改动、不管的相邻问题。

**性能优化**

- 基线数据（写进 `goal` 那条决定）：现在的耗时、内存或帧率是多少，在哪台机器、哪个提交上测的。
- 可接受波动（`acceptance`）：多少以内算达标（例如 ±10%），超过就不收。
- 验证手段（`acceptance`）：用什么命令或工具测、测几次、取哪个值。
- 不能动的东西（`constraint`）：接口、数据布局、视觉表现、调用方这些不能变的部分。
- 目标（`goal`）：哪个指标从多少降到多少。
- 非目标（`non-goal`）：这次不碰的模块、不做的顺手优化。

**重构**

- 行为不变的判据（`acceptance`）：哪些测试、哪些手动对照能证明行为没变。
- 允许改的边界（`scope`）：哪些目录和接口可以动；不能动的部分同时记一条 `constraint`。
- 回滚方式（`constraint`）：出问题时怎么退回——退到哪个提交、哪些改动必须一起退。
- 目标（`goal`）：结构改成什么样，为什么要这么改。
- 非目标（`non-goal`）：这次不顺手改的相邻模块和风格问题。

## 3.2 每个 Slice 开工前查覆盖

模块级讨论问的是整个模块；每个 Slice 开工前还要再看一次本片六个类别（`goal`、`non-goal`、`acceptance`、`constraint`、`edge-case`、`scope`）的覆盖情况。每次 `slice-start` 都会返回：

- `alignment`：`covered` 是已覆盖的类别和对应的决定编号；`missing` 是还缺的必需类别，只会是 `goal`、`non-goal`、`acceptance`、`constraint` 里缺的那几类。
- `alignmentTable`：6 行 Markdown 表，列是类别、对应编号和一句话摘要；还没有决定的类别标出缺口。

想先和用户看一遍再开工时，`slice-start` 带 `preview: true`：只算本片的类别覆盖，返回同一份 `alignment` 和 `alignmentTable`（缺必需类别时还带 `needsUser: true`），不写任务书、不改状态、不扣派发次数。推荐顺序是先用 `preview: true` 调一次 → 把 `alignmentTable` 给用户看 → 缺哪类用 `decide` 补录 → 再不带 `preview` 调一次正式开工。

`alignment.missing` 不为空时返回里带 `needsUser`，返回文字里会点出缺哪几类。这不是失败：返回是 `ok: true` 加 `needsUser: true`，别把它当成 `ok: false` 的错误去重试或放弃，派 Designer 这一步也不会被拦下。但派之前你要先把这张表拿给用户，缺哪类就问哪类，用户答完用 `decide` 带对应的 `kind` 记一条；不要跳过和用户的讨论直接派，也不要自己补、不要用 `other` 凑覆盖。`edge-case` 和 `scope` 是建议类别，不进 `missing`；用户说这回定不下来时可以留空，但要写进待办并告诉用户还缺这一类。

## 3.3 讨论之后

1. 让 Designer 写阶段大纲。当前没有单独的"生成大纲任务书"动作：直接给 Designer 派任务，要求交回一个 JSON 文件（放在模块目录里），每个 Slice 带 `id`、`title`、`delivers`、`acceptance`、`dependsOn`、`size`、`focus`；已经在大纲外做完的 Slice 可以写 `doneOutside`。
2. `outline-ingest` 导入大纲：编号必须从 `S01` 起连续，依赖只能指向前面的 Slice，每个 Slice 都要有验收方法。
3. 和用户确认后 `outline-approve`（记用户原话）。批准后大纲不能再导入新版本；要加 Slice 用 `decide` 记一条决定，再和用户商量排期。
4. 用户说"做 S03"时才进入下一个 Slice；不要自己连着开。

## 4. 每个 Slice：固定顺序

```mermaid
flowchart TB
  T["用户触发 S03"]:::user --> PV["slice-start 带 preview<br/>只看本片的类别覆盖"]:::plugin
  PV --> PQ{"必需类别齐了吗？"}:::user
  PQ -->|"缺"| PW["和用户谈，用 decide 补录"]:::lead
  PW --> PV
  PQ -->|"齐了"| D1["Designer 读当前代码<br/>写设计稿"]:::agent
  D1 --> C1{"用户确认设计？"}:::user
  C1 -->|"要改"| D1
  C1 -->|"确认，新决定得到 D 编号"| B["插件拍基线快照<br/>生成 Tasker 任务书"]:::plugin
  B --> I["Tasker 实现"]:::agent
  I --> K["插件检查：patch、机器检查、编译测试"]:::plugin
  K -->|"不通过"| I
  K -->|"通过"| R["Reviewer 审查"]:::agent
  R --> G{"有 🔴 或必须修的问题？"}:::plugin
  G -->|"有"| V["Lead 实测核实<br/>逐条给结论与证据"]:::lead
  V -->|"confirmed"| F["Tasker 修，或附证据反驳"]:::agent
  V -->|"refuted / downgrade"| P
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

`slice-start`（想先和用户看覆盖就先带 `preview: true`，只算类别覆盖、不派发）→（缺的必需类别问用户，用 `decide` 带 `kind` 补录）→（派 Designer）→ `design-ingest` →（和用户讨论）→ `design-confirm` →（派 Tasker）→ `check` → `review-render` →（派 Reviewer）→ `review-ingest` →［有 🔴 或必须修：`review-verify` 逐条交结论和证据 → 还有 `confirmed` 时才 `send_message` 给同一个 Tasker → `check` → `review-render` → 再派 Reviewer → `review-ingest`］→ `report` →（用户验收）→ `accept` →（用户自己提交后）`submitted`；模块结束用 `close`。

- 派发类动作返回任务书路径、指纹和一条三行的派发消息，可能还有 `dispatchHint`：里面的 `example` 照抄，`tool` 就是要调用的那个工具（没配实例时是 `subagent`）。把派发消息原样交给它，派完结束这一轮，不要用 `wait_agent` 等子智能体。
- 修复轮用 `send_message` 发给同一个 Tasker，不要重新派一个同名的。
- 子智能体派出后有没有动静，由插件看表：真正派出去的那次动作会在 Slice 上记一条 `dispatchWatch`，并用宿主的 `schedule` 服务安排一条一次性到点提醒——超过 `convergenceReminderMinutes`（默认 20 分钟，0 关闭）还没交回时，Lead 所在会话到点会被主动叫醒，提醒你该用 `send_message` 问进展还是重派；之后每次动作返回的 `text` 最前面也会插 ⏰ 横幅并带 `overdue` 字段，`status` 的「在途派发」行随时能看还有谁在跑、已经派出多久、有没有超时。**Lead 不需要自己盯表或掐时间**：收件时插件按角色、段和轮次自动取消提醒并清掉对应的那条，只有收到提醒、又确实该催的时候才用 `send_message` 问一句进展。外部 CLI 派发不安排到点提醒；宿主没有 `schedule` 服务或提醒安排失败时，退回只在这些返回里出现的被动横幅。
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

- **先核实，再决定修不修**：Reviewer 交回的问题清单是线索，不是判决。每一条都回到代码自己走一遍——必要时回到宿主源码——把三件事分别证实：现象是否真的存在、影响是否真的成立、等级是否合适，然后才谈修不修、怎么修。真踩过的两例：一条说某个探测函数「不可靠」，核实下来函数本身是保守正确的，真正要改的是它的说明文字；另一条要不要成立取决于宿主是否只显示 `text`，得翻到宿主返回定义里的合同注释才定得死，靠推想不算。照单直接派修的代价很实在：把本来正确的代码改坏，或者按错误前提改出一堆无用改动。
- **核实结论逐条落到三种之一**：属实要修 / 属实但等级要降 / 不成立驳回。每条都写明依据，驳回的更要写清为什么——结论基于过时的宿主版本、把「工具声明了参数」当成「一定生效」、只看某一分支就下推论——这几种情形只能算还没核实清楚，不能当依据派修。
- **核实完把结论交回插件，不停下来问用户**：每条结论用 `review-verify` 交回，`result` 三选一——`confirmed`（复现了、确实要修）、`refuted`（复现不了、关掉）、`downgrade`（能复现但后果没那么重、降级），`evidence` 必填且不能为空。还有 `confirmed` 的项时插件当场开修复轮，全被打回或降级就进 `reviewed`；这一路不用找人拍板。
- **`refuted` 和 `downgrade` 都要写清试了什么**：`evidence` 里写实际跑的命令和它的输出，或者读到的 `file:line`，并说清为什么复现不出来、后果为什么没那么重。空证据的结论交不上去；凭推想驳回和凭推想认账一样，都不算核实过。修复轮里 Tasker 反过来驳某条时走交付文件的 `replies`：答复 `refuted` 也要带 `evidence`，空证据的检查不通过。
- **`resolve` 的 `issueOutcomes` 只在 Slice 停下时用**：`review-ingest` 收下有 🔴 或必须修项的结果时只把 Slice 置成 `verifying` 并给核实清单，不动预算、不开修复轮；等 `review-verify` 交回带 `confirmed` 的结论才开修复轮（写好修复清单和任务书、扣一次派发次数、Slice 置为 `fixing`），这时 `resolve` 用不了——它整条动作只认停下的 Slice，`issueOutcomes` 只在审查相关的停下（争议两轮、修满轮次、派发预算）三种里生效，`scope`（要补范围）和 `contract`（要改契约）两类停下还会直接被拒。所以别把「进了 `fixing` 之后用 `resolve` 驳回」当成可行路径。
- **`resolve` 加预算不等于放行**：只传 `addFixRounds` / `addDispatches`、不传 `issueOutcomes` 时，插件只把预算加回去，不会顺手开修复轮。这一轮还没实测出结论的阻塞项会带着核实清单回到 `verifying`（返回 `next: "verify"`、`round` 和 `verifyIds`），下一步是先调 `review-verify` 交结论，再谈修不修。插件内部那个跳过核实的开关（`skipVerify`）只对「这一轮已经实测出结论」的项、或者「用户用 `issueOutcomes` 逐项判成 `fix`」的项生效；加轮次、加次数都不算对某条问题表过态，挡不住那几条回去核实。
- **`continues` 接的是已关闭的问题（原来叫 `same-root` 停下，这个停下已经取消）：不停下，带着标注进核实清单，你实测决定**：本轮有 🔴 或必须修项、而它的 `continues` 点名了一条已经关闭的问题时，插件不停，照样放进核实清单并在那行标「接的是已关闭的 X，多半是老洞换个说法——复现不了就判 `refuted`」。判断办法是把新问题的 `failureCondition` 和那条老问题当时的 `failureCondition` 并排比：`when` 是同一组输入 / 状态 / 操作顺序，`actual` 是同一个可观察后果，只是换了说法或者深了一层代码位置，那就是同一个洞换个说法；`when` 或 `actual` 确实不同、在老修复之外能独立复现，才算更深处的新漏洞，这时判 `confirmed`。也看一眼 `whyNotClosed`：说不出上一轮修法为什么没堵住这个洞的，更像同一个洞。结论照常用 `review-verify` 交回（`confirmed` / `refuted` / `downgrade` 加证据），不另找用户拍板。
- **`verifying` 的核实清单：逐条实测，别拿推想顶替**：清单里每条带编号、级别、审查者原话、影响、`failureCondition` 三要素、触发路径、`entry`、`reachability` 和 `continues`。`entry` 只是入口线索——告诉你该从哪条动作、哪份回执、哪个数据文件、哪句用户原话入手复现；`continues` 点名了已关闭的问题时，多半是老洞换个说法，先比对新老两条的 `failureCondition`。`reachability` 是审查者对这条走不走得到的先验判断（四档见 `docs/review/review-standard.md` 第 4 节），只用来定先验哪条：`contrived` / `unreachable` 的重点验，按文档正常调用复现不出来就判 `refuted`；标 `certain` 的也照样实测，别拿它顶替结论。逐条给结论：复现到、确实要修的写 `confirmed`；能复现但后果没到那个级别的写 `downgrade`；命令跑了、输入也构造了还是复现不出来的写 `refuted`。不要停下来问用户，也不要凭推想认账或者驳回。
- **`review-verify` 落结论前会再对一次工作区**：和最后一次 `check` 对不上就拒绝这次核实，并当场作废这一轮的审查记录和核实清单（这一轮的问题一并关掉，结论记 `invalidated`），状态按那次检查的来源回到 `implementing`（来自修复轮就回 `fixing`）。报错里给的重检路径是：Tasker 重新交改动 → `check` → `review-render` 开新的一轮，别拿旧清单交结论。
- **预算不够时结论也不丢**：核实结论先写进问题记录，再去看派发额度；额度不够时只把待核实清单收窄并标 `pendingDispatch`，Slice 停在预算停下。用户同意加次数后用 `resolve` 回到 `verifying`，再调 `review-verify` 只补还没有结论的项，交过的不会再问一遍，全都有结论时甚至不用再传 `verdicts`。已经关掉的问题（`backlog`、`user-rejected`）不会被后来的结论改写。
- **材料包里的「已经关掉的问题（历史）」表**：`review-render` 生成的材料包会在上一轮问题表后面多一张表，列出这一段已经关掉的问题——编号、级别、问题、当时的失效条件、结论（修了 / Reviewer 的反驳成立 / 用户否决 / 转待办 / 没修但写进报告 / 实测驳回 / 作废）和证据。这些编号不进 `previous`，Reviewer 也不用为它们表态；这张表的用处是让 Reviewer 知道哪些洞已经关过，别换个说法当成新问题重报。核实清单里带这一栏的条目会多一行「上次没堵住的原因」（`whyNotClosed`），用来判断是同一个洞换个说法还是更深处的新问题。
- **材料包自带规则，是 Reviewer 的必读主力**：`review-render` 生成的材料包会把这一轮要用的共用审查规则、薄通用核心规则、改动文件真正命中的侧重文件要点和命中语言的核心规则原文内联进去，只放命中的那一侧领域。除命中且插件无法内联的项目自定义语言标准（任务书里写明「必须读」）之外，必读只有材料包；任务书里其余标准文档都只是按需查阅的绝对路径。必填清单只有设计稿里的风险、这一段已启用的编号要求和改动文件命中的非通配检查项，通配检查项放在「参考关注要点」里，不要求逐条作答，也不计入 `checklistSize`。你不用另外替 Reviewer 挑规则，也不用担心编辑器的改动被套上运行时条款。
- **🔴**：照此合入会出错的具体问题，必须写清触发路径（什么输入或操作、走到哪段代码、出什么错）。缺 `triggerPath`、`failureCondition` 三要素不齐、或者没有显式给出 `continues` 的，插件一律改记为疑问，只写进报告，不触发修复（字段要求见 `docs/review/review-standard.md` 第 3、4 节）。
- **必须修**：不论审查者标的是几级，下面三类都单列，和 🔴 一样触发修复轮：① 用户的硬要求（代码放置和 include 顺序、patch 文件段顺序；include 顺序只有 C 族才有，`.cs` 按功能模块划分、shader 按 GPU 预算，分别见 `docs/coding/cpp.md`、`docs/coding/csharp.md`、`docs/coding/shader.md`）；② 过度修复（为一个边界情况加通用机制、配置项、不可达的防御，或顺手重构问题之外的代码）；③ 编号泄漏（代码、注释、测试名、日志里出现 Slice 编号或决定编号）。
- **🟡 和 🟢**：已经因为 🔴 或必须修开了修复轮时，这一轮的 🟡 一起修；其余只写进报告，由用户决定要不要进待办。
- **修复轮上限**：默认每个 Slice 最多 2 轮修复、最多派发 10 次，都在设置里改。这个上限是在每条阻塞项都核实出结论之后才读的——先核实、后判上限，核实本身不占修复轮次；修满 2 轮后还有 🔴 或必须修的问题就停下。
- **审查档位先定基准、每轮再算生效档位**：Designer 按三档判据给基准档位（high / standard / light），实现里 `review-render` 再按固定规则算这一轮真正生效的档位：实测补丁触及公开接口、头文件或共享布局（公开头文件只改路径、内容不变的纯改名也算）就在基准档位上升一档且本轮不再下调（high 封顶）；第 2 轮起只审增量且没触及接口就降一档（light 为底），只降一档；其余保持基准。生效档位同时决定派发的模型与推理档位、材料包的规则供给密度和 Reviewer 的探索上限。派发核对和 `dispatchHint` 都用生效档位的路由与推理档位，返回文字会写「档位 X（基准档位 Y，为什么）」。
- **重派沿用原档位**：同一轮还没收件时，内置与外部两条通道都能重派；沿用审查记录里的档位和推理档位，不重新计算、也不换模型。内置重派会给你一个新的子智能体名字（原名字已被第一轮的 Reviewer 占用，同一个 Lead 会话不能再起同名），任务书和结果路径也换成这次派发自己的；换 Lead 会话重派时会在新会话自己的任务板上重建这一轮的任务。同一轮不能换交付通道，要换就重新 check 开新的一轮（外部若设置里的模型和本轮登记值不一致，会在写入前直接报错，让你恢复原模型或重新 check；CLI 在 Claude 与 AntiGravity 之间切换但模型一致时，推理档位按本轮首次派发登记的原始 effort 对新 CLI 重新映射，AntiGravity 的 max 换成 xhigh 并留痕），外部推理档位只取该档位自己的 `reviewTiers.<档位>.effort`，不回退内置 reviewer 的推理档位。没有 `baseTier`、`tierReason` 的旧审查记录照常重派、收件和出报告，报告里的档位一列照常显示。
- **每轮都是新的审查者**：Reviewer 按「段 + 轮次」新派、外部每次换新派发编号，不要用 `send_message` 让上一轮 Reviewer 接着审新一轮；上一轮结论只经材料包里的两张表传过去。
- **档位与派发参数**：每档用哪个模型和推理档位在设置里配。内置通道里 `route` / `effort` 空着就跟随 reviewer 角色；外部通道的模型固定用 `externalAgents.reviewer.model`，推理档位只按该档自己的配置走，为空就不传、沿用外部自己的默认，不跟随内置角色。生效档位的路由会作为派发参数传下去——前提是派发用的工具实例支持按次选模型、且这条路由在当前会话允许；实例不支持、或这次没有有效路由时不带模型参数，按该实例的 `agentOptions` 决定（回落普通 `subagent` 时继承父会话模型），**宿主拒绝这条路由时停下说明、不重试也不换模型**；报告里写实际生效的模型和档位，不静默降档或换模型。Reviewer 开外部 CLI 时模型仍用 `externalAgents.reviewer.model`，只有推理档位按生效档位走：非空时写进 `externalDispatch.args.effortLevel` 并在运行前核对，为空时参数和以前一样；AntiGravity 不支持 `max` 时按 `xhigh` 传并在返回文字里写明，其他不支持的取值直接停下说明。
- **Reviewer 的探索有上限**：材料包会写明本档允许的调用方层数和定向检索次数；查不清时 Reviewer 按「合法交卷」写 `unknown` 和 `unverifiable`，回执照常 `status: ok`，不会为了证明安全全库漫游。`blocked` 只留给材料包或任务书读不到的情况。
- **问题结局**：修了、反驳成立、用户否决、转待办，都记进模块状态，用来以后调整检查项和档位。
- **增量审查与升级全量**：第 2 轮起先看这一轮改了什么。只改普通内部函数、函数调用行或测试文件时保持只审增量，普通函数没进 codegraph 索引或预查超时不会再把这一轮误升成全量。改动碰到公开接口、头文件或共享数据布局，或者关键接口函数查不到调用方、调用方超过 10 处时改看全量。预查默认 4 路同时查、整轮最多约 25 秒、单个函数最多 8 秒；没查到的函数在材料包第 3 节写明原因，不会当成没有调用方。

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

都在 Web / Desktop 设置页或 dsh-tui 的 Slice Pipeline 区里改；改完下一次调用就生效，不用重启。只有模型路由要留个心眼：会话白名单是会话创建时的快照，改完如果新路由不在里面，得新开一个会话才用得上。

| 设置 | 默认值 | 作用 |
| :--- | :--- | :--- |
| `roles.<角色>` | `deepseek-official/deepseek-flash` | designer / task / reviewer 各自该用的模型路由；派发用的工具实例支持按次选模型、且这条路由在当前会话允许时照原样传给它；实例不支持、或这次没有有效路由时以该实例的 `agentOptions` 为准；宿主拒绝这条路由时停下说明、不换模型 |
| `reasoningEfforts.<角色>` | 空 | 各角色派发时的推理档位，空 = 模型默认；和 `roles` 一样，只在按次选模型且会话允许那条路由时传下去 |
| `subagentTools.<角色>` | 空 | 可选覆盖：留空时按 `subagent_<角色>` 约定自动找实例，找不到才回落普通 `subagent`（子会话模型跟随父会话，报告里要如实写实际模型） |
| `reviewTiers.<档位>.route` | 空 | 该审查档位该用的模型（只对内置通道生效，外部通道固定用 `externalAgents.reviewer.model`）；空 = 跟随 reviewer 角色；`review-render` 把它同时用于派发摘要和派发参数，能不能真的传下去取决于实例是否按次选模型、以及当前会话是否允许这条路由 |
| `reviewTiers.<档位>.effort` | high `max`、standard 空、light `medium` | 该档位的推理档位；内置通道空 = 跟随 reviewer 角色，外部通道空 = 不传 `effortLevel`、沿用外部自己的默认（不跟随内置角色） |
| `aiOutRoot` | 空 | 备用模块根目录；模块默认建在项目自己的仓库里（`<仓库顶层>/AIOut/<模块名>`），这里只给不在任何仓库里的模块用，`~/` 表示用户主目录 |
| `focusDir` | 空 | 用户自己的侧重文件目录，放在这里和模块目录 `focus/` 下的同名文件优先 |
| `codeProfiles` | 3 条路径规则 + 每种语言扩展名一条 | 按路径和扩展名分派侧重与语言标准的规则，写法是 `glob => 侧重 \| 标准`；路径规则优先于扩展名规则，`none` 表示这条不套标准 |
| `focusRules` | 7 条 | 旧项，仍兼容但建议迁移：只有 `codeProfiles` 还是默认值时才生效，写法是 `glob => 侧重名` |
| `budget.fixRounds` | 2 | 每个 Slice 最多修几轮 |
| `budget.dispatches` | 10 | 每个 Slice 最多派发几次 |
| `snapshotWarnMB` | 500 | 快照库超过多少 MB 时 `status` 提醒；0 = 不提醒 |
| `p4CodeExtensions` | `.cs`、`.shader` 等 | P4 下允许 check out 的代码文件扩展名 |
| `plainWords` | 20 个词 | 报告和设计稿的用语检查词表 |
| `convergenceReminderMinutes` | 20 | 内置子智能体派出后超过这么多分钟还没交回，宿主就用 `schedule` 到点主动提醒 Lead（用 `send_message` 问进展或重派）；收件、重派、豁免设计、作废在途审查和退回时自动取消，外部 CLI 派发不安排。0 关闭（不安排、不插横幅、不带 `overdue` 字段）；宿主没有 `schedule` 服务或安排失败时退回 ⏰ 被动横幅与 `status` 的「在途派发」行 |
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

1. 新会话加载 Skill 后先调 `status`：看契约版本、每个 Slice 的状态、预算用量、下一步建议、快照库大小，以及「在途派发」那一行——上一个会话派出去还没交回的子智能体、已经派出多久、有没有超时都写在里面，没有在途就写「没有」。
2. 上一个会话如果在一个 Slice 中途结束，`status` 会说明剩下的步骤，并把没做完的任务重建到新会话的任务板上；上一个会话的子智能体不能续用，重新派即可——新子智能体读任务书、交付文件和审查结果就能接上。
3. 推荐每个 Slice 一个新会话；同一个会话里做两个 Slice 不禁止，但上下文会更长。

## 10. 轻量通道（单次小改动不进流水线）

只有用户明确说要这样改（例如"这一下不用开模块"）时才走这条通道；Lead 自己觉得"这改动很小"不算数。

- **没有模块记录**：不 `init`，没有 `module.json`、没有大纲、没有基线快照、没有 `module.md`，也不在任务板上建任务链。
- **这些动作都用不了**：`check`、`review-render`、`review-ingest`、`revert`、`report`、`accept`、`submitted` 都以模块和 Slice 为前提；要让它们做的事，只有回到模块流程才有。
- **不计入模块统计**：这段改动不出现在任何模块的 Slice 列表、预算计数、快照库和阶段报告里，`status` 也看不到它。
- **交付要求不降**：改动照样留在用户的工作区、由用户自己提交；Lead 仍要如实报告验证情况，没跑编译或测试就写"未验证"，并说清改了哪些文件、怎么验的。小改动也交给子智能体做，不借这条通道绕开"Lead 不直接改代码"。
- **该回流水线的信号**：改动不止一处、要改接口或行为、要看证据或要审查、用户改口要留记录——就停下，按 `init` 建模块重新走。
