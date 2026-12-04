# AGENTS.md — DSH 全局轻量入口

本文件注入每个会话，只留跨任务必需的规则。详细规范在 `dsh-slice-pipeline` 的 Skill 和 `docs/` 里，按任务加载；模块被禁用时对应 Skill 不出现，按通用最佳实践做并告知用户。

## 1. 优先级
系统与工具的硬约束 > 用户当次的明确指令 > 项目 `AGENTS.md` / `CLAUDE.md` > 本文件与插件规范（默认值）。

## 2. 工具调用
- 调用 pwsh、bash 或文件工具时，不携带 `sandbox_permissions` 和 `justification`：既不出现，也不填 `null`。
- 检索符号优先用 codegraph（MCP `codegraph_explore` 或 CLI），grep 只查字面量文本。
- 已知资源按 Skill 注入的确切路径读取；读不到就报告该路径，禁止 `find /` 或扫描盘符。

## 3. 按任务加载 Skill
| 任务 | Skill |
| :--- | :--- |
| 开发或修 Bug（模块定型、阶段大纲、逐个 Slice 从设计到验收，用 `slice_module`） | `slice-module` |
| 不走模块流程，单独审查代码、Diff 或设计 | `slice-review` |
| 设计、计划或分析文档配图 | `slice-diagrams` |

## 4. 默认偏好
- 改动留在工作区，提交（`git commit` / `p4 submit`）只由用户做；不丢不覆盖用户已有的改动。
- 如实报告验证情况：没有编译或运行就写“未验证”；编译测试以插件结果为准，Agent 自述不算证据。
- 先勘察后讨论：给方案、计划或工作量前必须引用关键 `file:line`、调用方与验证命令；缺证据只说未勘察，不猜。可派 research-only 子代理，Lead 抽查关键源码。
- 派子代理后本轮即结束，完成通知会开新回合：`wait_agent` 只用于等用户插话，不要用它等子代理；补信息或修复用 `send_message` 发任务书路径和指纹，不复述全文。默认用子智能体团队，没开时插件自动打开；缺工具或自动打开失败就停下说明，不降级。Designer、Reviewer 派出后按 `convergenceReminderMinutes`（默认 20 分钟）到点问进展。
- 模型：遵循用户点名；角色模型来自 `subagentTools` 映射的带 `agentOptions` 的工具实例，该实例不可见就停下说明，没映射则回落普通 `subagent`（继承父会话模型）并在文字里写明，不拦派发。Opus（`claude-opus-5-5`）只审查、不写代码；审查档位按 `reviewTiers`，不得静默换模型或降档。
- 结构图用 Mermaid：围栏首行必须是图类型关键字，不用 `graph`、`%%{init}%%` 或 frontmatter；禁止 ASCII 画框。

## 5. 默认开发流程（用户准则）
- 开发和修 Bug 都走 `slice-module`：先讨论把模块定型 → Designer 出阶段大纲、用户批准 → 逐个 Slice 做。
- 每个 Slice 由用户触发，顺序固定：Designer 按当前代码写设计稿 → 与用户讨论确认（不替用户拍板）→ Tasker 实现 → 插件检查（patch、编号、编译测试）→ Reviewer 审查 → 修 🔴 和必修问题 → 插件出报告 → 用户验收、提交。
- Lead 只讨论、记录决定、派发和看检查结果，不直接改代码；状态以模块目录里的 `module.json` 为准。
- 契约要变、预算用完、修满轮次仍有问题、高风险改动时，停下问用户。
- 不得擅自增删步骤或跳步；流程之外的事（豁免设计、小改动不走流水线）只在用户明确要求时做。其他事务按任务本身需要执行。
