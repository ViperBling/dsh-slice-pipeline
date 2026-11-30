# Slice Pipeline 规划与切片规范

> 适用范围：方案制定或代码设计、长线或多 Slice 规划、写 Slice brief；由 `slice-planning` Skill 加载。
> 规范内容直接在本文件中维护；本规范不替代 brainstorming，只负责衔接。
> 2026-11-03：`planReview` / `briefReview` 归档不启用；`design` 直接交用户确认，brief 由 designer 在 design 同轮产出（见本文「4. Slice brief」）。

## 1. 方案先行（brainstorming 优先）

**方案制定类任务**（技术选型、架构/API/数据库设计、给出实现方案/多种做法对比、重构方案等，即"需求已明确、但方案由 AI 决定"的场景）以及任何代码设计，**默认必须先调用 skill：`/brainstorming`**，通过苏格拉底式反问把目标、约束、成功标准、候选方案及其取舍理清，并让用户确认后再给出/实施方案。

**禁止跳过反问直接自行拍板方案或直接写代码**；brainstorming 完成后才进入评审、实现或 Diff 产出。设计评审标准仍按[审查运行时规范「十维审查清单」](../review/review-standard.md)与[审查派发规范「设计原则清单」](../review/review-dispatch.md)执行，代码交付流程仍按[补丁交付规范「3. 交付流程」](../patch-delivery/standard.md)执行。

## 1.1 Lead 方案前的代码勘察门禁

**先勘察后讨论**：Lead 给出架构、实现路径、工作量估计、多方案对比或切片计划前，必须先完成与决策相关的最小代码勘察。没有勘察结论时，只能继续查证或询问未知事实，不得凭经验编造现状并给出确定方案。

方案讨论前先写一张证据卡，缺任何一项都要标明「未核实」而不是补一句猜测：

1. **代码事实**：相关 `file:line` 及该处实际行为；
2. **现有接口**：真实签名、数据流、状态归属或配置来源；
3. **调用方与影响面**：`codegraph callers` / `impact` 的实际结果；
4. **已有能力与约束**：可复用实现、禁改区、现有测试及验证命令；
5. **未证实假设**：还要查代码或请用户拍板的事项。

勘察可由 Lead 用 `codegraph query/explore/node/callers/impact` + `read` 完成，也可派 **research-only** 子代理完成；子代理必须交回上述 `file:line` 证据，Lead 至少抽查一处关键结论的源码，不得把无证据摘要当事实。**不重复全面调研不等于不核验关键事实**：Designer 仍负责完整 research，Lead 只查方案决策必需的最小集合，不全库扫描。

方案正文分三层写：**事实**（有 `file:line` 或命令输出）、**推断**（写明从事实到结论的推理）、**待决策**（需要用户选择或继续查证的未知项）。禁止把「可能是 / 应该是 / 一般来说」写成既定事实。全新项目或检索不到实现时，写明检索范围与「未发现既有实现」，再按新设计讨论，不得虚构代码。

## 2. 长线开发的分段策略

适用场景：一条主线、多个模块步骤、每个模块可能占满 DSH 上下文的长线开发任务。

**核心规则：跨模块边界 → 换新 Session；模块内部 → compact。记忆靠文档与 git，不靠模型上下文。**

1. **主线文档**：任务开始时先由主会话或项目明确指定主线计划路径（沿用项目已有路径；新任务默认 `<outDir>/plan.md`，结构化计划另存 `<outDir>/plan.json`），不按文件名搜索主计划，记录模块清单、依赖顺序、接口契约、状态、关键决策；同时维护一张 Slice 状态表（文档名 → 状态 → 基线 commit → 验证结果）。**计划定稿后进入实现**；接口契约与切片边界冻结，片内实现细节调整不重新评审。
2. **每模块一个新 Session**：开局只读四样——全局轻量入口、项目 `CLAUDE.md`/`AGENTS.md`、**主线计划中本模块对应小节（不是整份计划）**、本模块 `brief.md`/spec，然后开始实施。
3. **模块交接**：模块结束时按[补丁交付规范「3. 交付流程」](../patch-delivery/standard.md)与[薄文档模板](../patch-delivery/thin-document-template.md)产出三件套并**闭环立即同步主线计划状态表与决策日志**（不要留到人工落盘时），记录做了什么、改了哪些接口、验证命令与结果、遗留问题；这是跨模块记忆的唯一载体。
4. **模块内 compact 时机**：上下文将满或明显变慢时，先把工作状态落到文件（代码提交 / 写入），再执行 `/compact`；压缩后让模型重读本模块 spec 再继续。禁止在状态只存在于对话中时直接 compact。
5. **例外**：探索性 / 头脑风暴类、状态尚未落盘的工作，优先 compact 而不是换新 Session，避免丢失未落盘的思考链路。
6. **判据**：换新 Session 单轮 token 成本低、注意力集中；长 Session 输入成本近似 O(n²) 增长，上下文缓存省不到增长中的历史；compact 是有损压缩，不能作为跨模块记忆。

## 3. 计划与切片边界评审（已归档，不启用）

> 2026-11-03 起 `planReview` 与 `briefReview` 归档：`design` 输出直接交用户确认，不再强制计划评审；brief 由 designer 在 design 同轮产出，不送审。代码与 prompt 保留在 workflow 脚本里（`ARCHIVED_STAGES`），配置或 `stages` 覆盖里出现会被剔除并告警。**重新启用**：从 `ARCHIVED_STAGES` 移除、恢复默认阶段表与本文原评审流程。

用户主动要求时仍可人工派发一次计划评审（报告落盘 `<项目根目录>/AIOut/<任务名>/reviews/plan-review-<YYYYMMDD>.md`），但它是可选项，不再是进入实现的必要条件。

## 4. Slice brief

**brief 由 designer 在 design 同一轮产出（主会话不代写）**：设计者在调研同一轮已经拿到 `research`（受影响符号 `file:line`、涉及文件、禁改区、验证命令），因此直接把每片 brief 一起输出，写进 `slices[i].brief`，字段 `{sliceId, architecture, details, outOfScope, openQuestions?}`。宿主在 design 回收时落盘 `plan.json`，主会话只核对 `designRef` 与 `warnings`，不读写 brief 正文：

- `architecture`（≤1 页）：本片改动落在哪些模块、依赖方向、接口/契约增量、被拒绝的替代方案；
- `details`：受影响符号的 `file:line`、禁改区、验证命令、验收标准——**必须含至少一个 `file:line` 与一条验证命令**，`render-implement` 会硬校验；行号只是入口提示，任务书会注明「以实际代码为准」，所以 `architecture` 必须写成能长期有效的契约与行为描述；
- `outOfScope`：本片**明确不该动**的东西（相邻功能、顺手重构、相邻接口），数组可为空但必须显式声明——缺这个字段 `render-implement` 直接拒绝，避免实现者自己扩大范围；
- brief 不单独起全面调研、也不改由主会话代写：设计阶段的 `research` 是完整代码调研来源，designer 输出里缺 brief 或叙述与 research 对不上，视为设计未完成，重派 designer 补齐；Lead 仍按「1.1 Lead 方案前的代码勘察门禁」抽查关键事实，不重复全面调研。

brief 是后续生成与审查模型的上下文入口；`briefReview` 已归档，brief 写完直接进实现。brief 文字按[产出文档语言规范](../shared/plain-language.md)写：先结论后依据、术语首次出现解释、不写流程黑话。

### 4.1 每片开头的讨论（不可跳过）

**每个 Slice 开工前，主会话必须先与用户把**本片**方案讨论透**——不是复用任务级那份 `discussionDigest`，而是针对本片的目标理解、边界、取舍、验收口径单独过一遍。讨论结论写进主计划文件的 `slices[i].discussion`：

```json
{
  "sliceId": "S2",
  "understanding": "本片解决什么、不解决什么",
  "decisions": [{ "topic": "写入范围", "decision": "只改 lib/x.js", "reason": "S2 边界内" }],
  "rejected": [{ "option": "顺手重构上游", "reason": "超出本片范围" }],
  "openQuestions": [],
  "userConfirmed": true
}
```

- **机械校验**：`render-implement` / `render-fix`（round=1）与批处理 `slice` 都会校验该字段——缺记录、`sliceId` 与本片不符、`userConfirmed != true`、无决策又无豁免 → 直接报错且不渲染任务书；`openQuestions` 非空 → 返回 `nextAction=ask-user`。
- **豁免**：用户明说本片不用讨论时写 `waiver: { "byUser": true, "quote": "用户原话" }`，原话照抄；豁免不等于可以自行拍板，仍受主计划接口契约与切片边界约束。
- **冲突回流**：designer 在产出 brief 时发现讨论结论与设计/代码现实冲突，必须在 `openQuestions` 里提出并交回用户；主会话不代改方向，也不静默按旧结论实现。
- `discussion` 是门禁输入，不进各阶段 prompt 的「本片定义」JSON；本片决策由 brief 的 `architecture` 层体现。

**讨论怎么问（轮次法）**：把讨论当成一棵设计树，按轮次推进，别一次性甩一长串问题。

- **一轮只问 frontier**：把「前置已经定下来」的问题挑出来，这一轮能问的一次问完；每题编号并**附推荐答案**，措辞让用户一句「就按你说的」就能过。
- **事实先勘察，决策归用户**：Lead 先按「1.1 Lead 方案前的代码勘察门禁」完成最小核验；需要子代理时只派 research-only，要求它返回 `file:line`、调用方与验证命令，Lead 抽查关键源码。不得拿无证据前提反问用户或直接给方案；只有需要拍板的取舍才问用户，问完等回答。
- **答完再算下一轮**：已定的把下一层推开，未定的留到下一轮；frontier 空 = 讨论结束。
- `openQuestions` 就是还没答的 frontier：非空即未讨论完，不得进入实现。

### 4.2 brief 产出后的第一道检查

`render-implement` 渲染任务书时会校验 `slices[i].brief`：缺字段、`sliceId` 不一致、`details` 缺 `file:line` 或验证命令、引用不足 2 个 research 符号都会在这里报错——把错误原文交回原 designer 补齐即可（`mode='brief'` 已从工具入口移除，脚本层仅保留手工内联兜底）。

### 4.3 切片粒度与宽改（expand–contract）

- **垂直切片**：每片贯穿「改动 → 可验证结果」的完整路径，单独可编译、可验证、可回滚；片间依赖单向无环。避免只改一层的横切片——改完不能独立验证的切片不算切片。
- **粒度**：以「一个新鲜上下文的子代理能独立做完」为准；超出就先拆，不要把多个目标塞进同一份任务书。
- **宽改例外**：机械性改动（重命名符号、换类型、移文件、批量改签名）爆炸半径横跨全库，任何单片都无法保持绿色。按三段序列切，每段保持编译通过：
  1. **expand**：新形态与旧形态并存，旧调用点一律不动；
  2. **migrate**：按包 / 目录 / 模块分批迁移调用点，每批一片，依赖 expand；
  3. **contract**：旧形态已无调用方后删除，依赖全部 migrate 片。

  报切片时把这三段写进各片 `scope`，不要把一个宽改伪装成单片，也不要因为"看起来是一个改动"就跳过 expand。

### 4.4 迷雾与出界（design 的两个必填产物）

`design` 除了 `slices` 还要交两张清单，它们决定"这次不做什么"和"还没想清什么"：

- **迷雾 `notYetSpecified`**：范围内、但还说不清到能切片的疑点。写成一句话的疑点，不要预先切成片；后续解决一个就毕业成一个切片或并进某片。
- **出界 `outOfScope`**：明确不做的事 + 理由（`{topic, reason}`）。由宿主按任务分段写进 `outDir` 上一级的 `out-of-scope.md`（默认 `<项目>/AIOut/out-of-scope.md`），新任务的 design 会拿到这个路径并要求先读、不得重复讨论已被拒绝的方案。

判据：能说清的问题写成切片或迷雾；说不清能不能要的，才进出界。

## 5. 与 slice-pipeline 的衔接

**执行方式（一次一片，用户触发）**：按 `slice-pipeline` skill 执行。skill 随 `dsh-slice-pipeline` 插件分发；主会话加载 skill 后，调用 `slice_pipeline_run` 工具（只传运行参数：mode、requirement 或 sliceId/plan 等），配置由宿主注入；仅当该工具不可用、或用户明确要求手工内联时，才读取注入的 args JSON 并调用 `workflow` 工具。默认 `agentDispatchMode='subagent'`：Lead 按逐阶段协议派发，禁止用批处理或未渲染 direct design/review 代替 Subagent；仅显式 `agentDispatchMode='workflow'` 时才允许 `mode='plan-only'` / `mode='slice'` 的旧批处理路径。**是否开启下一个 Slice 严格由用户触发**——一次运行只处理一片。交互式方案讨论仍在主会话完成、不进 workflow；**每个 Slice 开工前先在主会话完成本片讨论（见「4.1 每片开头的讨论」）**；文档/主计划同步在主会话闭环时完成。写入与交付约束按[补丁交付规范「3. 交付流程」](../patch-delivery/standard.md)；单 Slice 内部严格串行。

加载规范不等于启动完整 workflow；单次小改动、独立审查不强制运行多 Slice 流水线。
