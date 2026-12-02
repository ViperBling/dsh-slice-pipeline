# `slice_module` 动作参考

> 读者：模块流程里的 Lead。每个动作一个三级标题，下面四行：什么时候调、必填参数、返回什么、下一步。
> 所有动作都由 Lead 调用，子智能体不调用。每个动作第一个参数是模块目录：`moduleDir`（绝对路径），或只传 `module`（模块名，配合插件设置里的模块根目录），两个都传时以 `moduleDir` 为准，两者指的不是同一个模块会直接报错。
> 动作成功返回 `{ ok: true, action, text, … }`；`text` 是给 Lead 看的中文摘要。需要用户决定才能继续时返回 `{ ok: false, needsUser: true, reason, text }`；交回 Tasker 修改时返回 `{ ok: false, sendBack: true, … }`。
> `design-confirm` 和 `check` 还会看一眼同一个模块根目录下、指向同一个工作区的其他模块：有 Slice 改过同一批文件时，返回 `otherModules` 并在 `text` 里加一行提醒。这只是提醒，不拦动作、不算检查失败；读不了的模块目录会进 `otherModulesSkipped`，不会让动作失败。

### `init`

- 什么时候调：模块讨论定型后建模块。
- 必填参数：`moduleDir`（或 `module`）、`title`、`goal`、`workspaces`（1 到 4 个；每项含 `name`、`vcs`、`root`、可选的 `build` / `tests`；`vcs` 是 `git` 或 `p4`，`root` 是仓库顶层目录的绝对路径；`p4` 工作区可以再加 `p4`（client、port、user）和 `pchHeaders`）。
- 返回什么：`ok`、`revision`，以及"已建好模块……"的摘要。
- 下一步：让 Designer 写阶段大纲，然后调用 `outline-ingest`。

### `status`

- 什么时候调：每个新会话开头；用户问"现在到哪了"时。
- 必填参数：`moduleDir`（或 `module`）。
- 返回什么：模块版本、契约版本、大纲状态、每个 Slice 的状态和依赖、每个 P4 工作区的模块 CL、预算用量、快照库大小（超过设置里的提醒值时才提醒）、建议下一步；团队模式开着时会顺手补建还需要的任务。
- 下一步：按"建议下一步"里说的动作继续。

### `decide`

- 什么时候调：用户确认一条决定后；审查发现要改契约、用户拍板后也用它记录。
- 必填参数：`moduleDir`（或 `module`）、`text`（决定原文，一字不改）、`reason`、`userQuote`（用户原话）；可选 `affects`（影响哪些 Slice）、`replaces`（替换哪条旧决定）、`leakExceptions`（允许出现在代码里的写法，每条不能是编号本身）。
- 返回什么：新的 D 编号、`revision`；正在设计或设计好还没确认的 Slice 会被标成设计稿过期。
- 下一步：`status` 看下一步；被标过期的 Slice 重新 `slice-start`，让 Designer 更新设计稿。

### `outline-ingest`

- 什么时候调：Designer 交回大纲 JSON 后。
- 必填参数：`moduleDir`（或 `module`）、`outlinePath`（绝对路径，文件必须在模块目录里面）。
- 返回什么：导入的 Slice 编号列表、大纲状态"草稿"；已经在大纲外做完的 Slice 直接算已验收。
- 下一步：和用户确认大纲后调用 `outline-approve`。

### `outline-approve`

- 什么时候调：用户明确批准大纲后（只对草稿状态有效）。
- 必填参数：`moduleDir`（或 `module`）、`userQuote`。
- 返回什么：大纲状态"已批准"，摘要里是批准的 Slice 数量。
- 下一步：用户说做哪个 Slice 时调用 `slice-start`。

### `slice-start`

- 什么时候调：用户说"做 S03"；设计稿过期或设计稿要求拆分时，也用它重新派 Designer。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；需要从 Lead 会话调用（要拿任务板和团队状态）。
- 返回什么：`taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint`、设计稿任务编号、`convergenceReminderMinutes`；依赖没交付会直接报错，团队模式、工具或模型有问题时返回 `needsUser`，P4 工作区没有允许的代码扩展名时也返回 `needsUser`（这时不派 Designer）。
- 下一步：把 `dispatchMessage` 原样交给 `subagent`；Designer 交回后调用 `design-ingest`。

### `design-ingest`

- 什么时候调：Designer 写完 `design.md` 和 `design.json` 后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`。
- 返回什么：摘要（侧重、风险等级、范围、需要用户决定的问题）；设计稿要求拆分时返回 `needsUser`，Slice 停在等你决定。
- 下一步：和用户逐条确认问题后调用 `design-confirm`。

### `design-confirm`

- 什么时候调：用户确认设计稿后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`；可选 `decisions`（`[{ text, reason }]`，每条会得到新的 D 编号）、`highRiskConfirmed`（风险等级 high 时必须传 `true`）。
- 返回什么：拍好的基线、`taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint`、实现任务编号、新 D 编号、P4 工作区的模块 CL；设计范围和其他模块改过的文件重叠时给 `otherModules` 和一行提醒。
- 下一步：把 `dispatchMessage` 原样交给 Tasker；Tasker 交回后调用 `check`。

### `scope-add`

- 什么时候调：Tasker 需要改设计范围以外的文件，用户同意之后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`paths`（工作区相对路径）、`reason`。
- 返回什么：新的基线提交；提醒"补进基线的是这些文件现在的内容，Tasker 已经改过的部分不会出现在 patch 里"。
- 下一步：让 Tasker 重新改一遍并交付，然后 `check`。

### `check`

- 什么时候调：Tasker 交回交付文件（实现完或修完）后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`resultPath`（绝对路径，必须在 `<sliceDir>/results/` 下、且是 `.json`）；可选 `userOwned`（用户确认是自己的范围外改动，必须同时给 `userQuote`）、`run_in_background`（编译和测试放到后台跑，跑完通过任务通知回来）。
- 返回什么：通过时给 `checkFile`、patch 文件数与增删行数；不通过时给 `checkFile` 和失败原因列表；后台跑时先返回 `jobId`，结果随后从任务通知里来；需要用户决定（要补范围、要改契约、文件已经开在别的 CL 里）时返回 `needsUser`，Slice 停在等你决定。patch 和其他模块改过的文件重叠时给 `otherModules` 和一行提醒，不影响判断。
- 下一步：通过就调用 `review-render`；不通过就把 `checkFile` 路径用 `send_message` 发给 Tasker，改完重新 `check`。

### `review-render`

- 什么时候调：`check` 通过后，要派 Reviewer 时；第 2 轮起可传 `full: true` 强制全量复审。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；可选 `full`（布尔）。
- 返回什么：审查材料包路径、`taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint`、`resultPath`、本轮审查的档位、`convergenceReminderMinutes`、审查范围（全量还是只看增量）和原因；`dispatchHint` 里的模型和推理档位来自插件设置里该档位的配置，留空时跟 reviewer 角色。
- 下一步：把 `dispatchMessage` 交给 `subagent`；Reviewer 交回后调用 `review-ingest`。

### `review-ingest`

- 什么时候调：Reviewer 交回审查结果后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`resultPath`（审查结果 JSON 的绝对路径）。
- 返回什么：各级问题数量、问题编号、下一步（开修复轮、进入报告、还是停下等用户）；有 🔴 或必须修时给修复清单。
- 下一步：要修就把修复任务书用 `send_message` 发给同一个 Tasker；通过就调用 `report`；需要用户决定时写明原因。

### `resolve`

- 什么时候调：Slice 停在"等你决定"、用户给出处理意见后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`；可选 `issueOutcomes`（`[{ id, outcome }]`，`outcome` 是 `fix` / `user-rejected` / `backlog`）、`addFixRounds`、`addDispatches`（非负整数，给这个 Slice 加预算）。
- 返回什么：解除停下后的状态，以及下一步（继续修、进入报告、或者再次停下并说明原因）。依赖的 Slice 被 `revert` 退回时，下游的停下也用 `resolve` 解除，状态回到退回前的样子。
- 下一步：按返回的下一步继续，多半是 `send_message` 给 Tasker 或 `report`。

### `report`

- 什么时候调：审查通过后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`。
- 返回什么：`report.md` 路径；报告正文按人看的顺序排好，后面跟这些附录：插件检查发现的问题、审查结果、证据、改动文件、画面证据、手动证据、Tasker 说需要你处理的场景或资产、Tasker 申报的 include 例外、Tasker 自述。正文有用词不够日常时会给出提醒和命中位置。
- 下一步：让用户看报告，确认后调用 `accept`。

### `accept`

- 什么时候调：用户看过报告并明确认可后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`；可选 `confirmedItems`（用户亲眼确认的项目）。
- 返回什么：Slice 状态改为已验收；还剩几个 Slice 没验收。
- 下一步：用户自己提交后用 `submitted` 记下来；全部验收后可以考虑 `close`。

### `submitted`

- 什么时候调：用户说已经提交（`git commit` 或 `p4 submit`）之后。
- 必填参数：`moduleDir`（或 `module`）、`userQuote`，以及 `sliceId` 或 `all: true`。
- 返回什么：Slice 状态改为已提交；插件删掉对应快照引用、保留 patch 和报告；会用只读命令核对文件是否真的进了提交——比对的是从可信基线到检查提交的树差别（改名按"删掉一个、加一个"算），不一致只提示不阻止。
- 下一步：`status` 看剩下没验收或没提交的 Slice。

### `close`

- 什么时候调：模块结束、用户确认收尾后。
- 必填参数：`moduleDir`（或 `module`）、`userQuote`。
- 返回什么：记下关闭时间和用户原话，删掉模块目录下的整个快照库（只删 `.snapshots/`，删之前会核对路径）。
- 下一步：没有下一步，模块结束。

### `evidence-add`

- 什么时候调：编译、测试、截图、抓帧这些证据不是插件自己跑出来的时候（比如 Unity MCP 编译、用户手动编译、用户截的图）。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`evidenceKind`（`build` / `test` / `screenshot` / `capture` / `manual`）、`by`（`lead` 转交还是 `user` 手动）；登记编译或测试时还要 `name`（工作区里 `external: true` 的那一项）；`manual` 要 `caption` 和用户原话，截图和抓帧要 `files`。
- 返回什么：记下的证据和它属于哪一次检查。工作区里标了 `external: true` 的编译或测试，只有在最近一次检查上有"通过"的证据才算数：没登记或者登记的是没通过的结果时，`review-render` 和 `report` 会拒绝继续，并点名还缺哪几项。
- 下一步：证据登记齐了再 `review-render`；报告里这些证据会带上是谁给的、用户原话是什么。

### `revert`

- 什么时候调：Slice 已经检查过、还没提交，用户说这次改动不要了。插件会改用户的工作区文件，所以必须带用户原话。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`。
- 返回什么：退回的是最后一次检查留下的那份 patch（不是现在的工作区，因为后面的 Slice 可能已经改过同一批文件）；`files` 列出退回了哪些文件，`changedSinceCheck` 列出检查之后工作区又改过、**没有**退回的文件；依赖它的、已经开工的下游 Slice 改成等你决定，已验收或已提交的只提醒。退回和后来的改动冲突时 `ok: false`、`needsUser: true`，工作区和 `module.json` 都不动，只把冲突位置列给你。写一半失败时按快照把工作区恢复，但不覆盖这期间新出现的内容，并如实说明工作区已经退回到哪一步。P4 工作区里，只有当文件已经没有任何 Slice 的改动、内容和 `#have` 版本逐字节相同（或者原来是新增的文件已经不存在）时，才把它从模块 CL 里撤掉，其余留在 CL 里并列出原因。
- 下一步：这个 Slice 退回后不能重新开工；要重做就和用户商量重新安排。下游被停下的用 `resolve` 解除。
