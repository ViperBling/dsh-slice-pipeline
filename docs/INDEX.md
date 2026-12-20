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
| `docs/module/lead-guide.md` | 模块流程里的 Lead | 三处状态、流程模式（A1 / A2 / B / C / auto）、模块级和每个 Slice 的流程、跳过阶段与换模式、设计豁免、什么时候停下问用户、用户说停 / 要重排 / 要结束时怎么落终态、审查和预算、新片的审查范围和按根因升级、机器验收、Designer 技术裁决、旧片兼容收尾、编号规则、设置项、换会话怎么接上、三代交付协议与试用授权边界、未验证据怎么读、轻量通道 |
| `docs/module/actions.md` | 模块流程里的 Lead | `slice_module` 每个动作的调用时机、必填参数、返回什么、下一步；新旧片的修复续派、机器验收和 Designer 技术裁决收件、`deliveryMode` 的启停与显式选择、分代和登记怎么读 |
| `docs/module/designer-guide.md` | Designer | 架构级最小勘察与勘察止损、阶段大纲怎么写、垂直切片和宽改、设计稿八个小节（第 4 项写架构边界与接口契约、第 7 项按三档判据定审查档位）和 `design.json` 格式、场景触发式的契约级编号要求怎么填、各流程模式下交什么（A2 精简 JSON、auto 决策 JSON）、技术裁决怎么判和怎么交，以及外部 CLI 通道同一套口径 |
| `docs/review/review-standard.md` | 单独审查时的 Reviewer | 什么时候用、codegraph 检索约定（第 2 节）、分级和必须修、每条问题怎么写、侧重文件与规则从哪来；模块流程里新片由 Reviewer 做技术核实，旧片仍由 Lead 实测 |
| `docs/coding/standard.md` | 模块流程的 Lead、Tasker、Designer、Reviewer | 跨领域共享的薄通用软件架构与交付底座：三层口径、架构与边界、通用工程纪律、架构简洁六条、复杂度与资源底线、按代码类型分流的语言标准入口、diff 段序与三条自证、交付三项要求、自检清单；运行时与编辑器的领域条款按侧重文件隔离、互不混读。Tasker 照着写、Reviewer 照着判架构 / 性能 / 交付纪律、Designer 照着写接口边界与性能影响 |
| `docs/coding/cpp.md` | 改、审、设计 C 族文件的人 | C 族文件（`.h` / `.hpp` / `.hxx` / `.hh` / `.inl` / `.c` / `.cc` / `.cpp` / `.cxx` / `.mm`）的代码放置与 include 顺序：内嵌类型先声明且新增项字典序、新增函数与变量按原有分块放、实现顺序 = 声明顺序、include 本类头文件在最上 + 三块分组 + 块内字典序；违反任一条 = 必须修，机械检查只覆盖其中三条 |
| `docs/coding/csharp.md` | 改、审、设计 `.cs` 文件的人 | C# 的职责拆分与文件组织：一文件一职责、大文件用 `partial` 按职责拆、命名空间与目录结构一致、`MonoBehaviour` 生命周期连续且顺序固定；明确不套用 C++ 的 include 顺序与声明字典序要求 |
| `docs/coding/shader.md` | 改、审、设计 `.shader` / `.hlsl` / `.cginc` / `.compute` 的人 | Shader 怎么写、怎么设计：GPU 开销与变体数量、移动端精度、改前改后证据、循环与分支要理由或改无分支写法、新 pass 与新关键字抽公共函数；审什么与分级看 `lib/slice-module/focus/shader.md` |
| `docs/patch-delivery/standard.md` | 实现和修复的 Tasker | 语言无关的补丁交付总则：改动只含源码变更、文件段顺序由插件排、交付 JSON 填报口径（含逐条举证的要求证据和附带的冲突记录），以及按语言分流的入口（C 族、C#、Shader 指向 `docs/coding/` 下的对应文档） |
| `docs/diagrams/standard.md` | 写文档配图的人 | Mermaid 用法和结构校验，禁止 ASCII 画框 |
| `docs/shared/plain-language.md` | 所有写给人看的文本的人 | 读者假设、术语和措辞、审查意见的三段写法、禁用词表 |
| `docs/shared/agent-dispatch.md` | 模块流程里的 Lead | `subagent` / `send_message` / `list_agents` / `wait_agent` 的真实语义、派发协议、交接字段和回执契约、名字和生命周期 |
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
- 新片和旧片：新片是这次升级后首次开工的 Slice，按新流程固定协议；旧片是升级前已经开工、没有新流程记录的存量片，任务书、收件、核实和预算仍按原约定收尾，不迁移、不回填。重派、恢复、跨段和已开工后退回排期不换方式；旧模块里从未开工的排期用新流程。Designer 技术裁决只在新片使用，结果同样由 `review-verify` 收件。
- 三代交付协议与项目试用：更早的存量旧片、在途的旧审查协议片（只有 `reviewFlow: 2`、没有交付记录）和真正有效的 V2 片（交付协议记录可读）分开列，旧的审查版号不是 V2 身份；交付标记读不出来的标待核实，先核对 `module.json`，不按旧流程继续，也不让旧版本插件打开它。签任务书不等于登记，登记也不等于真实启动（只对跑 V2 的片，旧两代照旧写看表、安排提醒和重派）。项目试用授权（`decide` 的 `deliveryMode`）和显式选择（`slice-start` 的 `deliveryMode: 'team-v2'`）只在装了受信审批能力的隔离安装里可用，模块目录得是某个已登记工作区里的项目内真实目录（git 或 P4），含 P4 工作区的项目要先过严格资格、缺能力就停；停用只阻止以后新开的片，在途的片和旧两代不迁移；它不是设置项、环境变量或模型参数，默认安装不提供。
