# `slice_module` 动作参考

> 读者：模块流程里的 Lead。每个动作一个三级标题，下面四行：什么时候调、必填参数、返回什么、下一步。
> 所有动作都由 Lead 调用，子智能体不调用。每个动作第一个参数是模块目录，按这个顺序定位：`moduleDir`（绝对路径）最高；其次是 `module`（模块名）加 `projectRoot`（项目目录的绝对路径，模块默认就建在 `<项目仓库真实 git 顶层>/AIOut/<模块名>`，`init` 不传 `projectRoot` 时取主工作区的根目录）；最后才是 `module` 加插件设置里的备用模块根目录（`aiOutRoot`，默认空，只在模块不在任何仓库里时成立）。都定不下来就直接报错，并说明可以补哪个参数。`moduleDir` 和 `module` 都传时以 `moduleDir` 为准，两者指的不是同一个模块会直接报错。
> 动作成功返回 `{ ok: true, action, text, … }`；`text` 是给 Lead 看的中文摘要。需要用户决定才能继续时返回 `{ ok: false, needsUser: true, reason, text }`；交回 Tasker 修改时返回 `{ ok: false, sendBack: true, … }`。
> 有交接的动作在返回里带 `handoff`：`{ role, artifactPath, sha12, schemaVersion: 1 }`——`role` 是这一步谁交的（`designer` / `tasker` / `reviewer` / `lead`），`artifactPath` 是产物文件的绝对路径，`sha12` 是那个文件字节 SHA-256 的前 12 位。预算停下、后台检查和设计被豁免时是 `null`；`init`、`status`、`decide` 这类不做交接的动作不带这个字段。
> `design-confirm` 和 `check` 还会看一眼同一个模块根目录下、指向同一个工作区的其他模块：有 Slice 改过同一批文件时，返回 `otherModules` 并在 `text` 里加一行提醒。这只是提醒，不拦动作、不算检查失败；读不了的模块目录会进 `otherModulesSkipped`，不会让动作失败。
> Git 工作区的仓库里可能同时躺着模块目录（`<仓库顶层>/AIOut/<模块名>`）。快照会把仓库里认出来的模块目录整段排除在外，免得模块自己的文件进产品 patch：只看真实 `AIOut` 下的一级目录，目录本身必须是真目录（不是链接）、名字合法、`module.json` 能读出来、里面记的模块名和目录名一致、工作区就是本仓库顶层；不满足的目录不算模块，也不参与排除。这件事不看 `.gitignore`：忽略规则只是前提，排除名单来自目录识别本身。写父目录范围（例如 `AIOut/`）照常包含它下面真正的产品文件；范围或交付清单里点名模块自己的路径会直接报错。

### `init`

- 什么时候调：模块讨论定型后建模块。
- 必填参数：`moduleDir`（或 `module`）、`title`、`goal`、`workspaces`（1 到 4 个；每项含 `name`、`vcs`、`root`、可选的 `build` / `tests`；`vcs` 是 `git` 或 `p4`，`root` 是仓库顶层目录的绝对路径；`p4` 工作区可以再加 `p4`（client、port、user）和 `pchHeaders`）。可选 `projectRoot`（项目目录的绝对路径；不传时取主工作区的根目录；git 项目传仓库里的任意子目录都行，P4 项目要传登记过的工作区根目录）和 `primaryWorkspace`（`workspaces` 里哪个工作区承载模块目录，省略时取第一个；这个名字会写进 `module.json`，只给 `init` 用）。
- 返回什么：`ok`、`revision`、`primaryWorkspace`，以及"已建好模块……"的摘要；项目内建模块时还有 `exclude`（`changed`、`path`、`rule`，写不进去时多一个 `problem`，只能靠已有的 `.gitignore` / 全局排除文件挡住时多一个 `fallbackIgnored: true`）或 `p4Isolation`。
- 下一步：让 Designer 写阶段大纲，然后调用 `outline-ingest`。

### `status`

- 什么时候调：每个新会话开头；用户问"现在到哪了"时。
- 必填参数：`moduleDir`（或 `module`）。
- 返回什么：模块版本、契约版本、大纲状态、设计豁免（本模块已豁免几片，括号里点名其中已退回的片——退回的片也算在片数里；模块级豁免是有、已撤销还是无）、每个 Slice 的状态和依赖、每个 P4 工作区的模块 CL、预算用量、快照库大小（超过设置里的提醒值时才提醒）、建议下一步；团队模式开着时会顺手补建还需要的任务。
- 下一步：按"建议下一步"里说的动作继续。

### `decide`

- 什么时候调：用户确认一条决定后；审查发现要改契约、用户拍板后也用它记录。
- 必填参数：`moduleDir`（或 `module`）、`text`（决定原文，一字不改）、`reason`、`userQuote`（用户原话）；可选 `affects`（影响哪些 Slice）、`replaces`（替换哪条旧决定）、`leakExceptions`（允许出现在代码里的写法，每条不能是编号本身）、`waiveDesign`（`true` 打开模块级设计豁免、`false` 撤销，两种都要带 `userQuote`）。
- 返回什么：新的 D 编号、`revision`、`waiver`（豁免编号 `W01`……、是否生效、由哪条决定打开或撤销）；正在设计或设计好还没确认的 Slice 会被标成设计稿过期。
- 豁免这条决定本身也记档案：打开时写进 `module.waiver`，旧的那条进 `module.waiverHistory`；撤销只把当前那条标成已撤销并记下撤销它的决定，已经豁免过的 Slice 保留原记录（豁免编号 `W01` 起，接着往后排）。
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
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；需要从 Lead 会话调用（要拿任务板和团队状态）。可选 `waiveDesign`（`true` 时跳过 Designer 派发，必须同时带 `userQuote`；模块级豁免已经打开时可以不带原话。模块级豁免生效时对单片传 `false`，这一片照常派 Designer，旧的 `slice.waiver` 归档进 `waiverHistory`）。
- 返回什么：`taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint`、`handoff`（`role` 是 `designer`，指向这次的设计任务书）、设计稿任务编号、`convergenceReminderMinutes`、`waiver`（没走豁免、照常派 Designer 时是 `null`）；依赖没交付会直接报错，团队模式、工具或映射实例有问题时返回 `needsUser`，P4 工作区没有允许的代码扩展名时也返回 `needsUser`（这时不派 Designer）。
- 设计被豁免时返回什么：`waived: true`、`dispatched: false`、`waiver`（逐片原话还是引用哪条模块级豁免）、`designPaths`（`design.md` 和 `design.json` 的绝对路径）、`designTemplate`（`design.json` 的最小模板）、`designMdTemplate`（`design.md` 的最小模板），`handoff` 和任务书都是 `null`；没派子智能体、没写任务书，也不占派发次数。
- 豁免后怎么办：把 `designTemplate` / `designMdTemplate` 填成真实范围，写到 `designPaths` 指的那两个文件，再 `design-ingest` 交回来（回执的 `role` 写 `lead`）。基线、检查和审查照常走，`design-confirm` 不能省。
- Designer 开着外部 CLI 时：返回里还有 `externalDispatch`（`cli` 和一份 `args`），这时没有内置的派发消息和 `send_message` 提示。把 `args` 原样交给 `external_agent_run`，成功后再用返回的 `resultPath` 调 `design-ingest`。任务书写在 `<sliceDir>/external-dispatch/<派发编号>/external/` 下，路径、指纹、角色、Schema 和 `sliceDispatch` 都由插件登记，改动会在启动前被拒；同一次派发只能执行一次，重新派发会生成新编号并让旧编号作废。
- 下一步：内置 Designer 就把 `dispatchMessage` 原样交给 `dispatchHint.tool` 指定的工具实例（按约定找不到实例时才是 `subagent`）；Designer 交回后调用 `design-ingest`。豁免时没有派发消息，直接按上面的模板写两个文件再 `design-ingest`。

### `design-ingest`

- 什么时候调：Designer 写完 `design.md` 和 `design.json` 后；设计走外部 CLI 时，`external_agent_run` 成功返回之后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；外部 Designer 还必须给 `resultPath`（就是 `external_agent_run` 返回的那个），这时不读旧的 `design.md`。可选 `receipt`（Designer 交回的 JSON 回执：对象，或把它回复的原文当字符串传）。
- 返回什么：摘要（侧重、风险等级、范围、需要用户决定的问题）、`handoff`（`role` 是 `designer`，指向这次的 `design.json`；设计被豁免时 `role` 是 `lead`）；设计稿要求拆分时返回 `needsUser`，Slice 停在等你决定。
- 回执核什么：内置 Designer 时 `artifactPath` 必须是这个 Slice 目录里的 `design.json`、`designPath` 必须是这个 Slice 的 `design.md`（外部派发时是这次派发的输出目录里那个结果文件），指纹都要和磁盘上的字节一致；`taskBookSha12` 带了就要和这次的任务书对上；`questions` 的条数要和 `design.json` 里的一致。哪一条不对都整份退回，状态不动。
- 外部设计还要求：结果必须就是这次派发返回的那一个文件（同一个目录、同一个文件名），并且带着宿主写的收件凭据；复制到别处或子目录的同名副本、链接、目录外、别片、别轮、已收件、契约已过期、没有凭据或只报告成功却没有文件的结果都不收，也不推进状态。发起这次派发的会话没变才收：换了会话要重新 `slice-start` 派一次，不能接着收上一次的结果。内容用同一套设计校验，通过的稿子由插件写成这一对文件，接口约定和内置路径一致。这次派发对应的团队任务由插件标完成；万一任务板当场没标上，返回里会写原因，再调用一次 `design-ingest` 只补办这个任务，不会重新收件。
- 下一步：和用户逐条确认问题后调用 `design-confirm`。

### `design-confirm`

- 什么时候调：用户确认设计稿后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`；可选 `decisions`（`[{ text, reason }]`，每条会得到新的 D 编号）、`highRiskConfirmed`（风险等级 high 时必须传 `true`）。
- 返回什么：拍好的基线、`taskBookPath`、`sha12`、`handoff`（`role` 是 `tasker`，指向这次写出的实现任务书）、`implPath`（Tasker 应该写的交付文件绝对路径）、`dispatchMessage`、`dispatchHint`、实现任务编号、新 D 编号、P4 工作区的模块 CL；设计范围和其他模块改过的文件重叠时给 `otherModules` 和一行提醒。
- 实现任务书带什么：这一片已确认的决定，以及交付规范（`docs/patch-delivery/standard.md`）、代码编写标准（`docs/coding/standard.md`，设计原则、架构简洁、性能、diff 段序和交付要求）和用语规范（`docs/shared/plain-language.md`）的绝对路径；Tasker 按这三份规范写代码和写给人看的文字。
- 下一步：把 `dispatchMessage` 原样交给 `dispatchHint.tool` 指定的 Tasker 工具实例（按约定找不到实例时才是 `subagent`）；Tasker 交回后调用 `check`。

### `scope-add`

- 什么时候调：Tasker 需要改设计范围以外的文件，用户同意之后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`paths`（工作区相对路径）、`reason`；`paths` 不能是仓库内模块自己的目录或其中的文件。
- 返回什么：新的基线提交；提醒"补进基线的是这些文件现在的内容，Tasker 已经改过的部分不会出现在 patch 里"。
- 下一步：让 Tasker 重新改一遍并交付，然后 `check`。

### `check`

- 什么时候调：Tasker 交回交付文件（实现完或修完）后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`，以及交付文件——以下三选一：`resultPath`（绝对路径，必须在 `<sliceDir>/results/` 下、且是 `.json`）、`implPath`（同一份交付文件的另一个名字）、`receipt`（Tasker 交回的 JSON 回执，路径取里面的 `artifactPath`）；可选 `findingsPath` 加 `findingsSha12`（修复轮传本轮修复清单的路径和指纹，只收正好是本轮那一份）、`userOwned`（用户确认是自己的范围外改动，必须同时给 `userQuote`）、`run_in_background`（编译和测试放到后台跑，跑完通过任务通知回来）。
- 返回什么：通过时给 `checkFile`、patch 文件数与增删行数；不通过时给 `checkFile` 和失败原因列表；两种情况都带 `handoff`（`role` 是 `tasker`，指向这次留下的检查文件）；后台跑时先返回 `jobId`、`handoff` 是 `null`，结果随后从任务通知里来；需要用户决定（要补范围、要改契约、文件已经开在别的 CL 里）时返回 `needsUser`，Slice 停在等你决定。patch 和其他模块改过的文件重叠时给 `otherModules` 和一行提醒，不影响判断。
- `resultPath`、`implPath`、`receipt.artifactPath` 是同一份交付文件的三个名字：任选一个就够，也可以同时传；同时传两个以上必须指向同一个文件，指向不同文件会被拒绝。传了 `receipt` 就按完整回执核对（`role` 要是 `tasker`、指纹要和磁盘字节一致、`taskBookSha12` 要和这次的任务书对上）。
- 下一步：通过就调用 `review-render`；不通过就把 `checkFile` 路径用 `send_message` 发给 Tasker，改完重新 `check`。
- 仓库里有模块目录时还有几条额外前提：交付清单里不能点名模块自己的路径；每个模块目录都得仍被按目录忽略、没有被暂存、也没进当前提交。这个忽略规则由 `init` 在项目内建模块时自动写进仓库自己的 `.git/info/exclude`（写 `/AIOut/<模块名>/`，已有等价规则就不重复写，然后当场复核一遍；不改项目的 `.gitignore`），之后只要那条规则或等价的 `.gitignore` / 全局排除文件还生效就算数；P4 工作区没有可写的忽略文件，改查 `p4 opened` 里有没有打开模块自己的路径。以前留下的基线、上一次检查的快照或审查引用的快照如果已经混进了模块文件，`check` 和 `review-render` 会直接拒绝并说明是哪几条路径。检查阶段不会替你改写已有快照、取消暂存或补忽略规则；按提示修好后重新 `check` 即可，被拒绝的那次不算一次检查。

### `review-render`

- 什么时候调：`check` 通过后，要派 Reviewer 时；第 2 轮起可传 `full: true` 强制全量复审。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；可选 `full`（布尔）。
- 返回什么：审查材料包路径、`taskBookPath`、`sha12`、`handoff`（`role` 是 `reviewer`，指向本轮任务书）、`codeReview`（`{ reviewPath }`，内置 Reviewer 要写的审查结果文件）、`dispatchMessage`、`dispatchHint`、`resultPath`、本轮审查的档位、`convergenceReminderMinutes`、审查范围（全量还是只看增量）和原因；`dispatchHint` 的工具按 `subagent_reviewer` 约定自动找（设置里 `subagentTools.reviewer` 可覆盖，都没有才是 `subagent`）；它里面的模型和推理档位来自插件设置里该档位的配置，留空时跟 reviewer 角色。这些只是声明，实际以自动找到的实例的 `agentOptions` 为准。Reviewer 开着外部 CLI 时改给 `externalDispatch`（`cli` 和 `args`）、`codeReview` 是 `null`，把 `args` 原样交给 `external_agent_run`，返回的 `resultPath` 再交给 `review-ingest`。外部审查用完整模型 id，不传内置的推理档位和分档模型。任务书里还带用户设定的审查标准绝对路径（设置项 `reviewStandard`，默认 `docs/review/review-standard.md`；读不到就在任务书里标注"缺失，请报告这个路径"，让 Reviewer 报给你），以及代码编写标准 `docs/coding/standard.md` 的绝对路径——判架构、性能和交付纪律时以它为准。
- 审查停在 `reviewing`、这一轮还没收到结果时，可以再调一次 `review-render` 重派：沿用原来的段、轮次、材料包和团队任务，只换新的派发编号和任务书，返回 `redispatch: true`，每次占一次派发预算。代码或检查变了要先重新 `check`，不能跳过检查重派。
- 下一步：内置 Reviewer 就把 `dispatchMessage` 原样交给 `dispatchHint.tool` 指定的工具实例（按约定找不到实例时才是 `subagent`）；Reviewer 交回后调用 `review-ingest`。

### `review-ingest`

- 什么时候调：Reviewer 交回审查结果后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`，以及审查结果文件——以下三选一：`resultPath`（审查结果 JSON 的绝对路径）、`codeReview`（`{ reviewPath, sha12? }`，审查结果文件的另一个名字，带了指纹就要和磁盘字节一致）、`receipt`（Reviewer 交回的 JSON 回执，路径取里面的 `artifactPath`，`role` 要是 `reviewer`）。`resultPath`、`codeReview.reviewPath`、`receipt.artifactPath` 是同一份文件的三个名字：任选一个就够，也可以同时传；同时传两个以上必须指向同一个文件，指向不同文件会被拒绝。
- 返回什么：各级问题数量、问题编号、`handoff`（通过时 `role` 是 `reviewer`、指向这轮结果文件；开修复轮时 `role` 是 `tasker`、指向修复任务书）、下一步（开修复轮、进入报告、还是停下等用户）；有 🔴 或必须修时给修复清单，开修复轮时另给 `findingsPath`、`findingsSha12`（这轮修复清单和它的指纹）和 `implPath`（Tasker 应该写的交付文件）。
- 外部审查还要求：`resultPath` 必须是当前这次派发成功返回的那个文件，同一个目录同一个文件名，不接受复制件、子目录副本、链接或旧的 `results/` 文件；发起这次派发的会话没变才收，换了会话要重新 `review-render`。插件核对派发编号、任务书指纹、宿主写的收件凭据、当前段和轮次，并检查工作区是否还和最后一次检查一致。核对通过后走同一套问题校验和分类，结论、计数、修复轮、下一段和任务板都按原规则处理；不通过就什么都不写。团队任务没标上时返回里写明原因，再调用一次 `review-ingest` 只补办那个任务。
- 下一步：要修就把修复任务书用 `send_message` 发给同一个 Tasker（外部审查也一样，修复不走外部 CLI）；通过就调用 `report`；需要用户决定时写明原因。

### `resolve`

- 什么时候调：Slice 停在"等你决定"、用户给出处理意见后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`；可选 `issueOutcomes`（`[{ id, outcome }]`，`outcome` 是 `fix` / `user-rejected` / `backlog`）、`addFixRounds`、`addDispatches`（非负整数，给这个 Slice 加预算）。
- 返回什么：解除停下后的状态，以及下一步（继续修、进入报告、或者再次停下并说明原因）；开修复轮时给 `findingsPath`、`findingsSha12`、`implPath` 和 `handoff`（`role` 是 `tasker`、指向修复任务书）。依赖的 Slice 被 `revert` 退回时，下游的停下也用 `resolve` 解除，状态回到退回前的样子。
- 审查重派把派发预算用完的停下另算：它标着这一轮没有收到结果，`resolve` 加完次数后只把状态放回 `reviewing` 并提示 `review-render`，不动审查记录、问题数量和计数。
- 下一步：按返回的下一步继续，多半是 `send_message` 给 Tasker 或 `report`。

### `report`

- 什么时候调：审查通过后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`。
- 返回什么：`report.md` 路径、`handoff`（`role` 是 `lead`，指向这份报告）；报告正文按人看的顺序排好，后面跟这些附录：插件检查发现的问题、审查结果、证据、改动文件、画面证据、手动证据、Tasker 说需要你处理的场景或资产、Tasker 申报的 include 例外、Tasker 自述。正文有用词不够日常时会给出提醒和命中位置。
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
