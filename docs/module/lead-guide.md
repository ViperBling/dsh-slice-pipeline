# 模块流程：Lead 指南

> 读者：模块流程里的 Lead（主会话）。这里讲状态记在哪、每个动作什么时候调、什么时候停下问用户；所有动作都通过 `slice_module` 工具调用。
> 这份文件的绝对路径由插件注入；读不到就报告路径，禁止 `find /` 或扫描盘符。

## 1. 三处状态各管什么

```mermaid
flowchart LR
  L["Lead"]:::lead -->|"每个动作都经过插件"| M["module.json<br/>契约、大纲、证据、待办<br/>跨会话有效"]:::plugin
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

`status` 恒纯读：不推进跳过、不探测或打开团队模式、不重建或补办任务板、不写模块记录；需要派发时由派发类动作按上面的规则自动打开团队模式。

## 3. 模块级：只做一次

```mermaid
flowchart LR
  A["用户提出一个模块<br/>开发或修 Bug 都一样"]:::user --> B["讨论定型<br/>决定记成 D01、D02……"]:::lead
  B --> C["出阶段大纲<br/>普通模式 Designer；原生双 Lead 执行 Lead"]:::agent
  C --> D{"用户批准大纲？"}:::user
  D -->|"要改"| B
  D -->|"批准"| E["大纲生效<br/>等用户触发第一个 Slice"]:::plugin
  classDef user fill:#fde68a,stroke:#b45309
  classDef lead fill:#bfdbfe,stroke:#1d4ed8
  classDef agent fill:#bbf7d0,stroke:#15803d
  classDef plugin fill:#e5e7eb,stroke:#374151
```

关键点：大纲只写每个 Slice 的目标、验收、依赖和规模，不写 `file:line`；等轮到这个 Slice 时，由 Designer 定架构边界、公开接口契约、性能与安全约束、风险与审查档位，具体实现细节留给 Tasker 按当时的代码决定。

原生双 Lead 模式下，阶段大纲不由普通 Designer 起草：技术根在切片前用已配置的 `task` 低成本路由/档位（`roles.task`、`reasoningEfforts.task`）派出的执行 Lead 只读勘察、起草大纲（可委派低成本只读勘察；未受权不调 `slice_module`），技术根集中审定、本人 `outline-approve`（见 6.7）；不要让 Designer 重复起草。

## 3.0 先定流程模式：A1 / A2 / B / C / auto

建模块时先和用户定模式，用 `init` 的 `workflow` 一次记下；不传时取设置 `defaultWorkflow`（默认 `auto`，旧宿主没有这一项时按 `C`）。用户只说了"快速开发 / 尽快做"、没说不要设计时按 `A2`；明确说"不要设计 / 不用设计稿"才按 `A1`；没有表态就用设置里的模式，不要为模式逐条追问用户。模式决定这一片要派几次子智能体、哪几步需要人确认：

| 模式 | Designer | 用户确认 | 还有什么 |
| :--- | :--- | :--- | :--- |
| `A1` | 不派 | 不需要 | 直接实现；实现范围由 `init` / `slice-start` 的 `paths` 给；基线、检查、审查照常 |
| `A2` | 派一次精简设计 | 不逐条确认；风险是 `high` 时仍要用户明确同意 | 只交一份精简 JSON，收件后插件自动拍基线并派 Tasker |
| `B` | 派标准设计 | 需要 | 标准 `design.md` 加 `design.json`，确认后 `design-confirm` |
| `auto` | 派一次设计 | 按结果定 | 这次设计同时决定后面走 A2、B 还是 C：A2/B 继续收设计，C 只生成待批准大纲 |
| `C` | 派完整设计 | 需要 | 先阶段大纲并批准，再逐片设计和确认 |

- 非 C 模式不写阶段大纲：`init` 直接建好 S01，大纲记为已批准、来源是流程模式（`approvalQuote` 为空，表示按模式无需大纲，不是用户批准过一份大纲），下一步直接 `slice-start`。C 要跳过大纲或批准，由用户明确要求后用 `skip`（见 3.4），不要自己省；也可以在 `init` 时用预设 `stages: ['outline']` / `['outline-approve']` 一次记下。跳 `outline` 会把大纲记成"已跳过（直接开始）"并补好 S01（不写假批准），跳 `outline-approve` 时草稿保留、状态是"草稿（批准已跳过）"，两步都不算用户批准过。
- 只有用户明确要求才换模式，中途换用 `upgrade`（也要用户原话）。已经拍过的基线、验收、审查和跳过记录不会因为换模式被重做。
- A1 或用户显式跳过设计时，只省"设计 / 确认"这两步；基线、检查、审查、报告照常走，不会默认跳测试。只有用户显式跳过 `baseline` 才是无基线，显式跳过 `test` / `build` 才不跑那些命令。
- 旧模块没有记录模式，按完整流程（C）走，Designer 推理档位沿用 `reasoningEfforts.designer`；新模块按设置 `designerEfforts.<模式>` 取（默认 A2 `medium`、B `high`、C `xhigh`，`auto` 的一次设计按 B 档），空字符串表示用模型默认。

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

`alignment.missing` 不为空时返回里带 `needsUser`，返回文字里会点出缺哪几类。这不是失败：返回是 `ok: true` 加 `needsUser: true`，别把它当成 `ok: false` 的错误去重试或放弃，派 Designer 这一步也不会被拦下。但派之前你要先把这张表拿给用户，缺哪类就问哪类，用户答完用 `decide` 带对应的 `kind` 记一条；不要跳过和用户的讨论直接派，也不要自己补、不要用 `other` 凑覆盖。`edge-case` 和 `scope` 是建议类别，不进 `missing`；用户说这回定不下来时可以留空，但要写进待办并告诉用户还缺这一类。A1 或用户显式跳过设计时，缺类别只当提示、不会拦住实现，不要把讨论覆盖当成硬前置。

## 3.3 讨论之后

1. 让 Designer 写阶段大纲；原生双 Lead 模式下改为技术根在切片前用 `task` 低成本路由/档位派出的执行 Lead 只读勘察、起草大纲（见 6.7），不要让 Designer 重复起草。当前没有单独的"生成大纲任务书"动作：直接给起草者派任务，要求交回一个 JSON 文件（放在模块目录里），每个 Slice 带 `id`、`title`、`delivers`、`acceptance`、`dependsOn`、`size`、`focus`；已经在大纲外做完的 Slice 可以写 `doneOutside`。
2. `outline-ingest` 导入大纲：编号必须从 `S01` 起连续，依赖只能指向前面的 Slice，每个 Slice 都要有验收方法。
3. 和用户确认后 `outline-approve`（记用户原话）。批准后大纲不能再导入新版本；要加 Slice 用 `decide` 记一条决定，再和用户商量排期。
4. 用户说"做 S03"时才进入下一个 Slice；不要自己连着开。

## 3.4 跳过阶段和换模式：按用户原话登记

用户说"跳过测试""不用查这一轮""直接改不设计"时，用 `skip` 记下来，不要自己省步骤，也不要用 `waiveDesign` 去顶替别的阶段。`skip` 要 `stages`（阶段名数组）和 `userQuote`，可选 `skipScope`（`once` / `slice` / `module`，默认 `once`）和 `sliceId`；完整阶段词表和每个阶段跳过后的真实状态见 `docs/module/actions.md` 的 `skip` 条目。

- **三种范围**：`once` 只用一次，用掉就不再生效，也不会漏到后面的轮次（`review` 的 `once` 只管一次审查，不管修完复审）；`slice` 对这一片一直有效；`module` 对整个模块有效。`review` 的 `slice` / `module` 规则同时覆盖修完复审。
- **到了才生效**：先登记后到点，没到的阶段不提前改状态；阶段正在跑时跳过会作废在途结果、清掉看表和提醒，不让旧结果再交回来。已经过去的阶段只提醒"已经过去了"，不影响后面。
- **跳过不等于通过**：跳过只留下用户原话和"跳过"记录；不跑没被要求跑的命令、不写通过、不扣派发预算。跳 `check` 或无基线时只读收集、不跑命令，状态"可审查"但不是通过；跳 `review` / `verify` / `fix` 保留未解决项，单段或末段才去"可报告"；按段实施的多段 Slice 还有下一段时必须调 `review-render` 接下一段实施（跳审查的非末段状态留在"可审查"），不能直接去报告（整片审查模式不逐段审查，见 6.2.1）；跳 `report` 去"可验收"，跳 `accept` 是"已结束（未验收）"、不能当成已验收。
- **C 的大纲也可以跳**：用户明确要求时，C 模式的 `outline` / `outline-approve` 可以由 `skip`（或 `init` 的预设 `stages`）跳过，不要拿"大纲没批"硬拦已经明确不要大纲的用户。跳 `outline` 时当场把大纲记成"已跳过（直接开始）"并补好 S01（`paths` / `focus` / `reviewTier` 照用，不写假批准），下一步直接 `slice-start`；跳 `outline-approve` 时规则先登记，`outline-ingest` 或 auto→C 生成草稿时自动生效，大纲停在草稿并标"批准已跳过"，下一步也是 `slice-start`。已经真实批准过的大纲、已经存在的片不会被改或删；跳过大纲只在还没有大纲时补 S01，已有内容只提示不覆盖。
- **撤销与换模式**：还没用掉的跳过可以用 `unskip`（要用户原话）撤销，已经跳过和消耗掉的记录不还原。要换整个流程模式用 `upgrade`（`workflow` + `userQuote`）：已经发生的基线、验收、跳过都不动；C 换成非 C 且还没开工时补好 S01（只有草稿就保留草稿、把批准记为按换模式跳过，不是批准），非 C 换回 C 且还没开工时大纲回到未导入、清掉直接开始的 S01，已开工的片保持不动并提示。要重排整个计划用 `replan`，它会沿用流程模式，并把旧计划里仍生效、`scope: 'module'` 的跳过规则带到新计划（`once` 和片级的随旧计划归档）。
- **范围别写错**：`once` / `slice` 范围要指名哪一片；模块还没有 Slice 时用 `init` 预设 `skipScope: 'slice'` 会报错（不把"这一片"偷偷降级成整个模块），这时用 `module` 范围，或等大纲导入后带 `sliceId` 再 `skip`。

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
  K -->|"不通过：打回当前执行者（预算允许）"| I
  K -->|"通过"| R["Reviewer 审查"]:::agent
  R --> G{"插件判定阻塞<br/>新片按规则，旧片先核实"}:::plugin
  G -->|"新片有阻塞：review-verify 消费后开修复轮"| F["新 Fixer 修"]:::agent
  G -->|"旧片有阻塞：Lead 实测确认"| V["旧片：Lead 实测核实<br/>逐条交 verdicts"]:::lead
  V -->|"confirmed"| F
  V -->|"refuted / downgrade / unverified"| P
  G -->|"同根两次失败或争议"| AR["Designer 技术裁决<br/>每段至多一次"]:::agent
  AR -->|"要修"| F
  F --> K
  G -->|"没有"| P["插件生成阶段报告"]:::plugin
  P --> U{"用户验收？"}:::user
  U -->|"提意见"| F
  U -->|"通过"| Z["这一段完成<br/>提交由用户决定<br/>插件不提交"]:::user
  classDef user fill:#fde68a,stroke:#b45309
  classDef agent fill:#bbf7d0,stroke:#15803d
  classDef plugin fill:#e5e7eb,stroke:#374151
```

关键点：修完之后先回到"插件检查"，不是直接复审——每一轮审查看到的都是插件刚编译测试过的那份代码。这是完整流程（C）的样子；A1、A2、auto 会按 3.0 省掉对应的设计 / 确认步骤，用户显式跳过的阶段按 3.4 换成"可审查 / 可报告 / 可验收 / 已结束（未验收）"，但检查、审查和报告本身不会因为"快速开发"被默认跳过。新片（本次升级后首次开工的片）由插件按规则判定阻塞和下一步：初审有阻塞时按返回用 `review-verify` 消费 Reviewer 结论，正式修复才派新 Fixer；修复后先检查、再按机器验收决定免派 Reviewer、只复核剩余还是继续修；同根两次失败或争议才派 Designer 裁决，Lead 不写技术结论。同一执行者没有退回次数上限，只要用户预算允许就继续按返回打回；连续失败或出现新增失败时，`check` 返回会带失败差异和非阻塞提醒，建议技术 Lead 介入（执行 Lead 可先做只读勘察、复现和根因定位，技术 Lead 定技术裁决与修复方案，见 6.4）。多段设计可在 `design-confirm` 或 `slice-start` 直接实现入口选 `reviewMode: 'whole-slice'`：各段作为并行工作流一次实现，整片一次检查、一次审查，见 6.2.1。旧片（升级前已开工的片）仍走 Lead 实测核实，见 6.5。

一个 Slice 里 Lead 的调用顺序：

`slice-start`（想先和用户看覆盖就先带 `preview: true`，只算类别覆盖、不派发）→（缺的必需类别问用户，用 `decide` 带 `kind` 补录；A1 或跳设计时只当提示）→（按模式派 Designer；A1 / 跳设计的片直接给实现范围）→ `design-ingest` →（B / C 和用户讨论后 `design-confirm`；A2 由收件自动推进，风险高才先确认）→（派 Tasker，或人工实现）→ `check` → `review-render` →（派 Reviewer）→ `review-ingest` →［新片：初审有阻塞时 `review-ingest` 只记成 `verifying`，先按返回用 `review-verify`（不带 `verdicts`）消费 Reviewer 结论；普通阻塞才开正式修复轮并派新 Fixer（`dispatchHint.transport: 'new'`）→ `check`（失败按返回续当前 Fixer，`'continue'`）→ `review-render`（机器全过直接收口、不调 `review-verify`；部分过只派 Reviewer 复核剩余和回归）→ …；同根两次失败或争议时由 `review-verify` 返回 Designer 裁决派发。旧片：`review-verify` 交 `verdicts`，还有 `confirmed` 时才 `send_message` 给同一个 Tasker → `check` → `review-render` → 再派 Reviewer → `review-ingest`］→ `report` →（用户验收）→ `accept`（验收就是完成；用户自己提交后可选 `submitted` 留个记录）；全部验收后模块结束用 `close`。用户跳过某个阶段时，在对应位置改用 `status` 给出的下一步，不要硬走被跳过的动作。

多段 Slice 在 `design-confirm`（或 A1 / 跳设计时的 `slice-start`）带 `reviewMode: 'whole-slice'` 时改走整片审查：全部段作为并行工作流一次实现、一次检查、一次整片审查，不逐段接续，见 6.2.1。默认 `per-part` 仍是上面这条逐段流程。

- 派发类动作返回任务书路径、指纹和一条三行的派发消息，可能还有 `dispatchHint`：里面的 `example` 照抄，`tool` 就是要调用的那个工具（没配实例时是 `subagent`）。把派发消息原样交给它，派完结束这一轮，不要用 `wait_agent` 等子智能体。Tasker 的实现与修复任务书最前面有「执行指令（先看这里）」（目标、改动位置、已知顺序/输入输出、禁止项、正反例、最小验证、何时停与返回物）；派发时仍只发这三行，不复制任务书或那段指令，完整契约仍在文件后文，缺决定性事实时 Tasker 先问 Lead。
- 派发按返回的 `dispatchHint` 走：`transport` 是 `'new'` 就用 `dispatchHint.tool` 把 `dispatchMessage` 原样交给新名字（正式修复是新 Fixer）；是 `'continue'` 就用 `send_message` 发给 `dispatchHint.name` 指的那个正在跑的执行者，不换模型、不换档位。`list_agents` 里找不到续聊对象时停下说明「这次续聊对象不在了」，由调用方决定下一步，不自行换人、换角色或新派。旧片修复仍用 `send_message` 发给同一个 Tasker，不要重新派一个同名的。
- 子智能体派出后有没有动静，由插件看表：真正派出去的那次动作会在 Slice 上记一条 `dispatchWatch`，并用宿主的 `schedule` 服务安排一条一次性到点提醒——超过 `convergenceReminderMinutes`（默认 20 分钟，0 关闭）还没交回时，Lead 所在会话到点会被主动叫醒，提醒你该用 `send_message` 问进展还是重派；之后每次动作返回的 `text` 最前面也会插 ⏰ 横幅并带 `overdue` 字段，`status` 的「在途派发」行随时能看还有谁在跑、已经派出多久、有没有超时。**Lead 不需要自己盯表或掐时间**：收件时插件按角色、段和轮次自动取消提醒并清掉对应的那条，只有收到提醒、又确实该催的时候才用 `send_message` 问一句进展。外部 CLI 派发不安排到点提醒；宿主没有 `schedule` 服务或提醒安排失败时，退回只在这些返回里出现的被动横幅。
- 子智能体自己写设计稿、代码、报告和审查结果；Lead 不代写，也不直接改代码。

## 4.1 设计豁免（旧契约兼容；新模块用 skip）

用户明确说不必派 Designer 时，新模块用 `skip` 跳过 `design`（带用户原话、范围按片或整个模块），它只省设计和确认两步，基线、检查、审查照常；下面这套 `waiveDesign` 是旧契约的兼容入口，旧模块和旧会话还在用。

没有用户原话就不许跳，也不要主动提议。

- **逐片豁免**：`slice-start` 带 `waiveDesign: true` 和 `userQuote`。插件不派子智能体、不写任务书、也不占派发次数，返回 `designTemplate`、`designMdTemplate`、`designPaths`，`handoff` 是 `null`。
- **逐模块豁免**：`decide` 带 `waiveDesign: true` 和 `userQuote`，打开模块级豁免并拿到 `W01` 这样的豁免编号；之后每片的 `slice-start` 不带原话也能跳过 Designer。撤销用 `decide` 带 `waiveDesign: false` 和 `userQuote`：只对后面的 Slice 生效，已经豁免过的片保留原记录，旧的那条进 `module.waiverHistory`。模块级豁免生效期间，仍可以对某一单片的 `slice-start` 带 `waiveDesign: false` 恢复派 Designer，旧的 `slice.waiver` 归档进 `waiverHistory`。
- **只免 Designer，不降级**：豁免跳过的只是「派 Designer」这一步。Lead 自己把模板填成真实范围（范围、验证命令、风险、待决定的问题都要写），写成 `design.md` 和 `design.json`，再照常 `design-ingest`（回执的 `role` 写 `lead`）和 `design-confirm`。基线快照、实现、检查、审查、报告一步都不能少——豁免不等于少写设计稿，更不等于跳过审查。
- **看得见**：`status` 会写「设计豁免：本模块已豁免 N 片（其中已退回 M 片：列出退回的片；模块级豁免：有 / 已撤销 / 无）」，退回的片也算在 N 里，所以括号里把它们点名；每个 Slice 的状态行标出「已豁免 Designer（逐片原话）」或「已豁免 Designer（引用模块豁免 W01）」；`module.md` 的状态列和 `report` 末尾的「附：设计豁免」写的是同一句话，还带着用户原话和时间。
- **和编号一样留痕**：豁免编号 `W01` 起往后排，只出现在讨论、记录和报告里，不要写进代码。

## 5. 什么时候停下问用户

需要用户决定时插件会写明原因；能记成停下状态的会改成"等你决定"，下一个会话用 `status` 能看到。

1. 契约要变：Tasker 在交付文件里提出、Designer 发现设计和契约冲突、审查发现必须改公共接口。
2. 预算用完：修复轮次或 Agent 派发次数达到设置的上限。预算只作为用户设置的成本保护，不是同一执行者的退回次数上限。
3. 修满预算还有问题没解决：把剩余问题和每轮的修法交用户，不再开新一轮。
4. 碰到高风险改动：设计稿标了 high 风险时确认要用户明确同意；执行中改到设计稿没声明的接口文件也停下。
5. 要动场景或资产文件：列出来交用户处理。
6. 旧受控 strict P4 路径下，文件已经开在别的模块的 CL 里；普通原生 P4 接受任意 pending CL 或 default，不因此停下。
7. 编译失败、看起来是编辑器占用了文件。
8. 退回某个 Slice 时有冲突。
9. 缺工具，或映射的实例不可见。
10. 改了设计范围外的文件、又不是 Tasker 申请过的：可能是用户自己在改，问一下。
11. Tasker 反驳审查问题、审查者两轮都不接受：由用户裁决。
12. 用户要跳过某个阶段（例如测试、审查、验收）：先拿到用户原话和范围（`once` / `slice` / `module`）再用 `skip` 登记；没原话不要替用户跳。用户跳过会影响证据时要说明"这一片没有验证 / 没有审查"，不能当成通过。
13. A2 精简设计的风险等级是 `high`：先让用户明确同意风险，再 `design-confirm` 并带 `highRiskConfirmed: true`；这是用户确认风险，不是要用户把设计逐条再看一遍。

- **Tasker 反复失败或引入新问题**：不必马上停下问用户。按 6.4 由技术 Lead 介入：执行 Lead 可先做只读代码勘察、复现和根因定位，把证据和可选方案交给技术 Lead；技术 Lead 定技术裁决和最终修复方案。之后可以续修、换人或再问用户。

## 5.1 用户说停、要重来、要结束时

这三件事都只用用户原话触发，Lead 不替用户决定；一旦用户说了，插件当场把状态落成终态，**不要求先补检查、先审查、先提交**。

| 用户说 | 动作 | 做什么 | 不做什么 |
| :--- | :--- | :--- | :--- |
| "这一片不要了 / 停掉" | `abandon`（`sliceId` + `userQuote`） | 这一片记为已放弃，清掉到点提醒、在途检查和任务板任务；下游已开工的片改成等你决定 | 不动工作区；patch、快照、报告保留，想退回还能 `revert`；也不需要检查通过或提交 |
| "方向变了，重新整理 TODO / 重新开模块" | `replan`（`userQuote`，可选新的 `title` / `goal` / `nonGoals` / `acceptance`） | 旧模块整体归档到 `<模块目录>/.archive/<时间>/`，在同一个目录里建干净的新模块，Slice 编号从第一片重新开始 | 不碰工作区和 P4 旧 CL、不删证据；旧 D 编号决定和设计豁免随旧模块归档，新方向先 `decide` 记下来 |
| "模块结束了" | `close`（`userQuote`；还有没做完的就带 `force: true`） | 记下结束时间和 `closedWith`；强制结束时把没做完的片记为放弃，清掉所有到点提醒 | 完成标志是用户验收，不是提交；强制结束不动工作区；快照库默认保留（确认不要才加 `purgeSnapshots: true`）；结束后只能 `status` / `close` / `replan` / `submitted` |

- **验收就是完成**：`accept` 之后这一片就结束了。用户什么时候提交 Git / P4 由用户自己决定，插件不催、也不把提交当作完成条件；用户提交了可以用 `submitted` 记一笔（可选）。
- **不让用户的决定卡住流程**：这三个动作都在一次调用里落终态；`abandon` 造成的下游停下有 `resolve` 出路；`force` 结束会把残留的提醒和检查记录一起清掉，不会关完还被定时叫醒。
- **反过来也不替用户扩大决定**：不能因为"反正做不完了"就自己 `abandon` 或 `close`；`close` 不带 `force` 遇到没做完的片会停下来问，`replan` 只会在用户明确要重排时调用。
- **依赖结束的出路**：下游推进动作会先核对依赖；上游被退回或放弃时，和用户商量后要这一片继续就 `resolve` 记录豁免（以后不再等那些依赖），否则 `abandon` 这一片或 `replan`。
- **重开后的收件更严**：`replan` 建的新模块按代区分（`planGeneration`），内置子智能体的名字带代次，任务书正文也带计划代号；内置 Designer / Tasker / Reviewer 的交付都要求带回执、回执里的任务书指纹要对上本代（外部 CLI 通道仍用宿主收件凭据）——旧计划里还没退出的子智能体交不回新计划。旧模块的证据原样留在 `.archive/` 里，但里面的绝对路径仍指回原位置，插件不再读取旧检查记录。

## 6. 审查、修复和预算

新片是本次升级后首次开工的 Slice（首次真实进入设计或实现时固定；预览和失败尝试不写，重派、恢复、跨段和已开工后退回排期也不换）；旧片是升级前已经开工、没有新流程记录的存量片。`status` 和 `module.md` 会单独列出按新流程开工的 Slice，没列出的已开工片就是旧片。旧片的任务书、收件、核实和预算仍按原约定收尾，不迁移、不回填；旧模块里从未开工的排期用新流程。这条线没有新增工具或动作，仍用 `slice_module` 现有动作推进。

### 6.1 新片：审查范围和问题处理

- **初审全面，复审只看增量和直接回归**：初审全面审查本段设计与实现；复审只看原目标和直接回归——原目标相关行为，以及本次修复触达的路径。新发现的初审遗漏默认进模块待办，只有严重回归、硬约束、核心验收或重大风险才例外升为本次阻塞。
- **记录不等于阻塞**：每条问题都保留记录；是否阻塞、哪些进待办由插件按规则判定，并返回下一步。你只按返回派发和收件，不再自己判阻塞，也不写通过结论。
- **按根因合并，逐级收紧**：Reviewer 在问题记录里给根因（`cause`）、修复原则（`principle`）和最小修复方案（`solution`）；同一根因的问题合并处理。修复指导按 L1 → L2 → L3 升级：先给修复方案（L1），同根再失败给算法与反例（L2），仍不能解决给建议补丁（L3，只读，由 Fixer 实施）。任务书会写明这一轮给到哪一级。
- **诚实交卷**：Reviewer 写 `unknown` / `unverifiable` 的照常收进报告和待办，不是自动阻塞项，也不会被当成没有；证据不足时保留为未核实，不能据此通过或关闭问题。
- **整片审查模式（可选）**：多段设计可以在确认时选 `reviewMode: 'whole-slice'`，把全部段作为并行工作流一次实现、一次整片审查；默认 `per-part` 仍逐段实现、逐段审查。详见 6.2.1。

### 6.2 新片：修复怎么派、怎么续

- **先消费结论**：新片初审有阻塞时，`review-ingest` 只把问题记成 `verifying`，不会在这一步直接开修复轮；你按返回用 `review-verify`（不带 `verdicts`）让插件消费 Reviewer 已交回的结论和修复方案——普通阻塞才开正式修复轮（新 Fixer、冻结验收用例），同根争议或冲突转 Designer 裁决，证据不足或预算用尽就停。
- **正式修复派新的 Fixer**：每次正式修复都派一个新 Fixer（仍是 Tasker 角色，名字和任务书换新，例如 `tasker-s01-r1`、`tasker-s01-r2`）；`review-verify`（或 `resolve` 开修复轮）返回 `findingsPath`、`findingsSha12`（本轮修复清单及指纹）、`implPath`（Fixer 应写的交付文件）、`taskBookPath`、`sha12`、`dispatchMessage` 和 `dispatchHint`（`transport: 'new'`），把 `dispatchMessage` 原样交给 `dispatchHint.tool`；修复轮 `check` 可带 `findingsPath` + `findingsSha12`（只收本轮那一份）。
- **check 失败续当前执行者**：修复后检查不通过按返回打回同一个 Fixer（`sentBack: true`、`dispatchHint.transport: 'continue'`），用 `send_message` 发给 `dispatchHint.name`，不换模型和档位；目标找不到时停下说明，不换人。插件不设"同一执行者最多退回几次"的上限：只要用户设置的预算还有派发余量，就继续按返回续修；只有预算用完才停，加次数由用户决定（`resolve`）。旧模块里遗留的 `retryLimit: true` 记录按普通失败处理，不再卡死；`status` 的下一步由 Lead 决定续修、换人、技术 Lead 介入或问用户后重新 `check`。
- **失败差异与非阻塞提醒**：`check` 失败时返回 `failureDelta = { stillFailing, newFailures, resolved }`，把这次失败项和同一段、同一轮上一份失败检查的失败项对比（先归一化路径分隔符、空白和换行，再精确对比），列出仍失败、新增和已解决的项；返回里还有 `failureReminder` 字符串，文字里也带失败差异和提醒。连续失败或出现新增失败时尤其要按提醒判断：技术 Lead 可介入——执行 Lead 做只读代码勘察、复现和根因定位，技术 Lead 定技术裁决与修复方案；可续修、换人或问用户。这只是提醒，不改状态、也不拦派发，是否介入由 Lead 判断。
- **续聊不换模型**：`'continue'` 只用 `send_message` 续给原来的执行者，不带模型参数、不换档位；`list_agents` 里找不到续聊对象时停下说明「这次续聊对象不在了」，由调用方决定下一步，不自行换人、换角色，也不新派。
- **Reviewer 按段复用**：同一段、同会话、同工具、同路由、同档位，且不是独立终审时，复审可以续聊（`dispatchHint.transport: 'continue'`，用 `send_message` 发给 `dispatchHint.name`）；新段、独立终审、不可复用或外部通道一律新派（`'new'`），外部永远新派。续聊不换模型和档位，每轮凭据只认这一轮自己的派发与收件。
- **普通新片先算基础轮数，再加用户明确追加的轮数**：`B` / `C` 默认 2 轮常规修复，`A1` / `A2` 默认 1 轮，`auto` 按最终模式。基础轮数取模式默认值和 `budget.fixRounds` 中较低的一项；用 `resolve` 登记的追加轮数只加到指定段（整片审查按整片计）。派发额度单独计算，不能拿修复轮数抵派发次数。比如 C 模式设置 3 轮，不追加仍只开 2 轮，明确追加 1 轮才可开第 3 轮。追加不代替核实、裁决或独立复核。
- **专家补修和独立复核另算**：`A2` / `B` / `C` 最多有一轮有条件专家补修。用户修复预算仍低于模式默认轮数时不开专家补修。严重阻塞要有 Designer 裁决给出的新方法、可独立验证且还有派发余量，不能重复已经失败的方法；Designer 技术裁决每段最多一次、单独计。仍要独立复核的问题，每轮都新派 Reviewer，按派发次数计；预算耗尽仍停。插件不设同一执行者连续退回的次数上限，重试、换人、技术介入交回 DSH / Agent 判断。
- **耗尽时收口**：普通问题转模块待办；核心项、重大风险或真实验收未达就停下交用户决定，不把普通问题硬塞进下一轮。

### 6.2.1 整片审查模式：多段一次实现、整片一次审查

多段设计（`design.split.parts` 不止一段）可以选 `reviewMode: 'whole-slice'`：`slice-start`（设计优先或直接实现）和 `design-confirm` 都接受这个参数。设计优先时可以在 `slice-start` 先记下（不传则留给 `design-confirm` 选，确认时写入）；A1 或跳过设计、由 `slice-start` 直接进实现的片在这个入口写入。取值只有 `'per-part'`（默认，仍逐段实现、逐段审查）和 `'whole-slice'`，非法值直接报错。首次确认或开工时记进 `slice.reviewMode`，已开工后不再接受改动（同值重复传可以）。单段 Slice 或默认 `per-part` 行为不变。

- **整片实现**：全部 parts 作为并行工作流 / 工作说明，只生成一份覆盖全部 parts 的实现任务书，只有一个 `resultPath` 和一份汇总 Tasker 交付。执行 Lead 可自行并行派多个 Tasker / 帮手（DSH 自主，插件不设并发上限）；不逐段 `review-render` / `review-verify` / 换下一段，`currentPart` 不再作为段间关口。
- **延后审查记录**：`slice.reviewDeferred = { parts, at }` 记下被合并审查的原 part；它表示"延后审查"，不是跳过，也不是通过。报告会另附「附：整片审查模式（whole-slice）」，写明"分段/并行实施、整片审查，各段未单独审查"。
- **整片检查与审查**：`check` 的交付 part、`activeExecutor` 和看表都指向整片流程 part，交付和收件不因 part 不匹配失败；`requirementEvidence` 和审查清单覆盖全部 requirements（含各原 part 的编号）、全部设计风险和整片改动文件。整片审查的补丁从本片初始基线（`slice.snapshots.base`）到最终检查快照，不从任何中间段快照起算，并且强制全量审查（不取增量）；`reviewTier` 仍按设计定档。
- **按整片计一次**：修复轮、复审、报告、验收和预算都按整片 Slice 一次处理；`usageKey` 按整片计预算，不按段重复计。
- **提示**：整片实现任务书和返回文字会写明本片是"整片审查模式"，各段可并行实施、最终只做一次 `check` 和 `review-render`；`check` 通过时引导调用一次 `review-render`；`review-render` 的返回带 `reviewMode: 'whole-slice'` 与 `reviewDeferred`，报告另附「附：整片审查模式（whole-slice）」写明分段/并行实施、整片审查、各段未单独审查。

### 6.3 新片：机器验收和混合复核

- **只用于低风险、局部明确的改动**：用户在工作区 `tests` 的某条命令上加 `observations: true`，让命令自己打印观察行——一行一个 JSON：`SLICE_OBSERVATION {"input":...,"actual":...}`（只允许 `input` / `actual` 两个键，插件限量、限长，不执行数据）；不能写在 `build` 或外部条目上。没配这个字段的命令不参与机器验收。
- **不手填结论**：期望值、实际值和是否通过都由插件从 Reviewer 给的冻结用例（`repair.cases`）、真实检查记录和快照生成与比较；不要手写期望值、实际值或通过结论。
- **修前修后要能对上**：修复前锁定来源、输入、断言和原快照，修后绑定新快照；只有同一断言修前不满足、修后满足，常规检查全部通过，并且测试、验收依据和授权边界都没变，才能机器关项。
- **这些情况不放行**：缺证据或只有日志摘要、输入与冻结值不一致、同输入重复、记录不是插件写的或被改过、跳过 / 复用 / 超时 / 取消、命令身份或快照对不上、修前本来就匹配、不在插件判定范围——都转定向复核。
- **免派和部分复核**：`review-render` 在复审触发前算真实增量与机器资格。全部合格时直接收口——不再派 Reviewer、也不需要调 `review-verify` 或补交结论，单段、末段或整片审查模式的片进报告，按段实施的多段片按返回接下一段；部分覆盖时机器关掉已过项，只把剩余项和直接回归交 Reviewer 定向复核（同段且可复用时续聊），复核结果回来仍是 `review-ingest` → `verifying` → `review-verify` 消费后开下一修复轮。机器验收有未覆盖或不可信证据时不得免审。重大风险、Reviewer 给了完整补丁，或按规则需要独立复核时不能机器放行。
- **工作区变了先重检**：和最后一次检查的快照对不上就重新 `check`，不拿旧结果继续；无法完成必需复核时停下，不写通过。

### 6.4 新片：Designer 技术裁决

- **技术 Lead 介入（不是新动作）**：Tasker 反复失败或引入新问题时，执行 Lead 先做只读代码勘察、复现和根因定位，把证据和可选方案交给技术 Lead（原生团队里就是技术根）；技术 Lead 负责技术裁决和最终修复方案。之后由执行 Lead / 技术 Lead 用 DSH 原生工具落实：`send_message` 把方案发给当前 Tasker / Fixer 续修，`subagent` 换新 Tasker / Fixer，`interrupt_agent` 停掉旧人，需要提醒时用 `schedule`。插件不新增 `intervene` 动作，也不设同一执行者的退回次数上限；要不要介入、续修、换人还是问用户，由 Lead 根据 `check` 的 `failureDelta` 和现场判断。下面的 Designer 技术裁决是 `review-verify` 返回的正式派发路径，只在争议、方案矛盾、架构问题判断不了或同一根因两次失败时使用，不是介入的唯一方式。
- **入口**：`review-verify` 消费 Reviewer 结论时，同根争议或方案冲突会转 Designer；按返回的可派发内容派发，不用另外调用新动作。
- **什么时候裁决**：只在争议、方案矛盾、架构问题判断不了，或同一根因两次失败时；每段至多一次，不改变用户契约。`A1` 没有这次裁决。
- **怎么派**：需要裁决时 `review-verify` 返回可派发内容——内置有 `taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint`，外部有 `externalDispatch.args`；内置按 `dispatchHint` 交给 Designer，外部把 `args` 原样交给 `external_agent_run`。
- **怎么收件**：内置 Designer 交回后用 `receipt` 调 `review-verify`（回执带 `taskBookSha12`、`role` 是 `designer`）；外部用 `external_agent_run` 返回的 `resultPath`；再按提示让插件核对消费。不带参数调用表示停在等在途裁决。
- **重派**：原人已经停止、确实需要重派（换了会话或外部失败）时带 `redispatch: true` 再调 `review-verify`，刷新任务书和收件凭据；占一次总派发，但不开第二次裁决。旧派发、旧快照和过期结果不能交回。
- **第二次、A1 或没预算**：插件返回停下说明；按提示交用户，不自己重试或换通道。

### 6.5 旧片：按原约定收尾（不迁移）

- **旧片保持原流程**：`review-ingest` 收到 🔴 或必须修项时把 Slice 置成 `verifying` 并给核实清单，你逐条实测后用 `review-verify` 的 `verdicts` 交结论（四种结果和 `evidence` 要求见 `docs/module/actions.md`）；还有 `confirmed` 的项才开修复轮，用 `send_message` 发给同一个 Tasker，交回后 `check`、再 `review-render`。
- **预算和停下沿用原样**：修复轮上限、预算不够时保留结论并标 `pendingDispatch`、`resolve` 加次数后只补没结论的项、争议两轮和契约停下，都按 `docs/module/actions.md` 的旧片说明执行。
- **旧片不做主动迁移**：任务书、收件、核实、预算和报告口径都不变，不回填、不升级；重派、恢复、跨段和已开工后退回排期也不换方式。需要细节直接看 `docs/module/actions.md` 对应动作的「旧片」说明。

### 6.6 新旧片通用：档位、材料包、分级和报告

- **材料包里的「已经关掉的问题（历史）」表**：`review-render` 生成的材料包会在上一轮问题表后面多一张表，列出这一段已经关掉的问题——编号、级别、问题、当时的失效条件、结论（修了 / Reviewer 的反驳成立 / 用户否决 / 转待办 / 没修但写进报告 / 实测驳回 / 作废）和证据。这些编号不进 `previous`，Reviewer 也不用为它们表态；这张表的用处是让 Reviewer 知道哪些洞已经关过，别换个说法当成新问题重报。核实清单里带这一栏的条目会多一行「上次没堵住的原因」（`whyNotClosed`），用来判断是同一个洞换个说法还是更深处的新问题。
- **材料包自带规则，是 Reviewer 的必读主力**：`review-render` 生成的材料包会把这一轮要用的共用审查规则、薄通用核心规则、改动文件真正命中的侧重文件要点和命中语言的核心规则原文内联进去，只放命中的那一侧领域。除命中且插件无法内联的项目自定义语言标准（任务书里写明「必须读」）之外，必读只有材料包；任务书里其余标准文档都只是按需查阅的绝对路径。必填清单只有设计稿里的风险、这一段已启用的编号要求和改动文件命中的非通配检查项，通配检查项放在「参考关注要点」里，不要求逐条作答，也不计入 `checklistSize`。新片的完整材料包（包括强制全量和风险升档的复审）还会附上一轮根因包和冻结验收用例，已关闭问题只列结论、不当新问题重报，并写明只按原目标和直接回归审、不扩大到全片或全库。你不用另外替 Reviewer 挑规则，也不用担心编辑器的改动被套上运行时条款。
- **跳过的阶段和没核实的事要如实写**：用户跳过 `check` 时只收集真实改动（"可审查"），跳过 `review` / `verify` / `fix` 时单段、末段或整片审查模式才去"可报告"；按段实施的多段片还有下一段时经 `review-render` 接下一段实施，不能直接去报告。这些都不是通过，报告会逐项写明。审查者交 `unknown` / `unverifiable` 是合法的，不算自动阻塞；黄色问题默认进模块待办，只有明确同根才随阻塞下发。别把"没写问题"当成"已经证明没问题"。
- **验证可以按改动面和成本收窄，但不能假装跑过**：工作区 `build` / `tests` 的每条命令可以带 `paths`（能确认改动不命中就不跑，未配或无法可靠判断改动时全跑）、`parallel`（同阶段内确实互不依赖才并行）、`reuse`（只有输入、环境、命令和快照都证明一致才复用）、`inputs`（额外参与一致性判断的确定性文件）；末次全量验收用 `check.full: true` 忽略 `paths` 过滤，但不覆盖用户跳过的编译 / 测试。Designer 新塞的命令不会被执行。没有基线时 `check` 只做只读收集，报告不声称通过；人工实现但有基线时照常跑机器检查，只是不要求交付文件。
- **外部编译 / 测试证据的时机由 Agent 决定**：工作区里标了 `external: true` 的编译或测试不由插件执行，证据用 `evidence-add` 登记。它不再卡 `review-render`：缺外部证据时只给提醒，照常生成材料包并派 Reviewer；可以在审查前、审查中或修复后的合适时机登记。最终 `report` 前必须登记齐——缺证据仍不能出报告（最后交付要真实验证）。
- **报告长短**：`report` 默认写完整版；用户明确要短版才传 `style: 'brief'`。短版只省非证据叙述和空小节，跳过、失败、未验证、未解决项和证据附录照留，验收前仍要讲清。新片报告另有一节「附：复核方式」，只按审查记录的 `mode` 分类：机器验收（只统计显式支持观察值的预配置测试，按轮数）、机器验收关项（按问题数，混合轮里由插件证据关闭的问题也会逐个列出检查次数和补丁指纹）、定向复核、独立终审、技术裁决、专家补修、未核实（实测）、审查者没答、本片待办；轮数和问题数分开写，不把问题数当轮数。有 Designer 裁决结论时会逐条列出编号、结论和证据，没有就只写裁决次数。旧片报告逐字不变。
- **🔴**：照此合入会出错的具体问题，必须写清触发路径（什么输入或操作、走到哪段代码、出什么错）。缺 `triggerPath`、`failureCondition` 三要素不齐、或者没有显式给出 `continues` 的，插件一律改记为疑问，只写进报告，不触发修复（字段要求见 `docs/review/review-standard.md` 第 3、4 节）。
- **必须修**：不论审查者标的是几级，下面三类都单列，和 🔴 一样触发修复轮：① 用户的硬要求（代码放置和 include 顺序、patch 文件段顺序；include 顺序只有 C 族才有，`.cs` 按功能模块划分、shader 按 GPU 预算，分别见 `docs/coding/cpp.md`、`docs/coding/csharp.md`、`docs/coding/shader.md`）；② 过度修复（为一个边界情况加通用机制、配置项、不可达的防御，或顺手重构问题之外的代码）；③ 编号泄漏（代码、注释、测试名、日志里出现 Slice 编号或决定编号）。
- **🟡 和 🟢**：已经因为 🔴 或必须修开了修复轮时，这一轮的 🟡 一起修；其余只写进报告，由用户决定要不要进待办。
- **修复轮上限**：旧片默认每个 Slice 最多 2 轮修复、最多派发 10 次，都在设置里改；新片按 6.2 的模式上限，设置里的上限更低时按更低的来。旧片的上限是在每条阻塞项都核实出结论之后才读的——先核实、后判上限，核实本身不占修复轮次；修满后还有 🔴 或必须修的问题就停下。预算只作为用户设置的成本保护，不是同一执行者的退回次数上限。
- **审查档位先定基准、每轮再算生效档位**：Designer 按三档判据给基准档位（high / standard / light），实现里 `review-render` 再按固定规则算这一轮真正生效的档位：实测补丁触及公开接口、头文件或共享布局（公开头文件只改路径、内容不变的纯改名也算）就在基准档位上升一档且本轮不再下调（high 封顶）；第 2 轮起只审增量且没触及接口就降一档（light 为底），只降一档；其余保持基准。生效档位同时决定派发的模型与推理档位、材料包的规则供给密度和 Reviewer 的探索上限。派发核对和 `dispatchHint` 都用生效档位的路由与推理档位，返回文字会写「档位 X（基准档位 Y，为什么）」。
- **重派沿用原档位**：同一轮还没收件时，内置与外部两条通道都能重派；沿用审查记录里的档位和推理档位，不重新计算、也不换模型。内置重派会给你一个新的子智能体名字（原名字已被第一轮的 Reviewer 占用，同一个 Lead 会话不能再起同名），任务书和结果路径也换成这次派发自己的；换 Lead 会话重派时会在新会话自己的任务板上重建这一轮的任务。同一轮不能换交付通道，要换就重新 check 开新的一轮（外部若设置里的模型和本轮登记值不一致，会在写入前直接报错，让你恢复原模型或重新 check；CLI 在 Claude 与 AntiGravity 之间切换但模型一致时，推理档位按本轮首次派发登记的原始 effort 对新 CLI 重新映射，AntiGravity 的 max 换成 xhigh 并留痕），外部推理档位只取该档位自己的 `reviewTiers.<档位>.effort`，不回退内置 reviewer 的推理档位。没有 `baseTier`、`tierReason` 的旧审查记录照常重派、收件和出报告，报告里的档位一列照常显示。
- **每轮都是新的审查者（旧片）**：旧片的 Reviewer 按「段 + 轮次」新派、外部每次换新派发编号，不要用 `send_message` 让上一轮 Reviewer 接着审新一轮；上一轮结论只经材料包里的两张表传过去。新片按段复用，规则见 6.2。
- **档位与派发参数**：每档用哪个模型和推理档位在设置里配。内置通道里 `route` / `effort` 空着就跟随 reviewer 角色；外部通道的模型固定用 `externalAgents.reviewer.model`，推理档位只按该档自己的配置走，为空就不传、沿用外部自己的默认，不跟随内置角色。生效档位的路由会作为派发参数传下去——前提是派发用的工具实例支持按次选模型、且这条路由在当前会话允许；实例不支持、或这次没有有效路由时不带模型参数，按该实例的 `agentOptions` 决定（回落普通 `subagent` 时继承父会话模型），**宿主拒绝这条路由时停下说明、不重试也不换模型**；报告里写实际生效的模型和档位，不静默降档或换模型。Reviewer 开外部 CLI 时模型仍用 `externalAgents.reviewer.model`，只有推理档位按生效档位走：非空时写进 `externalDispatch.args.effortLevel` 并在运行前核对，为空时参数和以前一样；AntiGravity 不支持 `max` 时按 `xhigh` 传并在返回文字里写明，其他不支持的取值直接停下说明。
- **Reviewer 的探索有上限**：材料包会写明本档允许的调用方层数和定向检索次数；查不清时 Reviewer 按「合法交卷」写 `unknown` 和 `unverifiable`，回执照常 `status: ok`，不会为了证明安全全库漫游。`blocked` 只留给材料包或任务书读不到的情况。
- **问题结局**：修了、反驳成立、用户否决、转待办，都记进模块状态，用来以后调整检查项和档位。
- **增量审查与升级全量**：第 2 轮起先看这一轮改了什么。只改普通内部函数、函数调用行或测试文件时保持只审增量，普通函数没进 codegraph 索引或预查超时不会再把这一轮误升成全量。改动碰到公开接口、头文件或共享数据布局，或者关键接口函数查不到调用方、调用方超过 10 处时改看全量。预查默认 4 路同时查、整轮最多约 25 秒、单个函数最多 8 秒；没查到的函数在材料包第 3 节写明原因，不会当成没有调用方。

### 6.7 原生团队：技术根、执行 Lead 与二级团队

普通入口只有一棵会话树：用户只和技术根对话；技术根按片指定一名真实一级、可直接续聊的执行 Lead，把授权片里的常规推进交给它，自己保留全部本人操作和技术判断。用户说「使用双 Lead」「用双 Lead 做这个模块」「走双 Lead 流程」时按本节走；普通模块沿用原有的普通流程与 `reviewFlow: 2`。

| 角色 | 能做什么 | 不能做什么 |
| :--- | :--- | :--- |
| 技术根（唯一用户入口） | `init`、`decide`、`outline-ingest`、`outline-approve`、`skip`、`unskip`、`upgrade`、`schedule`、`suspend`、`resume`、`slice-start`、`design-confirm`、`scope-add`、`resolve`、`review-recover`、`accept`、`submitted`、`revert`、`replan`、`close`、`abandon`、`host-operation`；与用户确认、做技术裁决和最终修复方案 | 不直接改代码，不代写设计稿、审查结果和报告 |
| 执行 Lead（技术根的一级、可续聊子智能体） | 在已授权片内：`status`、`design-ingest`、`check`、`review-render`、`review-ingest`、`review-verify`（新流常规消费与普通组 `choices`；不能带 `verdicts`）、`report`、`evidence-add`（`by: 'lead'`）；派发、续聊并收件二级 Designer / Tasker / Reviewer / Fixer；整片统一检查与集中独立审查；可做只读代码勘察、复现和根因定位，把证据和可选方案交技术 Lead | 不调用 `host-operation`；不发起本人操作或审批；不 `init`、`decide`、`outline-ingest`、`outline-approve`、`skip`、`unskip`、`upgrade`、`schedule`、`suspend`、`resume`、`slice-start`、`design-confirm`、`scope-add`、`resolve`、`review-recover`、`accept`、`submitted`、`revert`、`replan`、`close`、`abandon`、`delivery-attempt`；不扩围、不开新片、不改排期；旧片 `review-verify` 的 `verdicts` 也不能代技术根提交 |
| 二级团队（Designer / Tasker / Reviewer / Fixer） | 按任务书写设计稿、代码、审查结果并交回 JSON 回执；在共享工作区按文件分工并行 | **不调用 `slice_module`**；不改模块记录，不扩大任务书范围，不替执行 Lead 收件 |

#### 最短调用链（照做）

```mermaid
sequenceDiagram
  participant U as 用户
  participant R as 技术根
  participant E as 执行 Lead
  participant T as 二级团队
  U->>R: 使用双 Lead 做这个模块
  R->>E: 切片前用 task 低成本路由/档位派执行 Lead
  E->>R: 只读勘察、起草大纲（未受权不调 slice_module）
  R->>U: 集中审定 + outline-approve
  U->>R: 说做哪一片
  R->>R: slice-start 签发首份任务书（复用同一成员）
  R->>U: host-operation start-confirmation（sliceId、executorName）
  U-->>R: 本人确认，绑定当前根与执行 Lead
  R->>E: send_message 交任务书路径、指纹与派发消息
  E->>T: 派 Designer / Tasker / Reviewer
  T-->>E: 交回 resultPath 与 receipt
  E->>R: 设计确认、变更范围、重大风险、验收回根
  R->>U: 确认后 design-confirm / accept
```

1. **技术根定型并派执行 Lead（切片前）**：和用户讨论并用 `decide` 记录决定；新模块 `init`，按用户原话 `skip` 或选流程模式。用户说「使用双 Lead」时，技术根在切片前就用已配置的 `task` 低成本路由/档位（`roles.task`、`reasoningEfforts.task`；实例按 `subagentTools.task` / `subagent_task` 约定，传法同 `dispatchHint.example`）派出一名具名一级子智能体作为执行 Lead（例如 `executor`），成员名取自宿主会话树：必须是当前根直属（`depth: 1`、`parentId` 为当前根）、`kind: 'child'`、`mode: 'continuable'` 的唯一成员。执行 Lead 先做只读勘察；C 模式（或需要阶段大纲时）由它起草阶段大纲（可自行委派低成本只读勘察）；在 `start-confirmation` 授权前，它和它的二级都不得调用 `slice_module`、不改模块状态。技术根集中审定大纲，`outline-ingest` 后请本人 `outline-approve`；不要让普通模式的 Designer 重复起草。
2. **技术根签发并绑定（开片时优先复用同一成员）**：用户说做哪一片后，技术根调 `slice-start`（带 `sliceId`、`moduleDir`；A1 还要 `paths`）签发这一片的首份任务书；再调 `host-operation`，`leadOperation: 'start-confirmation'`，必须同时带 `sliceId`（已开工的具体片；`planned` 片会被拒绝 `SLICE_NOT_STARTED`，空值拒绝）和 `executorName`。执行 Lead 优先复用切片前已派出的同一成员；尚未派出或成员已失效时，此时按上面的 `task` 路由/档位补派一名真实一级、可续聊成员。宿主向本人发起真实问答，同意后把当前根、执行 Lead、模块、计划代次、片和版本绑定成一条开工确认；只授权这一片，没有整模块级开工确认，同一片只允许一条绑定（重复或与其他根冲突报 `NATIVE_BINDING_DUPLICATE`）。`revoke` 释放绑定，但不自动终止已在运行的进程或写者，要按实际状态核对是否已停写。
3. **第一次签发交接**：技术根用 `send_message` 把 `slice-start` 返回的 `taskBookPath`、`sha12`、`dispatchMessage` 和 `dispatchHint` 交给执行 Lead。执行 Lead 不自己调 `slice-start`，而是按任务书把 `dispatchMessage` 原样交给 `dispatchHint.tool` 派发二级 Designer / Tasker（新派发用短名）。如果 Designer 开着外部 CLI，首派仍由技术根的 `slice-start` 签发：`external_agent_run` 与 `design-ingest` 收件归技术根同一会话，不能交执行 Lead 跨会话运行（见 8.1 与下方限制）。
4. **执行 Lead 收件与推进**：Designer 交回后执行 Lead 调 `design-ingest`。需要用户确认设计（B / C，或 A2 风险为 `high`）时回根：技术根和用户确认后调 `design-confirm`（带用户原话），把返回的实现任务书、`taskBookPath`、`sha12`、`implPath`、`dispatchMessage`、`dispatchHint` 交给执行 Lead；A2 自动推进时按 `design-ingest` 的返回直接继续。多段设计选 `reviewMode: 'whole-slice'` 时，`design-confirm` 只签发一份覆盖全部 parts 的实现任务书，执行 Lead 按整片一次实现、一次 `check`、一次 `review-render`（见 6.2.1）。之后执行 Lead 派发 Tasker，收件后依次 `check` → `review-render` → 派 Reviewer → `review-ingest`；有阻塞时按返回调 `review-verify` 消费结论并派 Fixer，修完重新 `check`。续聊二级成员时，DSH 要求写完整路径 `<执行 Lead 的完整路径>/<子成员名>`（新派发仍用短名）。
5. **集中检查与独立审查（并发由执行 Lead 自主决定）**：同一片由执行 Lead 统一收口；同 Slice 内的并发度、任务拆分、等待与汇总都由执行 Lead 自主决定。DSH 支持在一次回合里并发派多个 `subagent`；插件不设并发上限，不登记或管理并行帮手，不要求帮手各自建任务或交正式回执，也没有额外的 workstream、锁或并行开关。**主动提高并行度**：开始实现前先看设计范围和文件边界，能按互不重叠的文件 / 目录安全拆分时，尽量在一次回合内并发派多个 Tasker / 帮手，再统一收齐汇总；公共文件、共享接口或强依赖的改动串行或交给单一负责人。是否并发、拆几个由执行 Lead 判断——收益不大或冲突风险高时直接串行即可。共享工作区里注意不重叠文件、有依赖先等前置完成，写范围变化先重新核对；这些是分工建议，不是插件的硬性限制。正式任务书、任务编号、`resultPath`（或 `implPath`）和 `receipt` 只给**单个汇总 Tasker**；其他并行 Tasker / 帮手只拿按文件拆出的工作范围，不占这份任务号、不写同一 `resultPath`、不各自交汇总回执，改动交给汇总 Tasker / 执行 Lead 汇总。全部写入者停手后，由**单个汇总 Tasker** 交回**一份**交付（`filesTouched` 写整片真实改过的全部文件）——不按每个小任务分别交付，也不新增按任务的交付协议。整片统一 `check`（按真实 diff 双向核对声明清单）、统一 `review-render` 并集中做独立审查；单个 Task 完成不等于整片验收。挂起或中断后先核实停写，不盲目重派；重试只针对失败的部分并重新核对写范围。多段 Slice 选 `reviewMode: 'whole-slice'` 时，各段作为并行工作流一次实现，最终只做一次整片 `check` 和 `review-render`；执行 Lead 可自行并行派多个 Tasker / 帮手，插件不设并发上限。**技术 Lead 介入**：Tasker 反复失败、`check` 连续失败或出现新增失败时，执行 Lead 可先做只读代码勘察、复现和根因定位，把证据和可选方案交给技术 Lead（技术根）；技术 Lead 负责技术裁决和最终修复方案。之后用 DSH 原生工具落实：`send_message` 把方案发给当前 Tasker / Fixer 续修，`subagent` 换新 Tasker / Fixer，`interrupt_agent` 停掉旧人，`schedule` 安排提醒；需要重新签发任务书时回技术根走 `slice-start`。插件不新增 `intervene` 动作，也不设同一执行者的退回次数上限；预算仍按用户设置。
6. **回根的事**：变更范围、重大风险、契约变化、设计确认、技术裁决、验收、跳过、排期、退回、放弃、重排、结束和新开片都由技术根处理。执行 Lead 遇到这些就停下回根，把现状和待决问题写清交给技术根（结束本轮后完成通知会开新回合到根）；技术根按用户原话调用根保留动作（`scope-add`、`resolve`、`decide`、`design-confirm`、`review-recover`、`accept`、`revert` 等），需要新任务书时由技术根用 `slice-start` 重签，再把新任务书交回执行 Lead。只要执行 Lead 还是当前根直属、可续聊的同一成员，原绑定继续有效；跨片、跨模块、换计划代次、版本回退或成员不再是直属可续聊成员时绑定失效，需要重新确认。
7. **报告与验收**：执行 Lead 调 `report` 后把报告交回技术根；用户看报告并认可后，技术根调 `accept`（带用户原话）结束这一片。提交由用户自己决定，`submitted` 只是可选登记。

#### 实际路径与限制

- 模块定位：`moduleDir`（绝对路径）优先；或 `module`（模块名）+ `projectRoot`（项目目录绝对路径）；模块默认在 `<仓库顶层>/AIOut/<模块名>`；`aiOutRoot` 只作模块不在任何仓库里时的备用根。执行 Lead 的调用同样带 `moduleDir` 或 `module` + `projectRoot`，并且只能指向绑定片。
- 开工确认按真实成员 ID 与当前根绑定，不认角色名、根相同或模型自报。拒绝码包括 `NATIVE_EXECUTOR_REQUIRED`（不是被绑定执行 Lead）、`NATIVE_BINDING_SLICE` / `NATIVE_BINDING_SCOPE`（跨片、跨模块或换计划代次）、`NATIVE_BINDING_MEMBER`（不再是直属可续聊成员）、`NATIVE_BINDING_VERSION`（版本回退）、`NATIVE_BINDING_OTHER_ROOT`（别的根）、`NATIVE_BINDING_DUPLICATE`（同一片重复绑定）、`SLICE_NOT_STARTED` / `SLICE_ID_REQUIRED`（开工确认的片未开工或缺片号）。执行 Lead 调根保留动作会被拒绝，例如 `host-operation` 返回「执行 Lead 只能对被授权片做常规动作，不能调用 host-operation 发起本人操作或审批」。
- 团队模式：执行 Lead 不能自己打开团队模式；团队模式没开时由技术根在派发类动作里自动打开（或技术根先打开 Use Agent Teams），否则执行 Lead 派发会被拒绝并提示回根。
- **并行分工与交付归属**：同 Slice 的并发度、拆分、等待和汇总由执行 Lead 自主决定；DSH 支持一次回合内并发派多个 `subagent`，插件不设并发上限、不登记或管理并行帮手、不要求帮手各自建任务或交正式回执，也没有额外的 workstream、锁或并行开关。是否并发、拆几个由执行 Lead 判断（见第 5 条的主动提高并行度提示：能按互不重叠文件 / 目录安全拆分就尽量并发，公共文件 / 共享接口 / 强依赖串行或单负责人）。正式任务书、任务编号、`resultPath`/`implPath` 与 `receipt` 只归单个汇总 Tasker；并行的其他 Tasker / 帮手只按文件范围分工，不占这份任务号、不写同一 `resultPath`、不各自交汇总回执。`check` 用整片实际 diff 双向核对 `filesTouched`，真实改动里有未声明文件会失败；用户自己的改动只能由技术根带 `userOwned` + `userQuote` 确认，或用 `scope-add`（带用户原话）补进范围，执行 Lead 不能代带。
- **技术 Lead 介入的边界**：插件不提供单独的介入动作，也不记录介入状态；执行 Lead 只做只读代码勘察、复现、根因定位和可选方案，技术裁决与最终修复方案归技术 Lead。续修用 `send_message` 把方案发给当前执行者，换人用 `subagent` 新派 Tasker / Fixer，停旧人用 `interrupt_agent`；这些是 DSH 原生工具，插件只按既有任务书、预算和收件规则核对，不新增 `intervene` 动作。
- **续聊中断与重新授权**：执行 Lead 中断时先 `status` 只读核对并确认实际停写状态；DSH 的 `inactive` 不等于死亡，仍在当前根会话树里直属可续聊就用 `send_message` 续聊（原绑定继续有效）。成员确实不在或不再直属可续聊时，旧绑定失效（`NATIVE_BINDING_MEMBER` 等）；技术根先按实际状态核对旧成员及其二级是否还在写（`revoke` 只释放绑定，不自动杀进程或写者，不谎报停写），不要盲目重派。工作区里用户自己的改动由技术根用 `userOwned` + `userQuote` 或 `scope-add` 核对归属，不当成执行 Lead 的交付。确认旧写者已停、现场与用户改动归属清楚后，技术根可 `host-operation` 的 `revoke` 释放旧绑定，再派出/指定新的直属可续聊成员（或原成员恢复后重新确认），用同一 `sliceId` + 新 `executorName` 调 `start-confirmation` 重新授权（同一片只允许一条绑定），再交接当前任务书与现场，从实际状态续办、不重放已完成步骤。
- 开工确认只授予指定的这一片，不授予用户确认权：`design-confirm`、`accept`、`skip`、`scope-add`、`revert`、`resolve` 等仍只由技术根在用户原话下调用。普通原生路径不需要 `host-operation` 的 `design-confirmation` / `acceptance`。
- **外部 CLI 的会话归属**：外部派发编号与收件凭据绑定发起这次派发的会话（`slice-start` / `review-render` / `review-verify` 的调用者）。`external_agent_run` 和收件动作必须由同一签发会话完成；技术根 `slice-start` 签发的首派外部 Designer 留在技术根同会话运行和收件，不能把 `externalDispatch` 或 `resultPath` 交给执行 Lead 跨会话运行；由执行 Lead `review-render` 签发的外部 Reviewer 派发则留在该执行 Lead 同一会话收件。换会话要由签发方重新派发，现有凭据核验按派发编号的会话归属拒绝其他会话。
- **普通原生退回**：`revert` 由技术根按用户原话、最后一次检查留下的快照/patch 与前后冲突保护执行，不使用也不需要 `host-operation` 的 `rollback` 独立授权（非 `deliveryV2` 片不走那条检查）；`rollback` 只是旧受控协议遗留，不是普通退回的前提或有效授权。
- **P4 / Git+P4 混合工作区**：普通单根原生流程在 P4 工作区走普通 P4 CLI 读取路径（`p4 -ztag info`，与 `init` / `check` 的旧 P4 行为一致）。工作区记录必须先带齐四个 P4 锚点（`client` / `port` / `user` / `charset`），原生 `p4` 从宿主 PATH 的绝对目录解析（不在工作区当前目录找同名程序）；缺任一锚点或找不到 `p4` 时，`start-confirmation` 入口在发任何 P4 命令、弹任何确认之前就拒绝。锚点齐全后，`start-confirmation` 只读核对真实 `clientName` / `clientRoot` / `unicode`、user 身份与覆盖关系，然后只发起原生开工确认，不会先请求只读 P4 范围授权。不依赖 `p4ClientPath` 或 live P4 受信端口，不要求也不写旧 `preRegistered` pending CL。普通原生 P4 不再自动新建或管理模块 CL、不改 CL 描述、不要求固定 CL：复用文件在当前的旧 CL 里直接改、不 reopen/迁移，新文件加入同一旧 CL 或 default（Lead / 用户可指定沿用 CL）；`p4 edit` / `p4 add` 由 Tasker 执行，`check` 只核对改动文件已在任意 pending CL 或 default 打开，P4 代码扩展名白名单仍保留。`revert` 只还原工作区内容，不自动改 P4 打开状态；`design-confirm` / `status` / `report` 不再依赖或显示模块 CL，`submitted` 不再读取或核对模块 CL（旧 strict / V2 仍按原规则）。Git 流程不变。真实 P4 上的完整原生流程仍未充分现场验收，详见 6.9 与第 8 节。
- 历史与限制：普通历史模块仍可用。正式旧双根 / `deliveryV2` 记录、损坏标记和已激活旧授权只保留并只读提示（诊断见 `status` 的 `hostReport.legacy`；非读动作返回 `LEGACY_V2_NOT_TAKEN_OVER`），不自动接管、迁移或清除；根可对旧授权发起 `host-operation` 的 `revoke` 止损，撤销后普通模块恢复可用；没有 `native-executor` 配对的残留（孤立）开工确认不会自动清理，也不被当作有效绑定；普通读写不因它被拦，但同一范围重新发起 `start-confirmation` 时会返回 `NATIVE_ORPHAN_START_HOLD`，须由本人通过 `host-operation` 的 `revoke` 明确解除后再重新发起。旧双根如何操作不再提供。真实桌面、真实模型、真人点击审批和真实 P4 仍未现场验收；离线夹具、隔离模拟或脚本模型的结果不能当作现场验收。

### 6.8 调整排期、挂起与恢复（根保留）

- **`schedule` 只调未开工的待做片**：先和用户谈好要插入、追加、移动或改依赖的片，用 `preview: true` 拿到前后顺序、受影响片、依赖差异和阻塞给用户看；用户明确同意后，用同一份 `changes` 和同一个 `previewId` 确认。预览是纯读；确认由宿主用 `personVerifier` 向本人发原生二选一审批并走同源 owner 见证与 `verify`（要有真实问答入口、活根、会话服务和 `webServer.register` 见证路由），不认 `userQuote` 或自述。缺见证通道或无 `webServer` 时只有只读预览可用，确认在发问前拒绝。已开工或已完成的片不能移动或改依赖；过期、成环、无效引用、期间被改过的计划整批拒绝。`schedule` 属于技术根，执行 Lead 不能调用。
- **`suspend` / `resume` 只属于已淘汰的旧受控 V2 流程**：普通原生团队不做物理挂起、让位或插队并写，普通入口调用会在本人提问、store 写入和模块写入之前直接拒绝（`ok:false`）；旧受控片的挂起记录只读保留、不接管，不自动迁移或清除。`suspend` / `resume` 仍列为技术根保留动作，执行 Lead 不能调用，普通路径不要依赖它们。

### 6.9 读统计、只读摘要、宿主诊断与未验边界

- **开发统计页只读、只并列展示**：左侧导航「开发统计」和工作区菜单「查看开发统计」打开同一个既有页面，按工作区看已有模块。页面只读模块记录、按计划保存的过程证据与材料大小，不扫会话日志、不写记录、不调模型。模块详情的「旧版对照」消费统计后端 `detail.comparison`：同一模块的片按样本来源（真实生产、模拟、来源不明、坏标记）、交付协议（更早协议、`reviewFlow 2`、V2）和范围、风险、负载、验收四项口径分组；来源、协议或口径不同的片不合算，也不算差值。**本版真实统计入口不会把样本判成真实生产**：实时采集、宿主核实、宿主测量只保留证据码，样本仍归「来源不明」；无标签样本一律归「来源不明」。真实详情路由里 `origins.production` 和首次通过分母都是 0，只有带可信真实生产来源的组才进生产分母；纯聚合正例只验证公式，不是线上实绩。模拟、来源不明和带损坏标记的样本各自成组、只作观测，标「不计入真实生产」，不能用来推算生产收益。旧宿主返回没有这些新字段时页面仍按原样显示，不把缺失当生产，也不把未知当 0。
- **统计里的时间、资源和角色不要混读**：`time.wallMs` 是各样本墙钟之和，`time.activeMs` 是有效工时区间并集；命令、模型调用、外部运行分别累计，不能相加。命令没有模型用量和报价证据，token 与费用显示「—」并注明未知，不写成 0；缺失的 token、费用或耗时保持 `null`/「—」并写明「几份样本有数」，只算出下限的标「部分」，完整清单证实的 0 才是 0。空样本只显示「还没有可对照的样本」，不显示 0% 或提效。
- **只读模块进度摘要**：`status` 仍带 `progress` 与净化后的 `hostSummary`（不含 `rootId`、`sessionId`、`installId` 等内部身份），只根据正式模块记录和净化事实给出协议计数、授权与能力、工作区、各片进度和下一步；它不派发、不登记、不写入、不唤醒任何会话，也不读会话正文。原工作区的模块分组视图已删除，不拿统计页或摘要冒充原工作区的模块行。
- **受信子路径的纯计算导出**：`delivery-composition` 公开子路径保留 `createTrustedDeliveryComposition`、`moduleProgressSummaryOf`、`hostSummaryFactsOf`，以及只作兼容/预检的 7 个纯计算再导出（`baselineTreeDigestOf`、`branchChangesDigestOf`、`authorizationDigestOf`、`parallelWorkersOf`、`readOnlyExecutionOf`、`possibleWriterOf`、`takeoverOf`）；它们不是授权、停写或接管证明，普通入口不装配分支整合或隔离写域；工作区模块分组函数、`integrateBranchDeliveries`、`createDeliveryIntegrationEvidence` 不再由该子路径导出。
- **宿主诊断**：`status.hostReport` 保留只读诊断结构（`installation`、`scope`、`capabilities`、`facts`、`gaps`、`consent`、`generations`、`workspaces`、`workspaceSummary`、`p4`、`heldOperations`、`listeners`、`nextSteps` 等），并新增 `nativeExecutors`（绑定列表：操作号、执行 Lead 名、片、版本、根、时间）与 `legacy`（旧 V2、损坏标记、旧授权与只读提示）。`canStartV2` 恒为 false（普通入口不再开 V2）；旧双根相关的诊断字段已移除。`status` 是纯读：不推进跳过、不重建或写回任务板、不写模块记录。
- **P4 与混合工作区的只读边界**：普通单根原生团队在 P4 / Git+P4 混合工作区走普通 P4 CLI 读取路径（`p4 -ztag info`，与 `init` / `check` 的旧 P4 行为一致）。工作区记录必须先带齐四个 P4 锚点（`client` / `port` / `user` / `charset`），原生 `p4` 从宿主 PATH 的绝对目录解析成绝对可执行路径（不在工作区当前目录找同名程序）；缺任一锚点或找不到 `p4` 时，开工入口在发任何 P4 命令、弹任何确认之前就拒绝（零 P4 命令、不弹确认）。锚点齐全后，`start-confirmation` 只读核验真实 `clientName` / `clientRoot` / `unicode`、user 身份与覆盖关系（工作区根与模块目录都在 clientRoot 内），只发起原生开工确认，不先请求只读 P4 范围授权。`port` 是显式连接入口（作为 `-p` 传给 `p4`），不拿 `p4 info` 报告的 `serverAddress` 与它直接比较：broker 场景下 `serverAddress` 可能与 `P4PORT` 不同。普通原生路径不依赖 `p4ClientPath`、live P4 受信端口或旧预登记：不要求也不写旧 `preRegistered` pending CL，未配 `p4ClientPath` 也能走原生流程；原生 P4 区的静态资格只看工作区记录、root 与完整锚点。`p4ClientPath` 与 live P4 受信端口仍是严格 P4 / 旧受控路径与诊断能力：未配或未连通时 `hostReport.p4` 报 `unqualified`、只读开关为 false（只说明严格端口状态，不拦原生路径）；live 连通报 `live-host-user-approved`（只读启用，不代表真实 P4 已充分现场验收）；隔离模拟仍固定 `isolated-simulation` 且两开关 false。归属核验只读 `p4 info`，不新建或改写 CL。普通原生 P4 不再自动新建或管理模块 CL、不改 CL 描述、不要求固定 CL：复用文件在当前的旧 CL 里直接改、不 reopen/迁移，新文件加入同一旧 CL 或 default（Lead / 用户可指定沿用 CL）；`p4 edit` / `p4 add` 由 Tasker 执行，`check` 只核对改动文件已在任意 pending CL 或 default 打开，P4 代码扩展名白名单仍保留；`revert` 只还原工作区内容、不自动改 P4 打开状态；`design-confirm` / `status` / `report` 不再依赖或显示模块 CL，`submitted` 不再读取或核对模块 CL。旧受控 V2 与隔离严格路径仍按原规则预登记、按模块 CL 核对，Git 流程不变，旧路仍按旧 P4 命令行为。真实 P4 上的完整原生流程与 Git/P4 混合主链仍未充分现场验收（局部只读验证不等于端到端验收）。
- **退回**：`revert` 仍是技术根动作，只对已检查、未提交的片生效；按最后一次检查留下的 patch 退回，不退回检查之后工作区又改过的内容；退回和后来的改动冲突时 `ok: false`、`needsUser: true`，工作区和 `module.json` 都不动。普通原生退回不需要也不使用 `host-operation` 的 `rollback`（那只是旧受控协议遗留，对非 `deliveryV2` 片不走这条检查，不是必需或有效授权）。普通原生 P4 的 `revert` 只还原工作区文件内容，不自动改 P4 打开状态（不执行 `p4 revert`，也不把文件从旧 CL 或 default 撤出）；已 check out 的文件请按需在 P4 中处理，旧 strict 受控路径仍按原规则处理 P4 打开状态。旧受控协议的严格逐件退回不再在普通入口提供；缺端口时不会退回普通回退冒充成功。真实 P4 / 混合主链、真实宿主审批和真实模型仍未现场验收。
- **哪些只能算未验证**：普通安装的 live 宿主、原生执行 Lead 绑定、排期本人确认、写区观察与 P4 解析只有隔离内核、临时 Git/P4 世界、离线夹具和内存端口证据；真实 DSH 本人点击审批、真实桌面入口、真实模型与生效档位、真实 P4 服务端/沙箱、真实 Git/P4 混合主链、真实停写与部署都未现场验收。未验证的按未验证写，不能拿模拟数据、隔离夹具或离线结果写成生产已可用或已验收；部署、桌面或宿主改动、真实环境授权另行确认，提交始终由用户决定。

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
| `defaultWorkflow` | `auto` | 新模块不传 `init.workflow` 时用的流程模式；`auto` 由第一次设计决定走 A2、B 还是 C |
| `designerEfforts.<模式>` | A2 `medium`、B `high`、C `xhigh` | 每种模式派 Designer 时的推理档位，空 = 模型默认；`auto` 的一次设计按 B 档；旧模块（没有记录模式）仍用 `reasoningEfforts.designer` |
| `subagentTools.<角色>` | 空 | 可选覆盖：留空时按 `subagent_<角色>` 约定自动找实例，找不到才回落普通 `subagent`（子会话模型跟随父会话，报告里要如实写实际模型） |
| `reviewTiers.<档位>.route` | 空 | 该审查档位该用的模型（只对内置通道生效，外部通道固定用 `externalAgents.reviewer.model`）；空 = 跟随 reviewer 角色；`review-render` 把它同时用于派发摘要和派发参数，能不能真的传下去取决于实例是否按次选模型、以及当前会话是否允许这条路由 |
| `reviewTiers.<档位>.effort` | high `max`、standard 空、light `medium` | 该档位的推理档位；内置通道空 = 跟随 reviewer 角色，外部通道空 = 不传 `effortLevel`、沿用外部自己的默认（不跟随内置角色） |
| `aiOutRoot` | 空 | 备用模块根目录；模块默认建在项目自己的仓库里（`<仓库顶层>/AIOut/<模块名>`），这里只给不在任何仓库里的模块用，`~/` 表示用户主目录 |
| `focusDir` | 空 | 用户自己的侧重文件目录，放在这里和模块目录 `focus/` 下的同名文件优先 |
| `codeProfiles` | 3 条路径规则 + 每种语言扩展名一条 | 按路径和扩展名分派侧重与语言标准的规则，写法是 `glob => 侧重 \| 标准`；路径规则优先于扩展名规则，`none` 表示这条不套标准 |
| `focusRules` | 7 条 | 旧项，仍兼容但建议迁移：只有 `codeProfiles` 还是默认值时才生效，写法是 `glob => 侧重名` |
| `budget.fixRounds` | 2 | 每个 Slice 最多修几轮：旧片按它；新片按模式固定上限，这里更低时取这里；这是用户设置的成本保护，不是同一执行者的退回次数上限 |
| `budget.dispatches` | 10 | 每个 Slice 最多派发几次：新旧片都受它约束，不自动加额度；预算只作为用户设置的成本保护 |
| `snapshotWarnMB` | 500 | 快照库超过多少 MB 时 `status` 提醒；0 = 不提醒 |
| `p4CodeExtensions` | `.cs`、`.shader` 等 | P4 代码文件扩展名白名单；普通原生与旧 strict 路径都保留，改动超出白名单仍不通过 `check`（场景 / 资产不能改） |
| `p4ClientPath` | 空 | 可选的专用 P4 客户端原生绝对路径（不接受 `~`、裸命令名、项目相对路径；留空撤销），供严格 P4 / 旧受控路径与 live P4 诊断使用。它只是路径偏好，不是授权，不写入工具参数；没有它不回退 PATH 上的 `p4`（旧路 P4 仍按原方式）；更改或清空会让旧 P4 只读批准失效，需重新确认。**普通单根原生 P4 归属核验走普通 `p4 -ztag info` CLI，不需要这一项**；严格 P4 读取还要本人单独批准只读范围、完成预登记并与授权一致 |
| `plainWords` | 20 个词 | 报告和设计稿的用语检查词表 |
| `convergenceReminderMinutes` | 20 | 内置子智能体派出后超过这么多分钟还没交回，宿主就用 `schedule` 到点主动提醒 Lead（用 `send_message` 问进展或重派）；收件、重派、豁免设计、作废在途审查和退回时自动取消，外部 CLI 派发不安排。0 关闭（不安排、不插横幅、不带 `overdue` 字段）；宿主没有 `schedule` 服务或安排失败时退回 ⏰ 被动横幅与 `status` 的「在途派发」行 |
| `reviewStandard` | `docs/review/review-standard.md` | 审查标准路径：单独审查时的指南，派 Reviewer 时这个路径也写进任务书（读不到就标注缺失） |
| `modules.<模块>.enabled` | true | 是否加载对应 Skill |
| `externalAgents.<角色>.*` | 关闭 | 两个外部角色各自保存 `enabled` / `cli`（`claude` 或 `antigravity`）/ `model`；开了的那个角色在切片流程里改走本机 CLI |

`defaultWorkflow` 和 `designerEfforts` 只影响新建的模块；已经在跑的模块按自己记录的模式走，旧模块没有模式、仍按完整流程和 `reasoningEfforts.designer`。工作区里的 `build` / `tests` 每条命令还能写 `paths`、`parallel`、`reuse`、`inputs`（含义见 `docs/module/actions.md` 的 `check` 条目），它们跟着工作区配置走，不是全局设置。`paths` 的取舍是"能确认不命中就不跑，未配或判断不了才全跑"，为的是省时间而不是省验证；`check.full: true` 会忽略 `paths` 过滤做末次全量验收，但不覆盖用户跳过的编译 / 测试。

## 8.1 外部 CLI 的两个角色

- `externalAgents.designer` 与 `externalAgents.reviewer` 各自有 `enabled`、`cli`、`model`；改一个角色不会动另一个角色。
- `cli` 只能取 `claude` 或 `antigravity`。切换 CLI 只改 `cli`，不清空 `model`；模型不属于新 CLI 时在设置页标出来，执行时按原值传递并明确失败。
- AntiGravity 的模型按模型族分组，档位只列该族真实存在的那些；保存值是 `agy models` 里的完整模型 id，例如 `Gemini 4 Neon` + `High` 存成 `gemini-4-neon-high`。不存在的组合要重新选，插件不会替你换模型或换档位。
- AntiGravity 在 ACP 会话里分别设置基础模型与 `thought_level`：完整模型 id 的档位后缀会拆开，`externalAgents.effortLevel` 非空时显式覆盖后缀，留空则用后缀或 ACP 原生档位。当前只接受 `low/medium/high/xhigh`，`max` 或未知档位会明确失败，不降档。模型与档位都要等回执确认，缺选择项、没有请求值或回执不一致都不会发任务，也不会换 CLI。
- 发现不到 CLI、模型清单为空或路由失败时，保存值原样保留；这时不要以为配置被改写了。
- 执行严格只读，失败只报错：不会静默改走另一个 CLI，也不会退回 DSH 子智能体。`external_agent_run` 仍只执行当前角色保存的那个 CLI。

### 外面的角色怎么跑一个 Slice

Designer 或 Reviewer 开着外部 CLI 时，Lead 的步骤还是那几步，只是中间换了一个工具。

1. `slice-start`（设计）、`review-render`（审查）和 `review-verify`（新片的 Designer 技术裁决）返回 `externalDispatch`，里面有 `cli` 和一份 `args`。把 `args` 原样交给 `external_agent_run`，一个字都不要改：里面的任务书路径、指纹、角色、Schema、工作目录和 `sliceDispatch` 都是插件登记过的，改了会在启动前被拒。
2. 长任务用进度面板看，必要时取消；执行失败、超时或结果不对，都是**停下来由你决定什么时候重派**，不会自己换路。
3. 成功返回的 `resultPath` 是唯一能收件的东西：设计传给 `design-ingest`，审查传给 `review-ingest`，技术裁决传给 `review-verify`。不要自己拼路径、不要把别处的文件复制进派发目录——插件要核对这次派发的编号、任务书指纹、宿主写的收件凭据和文件内容，而且必须是那个返回文件本身（同一个目录同一个文件名，复制件、子目录副本和链接都不算），缺一条都不收，也不会推进状态或完成任务。收件要在发起这次派发的同一个会话里做；换了会话就重新派发。外部派发与收件归签发这次派发的会话：技术根 `slice-start` 签发的首派外部 Designer 由技术根同会话运行 `external_agent_run` 并调 `design-ingest`，不能把 `externalDispatch` 或 `resultPath` 交给执行 Lead 跨会话运行；由执行 Lead `review-render` 签发的外部 Reviewer 派发则留在该执行 Lead 同一会话收件。现有核验按派发编号的会话归属拒绝其他会话，不会放宽。
4. 收件成功后，插件以你的身份把这次派发对应的团队任务标完成；外部角色不用认领任务，也收不到任务编号。任务板当场没标上时返回里会写原因：再调一次 `design-ingest` / `review-ingest` 只补办这个任务的完成，结果不会重收，结论也不会重算。
5. 要重派就明确再调一次派发动作：设计重新 `slice-start`，审查调 `review-render`（`reviewing` 里未收件的轮次会沿用原段、原轮次和原材料，只换新的派发编号和任务书）。每重派一次都占原派发预算，旧编号立刻作废。设置改过之后也一样，重新派发一次即可，插件不会拿旧参数追着新设置跑。
6. 审查重派把预算用完时，Slice 停在预算停下，并标明这一轮**没有收到结果**；用户同意加次数后用 `resolve`，状态回到 `reviewing`，原来的问题、计数和审查记录都不动，接着调 `review-render`。

内置路径不变：没开外部 CLI 的角色照旧用任务书加 `send_message`；Tasker 的实现、修复和下一段始终在内置子智能体里跑。新片正式修复派新的 Fixer，`check` 失败续当前 Fixer，同段的 Reviewer 可续聊；旧片修复和审查发现的问题仍发给同一个 Tasker。

## 9. 换会话怎么接上

1. 新会话加载 Skill 后先调 `status`：看契约版本、每个 Slice 的状态、预算用量、下一步建议、快照库大小，以及「在途派发」那一行——上一个会话派出去还没交回的子智能体、已经派出多久、有没有超时都写在里面，没有在途就写「没有」。
2. 上一个会话如果在一个 Slice 中途结束，`status` 只说明剩下的步骤，不重建任务板；上一个会话的子智能体不能续用，执行 Lead 按原生团队任务板与当前现场重新核对后派发，不盲目重派——新子智能体读任务书、交付文件和审查结果就能接上。
3. 推荐每个 Slice 一个新会话；同一个会话里做两个 Slice 不禁止，但上下文会更长。

- **执行 Lead 换会话**：换会话、关掉聊天窗口不等于 `close`。新会话先 `status` 只读查看；上一个会话的执行 Lead 如果已不是当前根直属可续聊成员，原绑定失效，要按 6.7「续聊中断与重新授权」先核实停写与用户改动，必要时 `revoke` 旧绑定后用同一 `sliceId` 重新 `start-confirmation` 重授；不要为了「接上」去调 `close`、重新 `decide` 或另建第二根。

## 10. 轻量通道（单次小改动不进流水线）

只有用户明确说要这样改（例如"这一下不用开模块"）时才走这条通道；Lead 自己觉得"这改动很小"不算数。

- **没有模块记录**：不 `init`，没有 `module.json`、没有大纲、没有基线快照、没有 `module.md`，也不在任务板上建任务链。
- **这些动作都用不了**：`check`、`review-render`、`review-ingest`、`revert`、`report`、`accept`、`submitted` 都以模块和 Slice 为前提；要让它们做的事，只有回到模块流程才有。
- **不计入模块统计**：这段改动不出现在任何模块的 Slice 列表、预算计数、快照库和阶段报告里，`status` 也看不到它。
- **交付要求不降**：改动照样留在用户的工作区、由用户自己提交；Lead 仍要如实报告验证情况，没跑编译或测试就写"未验证"，并说清改了哪些文件、怎么验的。小改动也交给子智能体做，不借这条通道绕开"Lead 不直接改代码"。
- **该回流水线的信号**：改动不止一处、要改接口或行为、要看证据或要审查、用户改口要留记录——就停下，按 `init` 建模块重新走。
