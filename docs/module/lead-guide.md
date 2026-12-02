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

- 派发类动作返回任务书路径、指纹和一条三行的派发消息，可能还有拼好的派发参数提示。把派发消息原样交给 `subagent`，派完结束这一轮，不要用 `wait_agent` 等子智能体。
- 修复轮用 `send_message` 发给同一个 Tasker，不要重新派一个同名的。
- Designer、Reviewer 派出后，按 `convergenceReminderMinutes`（默认 20 分钟，0 关闭）到点用 `send_message` 问一句进展。
- 子智能体自己写设计稿、代码、报告和审查结果；Lead 不代写，也不直接改代码。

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
9. 缺工具、模型路由不可用、团队模式自动打开失败。
10. 改了设计范围外的文件、又不是 Tasker 申请过的：可能是用户自己在改，问一下。
11. Tasker 反驳审查问题、审查者两轮都不接受：由用户裁决。

## 6. 审查、修复和预算

- **🔴**：照此合入会出错的具体问题，必须写清触发路径（什么输入或操作、走到哪段代码、出什么错）。写不出触发路径的，插件改记为疑问，只写进报告，不触发修复。
- **必须修**：不论审查者标的是几级，下面三类都单列，和 🔴 一样触发修复轮：① 用户的硬要求（代码放置和 include 顺序、patch 文件段顺序）；② 过度修复（为一个边界情况加通用机制、配置项、不可达的防御，或顺手重构问题之外的代码）；③ 编号泄漏（代码、注释、测试名、日志里出现 Slice 编号或决定编号）。
- **🟡 和 🟢**：已经因为 🔴 或必须修开了修复轮时，这一轮的 🟡 一起修；其余只写进报告，由用户决定要不要进待办。
- **修复轮上限**：默认每个 Slice 最多 2 轮修复、最多派发 10 次，都在设置里改。修满 2 轮后还有 🔴 或必须修的问题就停下。
- **审查档位**：按 Slice 的侧重选 high / standard / light；每档用哪个模型和推理档位在设置里配，空着就跟随 reviewer 角色。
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
| `roles.<角色>` | `deepseek-official/deepseek-flash` | designer / task / reviewer 各自的模型路由 |
| `reasoningEfforts.<角色>` | 空 | 各角色派发时的推理档位，空 = 模型默认 |
| `reviewTiers.<档位>.route` | 空 | 该审查档位用的模型；空 = 跟随 reviewer 角色 |
| `reviewTiers.<档位>.effort` | high `max`、standard 空、light `medium` | 该档位的推理档位；空 = 跟随 reviewer 角色 |
| `aiOutRoot` | `~/Documents/AIOut/modules` | 模块根目录；`~/` 表示用户主目录 |
| `focusDir` | 空 | 用户自己的侧重文件目录，放在这里和模块目录 `focus/` 下的同名文件优先 |
| `focusRules` | 7 条 | 按路径选侧重的规则，写法是 `glob => 侧重名`，第一条命中的生效 |
| `budget.fixRounds` | 2 | 每个 Slice 最多修几轮 |
| `budget.dispatches` | 10 | 每个 Slice 最多派发几次 |
| `snapshotWarnMB` | 500 | 快照库超过多少 MB 时 `status` 提醒；0 = 不提醒 |
| `p4CodeExtensions` | `.cs`、`.shader` 等 | P4 下允许 check out 的代码文件扩展名 |
| `plainWords` | 20 个词 | 报告和设计稿的用语检查词表 |
| `convergenceReminderMinutes` | 20 | 派出 Designer / Reviewer 后多少分钟没交回就提醒 Lead 问一句；0 关闭 |
| `reviewStandard` | `docs/review/review-standard.md` | 单独审查时给审查者的指南路径 |
| `modules.<模块>.enabled` | true | 是否加载对应 Skill |
| `externalAgents.*` | 关闭 | 本机 Claude Code 外部通道；这一版模块流程不走外部通道 |

## 9. 换会话怎么接上

1. 新会话加载 Skill 后先调 `status`：看契约版本、每个 Slice 的状态、预算用量、下一步建议、快照库大小。
2. 上一个会话如果在一个 Slice 中途结束，`status` 会说明剩下的步骤，并把没做完的任务重建到新会话的任务板上；上一个会话的子智能体不能续用，重新派即可——新子智能体读任务书、交付文件和审查结果就能接上。
3. 推荐每个 Slice 一个新会话；同一个会话里做两个 Slice 不禁止，但上下文会更长。
