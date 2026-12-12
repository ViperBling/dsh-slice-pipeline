# 单独审查指南

> 读者：被派去单独审代码、Diff 或设计的人（不走模块流程时）；也由 `slice-review` Skill 注入给 Lead。
> 这份文件管判据和检索约定。模块流程里的审查由 `slice_module` 生成任务书，材料包和输出格式以任务书为准。

## 1. 什么时候用

- 用户要单独审一段代码、一个 Diff 或一份设计，没有走模块流程时。
- 审之前先把范围写清楚：审哪几个文件 / 哪份设计、按什么侧重（引擎运行时、编辑器工具、验证和调试工具、Shader、插件开发）。
- 审查对当前代码副本是只读的：不改工作区、不改提交、不派子智能体；要别的副本时用一次性临时目录。

## 2. codegraph 代码检索约定（唯一权威）

代码检索默认使用 codegraph，两个入口按用途分工：要「一次拿到相关符号源码 + 调用链 + 影响面」用 MCP 工具 `codegraph_explore`（须显式传 `projectPath`）；`query`/`node`/`callers`/`callees`/`impact`/`affected` 等细分查询和索引维护用 CLI（codegraph 已通过 npm 全局安装，bash 里可直接调用 `codegraph` 命令）。工具表里没有 MCP 工具时一律用 CLI。本节约定跨项目、跨会话生效。

### 2.1 检索优先级

- 结构化查询——符号定位、定义查找、调用/被调关系、影响面分析、代码上下文、文件清单等——一律先用 codegraph，不要先用 grep/read。
- 仅字面量文本搜索（字符串内容、注释、日志消息），或已打开具体文件后需要就近查看时，才使用 grep/ripgrep/read。
- 审查与设计核验必须对照实际源代码逐符号核验：先 `codegraph query "<名称>" -p <项目路径> -j` 定位准确 `file:line`（JSON 的 `startLine`/`endLine`），再 `read` 就近核对；禁止跳过索引直接 grep 应付核验。
- 子代理同样适用：派发审查/子任务时，在任务描述里带一句「代码检索必须使用 codegraph（MCP `codegraph_explore` 或 CLI 的 query/explore/node/callers/callees/impact；工具表里没有 MCP 时用 CLI），grep 仅用于字面量文本」，防止子代理回退到 grep。

### 2.2 常用命令（先 cd 到项目根，再执行）

```bash
cd <项目根>
codegraph query "<符号/文件>" [-l N] [-k <kind>] [-j]   # 符号搜索；-j 输出 JSON（startLine/endLine）
codegraph explore "<query...>" [--max-files N]        # 与 MCP codegraph_explore 相同的源码+调用路径
codegraph node "<符号或文件>"                          # 单符号源码 + caller/callee；或带行号读文件
codegraph callers <symbol>                             # 谁调用了该符号
codegraph callees <symbol>                             # 该符号调用了谁
codegraph impact <symbol>                              # 改动该符号影响面
codegraph affected [files...]                          # 受改动源文件影响的测试文件
codegraph files                                        # 项目文件清单
codegraph init <path>                                  # 初始化并直接构建索引
codegraph sync <path>                                  # 代码更新后增量同步索引
codegraph index <path>                                 # 全量重建索引
```

最常用四条：`query`（定位 file:line）、`node`（源码+调用关系）、`callers`/`callees`、`impact`（影响面）。

**路径参数口径（实测 1.6.0）**：`-p/--path` 在 `query`/`node`/`explore`/`callers`/`impact`/`files` 上都可用，跨项目或不在项目目录里时首选它。`-j/--json` 在 `query`/`callers`/`impact`/`affected`/`files` 上可用，但 `node` 和 `explore` 传 `-j` 会报 `unknown option '-j'`——这两个不要加 `-j`。老版本若报 `unknown option '-p'`，退回 `cd <项目根>` 的写法。

**不要跑 `codegraph status`**：大仓（索引 2 GB 级）实测超过 120 s 超时，而 `query` 单次数秒。需要确认索引可用，直接跑一条 `query` 试。

### 2.3 索引维护与角色分工

- 每个项目各自维护自己的索引（`.codegraph/`）；跨项目切换时用 `-p <项目路径>` 指向对应项目即可，无需在项目目录下执行。
- **审查是只读的，Reviewer 不得运行 `codegraph init`、`codegraph sync`、`codegraph index`**：这三个命令都会往被审的工作区里写 `.codegraph/`，相当于改了别人的工作区。
- 项目未建索引、或索引明显过期时，Reviewer 改用 `grep` 和读文件查；并在结论里写明「项目未建索引」，以及查了哪些文件、查了什么。
- 建索引和重建索引属于 Lead 或写代码的角色：他们可以运行 `codegraph init` / `codegraph sync` / `codegraph index`，Reviewer 只做查询，两者不混用。
- 不要用 `codegraph status` 判断索引状态（大仓会超时）；直接跑一条 `codegraph query` 即可。
- 代码更新后 / `git pull` / 大量改码后，由 Lead 或写代码的角色先 `codegraph sync <项目路径>` 增量同步再查询；全量重建用 `codegraph index <项目路径>`。

## 3. 分级和必须修

- **🔴 严重**：照此合入会编译失败、语义错误、生命周期漏洞、内存泄漏、数据竞争或接口签名不匹配。必须改。
- **🟡 中等**：冷路径性能问题，或有量化证据但影响有限；可读性差但逻辑正确、缺少错误处理、边界条件未覆盖。建议改，或者明确写出接受理由。
- **🟢 轻微**：命名建议、注释过时、未使用的变量、纯微优化，可改可不改。
- **必须修**：不论标成几级，下面三类都单列，和 🔴 一样必须改：① 用户的硬要求（代码放置和 include 顺序，见 `docs/coding/cpp.md` 第 2 节；`.cs` 看 `docs/coding/csharp.md`、shader 看 `docs/coding/shader.md`；patch 文件段顺序）；② **过度修复**——为一个边界情况加通用机制、配置项、不可达的防御，或顺手重构问题之外的代码；③ 编号泄漏（代码、注释、测试名、日志里出现 Slice 编号或决定编号）。
- **疑问（本文件只在这里定义一次，后文提到都按这条口径）**：一条 🔴 或必须修项必须自带 `triggerPath`、`failureCondition` 三要素、显式给出的 `continues`；写不出触发路径、三要素不齐、或没显式给出 `continues`，就不按 🔴 或必须修处理，只当疑问写进结果，不触发修复。`entry` 和 `reachability` 不参与这条口径，缺了只按线索处理（取值见第 4 节）。
- **不算红的两种写法**：只靠调用方先违反已写明的前提才成立（把参数传成文档里明令禁止的取值、把配置改成不合法的组合、手工改掉插件自己写出的文件），或只写「理论上可能出问题」「存在风险」「建议加防御」而给不出可判真假的失效条件——这两种都不算 🔴，也不触发修复。要报就写清什么输入、什么状态、什么操作顺序，实际出现什么可观察的坏结果，本来期望什么，并指名第 4 节的五个入口之一。
- **`whyNotClosed` 的必填条件**：`continues` 指名了编号时必填，写清上一轮那次修复为什么没堵住这个洞。
- **核实阶段总纲**：收下结果后 Slice 停在核实阶段，Lead 会对每条阻塞项实测：复现得了的照修、能复现但后果没那么重的降级、有反证证明不成立的才驳回；只是按入口复现不出来、或条件不足测不了的记为未核实并保留待办，不等于已证伪，也不进修复轮。
- **明确不追求的不报**：侧重文件里"明确不追求"那一栏写的东西，不报问题，也不建议顺手优化。

## 4. 每条问题怎么写

按「现象 → 影响 → 建议」写，并附证据；标成 🔴 或必须修的还要补齐 `triggerPath`、`entry`、`failureCondition`、`continues`、`whyNotClosed`、`reachability`：

- **现象**：什么输入、操作或条件下会发生什么，带代码位置（`file:line`）。
- **影响**：谁会受影响、后果是什么。分级已经表达严重程度，这里再写清具体后果。
- **建议**：改哪个文件或函数、怎么改。不确定就写"需要确认 X"，不要给模糊建议。
- **证据**：实际代码片段或命令输出。没有证据的判断不写进结论。
- **`triggerPath`**：什么输入或操作、走到哪段代码、出什么错。
- **`entry`**：从哪个真实入口进来，取值只有五个：`tool-action`（`slice_module` 的某个动作，还要在 `triggerPath` 里写明是哪个动作）、`teammate-receipt`（子智能体交回的回执或交付文件）、`external-result`（外部 CLI 的结果文件）、`user-input`（用户直接给的内容：对话原话、`decide` 的 `kind`、任务书原话等）、`existing-data`（工作区里已经存在的数据：旧 `module.json`、既有配置、既有文件内容）。只有这五个值，别的写法一律不认；这一栏不决定开不开修复轮，只是复现时的入口线索。
- **`failureCondition`**：三要素缺一不可——`when` 触发条件（什么输入、什么状态、什么操作顺序）、`actual` 实际表现（可观察的坏结果）、`expected` 期望表现（本来该是什么样）。标准是别人能照着复现或否证。
- **`continues`**：必须显式写出，不能省略。这条是前面某一轮同一个洞的延续，就填那一轮的问题编号（例如 `S03-R1-2`）；不是延续就写 `null`。材料包里另有一张「已经关掉的问题（历史）」表，列出这一段已经关掉的编号和当时的失效条件；那些编号不进上一轮那张表，但可以填进 `continues`。
- **`whyNotClosed`**：写清上一轮那次修复为什么没把这个洞堵上；`continues` 是 `null` 时留空字符串。填了的话核实清单会把它原样显示成「上次没堵住的原因」那一行，所以要写具体原因，不要只写「没修好」。
- **`reachability`**：取值只有四档：`certain` 按文档正常调用就会触发；`conditional` 特定合法的数据或状态组合下触发，要能指出是哪一组；`contrived` 要先违反已写明的前提、或极端组合才触发；`unreachable` 插件自己走不到这个分支。缺了或写错不拦它进核实清单（清单里显示「审查者没写可达性」）；`contrived` / `unreachable` 的重点验，按文档正常调用复现不了先记为未核实并保留待办，有反证才驳回。

## 5. 侧重文件与规则从哪来

- 每个侧重有两份说明：共用的规则在 `lib/slice-module/focus/common.md`，该侧重的检查项在 `lib/slice-module/focus/<侧重名>.md`（例如 `engine-runtime.md`、`plugin-dev.md`）；用户目录里的同名文件优先。
- 模块流程里不用自己找规则：`review-render` 生成的材料包已经把这一轮要用的共用审查规则、薄通用核心规则、改动文件真正命中的侧重要点和命中语言的核心规则原文内联好，除命中但插件无法内联的项目自定义语言标准外，材料包就是唯一必读；上面这两份文件只在材料包答不了某个具体问题时按需打开。
- 单独审查时先读这两份，再按里面的检查项逐条回答"安全 / 有问题 / 判断不了"。
- 模块流程里材料包会写明本轮生效档位和它的探索上限（调用方层数、定向检索次数）；超出上限或凭材料包证实不了某件事时，按材料包的合法交卷口径把「查了什么、还缺什么」写进 `unverifiable`，不要为了证明「安全」全库漫游。
- 模块流程里跳过的阶段和 `unknown` / `unverifiable` 会进报告：不是自动阻塞项，也不开修复轮，但不能当成通过。
- 判断不了的写进"判断不了"，不要猜，也不要为了凑数报问题；没有真问题就写"没问题"。
