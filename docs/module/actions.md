# `slice_module` 动作参考

> 读者：模块流程里的 Lead。每个动作一个三级标题，下面四行：什么时候调、必填参数、返回什么、下一步。
> 所有动作都由 Lead 调用，子智能体不调用。每个动作第一个参数是模块目录，按这个顺序定位：`moduleDir`（绝对路径）最高；其次是 `module`（模块名）加 `projectRoot`（项目目录的绝对路径，模块默认就建在 `<项目仓库真实 git 顶层>/AIOut/<模块名>`，`init` 不传 `projectRoot` 时取主工作区的根目录）；最后才是 `module` 加插件设置里的备用模块根目录（`aiOutRoot`，默认空，只在模块不在任何仓库里时成立）。都定不下来就直接报错，并说明可以补哪个参数。`moduleDir` 和 `module` 都传时以 `moduleDir` 为准，两者指的不是同一个模块会直接报错。
> 动作成功返回 `{ ok: true, action, text, … }`；`text` 是给 Lead 看的中文摘要。**判断成功还是失败只看 `ok`，判断要不要回去和用户谈只看 `needsUser`**：阻塞式是 `{ ok: false, needsUser: true, reason, text }`，动作没做成、要用户处理或决定才能继续；不阻塞式是 `{ ok: true, needsUser: true, … }`，动作本身照常完成，只是有件事得先和用户聊（`reason` 可能不带）。交回 Tasker 修改时返回 `{ ok: false, sendBack: true, … }`。
> 有交接的动作在返回里带 `handoff`：`{ role, artifactPath, sha12, schemaVersion: 1 }`——`role` 是这一步谁交的（`designer` / `tasker` / `reviewer` / `lead`），`artifactPath` 是产物文件的绝对路径，`sha12` 是那个文件字节 SHA-256 的前 12 位。预算停下、后台检查和设计被豁免时是 `null`；`init`、`status`、`decide` 这类不做交接的动作不带这个字段。
> `design-confirm` 和 `check` 还会看一眼同一个模块根目录下、指向同一个工作区的其他模块：有 Slice 改过同一批文件时，返回 `otherModules` 并在 `text` 里加一行提醒。这只是提醒，不拦动作、不算检查失败；读不了的模块目录会进 `otherModulesSkipped`，不会让动作失败。
> Git 工作区的仓库里可能同时躺着模块目录（`<仓库顶层>/AIOut/<模块名>`）。快照会把仓库里认出来的模块目录整段排除在外，免得模块自己的文件进产品 patch：只看真实 `AIOut` 下的一级目录，目录本身必须是真目录（不是链接）、名字合法、`module.json` 能读出来、里面记的模块名和目录名一致、工作区就是本仓库顶层；不满足的目录不算模块，也不参与排除。这件事不看 `.gitignore`：忽略规则只是前提，排除名单来自目录识别本身。写父目录范围（例如 `AIOut/`）照常包含它下面真正的产品文件；范围或交付清单里点名模块自己的路径会直接报错。

### `init`

- 什么时候调：模块讨论定型后建模块。用户在开工时就说了要"快速做""直接改"或跳过某个阶段时，一并把模式或预设跳过记下。用户只说了"快速开发 / 尽快做"、没说不要设计时按 `A2`；明确说"不要设计 / 不用设计稿"才按 `A1`；没有表态就用设置 `defaultWorkflow`（默认 `auto`），不要为模式逐条追问用户。
- 必填参数：`moduleDir`（或 `module`）、`title`、`goal`、`workspaces`（1 到 4 个；每项含 `name`、`vcs`、`root`、可选的 `build` / `tests`；`vcs` 是 `git` 或 `p4`，`root` 是仓库顶层目录的绝对路径；`p4` 工作区可以再加 `p4`（client、port、user）和 `pchHeaders`）。可选 `projectRoot`（项目目录的绝对路径；不传时取主工作区的根目录；git 项目传仓库里的任意子目录都行，P4 项目要传登记过的工作区根目录）和 `primaryWorkspace`（`workspaces` 里哪个工作区承载模块目录，省略时取第一个；这个名字会写进 `module.json`，只给 `init` 用）。
- 模式有关参数：`workflow`（`auto` / `A1` / `A2` / `B` / `C`；不传时取插件设置 `defaultWorkflow`，它默认 `auto`，旧宿主没有这一项时按 `C`）；`userQuote`（用户原话：直接开始、预设跳过和 `originalRequest` 都靠它留痕）；`stages` 加可选的 `skipScope`（建模块时就登记预设跳过，`stages` 必须同时有 `userQuote`；范围选 `slice` 但模块还没有 Slice 时会直接报错，这时用 `module`）；`paths` / `focus` / `reviewTier`（给直接开始的 S01 定实现范围和审查档位；`C` 只在用户预设跳过大纲时才会用到，否则按大纲走）。
- 五种模式怎么建：`C` 保留完整流程，大纲为空，先让 Designer 写阶段大纲。`auto`、`A1`、`A2`、`B` 都不用阶段大纲，插件直接建好 S01，大纲记为已批准、来源是流程模式（`approvalQuote` 为空，不是用户批准过一份大纲）；`A1` 这一片不派 Designer，实现范围取 `paths`（这里是 `init` 给的，`slice-start` 还能补）；设计省了，但基线快照、检查和审查照常拍、照常跑（除非用户另外明确 `skip` 了 `baseline` / `check`）；`A2` 派一次精简设计；`B` 派标准设计并等确认；`auto` 的第一次设计顺便决定后面走 A2、B 还是 C。`C` 模式下用户预设 `stages: ['outline']` 时，`init` 当场把大纲记为"已跳过（直接开始）"、不写假批准，并按 `paths` / `focus` / `reviewTier` 补好 S01，下一步直接 `slice-start`。
- 返回什么：`ok`、`revision`、`workflow`、`originalRequest`、`primaryWorkspace`、`outline`（建好后的大纲状态，`C` 跳过大纲时是"已跳过"）、`outlineReady`，以及"已建好模块……"的摘要（会写明流程模式和下一步）；项目内建模块时还有 `exclude`（`changed`、`path`、`rule`，写不进去时多一个 `problem`，只能靠已有的 `.gitignore` / 全局排除文件挡住时多一个 `fallbackIgnored: true`）或 `p4Isolation`。
- 下一步：`C` 让 Designer 写阶段大纲，然后 `outline-ingest` → `outline-approve`；其余模式直接 `slice-start` 开始 S01（`paths` / `focus` / `reviewTier` 没给全时在这一步补）。`C` 预设跳过了大纲的，下一步也是直接 `slice-start`。

### `status`

- 什么时候调：每个新会话开头；用户问"现在到哪了"时。
- 必填参数：`moduleDir`（或 `module`）。
- 返回什么：模块版本、模块状态（进行中 / 已结束，已结束的还带结束时间和结束时记为放弃的 Slice；`replan` 重开过的模块另有一行写明旧模块归档在哪）、契约版本、流程模式（旧模块没有记录模式时会注明沿用完整流程）、原始需求（建模块时记的用户原话）、仍在生效的跳过记录、大纲状态（`C` 下被跳过大纲时是"已跳过（直接开始）"，跳过批准时是"草稿（批准已跳过）"）、设计豁免（本模块已豁免几片，括号里点名其中已退回的片——退回的片也算在片数里；模块级豁免是有、已撤销还是无）、每个 Slice 的状态和依赖、按新流程开工的 Slice 名单（没列出的已开工片是旧片）、每个 P4 工作区的模块 CL、预算用量、快照库大小（超过设置里的提醒值时才提醒）、建议下一步；团队模式开着时，只给按旧流程跑的片补建还需要的任务。按新交付协议跑的片由 Lead 用原生团队任务板和 `send_message` 协调，`status` 不给它建、不补、不重开固定角色任务，也不会因为换了会话或旧任务板显示完成就把它当交付；记录里已有的旧任务板和待补办记录原样保留，不删也不改成新记录。交付协议记录在但读不出来的片会直接说明读不了，不按旧流程回退，也不给它补建任务。Slice 状态里 `可审查`（检查被跳过）、`可报告`（审查被跳过或作废）、`可验收`（报告被跳过）、`已结束（未验收）`（验收被跳过）都是真实落下的状态，下一步会写明该调 `review-render`、`report`、`accept` 还是 `close`。
- 看表那一行：摘要里固定有一行「在途派发」，逐个列出还等着子智能体的 Slice、是哪个子智能体、已经派出多少分钟、有没有超过 `convergenceReminderMinutes`；没有在途就写「没有」，这一项设成 0 时每条后面标「超时提醒已关闭」。超时不只在 `status` 里出现：其他动作返回的 `text` 最前面会插 ⏰ 横幅，并带 `overdue: { role, name, minutes, part, round }`（同时超时几条横幅就逐条列，字段给等得最久的那条）。内置派发还会用宿主 `schedule` 服务安排一次性到点提醒，到点主动叫醒 Lead 的会话、收件后取消，外部 CLI 派发不安排；设 0 时横幅与 `overdue` 字段一并关闭；宿主没有 `schedule` 服务或安排失败时只剩上面这些被动提示。看表怎么写、收件怎么清，见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节。
- 交付尝试那一行：跑团队交付协议的片还会有一行「交付尝试」，按「片 + 计划代次 + 尝试编号」逐个定位，后面带任务编号、角色、段和轮，所以不同片或不同代的同号尝试不会混成两条一样的 `A01`。在途、超时、待核实和已收分开列：已收逐个点名，不只给一个总数；取消和被替换算历史，单独一行列出，其中预占还占着额度、又没有可信启动证据的，会写明「取消时没能证实没有启动」。超时只从宿主已经核实并写进尝试记录的完整启动运行（父会话、子会话、运行号和被接受的消息身份）算起，只有时间、没有这套运行身份的残缺记录一律标成「待核实」，不编一个时刻；设成 0 时不给超时提示、只列在途和待核实，外部执行会写明是外部执行、只做被动提示。这一行只在跑团队交付协议的片出现，只有旧流程片的模块输出保持原样；混合模块里旧的在途派发照旧列出，交付尝试单独一行，不会出现一边说还有交付尝试在途、一边说「没有，都收回来了」。
- 下一步：按"建议下一步"里说的动作继续。

### `decide`

- 什么时候调：用户确认一条决定后；审查发现要改契约、用户拍板后也用它记录。
- 必填参数：`moduleDir`（或 `module`）、`text`（决定原文，一字不改）、`reason`、`userQuote`（用户原话）；可选 `kind`（决定类别，取值见下）、`affects`（影响哪些 Slice）、`replaces`（替换哪条旧决定）、`leakExceptions`（允许出现在代码里的写法，每条不能是编号本身）、`waiveDesign`（旧契约兼容：`true` 打开模块级设计豁免、`false` 撤销，两种都要带 `userQuote`；新模块要跳设计用 `skip`）。
- `kind` 的七种取值：`goal`（目标：这次要做成什么）、`non-goal`（非目标：这次明确不做什么）、`acceptance`（验收：怎么判断做完了）、`constraint`（硬约束：必须遵守的限制，例如接口、文件放置、兼容范围）、`edge-case`（边界情况：边界输入、失败和出错时怎么办）、`scope`（范围：会改到哪些目录、文件、调用方）、`other`（其他：不属于上面几类的记录）。
- 覆盖检查：必需类别是 `goal`、`non-goal`、`acceptance`、`constraint`，四类都有决定才算问全；`edge-case` 和 `scope` 是建议类别，缺了不进 `missing`；`other` 只作记录，不算必需类别，也不进覆盖表。同一个类别可以记多条。
- 覆盖统计算哪些决定：判定某一片的覆盖时，算的是不带 `affects` 的模块级决定，加上 `affects` 里点名这一片的决定；`slice-start` 返回的 `alignment` 和 `alignmentTable` 按这个规则算。
- `replaces` 的生效范围：新记的这条决定用 `replaces` 点名一条旧决定后，旧决定按**新这条决定的 `affects`** 作废——新这条不带 `affects`（模块级）就在任何 Slice 上作废它；新这条的 `affects` 点名了某几片，就只在那几片作废，别的 Slice 照旧算它。作废只改统计和任务书的口径，旧决定仍留在 `module.json` 里、编号和原文照常显示。
- 作废的决定不再算覆盖、也不再要求落实：`slice-start` 的 `alignment` 和 `alignmentTable` 只认有效决定（被作废的那条既不算覆盖，也不进 `unclassified`），Designer 任务书也只把有效决定列成要逐条落实的；被作废的那条单独放进任务书里「历史（已作废，不要执行）」一小节，只留编号、类别和一句「已被 Dxx 替换，不要执行」。
- 旧数据：以前记的决定没有 `kind`，照常读、照常显示编号和原文，但不参与覆盖统计（类别未知）。要补类别就再调一次 `decide` 记一条带 `kind` 的新决定，不要改旧记录。
- 返回什么：新的 D 编号、`revision`、`waiver`（豁免编号 `W01`……、是否生效、由哪条决定打开或撤销）；正在设计或设计好还没确认的 Slice 会被标成设计稿过期。`replan` 之后旧的 D 编号随旧模块归档，新方向要重新记一遍（`goal` / `non-goal` / `acceptance` / `constraint` 四类要在 `slice-start` 前问全）。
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

### `skip`

- 什么时候调：用户明确说某个阶段不用做，例如"快速开发，但跳过测试、不要跳人审"。按用户原话把阶段登记成跳过；到那个阶段才生效，不提前改变现在还没到的环节。
- 必填参数：`moduleDir`（或 `module`）、`stages`（阶段名数组）、`userQuote`（用户原话，不能空）；可选 `skipScope`（`once` / `slice` / `module`，默认 `once`）、`sliceId`（`once` 或 `slice` 范围下模块有多片时必填；`module` 范围不要传）。
- 阶段词表十六个：`alignment`（讨论覆盖）、`outline`（阶段大纲）、`outline-approve`（大纲批准）、`design`（设计）、`design-confirm`（设计确认）、`baseline`（基线快照）、`implementation`（实现）、`build`（编译）、`test`（测试）、`check`（机器检查）、`review`（审查）、`verify`（问题核实）、`fix`（修复）、`recheck`（修完复审，不跳机器检查）、`report`（报告）、`accept`（验收）。写错阶段名会被拒绝，不会存一条永远不生效的规则。
- 三种范围：`once` 只对下一次该阶段生效，用过就消耗掉，不泄漏到后面的轮次或阶段（`review` 的 `once` 只管一次审查，不管修完复审）；`slice` 对这一片一直有效；`module` 对整个模块一直有效。`review` 的 `slice` / `module` 规则同时覆盖修完复审（`recheck`），因为跳过审查的人不会想再被复审一次。
- 到了才生效，在途先作废：规则先登记，当前还没到的阶段不动状态。阶段正在跑时（设计中、检查中、审查中、修复中）跳过会作废在途结果、清掉看表和到点提醒，旧结果不能再收；检查还在后台跑时跳过不生效，要么等它结束、要么先 `job_kill` 再重新 `skip`。已经过去的阶段（已验收、已提交、已放弃、已退回、已结束未验收）只提示"已经过去了"，不影响后面。
- 各阶段跳过之后：跳 `design`：设计还在跑时作废在途 Designer、回到"已排期"，重新 `slice-start` 直接进实现（A1 也走这条）；设计稿已经交过则只提示、稿子保留，按现有设计继续确认和实现，不再派 Designer；跳 `design-confirm` 后下一步直接 `design-confirm`、不需要 `userQuote`；跳 `baseline` 不建快照，`check` 按无基线只读收集；跳 `implementation` 改为人工实现，`check` 不要求交付文件；跳 `build` / `test` 时 `check` 不跑对应命令；跳 `check` 只采集当前真实差异、`passed: null`、状态"可审查"，**不是通过**；跳 `review` / `recheck` 不派 Reviewer、未决问题保留；末段去"可报告"，多段 Slice 还有下一段时状态留在"可审查"，必须调 `review-render` 接下一段实施，不能直接去报告；跳 `verify` / `fix` 保留未解决项、作废在途核实或修复；单段或末段才去"可报告"，多段 Slice 还有下一段时必须调 `review-render` 接下一段实施，不能直接去报告；跳 `report` 直接"可验收"；跳 `accept` 状态"已结束（未验收）"，不能当已验收，之后可以用 `close` 结束模块。
- 大纲和讨论覆盖这两类：`alignment` 是讨论阶段，跳过之后不再要求先补齐类别（缺类别只提示）。`outline` / `outline-approve` 是模块级阶段，`C` 模式下用户显式跳过就能不写、不批准阶段大纲：跳 `outline` 时把大纲记成"已跳过（直接开始）"并按 `paths` / `focus` / `reviewTier` 补好 S01（不写假批准），下一步直接 `slice-start`；跳 `outline-approve` 时规则先登记，等 `outline-ingest` 或 auto→C 生成草稿时自动生效，大纲停在草稿并标"批准已跳过"，下一步直接 `slice-start`。已经真实批准过的大纲、已经存在的片不会被改或删；跳过大纲只在还没有大纲时补 S01。A1 或显式跳 `design` 时没有设计材料，仍然照常做基线、检查、审查和报告，不会因此默认跳测试。
- 跳过不等于通过：被跳过的阶段只留"用户要求跳过"的记录和原话，不写通过、不跑没被要求跑的命令、不扣派发预算；报告和材料包都会把它写成"跳过"而不是"通过"。
- 返回什么：`skipIds`（像 `K01` 这样的记录编号）、`stages`、`skipScope`、`changed`，以及中文摘要：哪些已经生效、哪些还没到、下一步能做什么、哪些提醒（例如检查在后台跑、阶段已过去）。
- 下一步：`status` 看现在能做什么；跳过的阶段还没用到时可以用 `unskip` 撤销。

### `unskip`

- 什么时候调：用户改主意，要撤销还没有用掉的跳过。
- 必填参数：`moduleDir`（或 `module`）、`userQuote`（用户原话）；`skipId`（像 `K01`）或 `stages` 至少要给一个，可选 `sliceId`（只撤销这一片的规则）。
- 撤销范围：只撤销还在生效、还没用掉的规则；已经跳过并记下的阶段、已经消耗的 `once` 规则和状态都不还原，旧的跳过记录留在历史里。找不到可撤销的规则会直接报错说明原因。
- 返回什么：`revoked`（撤销了哪几条编号和阶段）和中文摘要。
- 下一步：`status` 看现在能做什么。

### `upgrade`

- 什么时候调：用户明确要求换流程模式时（例如从 C 换成 A2、或从 A1 换成 B）。这是一个要用户原话的决定，不要自己替用户升级或降级。
- 必填参数：`moduleDir`（或 `module`）、`workflow`（`auto` / `A1` / `A2` / `B` / `C`）、`userQuote`。
- 不动已经发生的事：已有的基线、验收、审查记录和已经生效的跳过都保留，不会因为换模式被重做；之前用过的跳过、已经结束的片也不回退。新模式从还没开工的部分开始生效，并记进 `workflowHistory`。
- 没开工时怎么补：C 换成非 C 且还没有大纲和 Slice 时，按新模式补好 S01（范围和侧重沿用原来的直接开始记录，没有就按默认）；C 只有草稿大纲时，草稿保留、把「批准」这一步记为按用户换模式跳过（不是批准），下一步直接 `slice-start`。非 C 换回 C 且还没有开工时，大纲回到未导入、清掉直接开始的 S01，回到「先写大纲」；已经开工的片保持不动，返回里会提示。已经结束的模块要 `replan` 重开；换成本来就是的模式会报错。
- 返回什么：`from`、`to`、摘要（哪些片保持现状、补没补 S01、下一步）。
- 下一步：`status` 看新模式下的下一步。要重新排整个计划用 `replan`，不只是换模式。

### `slice-start`

- 什么时候调：用户说"做 S03"；设计稿过期或设计稿要求拆分时，也用它重新派 Designer。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；需要从 Lead 会话调用（要拿任务板和团队状态）。可选 `preview`（布尔；`true` 时只算本片各类别的覆盖情况，不写任务书、不改状态、不扣派发次数）和 `waiveDesign`（`true` 时跳过 Designer 派发，必须同时带 `userQuote`；模块级豁免已经打开时可以不带原话；模块级豁免生效时对单片传 `false`，这一片照常派 Designer，旧的 `slice.waiver` 归档进 `waiverHistory`。这是旧契约的兼容入口，新模块要跳设计优先用 `skip`）。A1 或用户跳过设计时，还要能给出实现范围：`paths`（工作区相对路径；`init` 给过可以不重复给），可选 `focus` / `reviewTier`（这一片的侧重和审查档位，`init` 给过沿用）。
- 按模式派什么：`A1` 或用户跳过 `design` 的片不派 Designer，直接写实现任务书并派 Tasker（`paths` 都没给会报错说明该补什么）；`A2` 派一次精简设计，收件后自动推进，不要停下来等确认；`B` 派标准设计，等用户确认；`auto` 派一次设计，由设计结果决定后面走 A2、B 还是 C；`C` 派完整设计。`focus` / `reviewTier` 是设计缺失时也能用的真实输入，不会因为跳设计就丢。
- 返回什么：`taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint`、`handoff`（`role` 是 `designer`，指向这次的设计任务书）、设计稿任务编号、`convergenceReminderMinutes`、`waiver`（没走豁免、照常派 Designer 时是 `null`）；新片首次真实开工时在同一次写入里固定审查流程（预览和失败尝试不写，之后重派、恢复、跨段和退回排期都不换）；依赖没交付会直接报错，团队模式、工具或映射实例有问题时返回 `needsUser`，P4 工作区没有允许的代码扩展名时也返回 `needsUser`（这时不派 Designer）。还会带本片六个类别的覆盖情况：`alignment`（`covered` 是已覆盖的类别和决定编号，`missing` 是还缺的必需类别，`unclassified` 是没进覆盖的那几条）和 `alignmentTable`（6 行 Markdown 表，列是类别、对应编号和一句话摘要）。新交付协议的片（返回里带 `delivery`）走受控派发：这时 `dispatchMessage` 是 `null`，`delivery` 写出 `next: 'register'`、角色、阶段和这次任务书的路径与签发指纹，照它先登记再取登记的派发消息。
- 看表和超时提醒：真正派出 Designer 时，这次写操作会在 Slice 上记一条看表 `dispatchWatch = { role, name, part, round, at }`（角色、子智能体名字、哪一段、第几轮、什么时候派出）；任务书写不进去就直接报错、不记看表，所以不会出现「其实没人可等却报了超时」。从派出那一刻起，只要超过 `convergenceReminderMinutes` 还没被 `design-ingest` 收件，之后每次动作返回的 `text` 最前面就插 ⏰ 横幅并带 `overdue: { role, name, minutes, part, round }`，`status` 的「在途派发」行也一直列着它。安排成功时看表会多一个 `scheduleId`：插件用宿主的 `schedule` 服务按「派出时刻 + 设定分钟数」安排一次性到点提醒，到点主动叫醒 Lead 的会话；`design-ingest` 收到设计稿就按角色清掉这条并取消提醒。宿主没有 `schedule` 服务或安排失败时派发照常成功，退回上面这些被动提示；派外部 Designer 时不安排到点提醒，只留看表。带 `preview: true` 和设计被豁免时都不派 Designer，也不写看表。跑新交付协议的片例外：签任务书只算签书，不写旧看表、不安排旧提醒，也不再登记按任务书文字归组的计量；这些等 `delivery-attempt` 的可信 `started` 之后按尝试编号开始。其余角色（Tasker、Reviewer）的看表规则见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节。
- `alignment` 三个字段怎么读：`covered` **只统计六类**（`goal` / `non-goal` / `acceptance` / `constraint` / `edge-case` / `scope`），和 `alignmentTable` 的六行一一对应；`missing` 只列必需的四类里还缺的。`kind` 传的是 `other`、或者当初压根没传 `kind` 的决定**不算覆盖**，改放在 `unclassified` 里，形状是 `{ other: ['D06'], none: ['D07'] }`（记成 `other` 的进 `other`，没记类别的进 `none`）。这几条不进六行表，但不会被悄悄吞掉：返回文字里单独有一行点出它们——「另有 other N 条（编号），没有分类 N 条（编号）：它们不算覆盖，也不进上面的表」，用来分清「还没讨论」和「讨论过、但记的类别不在上面这六类里」。被 `replaces` 作废的决定两边都不出现。
- 缺类别时怎么办：`alignment.missing` 不为空时返回里带 `needsUser`，返回文字里点出缺哪几类。这不是失败：任务书照常写，派发照常能进行。但派之前你要先把 `alignmentTable` 拿给用户，缺哪类问哪类；用户答完用 `decide` 带对应的 `kind` 记一条，不要自己补，也不要用 `other` 凑覆盖。`edge-case` 和 `scope` 是建议类别，缺了不进 `missing`，用户说这回定不下来时可以留空。A1 或用户跳过 `design` 时没有设计要派，缺类别只当提示，不会拦住实现；不要把它当成前置条件硬等。
- 只读预览：带 `preview: true` 时只算本片各类别的覆盖情况，返回 `alignment` 和 `alignmentTable`（`alignment` 同样带 `unclassified`；缺必需类别时还带 `needsUser: true`），不写任务书、不改状态、不扣派发次数。推荐流程是：先用 `preview: true` 调一次，把 `alignmentTable` 给用户看，缺哪类用 `decide` 带对应的 `kind` 补录，再不带 `preview` 调一次 `slice-start` 正式开工。
- 设计被豁免时返回什么（旧模块的兼容路径）：`waived: true`、`dispatched: false`、`waiver`（逐片原话还是引用哪条模块级豁免）、`designPaths`（`design.md` 和 `design.json` 的绝对路径）、`designTemplate`（`design.json` 的最小模板）、`designMdTemplate`（`design.md` 的最小模板），`handoff` 和任务书都是 `null`；没派子智能体、没写任务书，也不占派发次数。带流程模式的新模块传 `waiveDesign` 会按一次真实的跳过设计处理（设计和确认都省、要 `paths` 直接进实现），不返回模板。
- 豁免后怎么办：把 `designTemplate` / `designMdTemplate` 填成真实范围，写到 `designPaths` 指的那两个文件，再 `design-ingest` 交回来（回执的 `role` 写 `lead`）。这是旧契约的兼容路径，设计确认不能省；新模块要连设计和确认一起跳过，用 `skip` 跳过 `design`（只省设计和确认，基线、检查、审查照常），不要拿豁免当跳过测试或检查的手段。
- Designer 开着外部 CLI 时：返回里还有 `externalDispatch`（`cli` 和一份 `args`），这时没有内置的派发消息和 `send_message` 提示。把 `args` 原样交给 `external_agent_run`，成功后再用返回的 `resultPath` 调 `design-ingest`。任务书写在 `<sliceDir>/external-dispatch/<派发编号>/external/` 下，路径、指纹、角色、Schema 和 `sliceDispatch` 都由插件登记，改动会在启动前被拒；同一次派发只能执行一次，重新派发会生成新编号并让旧编号作废。
- 下一步：返回里带 `delivery` 时，先调 `delivery-attempt`（`op: 'register'`，角色和阶段按 `delivery` 写）用 `delivery.taskBookPath` / `delivery.taskBookSha12` 登记这次派发；再把登记返回的 `dispatchMessage` 原样交给 `dispatchHint.tool` 指定的工具实例，原件交回登记返回的 `artifactPath`，不要发旧的三行任务书消息。其余内置 Designer 直接把 `dispatchMessage` 原样交给同一个工具实例（按约定找不到实例时才是 `subagent`）；Designer 交回后调用 `design-ingest`。豁免时没有派发消息，直接按上面的模板写两个文件再 `design-ingest`。

### `design-ingest`

- 什么时候调：Designer 写完 `design.md` 和 `design.json` 后；设计走外部 CLI 时，`external_agent_run` 成功返回之后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；外部 Designer 还必须给 `resultPath`（就是 `external_agent_run` 返回的那个），这时不读旧的 `design.md`。可选 `receipt`（Designer 交回的 JSON 回执：对象，或把它回复的原文当字符串传）。
- 返回什么：摘要（侧重、风险等级、范围、需要用户决定的问题）、`handoff`（`role` 是 `designer`，指向这次的 `design.json`；设计被豁免时 `role` 是 `lead`）；设计稿要求拆分时返回 `needsUser`，Slice 停在等你决定。
- 按模式收什么：`C` 和 `B` 收标准设计（`design.md` 加 `design.json`），下一步和用户逐条确认后 `design-confirm`；`A2` 只收一份精简 JSON（`scope`、`guidance`、`risks`、`verification` 必填，`focus`、`focusReason`、`risk`、`reviewTier` 可选，不需要 `design.md`），收件后自动拍基线并返回实现任务书与派发消息，不需要再单独确认；这份 A2 的 `risk` 是 `high` 时不自动推进，返回 `needsUser`，先让用户明确同意风险，再调 `design-confirm` 并带 `highRiskConfirmed: true`。`auto` 收件后按结果里的 `workflow` 分流：`A2` / `B` 按上面走；`C` 只生成待批准大纲，停在 `outline-approve` 之前，让用户确认大纲。
- 设计稿没有按当前模式交：`A2` 交了标准设计、`auto` 没给 `workflow` 或给了 `A1` / `auto`、`B` 缺 `design.md`，都会整份退回并说明该交什么，不会猜一个模式接着走。
- 回执核什么：内置 Designer 时 `artifactPath` 必须是这个 Slice 目录里的 `design.json`、`designPath` 必须是这个 Slice 的 `design.md`（外部派发时是这次派发的输出目录里那个结果文件），指纹都要和磁盘上的字节一致；`taskBookSha12` 带了就要和这次的任务书对上；`questions` 的条数要和 `design.json` 里的一致。哪一条不对都整份退回，状态不动。
- 重新规划过的模块：内置 Designer 的稿子必须带回执，且回执里的 `taskBookSha12` 要等于本代任务书的指纹；外部 Designer 沿用宿主那套派发凭据，不受影响。外部设计还要求：结果必须就是这次派发返回的那一个文件（同一个目录、同一个文件名），并且带着宿主写的收件凭据；复制到别处或子目录的同名副本、链接、目录外、别片、别轮、已收件、契约已过期、没有凭据或只报告成功却没有文件的结果都不收，也不推进状态。发起这次派发的会话没变才收：换了会话要重新 `slice-start` 派一次，不能接着收上一次的结果。内容用同一套设计校验，通过的稿子由插件写成这一对文件，接口约定和内置路径一致。这次派发对应的团队任务由插件标完成；万一任务板当场没标上，返回里会写原因，再调用一次 `design-ingest` 只补办这个任务，不会重新收件。
- 设计里带 `requirements` 时一起校验：编号从 `REQ-1` 到 `REQ-8`、不重复，`when` 和 `expected` 必填，`never`、`landing`、`frozen`、`examples` 按各自的上限和形状检查，`part` 只在设计分多段时必填。写空数组、`null`、空值、拼错的字段名，或者不是正整数、`endLine` 小于 `startLine` 的行号都整份退回，不会被当成「没启用」；内置和外部两条通道走同一套校验。收件这一步只看行号本身是不是正整数、起止顺序对不对，**不核对那几行在文件里是否存在**：行号真正越出文件末尾只在确认时自动摘录范例那一刻按当时的文件长度跳过，以及交付时按检查快照的行数判失败。这些字段里的路径只能用来查看核对，不能是绝对路径、不能有 `..`、不能指到模块目录，也不会扩大范围。返回的摘要里会列出编号、每条的硬约束和落点线索，方便和用户逐条确认。
- 任务书与设计指南只引导把 `requirements` 用于契约级硬行为与不可动区，不再引导填写行号级的落点或现成范例；插件侧的既有校验与摘录逻辑继续保持向后兼容，旧形态的设计结果照常收件。
- 下一步：`C` / `B` 和用户逐条确认问题后调用 `design-confirm`；`A2` 已自动推进，直接按返回的 `dispatchMessage` 派 Tasker（风险高时先确认风险再 `design-confirm`）；`auto` 按返回的下一步走（`A2` / `B` 已收，`C` 先去 `outline-approve`）。

### `design-confirm`

- 什么时候调：用户确认设计稿后；`A2` 精简设计通常由 `design-ingest` 自动调用，只有风险等级高时才由用户确认后手动调用；用户跳过了 `design-confirm` 时也要调用一次，但不用带 `userQuote`。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`（跳过设计确认时可以不传）；可选 `decisions`（`[{ text, reason }]`，每条会得到新的 D 编号）、`highRiskConfirmed`（风险等级 high 时必须传 `true`）。
- 返回什么：拍好的基线、`taskBookPath`、`sha12`、`handoff`（`role` 是 `tasker`，指向这次写出的实现任务书）、`implPath`（Tasker 应该写的交付文件绝对路径）、`dispatchMessage`、`dispatchHint`、实现任务编号、新 D 编号、P4 工作区的模块 CL；这一派同样是真派发，会在 Slice 上写一条 Tasker 看表并安排到点提醒（规则见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节）；设计范围和其他模块改过的文件重叠时给 `otherModules` 和一行提醒。新交付协议的片（返回里带 `delivery`）走受控派发：`implPath` 和 `dispatchMessage` 都是 `null`，先按 `delivery` 登记，再用登记返回的派发消息和原件目的地；签书这一段不写旧 Tasker 看表、也不安排旧提醒，按号提醒从可信 `started` 开始。
- 实现任务书带什么：这一片已确认的决定，以及交付规范（`docs/patch-delivery/standard.md`）、代码编写标准（`docs/coding/standard.md`，设计原则、架构简洁、性能、diff 段序和交付要求）和用语规范（`docs/shared/plain-language.md`）的绝对路径；Tasker 按这三份规范写代码和写给人看的文字。
- 设计带 `requirements` 时，确认这一步会挑一次范例并记进这一片：Designer 明确指定的范例优先，只有路径和说明也行；没有指定时才从这条要求自己的 `reuse` 里摘，一条最多一段、整片最多两段，文件只读普通文本且不超过 64 KiB，单段摘录超过 16 行或 2 KiB 就不摘。摘不到就不出现，也不去遍历目录或按词猜。之后的分段和修复都用这次记下的那份，不重新读原稿。
- 任务书里分段写清每条要求的行为、不能动的文件或行为、落点线索和范例，交付格式也多一个逐条举证的字段。关掉这一项时这些都不加，编号和以前一样。
- A1 或跳设计的片：没有设计稿可确认时，`design-confirm` 只是"继续实现"的技术入口，不要求用户原话，也不要求设计稿；如果 `slice-start` 已经派出实现，一般不需要再调它。
- 下一步：返回里带 `delivery` 时先调 `delivery-attempt`（`op: 'register'`，`role: 'tasker'`，`stage: 'implementation'`）登记，再把登记返回的 `dispatchMessage` 交给 `dispatchHint.tool` 指定的工具实例，原件写回登记返回的 `artifactPath`；其余情况把 `dispatchMessage` 原样交给同一个实例（按约定找不到实例时才是 `subagent`）。Tasker 交回后调用 `check`。人工实现或跳 implementation 时不派 Tasker，自己改完直接 `check`。

### `scope-add`

- 什么时候调：Tasker 需要改设计范围以外的文件，用户同意之后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`paths`（工作区相对路径）、`reason`；`paths` 不能是仓库内模块自己的目录或其中的文件。
- 返回什么：新的基线提交；提醒"补进基线的是这些文件现在的内容，Tasker 已经改过的部分不会出现在 patch 里"。
- 下一步：让 Tasker 重新改一遍并交付，然后 `check`。

### `check`

- 什么时候调：Tasker 交回交付文件（实现完或修完）后；用户跳过了实现、改为人工实现时，改完后也用它；用户跳过 `check` 时仍要调用一次，但只收集材料。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`，以及交付文件——以下三选一：`resultPath`（绝对路径，必须在 `<sliceDir>/results/` 下、且是 `.json`）、`implPath`（同一份交付文件的另一个名字）、`receipt`（Tasker 交回的 JSON 回执，路径取里面的 `artifactPath`）；人工实现或跳 check 时不需要交付文件。可选 `findingsPath` 加 `findingsSha12`（修复轮传本轮修复清单的路径和指纹，只收正好是本轮那一份）、`userOwned`（用户确认是自己的范围外改动，必须同时给 `userQuote`）、`run_in_background`（编译和测试放到后台跑，跑完通过任务通知回来）、`full`（末次全量验收：忽略命令上的 `paths` 范围过滤，重新跑一次完整验证；不覆盖用户跳过的编译 / 测试）。
- 返回什么：通过时给 `checkFile`、patch 文件数与增删行数；不通过时给 `checkFile` 和失败原因列表；两种情况都带 `handoff`（`role` 是 `tasker`，指向这次留下的检查文件）；后台跑时先返回 `jobId`、`handoff` 是 `null`，结果随后从任务通知里来；需要用户决定（要补范围、要改契约、文件已经开在别的 CL 里）时返回 `needsUser`，Slice 停在等你决定。patch 和其他模块改过的文件重叠时给 `otherModules` 和一行提醒，不影响判断。新片修复轮还会记录结构化观察值：工作区 `tests` 里标了 `observations: true` 的命令按行打印 `SLICE_OBSERVATION {"input":...,"actual":...}`，插件采集、限量和限长，不执行命令数据。
- 验证命令怎么省：工作区 `build` / `tests` 的每条命令可以带 `paths`（能确认本轮改动不命中就不跑，重命名两头都算；未配或无法可靠判断改动时全跑）、`parallel`（只用于同阶段内确实互不依赖的命令）、`reuse`（只在输入、环境、命令和检查快照都能证明一致时复用上一次结果）、`inputs`（额外参与一致性判断的确定性文件）。`external: true` 的外部编译或测试照旧按证据登记，不由插件执行；Designer 新塞的命令不会被执行，命令名对不上就只当参考。
- 跳 check 或没有基线：用户跳过 `check` 时只收集当前真实差异（有基线用已有快照，没有就只读当前改动），记 `skipped: true`、`passed: null`，状态"可审查"，不跑命令、不是通过；没有基线（用户跳过 `baseline`）时走只读收集，记 `unbased: true`，只给真实文件和 patch 指纹，不造提交、不声称差异归属或编译测试结论。这两种情况报告和审查都按"没验证"写，不能填成已通过。
- 下一步：通过就调用 `review-render`；跳 check 后状态是"可审查"，同样调用 `review-render` 审真实改动。不通过时按新旧片分开：新片返回 `sentBack: true` 和 `dispatchHint.transport: 'continue'`，用 `send_message` 打回当前执行者（正式修复轮里是当前 Fixer；同一个执行者最多退回两次，第三次 `sentBack: false`，停下说明、不再派；`list_agents` 里找不到续聊对象时停下说明「这次续聊对象不在了」，不换人、不新派）；旧片把 `checkFile` 路径用 `send_message` 发给同一个 Tasker。改完都重新 `check`。
- `resultPath`、`implPath`、`receipt.artifactPath` 是同一份交付文件的三个名字：任选一个就够，也可以同时传；同时传两个以上必须指向同一个文件，指向不同文件会被拒绝。重新规划过的模块（第 2 代起）只接受带回执的交付，而且回执里的 `taskBookSha12` 必须是本代任务书指纹（见 `replan`）。传了 `receipt` 就按完整回执核对（`role` 要是 `tasker`、指纹要和磁盘字节一致、`taskBookSha12` 要和这次的任务书对上）。
- 收件和打回都动看表：这次收件按 `role` 加 `part` 清掉 Tasker 的那条看表并取消它的到点提醒；不通过把活打回 Tasker 时，打回本身也是一次派发，会建一条新看表并安排新的到点提醒，超时后照样在返回最前面插 ⏰ 横幅并带 `overdue` 字段（见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节）。
- 设计带 `requirements` 时，交付文件的 `requirementEvidence` 要为这一轮到期的每一条各给一条记录：`id`、1 到 4 个 `locations`（`path` 加 `kind`，`kind` 写 `changed` 或 `existing`，可选正整数 `line`）、必填的 `verification`，换成等价实现时再用 `equivalent` 写清实际入口和原因。漏项、重复、未知或者还没到期的编号、格式不对、越界路径、位置不在这次改动里、行号对不上、`existing` 却改过或不在范围内，都会写进失败原因，这一次不跑编译测试也不交审查。
- 逐条证据对着这次检查的快照核对，不按交付清单的自报：`changed` 必须真的出现在基线和这次快照的差别里，删除的位置看基线、其余看这次快照；`existing` 必须是没改过、在确认范围内、这次快照里确实有的文件。读不出来的位置写「无法从该快照确认该位置」，不会改去读会变的工作区，行号只证明位置存在，不证明那一行的业务含义。只有 `frozen` 里的路径和实际改动互查：新增、删除、移动或改内容都算检查失败；`boundary` 那一类由 Reviewer 核实。
- 交付文件的位置要对得上当前这一段：必须是这一段任务书写的实现交付文件，或者这一段修复轮任务书写的修复交付文件；审核后重检时这两个名字都照旧接受，不需要把修复交付改名。同一份字节如果已经回答过更早的段，换个文件名或放到本段指定位置都不算本段的交付，要按本段重新交。
- 检查通过时，这一轮的检查条目会带上被核对的设计 JSON 指纹、这一轮的段和被核对的编号；逐条证据的正文仍以交付文件为准，检查记录里不再存一份。只登记通过的那一轮，没通过的那次不标成已核对。
- 交付文件还可以带 `designConflicts`（最多 8 项，`{ id, reason, path? }`，`id` 必须是这次设计里的编号）：这只给 Lead 看，不单独让流程停下、不改变检查结论、也不传给 Reviewer。写坏的那几条会被忽略并给出提示，同一次交付里的范围或契约停止照旧生效。
- 下一步：按上一条的新旧片方式走；交付要求或冲突记录有问题时先改交付文件，再重新 `check`。
- 仓库里有模块目录时还有几条额外前提：交付清单里不能点名模块自己的路径；每个模块目录都得仍被按目录忽略、没有被暂存、也没进当前提交。这个忽略规则由 `init` 在项目内建模块时自动写进仓库自己的 `.git/info/exclude`（写 `/AIOut/<模块名>/`，已有等价规则就不重复写，然后当场复核一遍；不改项目的 `.gitignore`），之后只要那条规则或等价的 `.gitignore` / 全局排除文件还生效就算数；P4 工作区没有可写的忽略文件，改查 `p4 opened` 里有没有打开模块自己的路径。以前留下的基线、上一次检查的快照或审查引用的快照如果已经混进了模块文件，`check` 和 `review-render` 会直接拒绝并说明是哪几条路径。检查阶段不会替你改写已有快照、取消暂存或补忽略规则；按提示修好后重新 `check` 即可，被拒绝的那次不算一次检查。

### `review-render`

- 什么时候调：`check` 通过后，要派 Reviewer 时；第 2 轮起可传 `full: true` 强制全量复审；上一轮审查、核实或修复被用户跳过、这一片还有下一段时，也用它接下一段实施（不会重新派 Reviewer 审这一段，也不会把未解决项当成通过）。恢复段完成核实和必要复核后也在这里显式继续下一段，但只有用户明确要求继续时才调。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；可选 `full`（布尔）。
- 返回什么：审查材料包路径、`taskBookPath`、`sha12`、`handoff`（`role` 是 `reviewer`，指向本轮任务书）、`codeReview`（`{ reviewPath }`，内置 Reviewer 要写的审查结果文件）、`dispatchMessage`、`dispatchHint`、`resultPath`、本轮生效档位 `tier`、基准档位 `baseTier`、定档理由 `tierReason`、`convergenceReminderMinutes`、审查范围（全量还是只看增量）和原因；`dispatchHint` 的工具按 `subagent_reviewer` 约定自动找（设置里 `subagentTools.reviewer` 可覆盖，都没有才是 `subagent`）；它里面的模型和推理档位来自插件设置里该档位的配置，`route` / `effort` 留空时才跟 reviewer 角色，这一档的路由同时用于返回文字里的摘要和 `dispatchHint`，两处说的是同一个模型。那个工具实例支持按次选模型、且这条路由在当前会话允许时，就把有效路由和推理档位作为参数传下去；否则以该实例的 `agentOptions` 为准（回落普通 `subagent` 时继承父会话模型）。被拒时停下说明，让用户去 profile 的 `subagent-model-selection-settings.config.allowedModels` 确认这条路由或新开一个会话，不要换成别的模型。Reviewer 开着外部 CLI 时改给 `externalDispatch`（`cli` 和 `args`）、`codeReview` 是 `null`，把 `args` 原样交给 `external_agent_run`，返回的 `resultPath` 再交给 `review-ingest`。外部审查用完整模型 id，不传内置的推理档位和分档模型。任务书里必读只有审查材料包；用户设定的审查标准（设置项 `reviewStandard`，默认 `docs/review/review-standard.md`；读不到就标注「缺失，请报告这个路径」，让 Reviewer 报给你）、代码编写标准 `docs/coding/standard.md`、共用审查规则全文和侧重文件原文都列成按需查阅的绝对路径，只在材料包确实答不了某个具体问题时才打开。派出（含重派）时会在 Slice 上写一条按 `part` 加 `round` 认人的 Reviewer 看表并安排到点提醒（外部 CLI 派发不安排），交回后由 `review-ingest` 清掉这条并取消提醒，超时提醒见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节。
- 生效档位怎么算：以 Designer 给的基准档位（`design.reviewTier`，没写就取侧重文件的默认档位）为起点，按顺序套三条规则：实测补丁触及公开接口、头文件或共享布局时升一档且本轮不再下调（high 封顶，所有语言一致，第 1 轮也算；公开头文件只改路径、内容不变的纯改名同样算触及接口）；第 2 轮起只审增量、没有升级成全量且没有触及接口时降一档（light 为底），只降一档；其余保持基准档位。全量轮也会对整段补丁做一次接口判断（线性扫描），所以首轮也能升档。`tier` 记生效档位，`baseTier` 记基准档位，`tierReason` 是一句给人看的理由；老审查记录没有 `baseTier` / `tierReason` 时按 `tier` 当基准、理由为空照常读。
- 生效档位决定什么：派发核对和 `dispatchHint` 用这一档的 `reviewTiers` 路由与推理档位；材料包的档位说明段、规则供给密度（轻档侧重要点每节最多 3 条、参考关注要点只列问题）、探索上限（轻档 1 层 10 次、标准档 2 层 25 次、高档 3 层 50 次）和合法交卷口径都从同一张三档表生成，内置与外部两条通道的文字逐字相同。
- 材料包自带这一轮要用的规则：共用审查规则（`lib/slice-module/focus/common.md` 的角色和边界、结论分级、必须修、不报什么、输出五节原文，检索约定只给一句话和路径）、薄通用核心规则、改动文件真正命中的侧重文件里的要点（最看重、明确不追求、分级示例、需要的证据），以及命中语言的核心规则。运行时与编辑器两个领域的规则只放命中的那一侧：只改编辑器文件的一轮不出现任何运行时侧重的要点和检查项，混合改动时每个侧重的要点各自标明适用文件。插件自带的三份语言标准都按核心规则内联；项目自定义语言标准插件只能内联一句摘要，仍列为必读。新片的完整材料包（包括强制全量和风险升档的复审）还会附上一轮根因包和冻结验收用例，已关闭问题只列结论、不当新问题重报，并写明只按原目标+直接回归审、不扩大到全片或全库。共用审查规则文件缺节、侧重文件格式不对或补丁读不出时直接报错，不写材料包、不写任务书、不改 `module.json`，也不占派发预算。
- 必填清单只有三类：设计稿里的风险、这一段已启用的编号要求、改动文件命中的非通配检查项（`[*]`、`[**]`、`[**/*]` 这类通配检查项不算）。通配检查项放进材料包「参考关注要点」，不要求逐条作答，也不计入 `checklistSize`；`review-ingest` 按渲染时登记的条数核对。增量轮的材料包同样内联规则，必填清单仍为空，上一轮问题照旧在 `previous` 里逐个编号回应。
- Reviewer 开外部 CLI 时：模型沿用 `externalAgents.reviewer.model`，推理档位只按生效档位自己的配置走——`reviewTiers.<档位>.effort` 非空时写进 `externalDispatch.args.effortLevel` 并登记在同一条派发记录里（为空时不回退内置 reviewer 的推理档位，args 里也没有这个字段），运行前核对时像核对模型一样核对它，Lead 改过或删掉都会拒绝启动；为空时参数里没有这个字段，和以前逐字一样。AntiGravity 不接受 `max`，这一档是 `max` 时明确改用 `xhigh` 并在返回文字里写明，其他不支持的取值直接停下说明；没有 `effortLevel` 字段的旧派发记录照常能执行和收件。
- 增量材料包怎么生成：第 2 轮起只看增量时，先查改动函数在别处被谁调用。预查默认 4 路同时查，整轮最多约 25 秒、单个函数最多 8 秒；超时、没进索引、命令或索引不可用的函数都会在材料包第 3 节逐条写明原因，没轮到的函数写明总超时上限和手动复查提示，不会悄悄当成没有调用方。
- 机器 Patch 与人审 Patch 怎么分：机器 Patch 仍完整记录所有实际改动，路径、字节、指纹和完整性检查不变；全量与增量审查另写一份人审 Patch，返回和审查记录里的 `humanPatch` 各带 `path`、`sha256`、`patchStats`、`sourcePath`、`sourceSha256`、`omittedFiles`。文件清单、增删行和规则命中都按人审内容重新计算，来源机器 Patch 仍可追溯。旧审查记录没有 `humanPatch` 时按旧格式读取，不把机器指纹当成人审指纹。
- P4 自动 `.meta` 的省略边界：只省略范围内代码文件或已确认目录的自动配套 `.meta`；设计范围或编号要求直接点名的 `.meta`、配套对象无法确认的 `.meta` 和其他非代码文件都保留，Git 工作区不做这项过滤。重命名要新旧两侧都符合才省略整段。纯自动 `.meta` 增量过滤为空时，人审 Patch 是空文件，材料明确写「无人审源码差异」，同时保留机器 Patch 与快照的核验关系，不能当成机器无改动。
- 审查材料里的产品上下文怎么折叠：审查包只折叠过长且未修改的产品上下文，每一处加减都保留。涉及调用关系、控制流或证据不够时，按路径取回原始整函数再看，不靠折叠后的片段下结论。材料怎么折叠都不改机器 Patch 和人审 Patch 的原始字节，归档和指纹仍按原文件算。
- 什么时候改看全量：改动碰到公开接口、头文件或共享数据布局（结构体、宏、类型定义、Shader 的 `cbuffer` 和资源绑定、C# 的布局特性、JS 的整体导出）时，按严格口径改看全量；只能靠调用方确认影响面的关键接口函数查不到调用方、调用方超过 10 处或者关键接口函数超过 20 个时，也改看全量。只改普通内部函数、函数调用行或测试文件时保持只审增量，普通函数没进索引或预查超时不会再把这一轮误升成全量。
- 审查停在 `reviewing`、这一轮还没收到结果时，可以再调一次 `review-render` 同轮重派，内置和外部两条通道都支持：沿用原来的段、轮次、材料包、生效档位和团队任务，重新生成任务书并刷新看表与提醒，返回 `redispatch: true`，每次占一次派发预算。重派不重新计算档位：内置用首次派发登记的路由与推理档位（设置改过也不跟着变）；内置替换时先把上一轮 Reviewer 认领的团队任务收尾并重新打开，让新的 Reviewer 能认领；新的 Reviewer 会拿到一个带派发编号的新子智能体名字（同名子智能体在同一个 Lead 会话里起不来），任务书和结果文件也换成这次派发自己的，旧 Reviewer 没交回的结果不会被当成这一轮的答复。换 Lead 会话重派时只在当前会话自己的任务板上重建这一轮的任务，不去查也不去改旧会话的任务号。同一轮不能换交付通道：第一次走外部 CLI 就继续走外部、第一次走内置就继续走内置，要换通道请重新 check 开新的一轮。外部仍然用本轮首次登记的外部模型，若设置里的 `externalAgents.reviewer.model` 已经和登记值不一致，会在写任何文件、扣预算之前直接报错，提示恢复原模型或重新 `check`。外部 CLI 在 Claude 与 AntiGravity 之间切换但模型一致时可以重派，推理档位按本轮首次派发登记的原始 effort 对新 CLI 重新映射（AntiGravity 把 `max` 换成 `xhigh` 并留痕，不支持的取值报错）；外部推理档位只取生效档位自己的 `reviewTiers.<档位>.effort`，不会回退内置的 reviewer 推理档位。任务书按首次渲染记下的规则来源重建，不受之后改设置影响。代码或检查变了要先重新 `check`，不能跳过检查重派。
- 复审触发前先算机器资格（新片）：修复后的检查、冻结用例和改动范围决定下一步——测试 / 接口变动、范围扩大、未绑定、需要独立复核时不能机器通过；全部合格时直接收口，不再派 Reviewer、也不要求再调 `review-verify`（单段或末段进 `report`、多段按返回接下一段）；部分通过时机器关掉已过项，只把剩余项和直接回归交 Reviewer 定向复核（同段可复用就续聊）。
- 下一步：内置 Reviewer 按 `dispatchHint.transport` 派发——`'continue'` 用 `send_message` 发给 `dispatchHint.name` 续聊，不换模型和档位；`'new'` 把 `dispatchMessage` 原样交给 `dispatchHint.tool` 指定的工具实例（按约定找不到实例时才是 `subagent`）。Reviewer 交回后调用 `review-ingest`。

### `review-ingest`

- 什么时候调：Reviewer 交回审查结果后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`，以及审查结果文件——以下三选一：`resultPath`（审查结果 JSON 的绝对路径）、`codeReview`（`{ reviewPath, sha12? }`，审查结果文件的另一个名字，带了指纹就要和磁盘字节一致）、`receipt`（Reviewer 交回的 JSON 回执，路径取里面的 `artifactPath`，`role` 要是 `reviewer`）。`resultPath`、`codeReview.reviewPath`、`receipt.artifactPath` 是同一份文件的三个名字：任选一个就够，也可以同时传；同时传两个以上必须指向同一个文件，指向不同文件会被拒绝。
- 返回什么（新片）：收件后插件按规则判定并返回下一步；有阻塞时把问题记成 `verifying` 并返回核实标识，**不会在这一步直接开修复轮**，下一步是用 `review-verify`（不带 `verdicts`）消费 Reviewer 的结论；没有阻塞时进报告或按返回接下一段。收件成功后照旧按 `role` 加 `part` 加 `round` 清掉这一轮 Reviewer 的看表并取消提醒。
- 返回什么（旧片）：各级问题数量、问题编号、`handoff`（通过时 `role` 是 `reviewer`、指向这轮结果文件）、下一步（逐条核实、进入报告、还是停下等用户）；有 🔴 或必须修时给一张核实清单（见下一条）。收件成功后按 `role` 加 `part` 加 `round` 清掉这一轮 Reviewer 的看表并取消它的到点提醒，别的轮次、别的角色不动。修复清单的 `findingsPath`、`findingsSha12` 和 `implPath` 改由 `review-verify` 判定还有要修的项时给出。
- 重新规划过的模块：内置 Reviewer 的结果必须带回执，且回执里的 `taskBookSha12` 要等于本轮本代任务书的指纹；外部审查沿用宿主凭据，不受影响。外部审查还要求：`resultPath` 必须是当前这次派发成功返回的那个文件，同一个目录同一个文件名，不接受复制件、子目录副本、链接或旧的 `results/` 文件；发起这次派发的会话没变才收，换了会话要重新 `review-render`。插件核对派发编号、任务书指纹、宿主写的收件凭据、当前段和轮次，并检查工作区是否还和最后一次检查一致。核对通过后走同一套问题校验和分类，结论、计数、修复轮、下一段和任务板都按原规则处理；不通过就什么都不写。团队任务没标上时返回里写明原因，再调用一次 `review-ingest` 只补办那个任务。
- 外审结果文件的 Schema 比内置通道宽：`triggerPath`、`failureCondition`、`continues`、`whyNotClosed` 已经不在必填项里，`entry`、`reachability` 也不再限定枚举。判据缺失的条目不再整轮拒收，而是和内置通道落到同一个疑问分类器上——缺 `triggerPath`、`failureCondition` 三要素不齐、没显式给出 `continues` 的 🔴 或必须修项照样只当疑问、不开修复轮；`entry` / `reachability` 写了别的值也不拒收，只在核实清单里标出来。
- 上面这段放宽有个例外要记清：类型约束还在。外置通道里 `triggerPath`、`whyNotClosed`、`entry`、`reachability` 必须是字符串，`continues` 必须是字符串或 `null`，`failureCondition` 必须是对象；写成数字这类对不上的值会被宿主 Schema 直接拒收，走不到疑问分类器。内置通道对 `failureCondition`、`continues`、`whyNotClosed`、`entry`、`reachability` 的类型错误是照收的（当疑问或线索处理），只有 `triggerPath` 不是字符串时也会退回整轮。所以「两条通道一样宽」只在判据缺失这件事上成立。
- 每条问题要带的字段：`entry`（这条问题从哪个真实入口进来，五值见 `docs/review/review-standard.md` 第 4 节；它只当核实时的入口线索，不决定开不开修复轮）、`reachability`（这条分支走不走得到，四档见 `docs/review/review-standard.md` 第 4 节；阻塞项要写，缺了不拦它进核实清单）、`failureCondition`（`when` 触发条件 / `actual` 实际表现 / `expected` 期望表现，三要素缺一不可，要能判真假，只写「存在风险」「理论上可能」的不算）、`continues`（这条是不是前面某一轮同一个洞的延续，不是延续就写 `null`，不能省略这个字段）、`whyNotClosed`（`continues` 点名了编号时必填，写清上一轮那次修复为什么没堵住这个洞）。降级口径：🔴 或必须修项缺 `triggerPath`、`failureCondition` 三要素不齐、或者没有显式给出 `continues` 的，一律按疑问处理——只写进结果，不开新修复轮；`reachability` 不在这个口径里，缺了或写错只让清单那行显示「审查者没写可达性」，不影响这条算不算疑问。
- 旧片有 🔴 或必须修项时停在 `verifying`，不直接开修复轮：插件把 Slice 置成 `verifying`，不扣派发次数、不写修复任务书、也不派修复，返回一张核实清单，逐条列出这一轮要核实的阻塞项——编号、级别、审查者原话、影响、`failureCondition` 三要素、触发路径、`entry`、`reachability`（缺了或不在四档里时照样进清单，那行显示「审查者没写可达性」）、`continues`（这一项点名了已经关闭的问题时，清单里写明「接的是已关闭的 X，多半是老洞换个说法——复现不了先判 `unverified` 保留，有反证才判 `refuted`」）。清单是给 Lead 实测用的线索：去跑命令、构造输入、读代码，看这条在现实中到底会不会发生。没有 🔴 或必须修项时照旧置 `reviewed`。
- 旧片的 `entry` 缺失或不在五个值里、`reachability` 缺失或不在四档里，都不另设停下：它们只进核实清单，要不要修由接下来的实测决定（`review-verify` 的写法见下一个动作条目）。
- 其他停下照旧：派发预算用尽（`budget`）、争议两轮（`dispute`）、要改契约（`review-contract`）三种和以前一样；修满轮次（`fix-limit`）这一步不会再出现——每条阻塞项都得先有本轮的实测结论，读修复轮上限的动作因此落在 `review-verify` 和 `resolve` 上。
- 旧片的新提出阻塞项、或者 `continues` 指向一条已关闭问题的（原来叫 `same-root` 停下，这个停下已经取消）：这一类不再停下，照常进 `verifying` 的核实清单，那行写明「接的是已关闭的 X，多半是老洞换个说法——复现不了先判 `unverified` 保留，有反证才判 `refuted`」，由 Lead 实测决定，不自动开修复轮，也不问用户。
- 查不清的怎么交：Reviewer 按合法交卷口径写 `unknown`（有些结论拿不到）或 `unverifiable`（材料不足、环境不允许验证）时回执照常收，原始摘要和 `issue.questionReason` 都保留进报告和待办；这类不是自动阻塞项，不会因为写了就开修复轮，也不会被当成没有。旧片用户跳过 `verify` 时不再调用 `review-verify`：单段或末段没核实的问题转到"可报告"并写进报告；多段 Slice 还有下一段时保留未解决项，经 `review-render` 接下一段实施，不能直接去报告。
- 下一步（新片）：有阻塞就调 `review-verify`（不带 `verdicts`）消费结论；开修复轮后按 `dispatchHint.transport: 'new'` 把 `dispatchMessage` 交给新 Fixer，修完 `check`、`review-render`；没有阻塞就进报告或接下一段；停下的按返回说明交用户。
- 下一步（旧片）：有 🔴 或必须修项时状态是 `verifying`——先逐条实测核实，再用 `review-verify` 交回每条结论和证据（实测办法见 `docs/module/lead-guide.md` 第 6.5 节）；还有 `confirmed` 的项才开修复轮；没有 `confirmed` 时（`refuted` / `downgrade` / `unverified` 都算）进 `reviewed`。`review-verify` 判定还有 `confirmed` 的项、开好修复轮之后，把修复任务书用 `send_message` 发给同一个 Tasker（外部审查也一样，修复不走外部 CLI），Tasker 交回后 `check`、再 `review-render`。修复轮里 Tasker 反过来驳某条时，它在交付文件的 `replies` 里答复 `refuted` 并附代码位置或命令输出（`refuted` 的 `evidence` 不能为空，否则检查不通过）；进了 `fixing` 之后不能改用 `resolve` 的 `issueOutcomes` 驳回。进 `reviewed` 就调用 `report`；需要用户决定时写明原因。

### `review-verify`

- 什么时候调：新片 `review-ingest` 把 Slice 置成 `verifying` 后，按返回调它消费 Reviewer 已收件的证据和结论；需要 Designer 技术裁决时也用它派发和收件。旧片在 `review-ingest` 把 Slice 置成 `verifying` 并给了核实清单、Lead 逐条实测完之后。
- 必填参数（新片）：`moduleDir`（或 `module`）、`sliceId`；**不传 `verdicts`**，新片传了会被拒绝。只带模块和 Slice 调用就是继续消费已收件结论或等在途裁决；需要裁决时按返回走——内置 Designer 交回用 `receipt`（裸 JSON 回执，带 `taskBookSha12`、`role` 是 `designer`），外部 CLI 用 `external_agent_run` 返回的 `resultPath`；原人已经停止、确实需要重派时带 `redispatch: true`，刷新任务书和收件凭据。
- 核对什么（新片）：消费已收件的 Reviewer 证据、修复方案和检查快照——普通阻塞开正式修复轮，给修复任务书、修复清单和派发消息（`taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint.transport: 'new'`），并冻结本轮验收用例；同根争议或冲突改为派 Designer，返回可派发内容——内置给 `taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint`，外部给 `externalDispatch.args`；证据不足或预算用尽就停下说明。裁决有回执时核对派发登记、任务书指纹、角色、会话、段、轮和检查快照，外部还核对宿主收件凭据和文件指纹，返回裁决结果和下一步。
- 限制（新片）：每段至多一次；第二次、`A1` 或总派发预算不足时返回 `needsUser` 和说明，不开第二次裁决；旧派发、旧快照和过期结果交不回来。
- 必填参数（旧片）：`moduleDir`（或 `module`）、`sliceId`、`verdicts`（`[{ id, result, evidence }]`；`id` 是核实清单里的问题编号；`result` 四选一——`confirmed` 复现了、确实要修；`refuted` 有反证、确实不成立，才关掉；`downgrade` 能复现但后果不严重、降成 🟡 且不再是阻塞项；`unverified` 测不了或条件不足、无法证明也无法否证，问题保留、记进模块待办并在报告里明示；`evidence` 必填且不能是空串，写实际跑的命令和输出，或者代码位置）。
- 核对什么（旧片）：Slice 必须停在 `verifying`；`verdicts` 必须正好覆盖这一轮的核实清单——缺一条、多一条、编号重复都直接报错，一条结论都不记。已经交出结论的项不用再交一次，只需给还没有结论的那几条（全都有结论时不传 `verdicts` 也能调）。黄色必须修不会再被普通黄色自动待办规则提前关闭；旧清单里只有能由编号、段、发现轮和关闭时间证明属于这次误自动关闭的红色或必须修项才重开；较早轮次的结论不顶替本轮结论，本轮已有合法结论的项不要求重交，残缺或非法结论按记录有歧义拒绝。用户明确转待办或否决的结局不改；旧轮 `fix` 只保留用户曾要求修复的记录，不阻止有确凿自动关闭证据的问题重新核实。重开后的有效结论会同步处理原自动待办：确认要修或驳回的条目移出当前待办并保留处理历史，降级或未核实只保留一条最新待办。
- 落结论前先确认工作区还是被审的那一版（旧片）：插件再比一次工作区，和最后一次 `check` 对不上就拒绝这次核实，并当场作废这一轮的审查记录和核实清单（这一轮的问题一并关掉，结论记 `invalidated`），状态按最后一次 `check` 的来源回到 `implementing`（那次 `check` 来自修复轮则回 `fixing`）。重检路径写在报错里：让 Tasker 把改动重新交回来 → `check` → `review-render` 开新的一轮，不要拿旧清单交结论。
- 预算不够不丢结论（旧片）：结论先写进问题记录，再去看派发额度。额度不够时结论照样留着，只把待核实清单收窄——`verify.issueIds` 清空并标 `pendingDispatch`，Slice 停在预算停下；用户同意加次数后用 `resolve` 回到 `verifying`，再调一次 `review-verify` 就只用补还没结论的项，已经交过的不会再问一遍。已经关掉的问题不会被后来的结论改写：用户判 `backlog` 或 `user-rejected` 关掉的那条，即使本轮的结论是 `refuted` 也不会变成 `refuted-by-verify`，它保留用户给的结局。`unverified` 是保留不是驳回：问题保持未结束、进模块待办，不能当成通过，也不能拿「复现不了」当证伪。
- 返回什么（旧片）：每条结论的结局和还剩几条要修；还有 `confirmed` 的项时当场开修复轮——扣一次派发次数、写修复清单和修复任务书，给 `findingsPath`、`findingsSha12`（这轮修复清单和它的指纹）、`implPath`（Tasker 应该写的交付文件）、`taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint` 和 `handoff`（`role` 是 `tasker`、指向修复任务书），Slice 置为 `fixing`；没有 `confirmed` 的项时（驳回、降级或未核实）这一轮算过，Slice 进 `reviewed`，`handoff` 是 `reviewer`、指向这一轮的审查结果文件。这一段后面还有下一段时，返回的是下一段的实现任务书和派发消息。开了修复轮（或交出下一段）就是又真的派给 Tasker 一次，会写一条新的 Tasker 看表并安排到点提醒，超时提醒见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节。
- 停下（旧片）：修满轮次（`fix-limit`）只在每条阻塞项都有本轮结论之后才判定，预算不足也先留住结论再停；两种情况都不开修复轮，等用户决定。
- 下一步（旧片）：开了修复轮就把 `dispatchMessage` 原样发给同一个 Tasker，交回后 `check`、再 `review-render`；进 `reviewed` 就调用 `report`；还有下一段就按 `dispatchHint` 派下一次实现。恢复段的补办不一样：核实和必要复核完成后先停在该段，用户明确要求继续时才用 `review-render` 衔接下一段，不会在这一步自动派发。

### `review-recover`

- 什么时候调：多段 Slice 的上一段跳过 `verify`，插件已经进入相邻下一段的 `implementing`，用户又明确要求返回补做核实。`userQuote` 必须写明当前段尚未开始实施、相关 Tasker 已停手。只能返回相邻上一段，不能指定任意目标段、问题编号、路径或强制开关。
- 什么情况下拒绝：当前段已有有效交付（包括还没收但可识别的交付）、在途或已有检查、审查记录，或者段与轮的旧记录无法唯一证明相邻关系时直接拒绝；还有生效的跳过规则时也拒绝，先按用户授权 `unskip`。拒绝时不改模块状态，也不取消提醒。
- 工作区没再变过：恢复上一段原来的待核实清单，状态回到 `verifying`，下一步用 `review-verify` 交结论。旧记录中只有能由编号、段、发现轮、关闭时间和自动待办写入记录共同证明是插件误关的红色或必须修项才重开；普通黄色、用户明确转待办或否决的结局不改。恢复后又发现工作区已变时，旧核实结论和旧轮次作废，但恢复编号保留，插件生成独立恢复任务书并转到可交付的重检状态，不会回到没有新凭据的普通实现状态。
- 工作区已经手工修过：状态回到上一段的 `implementing`，插件另写一份独立的恢复任务书。写这一段的新交付 JSON 时，顶层 `recoveryId` 必须填动作返回的恢复编号，再带 `resultPath` 和这次相同的 `userQuote` 调 `check`，然后正常 `review-render`、收新审查并核实。Tasker 交付则必须在回执里带这份恢复任务书的指纹；缺指纹的旧回执不收。旧交付即使换路径、只改格式，或被撤回派发换了说法，也不能冒充新交付；用户原话或“现在不复现”不能代替构建、测试、交付、快照检查和必要复核，也不能据此把旧问题判成已修或驳回。恢复要求的这一轮审查不能再用后来登记的 `review` / `recheck` 跳过规则省掉。
- 保留什么：基线、检查和审查历史、问题身份与旧结论、后续段定义、已用额度都保留；只清掉被撤回派发的看表、对应提醒和现役收件资格，任务书及历史文件不删。提醒取消失败会在返回里明示，不回滚已经完成的恢复。这个动作不改工作区，不调用 `revert` 或 `replan`。
- 返回什么：`fromPart`（撤回的当前段）、`recoveredPart`（返回的上一段）、关联审查 `round`、当前 `status` 和 `next`；需要新交付时还有 `recoveryId`、独立恢复任务书 `taskBookPath` 和它的 `sha12`。`handoff` 为 `null`，不派下一段。恢复形成的待续记录绑定当时的检查编号、快照提交和审查轮，而且该轮必须已经收件并与当前检查同版本；读取既有标记时会重新计算当前授权，不直接信任已保存的 ready 字段。此后又重检出另一版本时，旧待续会撤下，必须先完成新版本审查。恢复段还没有同版本的有效审查时，预算停下不会消费跳过修复，需先给 Reviewer 加额度。`resolve` 晚些时候创建的核实清单也能按相同的段、轮和实际跳过事件恢复，不要求清单与审查收件同刻。用户明确要求继续时再调 `review-render`，这时才生成下一段的新任务书并计数。

### `resolve`

- 什么时候调：Slice 停在"等你决定"（`blocked`）、用户给出处理意见后；或者它没停下、但依赖的 Slice 已经退回/放弃而用户决定不等它们时（见下面"依赖豁免"）。要驳回旧片的问题不走这里：核实时用 `review-verify` 判 `refuted`；新片的问题结论由 Reviewer 和插件给出，用户要否决或转待办时用这里的 `issueOutcomes`。修复轮已经开起来（Slice 是 `fixing`）时走修复任务书里的 `refuted`（见 `review-ingest`）。
- 依赖豁免：下游 Slice 的推进动作（`design-ingest`、`design-confirm`、`check`、`review-render`、`review-ingest`、`review-verify`、`report`，以及隔离练习里 `delivery-attempt` 的 `register`）会先核对依赖；依赖已经退回或放弃、又没被豁免时直接拒绝并说明。`register` 在入口和写回时各核对一次，期间被撤回的依赖也会停下这次登记。`delivery-attempt` 的 `started` / `receive` / `cancel` / `reconcile` 不因依赖被拦：它们只给已经登记的尝试收尾或核对，不再新开派发。和用户商量后，用 `resolve` 记下"这一片不等那些依赖"（`userQuote` 必填），返回 `waived` 列表；接着原来的下一步就能继续。依赖还在交付中的不能这样豁免。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`；可选 `issueOutcomes`（`[{ id, outcome }]`，`outcome` 三选一：`fix` 要修，`user-rejected` 用户否决这条，`backlog` 转进模块待办；后两种都把问题关掉，`backlog` 另外记一条待办）、`addFixRounds`、`addDispatches`（非负整数，给这个 Slice 加预算）。停下时用 `issueOutcomes` 表态：`user-rejected` 判定这条不成立、把问题关掉，`fix` 判定还要修、接着开修复轮。
- 返回什么：解除停下后的状态，以及下一步（继续修、进入报告、或者再次停下并说明原因）；开修复轮时给 `findingsPath`、`findingsSha12`、`implPath` 和 `handoff`（`role` 是 `tasker`、指向修复任务书）。补发这一次、或者派下一段，都是真的又交给 Tasker 一次，会建一条新看表并安排到点提醒；只把预算加回去、没有真派发的停下不建表。之后超过 `convergenceReminderMinutes` 没交回，动作返回的 `text` 最前面会插 ⏰ 横幅并带 `overdue` 字段（见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节）。依赖的 Slice 被 `revert` 退回、或者被 `abandon` 放弃时，下游的停下也用 `resolve` 解除，状态回到停下前的样子。
- 加预算不等于放行：只传 `addFixRounds` / `addDispatches`、不传 `issueOutcomes` 时，插件只把预算加回去，不会顺势开修复轮。这一轮还没有实测结论的阻塞项会带着核实清单回到 `verifying`——返回 `next: "verify"`、`round` 和 `verifyIds`，下一步是先调 `review-verify` 交结论。内部那个跳过核实的开关（`skipVerify`）只对「这一轮已经实测出结论」的项、或者「用户用 `issueOutcomes` 逐项裁决成 `fix`」的项生效；加轮次、加派发次数都不算对某条问题表过态，所以它们挡不住那几条回去核实。
- 审查重派把派发预算用完的停下另算：它标着这一轮没有收到结果，`resolve` 加完次数后只把状态放回 `reviewing` 并提示 `review-render`，不动审查记录、问题数量和计数。
- `scope`、`contract` 两类停下不能用它：`scope` 停下（改到了范围外的路径）先用 `scope-add` 把路径补进范围，`contract` 停下（要改契约）先用 `decide` 记下用户的决定；`issueOutcomes` 只处理审查相关的停下（争议、修满轮次、派发预算这三种）。
- 下一步：按返回的下一步继续，多半是 `send_message` 给 Tasker 或 `report`。

### `report`

- 什么时候调：审查通过后；审查被跳过或作废时，状态是"可报告"，也用它。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；可选 `style`（不传写完整版，旧模块的默认输出不变；显式传 `brief` 才写短版）。短版只把先要人看的结论和真要注意的项放前面、砍掉非证据叙述和空小节，跳过、失败、未验证、未解决项和证据附录照样写清，不能省略。
- 返回什么：`report.md` 路径、`humanPatch` 和 `handoff`（`role` 是 `lead`，指向这份报告）；报告正文按人看的顺序排好，后面跟这些附录：插件检查发现的问题、审查结果、证据、改动文件、画面证据、手动证据、Tasker 说需要你处理的场景或资产、Tasker 申报的 include 例外、Tasker 自述；设计带编号要求时，证据后面还会多一节按编号交的要求证据。新片报告另有一节「附：复核方式」，按机器验收（只统计显式支持观察值的预配置测试）、定向复核、独立终审、技术裁决、`专家兜底`、未核实、待办分类；有 Designer 裁决结论时逐条列出编号、结论和证据，否则只显示裁决次数。旧片报告逐字不变。正文有用词不够日常时会给出提醒和命中位置。检查被跳过、没有基线、人工实现或审查被跳过时，报告会逐项写明"不是通过 / 没有验证"，不会拿跳过当通过。
- 最终人审材料怎么生成：从最后一次经过指纹校验的完整机器 Patch 重新生成 `report-human.patch`，不复用最后一轮增量。报告里的改动文件清单和增删行按这份人审 Patch 统计，机器与人审的路径和指纹分别列出；省略规则与审查材料一致。最旧记录本来没有机器 Patch 时保持旧格式，不凭空写一份人审指纹。
- 设计带 `requirements` 时，报告另有一节「按编号交的要求证据」：只列这一轮检查真的核对过、并且和那次检查记下的设计指纹和段对得上的编号；每一行的位置由插件对着那次检查的快照核对过，验证那一列是 Tasker 自己写的，和插件跑的编译测试分开列，也不逐条对应。这一节只读最近一次通过检查指向的那份交付文件：先按那一份字节核对指纹，再解析同一份字节；缺项或对不上就停下让重新 `check`。这一段没有到期要求时，那一节直接写「没有要举证的记录」，不把交付数组里的其它内容当证据。
- 跳过或未核实的项：用户跳过的阶段、审查者标了 `unknown` / `unverifiable` 的事项、还没解决的问题都会写进报告的注意项和附录；黄色问题只有明确同根才随阻塞下发，其余默认进模块待办，不自动当成阻塞。报告不是通过证明，验收前把这些如实告诉用户。
- 下一步：让用户看报告，确认后调用 `accept`；报告是跳过阶段写出来的，先和用户说清哪些没做、哪些没核实。

### `accept`

- 什么时候调：用户看过报告并明确认可后；报告被用户跳过时，状态是"可验收"，也用 `accept` 结束这一片。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`；可选 `confirmedItems`（用户亲眼确认的项目）。
- 返回什么：Slice 状态改为已验收；还剩几个 Slice 没验收。验收就是这一片的完成标志，和提交无关。用户跳过验收的片状态是"已结束（未验收）"，`accept` 不接受这种片，也不能把它写成已验收——要结束模块用 `close`。
- 下一步：这就是完成；提交由用户自己决定，插件不催，提交后想留记录再调 `submitted`（可选）；全部验收后可以 `close`。

### `submitted`

- 什么时候调：用户说已经提交（`git commit` 或 `p4 submit`）之后。这一步**可选**：提交不是完成的标志，验收才是，不提交照样能 `close`。
- 必填参数：`moduleDir`（或 `module`）、`userQuote`，以及 `sliceId` 或 `all: true`。
- 返回什么：给 Slice 记下 `commit`（时间、用户原话、那次检查的编号），状态仍然是已验收；插件删掉对应快照引用、保留 patch 和报告；会用只读命令核对文件是否真的进了提交——比对的是从可信基线到检查提交的树差别（改名按"删掉一个、加一个"算），不一致只提示不阻止。批量登记（`all: true`）只处理还没登记过的已验收 Slice；显式点名一个已经登记过的 Slice 会报错说明不用重复。模块结束之后也能用它补登记。
- 下一步：`status` 看剩下没验收的 Slice；全部验收后就可以 `close`。

### `close`

- 什么时候调：用户说模块结束、确认收尾后。完成标志是用户的验收，不是提交：验收过的 Slice 不提交也算完成。
- 必填参数：`moduleDir`（或 `module`）、`userQuote`；可选 `force`（还有 Slice 没做完、但用户明确要结束时传 `true`，插件把这些 Slice 记为放弃再结束，**不动工作区**）、`purgeSnapshots`（`true` 时才删 `.snapshots`）。
- 返回什么：记下关闭时间、用户原话和 `closedWith`（强制结束时列出记为放弃的 Slice 及其来源状态）。用户跳过验收的片（"已结束（未验收）"）算终态，不会被当成没做完，也不会被写成已验收；从没开工的片保持"已排期"，记为没做。**默认保留**模块目录下的整个快照库（之后仍可 `revert` 取证、验收过的片也能补登记提交）；只有传 `purgeSnapshots: true` 才删，删法是先把 `.snapshots/` 改名隔离、再删隔离目录，不会误删之后重启建的新基线。已经结束的模块再调 `close` 只接受 `purgeSnapshots: true`（清理快照库），要重开请用 `replan`。
- 结束后能做什么：只允许 `status`、`close`（清理）、`replan`（重开）、`submitted`（登记用户后来的提交）和 `revert`（按保留下来的快照退回改动）；其他推进流程的动作都会被拒，要求先 `replan`。显式清理过快照库之后，需要读快照的 `revert` 和 `submitted` 会失败——这是清理时明确要放弃的能力。
- 下一步：没有了，模块结束。要重新开始就 `replan`。

### `abandon`

- 什么时候调：用户说"这一片不要了 / 停掉"时。不需要检查通过、不需要提交，也不要求先走完任何流程；它和 `revert` 的区别是**它不动用户的工作区**。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`；可选 `reason`（一句放弃的原因）。
- 返回什么：Slice 状态改为已放弃，记下来源状态、用户原话和时间；清掉这一片的到点提醒、在途检查记录，并把这一片在任务板上的任务标完成。patch、快照、报告和改动都原样留着，之后想退回还能用 `revert`。依赖它、已经开工的下游 Slice 改成等你决定（`resolve` 可以解除，或者也放弃）。
- 下一步：`status` 看剩下的；方向整体变了用 `replan`，直接收尾用 `close`。

### `replan`

- 什么时候调：做了一半方向或计划变了，要重新整理所有 TODO、把模块重新开一遍时。已结束的模块想重开也用它。
- 必填参数：`moduleDir`（或 `module`）、`userQuote`；可选 `title`、`goal`、`nonGoals`、`acceptance`（不给就沿用旧模块里的文字）。
- 返回什么：把旧模块整体归档到 `<moduleDir>/.archive/<时间>/`（旧 `module.json`、`module.md`、`.snapshots`、所有 Slice 目录和里面的任务书、交付、报告、审查记录），然后在**同一目录**建一个干净的新模块：大纲未导入、Slice 编号从第一片重新开始，`replannedFrom` 记下这次重开和归档位置。旧的 D 编号决定、Slice 历史、设计豁免、`once` 和片级的跳过规则随旧模块归档；流程模式、还生效的 `module` 范围跳过规则（新计划的 Slice 继续适用）、`goal` / `nonGoals` / `acceptance` 的文字和 `workspaces` 沿用。插件不碰工作区、不提交、不删证据，P4 的旧 CL 也不动。
- 保险：有后台检查正在跑时拒绝（它会往旧模块写回结果），等它跑完（必要时用 `job_kill`）或者先 `abandon` 那一片；`.archive` 是链接或真实位置不在模块目录里时直接拒绝，一个文件都不动；归档或建新模块中途失败会尽量把旧文件放回原样（原位置已经有新内容的不覆盖），并在报错里说明归档位置；上次重开被中断留下的完整归档会被自动放回。重开后的新模块带 `planGeneration`，内置子智能体名字按代区分（带 `-g<代次>` 后缀），任务书正文也带计划代号，所以指纹跨代不同；**内置交付只收带回执的**，而且回执里的 `taskBookSha12` 必须对得上本代任务书（缺指纹也不收），旧计划留下的 Designer / Tasker / Reviewer 交不回新计划。外部 CLI 通道不受这条影响，仍用宿主写在那次派发里的收件凭据。
- 归档是什么：旧模块的文件只是原样搬进归档目录，里面的 `checkFile`、patch 等绝对路径仍指回原位置，插件不再提供读取旧检查记录的入口；要看旧证据直接去归档目录里读文件。
- 下一步：让 Designer 按新方向重写阶段大纲，然后 `outline-ingest` → 和用户确认 → `outline-approve`；流程模式不是 `C` 时直接 `slice-start` 开始 S01。

### `evidence-add`

- 什么时候调：编译、测试、截图、抓帧这些证据不是插件自己跑出来的时候（比如 Unity MCP 编译、用户手动编译、用户截的图）。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`evidenceKind`（`build` / `test` / `screenshot` / `capture` / `manual`）、`by`（`lead` 转交还是 `user` 手动）；登记编译或测试时还要 `name`（工作区里 `external: true` 的那一项）；`manual` 要 `caption` 和用户原话，截图和抓帧要 `files`。
- 返回什么：记下的证据和它属于哪一次检查。工作区里标了 `external: true` 的编译或测试，只有在最近一次检查上有"通过"的证据才算数：没登记或者登记的是没通过的结果时，`review-render` 和 `report` 会拒绝继续，并点名还缺哪几项。
- 看表和提醒：外部编译或测试没通过会当场把这一次检查判为没通过、Slice 退回 Tasker——这是一次真派发，会写一条新的 Tasker 看表并安排到点提醒；同时作废还在途的审查轮次，并取消那一轮 Reviewer 的到点提醒。派发次数用完、这次退回发不出去时不建看表，只停下等用户加次数。
- 下一步：证据登记齐了再 `review-render`；报告里这些证据会带上是谁给的、用户原话是什么。

### `delivery-attempt`

- 什么时候调：只在宿主显式安装隔离练习适配器的会话里，需要登记、核对或关闭一次交付派发时。插件默认不建这套适配：普通安装既不听派发事件，也不保存任何会话正文，还**没有项目生效授权和原件发布记录的可信边界**；没有用隔离练习装工具、或者这一片没有交付协议记录时，调用会直接报错，不会悄悄跳过；要写交付账的调用在没有授权边界时一律拒绝，收件在没有发布记录时一律按「待核实」留下，不会往记录里写。它只记录交付尝试，不推进阶段，也不改 Slice 状态。模块已经结束（`closedAt`）时它不写任何交付记录；要查状态用 `status`。
- 隔离练习怎么装：只由受信的组合或夹具显式调用插件宿主入口导出的 `installDeliveryPilotHost(ctx, options)`，把要试点的模块目录、它信任的具体工具 definition 对象（或持有这些对象的受信 resolver）、可选的根会话范围和授权判据交给它；它返回的工具选项交给现有工具工厂，返回的 `dispose` 撤掉全部监听。模块目录必须是显式、规范化的绝对路径，适配器不会从派发正文里找模块；工具名只用来定位，真正放行看的是这次调用解析出的 definition 是不是安装时绑定的那一个对象，同名但不是受信实例一律拒。它也不是设置项、环境变量或模型参数，`apply` 默认不装、也不新增监听；没有这个适配时，插件不会自己去听派发事件，也不会替任何一次启动作证。装的时候有一个事件订阅不上就整体失败并撤掉已订阅的监听，部分安装不算适配成功。
- 外部只读通道怎么装：外部 Designer / Reviewer 用同一个受信组合显式调用的 `installExternalDeliveryPilot(options)` 安装：它把选中的模块目录、同步的项目授权判据和宿主会话服务交给外部通道适配，返回的 `toolOptions` 递给切片工具、`externalToolOptions` 递给外部工具，`dispose` 清掉进程内的临时凭据。适配（`deliveryExternal`）同时提供外部发布的来源回答、授权判据和可选的按作业只读记录读取口（`readPublication({ session, jobId })`，只由受信组合提供，不是工具参数）；它不是设置项、环境变量或模型参数。没有它时，新交付协议的首次外部 Designer 开工仍按原来的安全拒绝处理，外部工具遇到指向新交付协议片的派发也会停下，不会退回旧流程，外部派发的交付尝试也登记不了；装适配本身不开放任何新入口，只是把已经存在的外部派发接到交付账上。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`op`。`op` 五选一：`register`、`started`、`receive`、`cancel`、`reconcile`。所有权写账（登记、记启动、收件、取消，以及真要修复记录的 `reconcile`）都先由宿主自己的会话服务（`subagents.rootOf`）确认调用者是自己的根会话，再交给宿主的授权边界：边界按规范化的项目和模块、片、计划代次、交付政策和这一片生效的授权记录，对照实际调用者与实际根判断，子智能体、自报字段或「任意根 + 一句引语」都不能变成有权限。边界缺失、答不出或答成未授权都拒绝；已授权的换会话继续是允许的。
- `register`（登记一次派发）：再传 `taskId`（交付任务编号）和 `requestId`（这次登记的重试键）；可选 `role`、`stage`、`part`、`round`、`taskBookPath`、`taskBookSha12`、`session`、`channel`。登记的会话必须是调用这次动作的会话，参数里写别的会话会被拒绝。任务书的路径和指纹要么都传、要么都不传；传了就先读那个文件核对字节，读不到或指纹对不上都拒绝登记。指纹按文件实际被谁签发来判：插件自己写的内置任务书用它在尾块里签发的语义指纹（`writeTaskBook` 返回的那个），外部任务书用尾注覆盖整份内容的那套规则，没有签发格式的普通文件才按整文件字节；尾块或尾注写了但对不上、以及缺尾注的外部文件都直接拒，不悄悄改按另一种格式放行。记录里同时存签发语义指纹、当时整文件的完整 SHA-256 和签发种类，占资格、下发和收件都核对这两者，旧记录没有完整摘要时按原来的整文件短散列比较。这一片还没有用户授权的原话时不能登记。阶段由服务端按这一片现在的状态推出（设计中记 `design`、实现中记 `implementation`、修复中记 `fix`、审查中按已有规则记 `review` 或 `recheck`、核实中记 `verify`），`stage` 可以省略、省略就记推出的那个；传了就必须和推出的相符，对不上或当前状态不新开派发都拒绝。登记还会按当时的记录固定“输入版本”：有冻结候选用它（并要求它按现在的政策冻结），实施阶段没有候选用当前实施基准（授权补范围后以延长后的现行基准为准，最初的基准留作来源），先设计且两者都没有时用当前契约、本片生效决定、大纲字段和任务书签发指纹组成的论证输入版本；这些都由服务端推导，工具参数填不了，也绝不把论证输入版本叫成实施基准。输入版本不能核对时（比如声称有候选但候选记录坏了、或者别的阶段既无候选也无基准）直接拒绝登记，不降级、不编一个。依赖没交付、或者这一片已经交付/放弃/验收/提交/结束时也不登记；依赖和可派阶段在入口查一次，写回时在模块锁内再查一次，期间被撤回的依赖或变掉的阶段都会停下这次登记（只有 `register` 查启动前提）。插件自己生成 `attemptId`，按当前交付政策里的派发额度原子预占一次，并把这一次尝试唯一的原件目的地（片的结果目录下按计划代次和编号生成）写进记录、随返回给出；编号由服务端发：第一代从 `A01` 起，重新规划后的新一代按模块版本（只增不减）给出比旧计划发过的号都大的新号，所以新一代不会复用旧号，也不依赖 `.archive` 里的归档；修复前登记的旧记录没有这个保证。同一个 `requestId` 重试会拿回原来的编号和同一个目的地、不会重复占额度，内容不一样直接拒绝；同一个任务同时只能有一个在途尝试。返回里的 `dispatchMessage` 是这次派发的规范消息：尝试编号、任务书路径和签发指纹、原件目的地四样都写齐，原样发给子智能体即可。它只是让隔离适配器把这次调用对到登记记录的路由提示，不是权限凭证；适配器仍要核对真实调用者和记录，普通对话里碰巧提到编号或任务书路径不会被当成派发。同片已经有别的交付任务可能在途（记录里的任务还在跑，或者有预占、运行、还没定论的尝试），这次又要登记另一个独立任务时，插件会先按真实调用者能看到的工具表和团队服务核对原生团队任务板和 `send_message`：缺哪一项就不写这次尝试、不占额度，也不会自己把多人协作降成单人。只有一个任务、或者同一个 `requestId` 的重试不查这一步；任务板上有没有标完成，不影响这里的登记和交付结论。
- `started` / `cancel`（记录启动、关闭尝试）：再传 `attemptId`。启动只认宿主给出的运行身份：宿主说明这次派发实际启动时，要同时给出父会话、子会话、运行号（`runId`）、它接受的那条消息的身份，以及这段运行所属的片和计划代次；插件把这组身份和登记记录逐项核对后记在尝试上，缺哪一项都按「不明」处理。隔离适配器在把这次派发交给原来的子智能体工具之前，先在模块记录上占一次启动资格：同一条规范消息再发一次、两个调用同时发、或者换一个适配实例重发，都只有一个能进入原工具，另一个直接拒绝并说明原因；已经占过的资格不会归还，进程中断或答复丢失时也不补发，原工具是否真的启动另看宿主事件。占资格和之后写证据都在模块锁内复核「现在还能不能下发」：项目授权被撤回、当前阶段不再是登记时那一步、依赖失效、交付政策换了版本，或者磁盘上的任务书字节已经不是登记时那一版，都不再交给宿主（请求里和记录里都还是旧指纹也算改过）。适配器随后把宿主在同一调用里发布的子会话、父会话、运行号、接受的消息身份和登记四项对起来，而且必须看见本次获准调用里的那条初始插入、同一子会话又真的领取了同一条消息，才把这组运行记进尝试记录；另一个并行的调用、只插入没人领取、只跟进一条同文消息、或者领取的消息没有本次调用里的插入做凭据，都不算这次启动，保持「不明」。`started`、`receive`、`reconcile` 从这个记录读同一组身份，第一次可信 `started` 才把预占转成已耗并按本号安排提醒。运行身份里的片和计划代次必须和登记的一致，一次运行只属于一个尝试，旧运行不会随重派或重新计划迁到同号的另一个尝试；任务输入里写齐编号、路径、指纹、原件目的地但拿不出宿主消息身份，或者只有一句「已启动」而没有这组运行身份时也一律按「不明」处理，预占保留。启动时间记宿主观察到这次启动的时间，不拿本次调用的时间当启动时间。只有宿主能证明这一次尝试确实没有启动时才释放预占；已经交给原工具却没有肯定证据的一律按「不明」保留，适配器不会因为「没看见启动事件」就答没有启动。已经启动的尝试取消不退额度；已经交回结果的尝试不能取消。关闭时启动不明、预占还留着的尝试，之后再关闭一次会按宿主的新回答重判：证实没有启动就释放预占，拿得出完整运行身份才补记成已耗；已经记成已耗的永不退回。取消、收件和启动用同一套运行身份核对。修复前就在多代计划里登记、又没有写号唯一标记的旧记录可能和上一代同号：这种记录上只写号的 `cancel` 会被拒绝并说明歧义，状态、额度和历史都不动；只读查询、`reconcile` 和按原件身份收件照常可用，要关闭这种旧号请先和用户商量后 `replan`。
- 看表和提醒：正式内置派发在签任务书时只算签书——不写旧看表、不安排旧提醒，也不登记按任务书文字归组的计量；这些只在这条尝试第一次被宿主证实启动、仍在途之后，按尝试编号开始。起算时刻是宿主记录的那次启动时间，间隔按设置里的到点提醒分钟数；设成 0、宿主没有 schedule 服务、拿不到调用者会话、或者这次走的是外部执行时，都不安排提醒，只保留 `status` 里的被动提示，并如实说明原因。同一编号只会有一条提醒，重复记录启动既不会重置起算时刻，也不会多安排一条；重复记录启动本身就是零变更（不涨版本、不重新安排），只有第一次证实启动的那次转换会安排提醒。起算时刻加上设定的分钟数已经过去时，不新建提醒，也不把时刻改成现在，`status` 里照实列为超时。提醒只是到点提醒：插件不会自己重新派发，不会释放或退还额度，也不会宣告一次尝试结束；提醒文案要求先按模块、片、计划代次和尝试编号复核，这一次尝试已经收件、已经取消、已经被替换，或者模块已经换了计划代次时，提醒作废，不要按它行动。
- 提醒记到哪条记录上：安排好提醒之后要把它记进尝试记录，这一步是第二次写入，同样在模块锁内、按写回那一刻的最新记录重新核对：模块和片还没结束、计划代次还是安排提醒时那一代、还是同一个任务下同一个尝试编号、还是同一次宿主运行（父会话、子会话、运行号和消息身份都对上），并且这条尝试记录上还没有别的提醒。任何一项对不上就不记，并把刚建的那条提醒撤回；撤回失败会单独说明，需要人工到宿主的提醒列表里删掉。写回和授权也重新核对：宿主可能在这期间单独撤权，而模块内容一点没变；授权判据由 `delivery-attempt` 以内部闭包交给提醒模块，工具参数改不了它。
- 收件和取消只撤自己那一条：`receive` 成功收下原件、`cancel` 成功关闭尝试之后，只取消这个尝试编号记录里那一条到点提醒，之后把记录里的提醒编号去掉；迟到历史、重复收件、更早尝试的迟到结果都不会撤掉别的尝试的提醒。撤掉提醒后的记录写回用同一套核对（最新的模块和片、同一计划代次、同一个尝试和同一次运行、同一个提醒编号、重新核对的授权），对不上就不写回，旧编号留在记录里也不影响结论。提醒撤销失败（提醒还在）或记录写回失败（提醒已经撤掉、编号没去掉）都会如实说明并分开写，提醒可能还会响一次，到时按编号复核即可；账本已经按这次启动、收件或取消的结果写好，提醒的失败不会回滚它。
- `receive`（收一次产物）：再传 `attemptId`，以及 `receipt`（子智能体交回的回执）或 `resultPath`（产物文件的绝对路径）。先确认这份文件属于这一次尝试：路径必须是登记时写下的那个原件目的地，回执里带 `attemptId`、任务书指纹、交付政策、计划代次时逐项和记录对比，对不上（比如写着另一次尝试或另一代计划）就整份不收、也不挂迟到历史。归属确认后才读原件，而且只读一次：完整回执走现有回执校验（角色、产物格式、任务书指纹），校验用的字节同时算出完整 SHA-256，记账用的就是这一份字节，不再二读；裸路径也按实路径和普通文件规则核对，经链接指到另一个来源的路径不算。两种方式都必须再对上宿主的可信发布记录（同项目同片代、实际绑定的执行和运行、原件目的地、同一份字节的 SHA-256）才收；记录查不到按「待核实」拒绝，记录对不上直接拒绝，都不交付、不转已耗、不写启动时间、不动额度和候选。首次正式收件还会重读登记的任务书，核对签发种类、签发指纹和整文件字节都还是登记那一版；读不到或对不上时先按「待核实」拒绝。收件前还会把登记的输入版本和写回时那份最新记录再比一次：输入已经换过（换了候选、授权补范围移动了基准、或论证输入变了）或者任务书字节改过时，只要这份原件确实属于这一号尝试、来源和字节也核对通过，就按登记时的旧输入版本留一条历史（`lateReceipts` 记原因），不接纳为结果、不改当前候选、不退预占、不撤其他尝试的提醒、也不重新计费；同一份原件重送零变更。认不出归属、错号、错代或来源不明的仍不写。隔离适配器只在已绑定那次运行结束、它自己的收尾消息确实是一份指向登记原件目的地的回执、并且按同一规则读过并核对过文件字节之后，才把这份发布记录写进尝试；判回执身份在读字节之前，只有本号登记的原件、任务书版本、政策和计划代次都对上才去读那一份文件，且只读一次；没有收尾消息、运行对不上、回执指向别处或字节对不上都不写，文件只是躺在目的地也不构成发布记录。收件还要求宿主已经把某次真实运行绑定到这一号：没有同号启动凭据时同样按「待核实」拒绝，等宿主证实后重送原件收一次。已经核实登记过的同号同字节重送从持久记录判幂等、零变更，不再要求易失的发布凭据，也不要求任务书还在；手动放到目的地但宿主没有发布记录的文件不能当产物，也不能挂迟到历史。同一编号换一份字节直接拒绝；已经取消或被替换的尝试只把能对上宿主发布记录的过期回执记成迟到历史，不接纳为产物，字节不同的迟到回执会标明是另一条历史。
- `reconcile`（按记录重建视图）：只带 `moduleDir`、`sliceId`、`op` 可以查整片；再传 `attemptId` 查一次尝试。插件按已经写下的记录重建任务指针和额度视图，并返回 `view`（在途尝试、任务、预占与已耗、剩余额度、注意事项）。只读查询不需要授权；真要写回修复时和登记、结算一样在锁内再核一次授权。额度字段残缺的尝试按「预占保留」保守处理，不据此放出额度，并在注意事项里注明；已经被隔离适配器用掉启动资格、却还没有可核实启动证据的尝试也单独注明「预占保留、待核实」，不要重复派发。读余额、登记检查和这里的重建用同一条保守规则，不要求先对账才防止错放名额。查不到某次尝试时是 `known: false` 并提示：查不到不等于它没有启动过，先核对宿主和现场。
- 返回什么：`ok`、`op`、`sliceId`、`attemptId`、`artifactPath`（`register` 的原件目的地）、`dispatchMessage`（`register` 的规范派发消息）、`changed`、`revision`、`view`、`reminder` 和中文摘要；`reminder` 写这次到点提醒的结果（`scheduled`、`kept`、`skipped`、`disabled`、`unavailable`、`failed`、`persist-failed`、`expired`、`unknown-start`、`passive`、`nothing`、`cancelled`、`cancel-failed`、`cancel-unrecorded` 之一，带编号、到点时刻和撤回失败原因时一并给出）。`changed` 为 `false` 时这次没有写回，版本号不变（重复 `started`、重复收件这类没有新事实的调用就是这样）。
- 统计怎么算：统计按这个交付尝试编号把模型调用归成一组，一次尝试可以有多条模型调用；归组只认宿主已经核实并写进尝试记录的启动运行（父会话、子会话、运行号和被接受的消息身份），不按角色、时间或派发文字倒推，交付尝试的登记也绝不回退到按派发文字找旧槽。还没有可信运行关联、因而归不到这一次尝试的调用，用现有的采集缺口标记记成缺口（统计页标成部分数据），不编一条映射；外部执行在真实的外部映射接上之前同样留未知。
- 额度与竞态：登记、启动、收件和取消都在同一次模块写入里完成；宿主回答和原件字节只取一次，别的会话先改了模块时，插件按新记录重新判断，并在锁内复核项目生效授权、计划代次和片的终态（结算和修复也一样），不覆盖别人的写入，也不把已经记下的一步再记一遍。隔离适配器占启动资格、记已核运行、记发布记录也各用一次带版本比较的模块写入：两个同号派发只有一个能占住资格，写资格时在锁内复核当时的授权、阶段、依赖、政策版本和磁盘上的任务书版本，写证据时复核同一次资格、同一代计划、同一份登记身份和当时的授权，对不上就不写，也不把已经记下的一步再记一遍。授权边界在写回时用同步、只读的判据再判一次：宿主可以单独撤权而模块内容不变，入口那次「已授权」不能代替写回时的判断，撤权后不再改受控账目。两次提醒写入也不在持锁时调用 `schedule`：先建或先撤提醒，再用一次模块写入记下或去掉编号，期间出错分开报告。额度用完时登记会直接报错，不会先写一半。
- 下一步：登记拿到 `attemptId`、`artifactPath` 和 `dispatchMessage` 后，把规范派发消息原样交给执行者（四样都要写、要和登记一致；原件目的地里含片和计划代次，少写或写错任一项都只算「不明」）。新交付协议的正式内置派发（设计、实现、审查、修复、分段和内置技术裁决）都由这里登记，并且只按冻结的 V2 派发额度准入和扣减一次，旧按片派发计数只作历史展示；修复轮、裁决次数和其他配额不变。`slice-start`、`design-confirm`、`review-render`、审查重派、修复轮、下一段和内置技术裁决的返回里带 `delivery` 时，都按它先 `register`，再用登记返回的 `dispatchMessage` 和 `artifactPath`，不要直接发旧的三行任务书消息、也不要写旧默认结果路径；这些内置正式派发的任务书已经按登记生成的原件目的地写，不再要求写到旧固定文件。首次正式开工或发任务书的那一笔写入会同时记下这一片的内置正式选择（`deliveryV2.formalBuiltin`），之后不可撤回；换成没有交付适配的工具实例时，已经收下的原件仍可按记录解释（路径、完整字节、登记输入版本和任务书指纹都还要对得上，而且当前实例要能核对实际调用者和项目授权，收件之后授权被撤回时也不会再写业务状态，核不了就只能读状态和已收事实），但不会再发旧书或旧指引：需要新派发时直接停下，不退回旧路径。同一角色、阶段、段轮里有两个不同任务时，业务动作按这次入口已有的显式原件路径或回执、当前任务书指纹和尝试关联定位；不能唯一确定就报歧义，不取最新一条，也不让已被替换或取消的旧号被一条路径复活。没有选择过内置正式通道的旧片、旧隔离练习和人工实现或豁免保持原样，不补记也不迁移。证据改判退回（`evidence-add`）仍然只把失败证据、检查改判和该作废的审查按原语义记下来：正式已选的片不再把旧的续办消息续派给同一个 Tasker，也不恢复旧团队任务、不扣次数、不挂旧式提醒，返回的 `sendBack` 是 false；需要继续修这一轮时按当前任务书重新 `register` 一次受控派发。人工实现、恢复段和没有选择该通道的旧片保持原来的退回行为。装了隔离适配器时，它会在原工具前占启动资格、在调用内把宿主事件对到这一号并记下证据，`started` 从记录读到的运行才把预占转成已耗；收件后按原流程继续。默认安装没有这套适配，`started` 只能答「不明」、预占保持——这是尚未接上的真实宿主能力，不要当成已可用。这些受控派发、收件和业务解释目前只在离线夹具里验证过（`test/slice-module-delivery-native.test.js`）；真实宿主适配、真实模型或 CLI、真实调度和进程重启后的恢复都没有实测，按未验证处理。适配器只管经过它的那个入口，不能也**不声称**能管住人为绕过工具入口的派发。不要手改 `module.json` 里的任务和尝试记录。
- 外部派发怎么登记：外部 Designer / Reviewer 的派发仍由 `slice-start` / `review-render` 写出，登记时只传 `channel: external`，不传派发编号；服务端按这一片、这一代计划和当前阶段找当前那一条外部派发（设计派发、打开的审查轮派发或外部技术裁决），核当前会话、角色、阶段/段/轮、交付政策、CLI/模型/档位和任务书，生成唯一的「派发编号 ↔ 尝试编号」对照，并把这一号的原件目的地固定在该派发目录的 `external` 下（按计划代次和尝试编号命名；不会复制成内置的 `results` 文件，也不会拿内置的回执冒充）。任务书沿用外部规则（正文含尾注、不含最后一行指纹），另外记下原始文件字节的完整指纹；旧调用里指纹的含义不变。同一个派发只能对应一个尝试，已经开过或已经收过件的派发不能重新登记；调用方给的 `role` / `stage` / `part` / `round` 只做交叉核对，不能覆盖记录。`channel: external` 始终按外部规则处理：没有装外部适配、或当前这一步没有可映射的外部派发，登记直接拒绝，不写记录、不预占额度，也不回落成内置派发；内置运行证据不能证明外部启动，外部证据也不能证明内置启动。没有交付协议记录的旧片和普通直接外部调用不受这条影响。
- 外部派发的额度：这次试点外部派发只按冻结的 V2 派发额度做准入、预占和结算，不再走旧的按片派发计数（旧计数器不因它增加）；登记仍然是唯一的准入点。已接上适配的 V2 外部技术裁决同样按 V2 额度记账，不再先过一遍旧的 `canDispatch` / `countDispatch`，但每段一次的上限、争议/修复轮配额、作废与重派规则和其他旧流程口径都不变；没有适配时不派。展示可以只读地写出现有可用额度，但真正的判断仍在登记和实际受控入口，不可用时不自动加额。
- 外部执行证据：占启动资格、创建启动标记和创建作业都只是占位，不是可信启动；runner 自己报出的执行边界（起跑、结束）才是这次外部运行的正面证据，起跑边界一到就把预占转成已耗——不等发布，也不等成功，已经开始又失败的不退款。只有宿主真的在登记的 `external` 目的地发布了原件，才写发布证据（派发编号、作业号、计划代次、原发会话、目的地和完整指纹）；实际模型与推理档位按 runner 的实测结果记，拿不到就留未知，不拿请求值当实跑值。
- 外部收件：`receive` 只收 `external_agent_run` 返回的 `resultPath`（不收内置子智能体的回执）。调用身份、显式 `resultPath` 和登记目的地先核对，之后才读内容；以模块真实根和注册时生成的唯一派发目录为边界，逐段核对路径链和普通文件，只读一份字节，并用同一份字节核收件凭据、宿主发布记录和记账。只有同一路径、同一份字节的重送才算零变更；别的文件直接拒绝。收件凭据里的作业号必须是这一号尝试已登记的外部执行（`externalRun` 的会话与作业），并和发布证据的目的地、完整指纹一致。进程重启后，只有受信组合注入的按作业只读记录（`readPublication`，查的就是这个作业）能恢复来源；没有这个读取口、查不到或抛错时一律保持待核实，明确矛盾则拒收。可写的边车目录、普通工作区文件、别的作业或别的会话都不能恢复来源；已经启动并记成已耗的额度不因凭据缺失退回。外部只做被动提示（`status` 里的在途、待核实和超时），不安排到点提醒。
- 外部结果进业务状态分两步：先 `delivery-attempt receive` 收下原件，再照旧用 `design-ingest` / `review-ingest` 解释内容（技术裁决的 `review-verify` 收件分支同样先过这一步）。业务动作只在那一次派发对应的尝试已经收下同一路径、同一份字节时才继续，用的是收件时已经核过的同一份原件和散列，不会因为存在一条新协议记录就放行，也不会在读任意传入路径后再判一遍；解释之前还会用和下发同一套判断核一次登记的输入版本，收件之后输入已经换了就拒绝把旧结果当成这一版交付。这些都通过后不再重复预占或扣派发额度，旧会话、轮次和内容规则不因此放宽。
- 还没做到的：外部通道目前只有显式的注入和离线夹具证据，没有真实的宿主只读作业记录来源；宿主层面的真实权限隔离（执行者不能改凭据目录、读取口只能读受保护记录）没有实测，按未验证处理；绕过工具入口的外部调用不在适配器能管的范围内。

### `revert`

- 什么时候调：Slice 已经检查过、还没提交，用户说这次改动不要了。已放弃（`abandoned`）的 Slice 也可以用它退回改动。插件会改用户的工作区文件，所以必须带用户原话；已经登记过提交（`submitted` 记过 `commit`）的 Slice 会被拒绝，撤销提交请自己用 `git revert` 或 P4。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`。
- 返回什么：退回的是最后一次检查留下的那份 patch（不是现在的工作区，因为后面的 Slice 可能已经改过同一批文件）；`files` 列出退回了哪些文件，`changedSinceCheck` 列出检查之后工作区又改过、**没有**退回的文件；依赖它的、已经开工的下游 Slice 改成等你决定，已验收或已提交的只提醒。退回和后来的改动冲突时 `ok: false`、`needsUser: true`，工作区和 `module.json` 都不动，只把冲突位置列给你。写一半失败时按快照把工作区恢复，但不覆盖这期间新出现的内容，并如实说明工作区已经退回到哪一步。P4 工作区里，只有当文件已经没有任何 Slice 的改动、内容和 `#have` 版本逐字节相同（或者原来是新增的文件已经不存在）时，才把它从模块 CL 里撤掉，其余留在 CL 里并列出原因。
- 看表和提醒：退回会把 Slice 上残留的看表清掉，并取消它的到点提醒，不会再出现「其实没人可等」的横幅。
- 下一步：这个 Slice 退回后不能重新开工；要重做就和用户商量重新安排。下游被停下的用 `resolve` 解除。
