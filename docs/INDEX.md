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
| `docs/module/lead-guide.md` | 模块流程里的 Lead | 三处状态、模块级和每个 Slice 的流程、设计豁免、什么时候停下问用户、审查和预算、编号规则、设置项、换会话怎么接上、轻量通道 |
| `docs/module/actions.md` | 模块流程里的 Lead | `slice_module` 每个动作的调用时机、必填参数、返回什么、下一步 |
| `docs/module/designer-guide.md` | Designer | 先读代码再下结论、阶段大纲怎么写、垂直切片和宽改、设计稿八个小节和 `design.json` 格式 |
| `docs/review/review-standard.md` | 单独审查时的 Reviewer | 什么时候用、codegraph 检索约定（第 2 节）、分级和必须修、每条问题怎么写、先读侧重文件 |
| `docs/coding/standard.md` | 模块流程的 Lead、Tasker、Designer、Reviewer | `slice-module` 模块给写代码那一侧的判据：三层口径、设计原则 A–F 六组、架构简洁六条、性能四条、代码放置与 include 顺序、diff 段序与三条自证、交付三项要求、自检清单；Tasker 照着写、Reviewer 照着判架构 / 性能 / 交付纪律、Designer 照着写接口边界与性能影响 |
| `docs/patch-delivery/standard.md` | 实现和修复的 Tasker | 代码放置与 include 顺序（用户硬要求，违反算必须修） |
| `docs/diagrams/standard.md` | 写文档配图的人 | Mermaid 用法和结构校验，禁止 ASCII 画框 |
| `docs/shared/plain-language.md` | 所有写给人看的文本的人 | 读者假设、术语和措辞、审查意见的三段写法、禁用词表 |
| `docs/shared/agent-dispatch.md` | 模块流程里的 Lead | `subagent` / `send_message` / `list_agents` / `wait_agent` 的真实语义、派发协议、交接字段和回执契约、名字和生命周期 |
| `docs/shared/external-claude-cli-troubleshooting.md` | 用外部 Claude Code 通道的人 | 本机 CLI 的认证、模型和 thinking 环境问题，以及回退方式 |
| `docs/global-agents-entry.md` | 用户和维护者 | 用来替换 `~/.dsh/AGENTS.md` 的全局轻量入口模板，不由 Skill 正文加载 |

## 约定

- 每个 Skill 正文末尾都有注入块，列明当前配置摘要和它要读的文档绝对路径；按注入的路径读取。
- 文档里的动作名、字段名一律写成行内代码；给人看的文字按 `docs/shared/plain-language.md` 写。
- 配图用 Mermaid，围栏首行必须是图类型关键字（规则见 `docs/diagrams/standard.md`）。
- 外部 Agent 工具 `external_agent_run` 和设置页里的外部 Agent 一组仍在：Designer 和 Reviewer 可以各自选 Claude Code 或 AntiGravity，`slice-start` / `review-render` 会直接给出这次派发要原样转交的参数，结果由 `design-ingest` / `review-ingest` 收件。没开的角色仍走内置子智能体，Tasker、修复和下一段始终走 DSH。
