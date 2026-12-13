# AGENTS.md — dsh-slice-pipeline（项目级）

本文件只写本仓库特有的事实与约束；通用纪律见全局 `~/.dsh/AGENTS.md`，详细规范按任务从 `docs/INDEX.md` 定位。

## 1. 项目定位与流程适用范围

- 这是一个 **DSH 插件**，不是独立应用：host 侧注册 Skill provider、`slice_module` / `external_agent_run` 两个工具与设置页路由；browser 侧提供 Desktop / Web 设置页与 BetterSidebar `Claude` 进度 tab。
- **本仓库自身开发也走模块和 Slice 的流程**：先讨论定型、出阶段大纲，再一个 Slice 一个 Slice 地做；严格使用 DSH 子智能体团队，Lead 只讨论、记录决定、拆分派发和检查结果，不直接改代码，代码只由 Tasker 改。重构期间的总设计在 `AIOut/workflow-refactor/design.md`，已确认的决定记在同目录的 `discussion.md`。
- 交付物是插件包，只由 `package.json` 的 `files` 白名单决定；`test/`、`AIOut/`、`docs/superpowers/` 不进包。

## 2. 命令

| 用途 | 命令 |
| :--- | :--- |
| 全量测试 | `npm test`（= `node --test --test-concurrency=2 --test-timeout=120000 "test/**/*.test.js"`；全量跑完所有 `test/**/*.test.js`，同一时间最多跑 2 个测试文件，通过 / 失败 / 跳过以实跑结果为准，耗时随机器负载波动；单条用例超过 120 秒算失败） |
| 快测 | `npm run test:fast`（门禁加骨架里最快的那批构成的快速子集，用来小步自检；比全量快得多，耗时随机器负载波动） |
| 单文件测试 | `node --test test/config.test.js` |
| 开发机加载插件 | `dsh plugin --profile refactor add <本目录>`，之后完整重启 Desktop / dsh-tui |
| 确认组合层 | `dsh --profile refactor --dump-config` |

- **默认只跑骨架测试**（`npm run test:fast` 加单文件测试）。默认测试集是骨架：只守门禁和主链路，不覆盖每个功能的每条分支。
- **功能开发过程中可以写临时测试，但该功能交付前必须清理**：要么删除，要么降级成 1 条最小回归用例并并入骨架文件。临时测试命名用 `test/tmp-*.test.js`（已在 `.gitignore` 里忽略）。
- **如无必要不准跑全量测试，只跑自己模块特定的测试；全量 `npm test` 只在最后交付时跑一次。** 全量跑得慢，但仍是验收门禁，不能拿单文件结果代替。
  - 按影响面挑命令：改 `lib/slice-module/` → 先跑 `node --test test/slice-module-*.test.js`，再用 `npm run test:fast` 复核；改文档 → `node --test test/docs.test.js`；改 `lib/config.js` → `node --test test/config.test.js`；改 `skills/` → `node --test test/skills-files.test.js`；改 `package.json` → `node --test test/package.test.js`。
  - 只有出现「单文件测试通过但全量才复现」的交叉失败嫌疑，或用户明确要求时，才跑全量，并在验证结论里写明为什么非跑不可。
  - 交付前的那一次全量是门禁：必须真跑完并以它的结果为准，不能用单文件结果代替。
- **为一次性验证加的测试，验完就删，不许留在仓库里。** 针对性修复时为了证明「改对了」而临时加的用例（或临时脚本），跑通后连同临时文件一起删掉，工作区里只留生产代码改动；报告里单列「临时验证用例」说明加了什么、结论是什么、已删除。只有「现有测试完全覆盖不到、删掉后将来回归毫无信号」时才保留最多 1 条最小用例，并写明为什么非留不可。默认不保留。
- 没有 build、lint、typecheck 脚本；`engines.node >= 22.19.0`。
- 改 `lib/` 或 `cordis.patch.yml` 后必须完整重启 DSH；改插件设置不需要重启（下一次调用工具即生效）；改 `docs/` 或 `SKILL.md` 后由下一次 Skill 加载 / 会话重读生效，不保证当前会话热更新。

## 3. 代码地图

| 路径 | 职责 |
| :--- | :--- |
| `lib/index.js` | host 入口：注册 Skill provider、`slice_module` 与 `external_agent_run` 两个工具、三条 `claude-*` 路由（`claude-models`、`claude-events`、`claude-events-list`）、tui 设置 seam |
| `lib/config.js` | 唯一配置真源：`ROLE_KEYS`、3 个 `MODULE_DEFS`、schemastery `Config`、`readConfig`（live / plain 投影）、`parseFocusRule` / `resolveAiOutRoot` 等默认值和解析小工具 |
| `lib/skills.js` | 扫描 `skills/` 生成 provider（rank 550、source `custom`），把注入块追加到 `SKILL.md` 正文 |
| `lib/inject.js` | 渲染配置摘要和模块配置块（注入内容的形状由此决定） |
| `lib/paths.js` | 文档路径解析：插件根相对 / 绝对 / `~/` / 旧别名回退 |
| `lib/review-package.js` | patch 解析小工具（`stripCr`、`diffHeaderPath`、`parsePatchStats`） |
| `lib/external-agent.js` | `external_agent_run` 工具 + 进度事件 |
| `lib/claude-sdk.js` | Claude Agent SDK 惰性安装与只读 one-shot runner |
| `lib/tool-schema.js` | 面向作者的 schema 方言 → 宿主规范 JSON Schema；注册时按声明类型归一模型送来的参数（`coerceArguments`） |
| `lib/client.js` | 浏览器设置页与进度 tab（`MODULES`、角色键、旧别名在浏览器侧各有一份副本） |
| `lib/tui.js` | dsh-tui 设置分区 |
| `lib/slice-module/` | 模块工具本体：`tool.js`（动作表与参数）、`module-actions.js`（模块级动作）、`slice-actions.js`（Slice 流程动作）、`review-actions.js`（审查与续办）、`lifecycle-actions.js`（`abandon` / `replan`：用户说停、要重排时落终态）、`external-dispatch.js`（外部派发的目录、运行前核对与收件凭据）、`module-root.js`（`moduleDir` / `projectRoot` / `module` 的定位顺序，`aiOutRoot` 只当备用根）、`module-layout.js`（项目内模块目录的判定、产品排除名单、隔离复核）、`project-exclude.js`（幂等写仓库自己的 `.git/info/exclude`）、`store.js`（`module.json` 读写）、`module-doc.js`（`module.md`）、`ids.js`（模块名、Slice 与决定编号规则）、`leak.js`、`patch-order.js`、`include-order.js`、`snapshot-git.js`、`git.js`、`p4.js`、`p4-rules.js`、`run-command.js`、`report.js`、`review-pack.js`、`taskbook.js`、`board.js`、`dispatch-check.js`、`dispatch-reminder.js`（内置派发的一次性到点提醒、收件取消与失败回撤）、`budget.js`、`check-record.js`、`issues.js`、`conflicts.js`、`codegraph.js`、`evidence-actions.js`、`background.js`、`revert-actions.js`、`revert-git.js`、`focus.js`、`fs-utils.js`、`focus/`（侧重文件） |
| `test/helpers/git-env.js` | 测试用 git 环境助手：复用 `lib/slice-module/git.js` 的 `gitEnv()` 剥掉宿主导出的 `GIT_DIR` / `GIT_INDEX_FILE` / `GIT_WORK_TREE` 等重定向变量，另有 `withCleanGitEnv(fn)` 在跑继承 `process.env` 的编译测试命令时临时清掉它们 |
| `docs/` | 注入给 Skill 的规范；`docs/INDEX.md` 是索引，`docs/global-agents-entry.md` 是全局入口模板，`docs/module/` 是流程、动作和 Designer 指南 |
| `skills/` | 3 个 Skill：`slice-module`、`slice-review`、`slice-diagrams` |

## 4. 运行时不变量

- 状态只在模块目录的 `module.json`，经 `updateModule` 写入：带 `revision` 版本号，先写临时文件再改名；两个会话同时写时后写的报版本冲突。`module.md` 由 `module.json` 生成，不读回。
- 只有 Lead 调用 `slice_module`，子智能体不调用；每个动作返回 `{ ok, action, text, … }`，`text` 是给 Lead 看的中文摘要。
- **模块默认建在项目里**：模块目录默认是 `<项目仓库真实 git 顶层>/AIOut/<模块名>`，`aiOutRoot` 默认空，只在"模块不在任何仓库里"时当备用根目录用（统一叫「备用模块根目录」）。`slice_module` 的 `resolveModuleDir` 是异步的，优先级 `moduleDir` > `projectRoot`（`init` 不传时取主工作区）+ `module` > `aiOutRoot` + `module` > 报错并说明该补哪个参数；`projectRoot` 必须是绝对路径，`primaryWorkspace` 只给 `init` 用并写进 `module.json`。
- `init` 在项目内建模块时会**自动**幂等写仓库自己的 `.git/info/exclude`（`/AIOut/<模块名>/`，不动项目的 `.gitignore`），写完当场复核隔离，返回里可能有 `exclude: { changed, path, rule, problem?, fallbackIgnored? }`；P4 工作区不写 `.p4ignore`，改用只读的 `p4 opened` 核对有没有模块路径被打开进 changelist。
- 快照库在模块目录的 `.snapshots/` 下（每个工作区一个），用 `--work-tree` 指向用户工作区、用独立索引，不改用户仓库的 `.git`。git 命令统一走 `lib/slice-module/git.js` 的 `runGit`；对用户仓库只用只读命令，唯一会改用户工作区的是 `revert`。
- 插件不提交、不 `stash`、不 `checkout --`、不 `reset`；改动留在工作区，由用户提交。
- 任务书写成文件并附加指纹（任务书正文 SHA-256 的前 12 位）；返回给 Lead 的只有路径和三行派发消息，不内联全文。
- **默认使用子智能体团队**：团队模式没开时，派发类动作以 Lead（根会话）身份调用 `agentTeams.setEnabled(agent, true)` 自动打开，并在文字里写明；只有自动打开失败（调用方不是根会话、拿不到服务、调用报错）才停下提示用户。`status` 不自动打开，只在文字里提示。缺 `subagent` / `send_message` / 团队服务时停下说明，不降级。角色模型靠 `subagentTools` 映射到带 `agentOptions` 的工具实例（细则见 `docs/shared/agent-dispatch.md`）；映射到的实例不可见时停下说明，没映射就回落普通 `subagent`（继承父会话模型）并在文字里写明，不拦派发。
- 外部 Agent 严格只读：工具白名单只有 `Read`/`Grep`/`Glob`/`LS`/`NotebookRead`/`TodoWrite`，`Edit`/`Write` 被禁，bash 仅白名单命令；`settingSources: []`，不加载项目 `CLAUDE.md` / hooks。外部失败只报错，**不静默退回 DSH 路由**。
- 切片流程外部化：Designer 与 Reviewer 各自按角色设置可走 Claude Code 或 AntiGravity；`slice-start` / `review-render` 返回 `externalDispatch.args`，由 Lead 原样交给 `external_agent_run`；收件只认宿主写在派发目录里的收件凭据加 `design-ingest` / `review-ingest` 的核对（派发编号、会话、角色、CLI、模型、任务书指纹、当前段与轮次），缺任一份或指纹不符都不收。派发记录在 `slice.designDispatch` 与 `slice.reviews[].dispatch`；Tasker、修复和下一段始终内置，外部角色不认领团队任务（收件后由插件以 Lead 身份标完成）。
- 编号泄漏：patch 新增行、新增文件名里禁止出现模块用过的 S / D 编号和 Slice 标题（`slice-leak`）。测试文件只豁免**字符串字面量里的 fixture 值**：测试名、注释、标识符照旧拦下；读不出 patch 的文件头时按生产文件扫描（fail-closed）。确有必要时由用户用 `decide` 加例外。
- 配置里的文档字段是**路径**不是内容；内容型取值会回退到默认文件并给 warning。
- 工具参数要能被任何模型协议调用：Claude（Anthropic Messages）按 schema 逐个解码，`type:'json'` 参数会以字符串到达；DeepSeek / GPT 等 OpenAI 风格送对象；部分模型会二次编码对象或把整数 / 布尔写成字符串。新增工具一律经 `toCanonicalDefinition` 注册（它包一层 `coerceArguments`），工具内部仍保留严格校验。
- 改插件设置（`aiOutRoot`、审查分档、预算、侧重规则、用语词表等）不用重启：下一次调用 `slice_module` 重新读配置。

## 5. 改动的连带更新

| 改动 | 必须同步 |
| :--- | :--- |
| `MODULE_KEYS` / `MODULE_DEFS` | `docs/INDEX.md` 模块表、`README.md` 模块表、`lib/client.js` 的 `MODULES` 副本、`test/config.test.js` |
| 配置 schema / 字段 | `lib/config.js`、`lib/client.js`、`lib/tui.js`、`lib/inject.js` 及对应 `test/config.test.js`、`test/inject.test.js`（`lib/client.js`、`lib/tui.js` 目前没有专门测试） |
| 版本号 | `package.json`、`test/package.test.js`（硬断言 `0.16.0`）、`README.md` 版本要点 |
| 模块目录位置 / `aiOutRoot` 默认值 | `lib/config.js`、`docs/module/actions.md`（开头那段定位顺序）、`docs/module/lead-guide.md` 设置表、`README.md` 设置表与迁移章节、`skills/slice-module/SKILL.md`、`test/slice-module-project-local-init.test.js` |
| `resolveModuleDir` 的定位顺序或 `projectRoot` / `primaryWorkspace` 参数 | `lib/slice-module/tool.js`（参数说明）、`lib/slice-module/module-root.js`、`docs/module/actions.md`、`skills/slice-module/SKILL.md`、`test/slice-module-tool.test.js` |
| `.git/info/exclude` 自动写入 / 产品排除名单 / 隔离复核 | `lib/slice-module/project-exclude.js`、`lib/slice-module/module-layout.js`、`docs/module/actions.md`（`init` 与 `check` 两处）、`test/slice-module-project-local-init.test.js` |
| 测试里的 git 环境处理 | `lib/slice-module/git.js` 的 `gitEnv`、`test/helpers/git-env.js`、`test/slice-module-*.test.js` 骨架测试 |
| 规范文档内容 | `docs/INDEX.md`、`test/fixtures/rule-anchors.json` 的锚点、`package.json` 的 `files`、`test/slice-module-standards.test.js`（任务书里引用的标准路径与节号） |
| `docs/global-agents-entry.md` | ≤3500 bytes、覆盖 3 个 Skill、与用户 `~/.dsh/AGENTS.md` 保持一致 |
| 派发协议 `docs/shared/agent-dispatch.md` | `skills/slice-module/SKILL.md`、`docs/global-agents-entry.md`、用户 `~/.dsh/AGENTS.md`、`test/docs.test.js` 的 `DOCS` |
| `SKILL.md` | frontmatter 只允许 `name` / `description` / `whenToUse`；预算见下 |
| `skills/` 子目录 | 恰好 3 个目录，和 3 个模块一一对应 |
| 新增或改名 `slice_module` 动作 | `docs/module/actions.md`（动作名和文档要一一对应） |

## 6. 测试里的硬门禁（改文档前先看）

全量测试里有若干门禁文件，它们守住不可回退的硬约束，列在下面：

- `test/docs.test.js`：文档必须存在；除 `INDEX.md` 外禁止 `§`；相对 Markdown 链接必须能解析；`rule-anchors.json` 每条锚点必须仍在指定文档；`global-agents-entry.md` ≤3500 B 且点名 3 个 Skill；`review-standard.md` ≤12000 B 且保留「现象 / 建议」；每个 `slice_module` 动作在 `docs/module/actions.md` 里恰好有一个标题；**正文没有禁用词**（范围 = `DOCS` + `skills/*/SKILL.md` + `README.md`，去掉代码块和行内代码、跳过以 `- 禁用词：` 开头的行；词表来自 `lib/config.js` 的 `DEFAULT_PLAIN_WORDS`）；**每张 Mermaid 图首行是合法图类型关键字**（`graph`、`%%{init}%%`、`---`、`block-beta` 都不合法，测试里有反例自测）。
- `test/skills-files.test.js`：`skills/` 恰好 3 个目录；frontmatter 三键且值单行；`slice-module/SKILL.md` ≤100 行、其余 ≤80 行；description+whenToUse 每个 ≤400 B、合计 ≤2400 B；`slice-module` 注入块 ≤3500 B 且含「工具 slice_module」，另外两个含「状态：ok」且块 ≤15 行 / ≤1500 B；README 与 `INDEX.md` 必须描述模块工具与包布局。
- `test/package.test.js`：版本、描述、`scripts.test`、`scripts["test:fast"]` 的文件名单与顺序、`files` 数组都是精确断言，改包结构或改快测名单要一起改。
- `test/skills.test.js`：Skill provider 的 `list` / `get` / 注入块与降级行为，还有 host 导出的形状必须继续用共享 schema。
- `test/host-register.test.js`：host 注册的两个工具（`slice_module`、`external_agent_run`）和三条路由的名单不能悄悄丢。
- `test/tool-schema.test.js`：面向作者的 schema 方言 → 宿主 JSON Schema 的归一，以及 `coerceArguments` 的字符串/对象互转；新工具一律走 `toCanonicalDefinition`。
- `test/config.test.js`：配置默认值、schema 拒绝行为、`MODULE_DEFS` 不变量、导出的角色/路由/文档常量。
- `test/inject.test.js`：注入块的字数/行数预算与内容，改 `lib/inject.js` 先跑它。
- `test/paths.test.js`：路径解析的优先级、别名回退、内容型取值的 warning 文案。

- `test/slice-module-*.test.js` 是留下的骨架文件，守 `lib/slice-module/` 主链路；改 `lib/slice-module/` 先跑 `node --test test/slice-module-*.test.js`，细节分支不再有测试覆盖，交付前按第 2 节口径决定是否补 1 条最小回归用例。

## 7. 代码风格与依赖

- ESM（`"type": "module"`）；运行时依赖只有 `@deepseek-ai/schemastery`，其余用 Node 内置模块；浏览器侧运行时使用 DSH client 包（由宿主提供）。默认不加依赖、不引入构建工具。
- 代码风格：无分号、2 空格缩进、单引号；导出函数写 JSDoc（英文）。
- 代码注释与 JSDoc 用英文；用户可见文案、prompt、`docs/` 与 `README` 用中文。文档按 `docs/shared/plain-language.md` 的读者假设写。

## 8. 工作区纪律

- 不要 `git checkout --` / `git reset` / 覆盖未提交文件，也不要顺手重排无关代码。
- `AIOut/`、`docs/superpowers/`、`*.bak*` 被 `.gitignore` 忽略：`AIOut/` 是流水线输出目录与本地版本产物，不要提交。
- 检索符号优先 codegraph CLI（仓库内已有 `.codegraph/`），grep 只查字面量文本。
- 交付前跑一次全量 `npm test` 并如实写验证结论；没有运行就写「未验证」。中途迭代只跑相关测试，不跑全量（见第 2 节的测试规则）。
