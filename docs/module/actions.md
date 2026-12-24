# `slice_module` 动作参考

> 读者：模块流程里的 Lead（技术根与被授权的执行 Lead）。每个动作一个三级标题，下面四行：什么时候调、必填参数、返回什么、下一步。
> 所有动作都由 Lead 调用：技术根做用户动作和技术判断，被授权的执行 Lead 只做授权片里的常规动作；二级子智能体不调用 `slice_module`。每个动作第一个参数是模块目录，按这个顺序定位：`moduleDir`（绝对路径）最高；其次是 `module`（模块名）加 `projectRoot`（项目目录的绝对路径，模块默认就建在 `<项目仓库真实 git 顶层>/AIOut/<模块名>`，`init` 不传 `projectRoot` 时取主工作区的根目录）；最后才是 `module` 加插件设置里的备用模块根目录（`aiOutRoot`，默认空，只在模块不在任何仓库里时成立）。都定不下来就直接报错，并说明可以补哪个参数。`moduleDir` 和 `module` 都传时以 `moduleDir` 为准，两者指的不是同一个模块会直接报错。
> 动作成功返回 `{ ok: true, action, text, … }`；`text` 是给 Lead 看的中文摘要。**判断成功还是失败只看 `ok`，判断要不要回去和用户谈只看 `needsUser`**：阻塞式是 `{ ok: false, needsUser: true, reason, text }`，动作没做成、要用户处理或决定才能继续；不阻塞式是 `{ ok: true, needsUser: true, … }`，动作本身照常完成，只是有件事得先和用户聊（`reason` 可能不带）。交回 Tasker 修改时返回 `{ ok: false, sendBack: true, … }`。
> 有交接的动作在返回里带 `handoff`：`{ role, artifactPath, sha12, schemaVersion: 1 }`——`role` 是这一步谁交的（`designer` / `tasker` / `reviewer` / `lead`），`artifactPath` 是产物文件的绝对路径，`sha12` 是那个文件字节 SHA-256 的前 12 位。预算停下、后台检查和设计被豁免时是 `null`；`init`、`status`、`decide` 这类不做交接的动作不带这个字段。
> `design-confirm` 和 `check` 还会看一眼同一个模块根目录下、指向同一个工作区的其他模块：有 Slice 改过同一批文件时，返回 `otherModules` 并在 `text` 里加一行提醒。这只是提醒，不拦动作、不算检查失败；读不了的模块目录会进 `otherModulesSkipped`，不会让动作失败。
> Git 工作区的仓库里可能同时躺着模块目录（`<仓库顶层>/AIOut/<模块名>`）。快照会把仓库里认出来的模块目录整段排除在外，免得模块自己的文件进产品 patch：只看真实 `AIOut` 下的一级目录，目录本身必须是真目录（不是链接）、名字合法、`module.json` 能读出来、里面记的模块名和目录名一致、工作区就是本仓库顶层；不满足的目录不算模块，也不参与排除。这件事不看 `.gitignore`：忽略规则只是前提，排除名单来自目录识别本身。写父目录范围（例如 `AIOut/`）照常包含它下面真正的产品文件；范围或交付清单里点名模块自己的路径会直接报错。

### `init`

- 什么时候调：模块讨论定型后建模块。用户在开工时就说了要"快速做""直接改"或跳过某个阶段时，一并把模式或预设跳过记下。用户只说了"快速开发 / 尽快做"、没说不要设计时按 `A2`；明确说"不要设计 / 不用设计稿"才按 `A1`；没有表态就用设置 `defaultWorkflow`（默认 `auto`），不要为模式逐条追问用户。
- 必填参数：`moduleDir`（或 `module`）、`title`、`goal`、`workspaces`（1 到 4 个；每项含 `name`、`vcs`、`root`、可选的 `build` / `tests`；`vcs` 是 `git` 或 `p4`，`root` 是仓库顶层目录的绝对路径；`p4` 工作区可以再加 `p4`（client、port、user）和 `pchHeaders`）。要留作挂起让位的专用 Git 区也要在 `workspaces` 里预先登记（主工作区之外、与被暂停片的工作区真实分离），插队片的 `workspace` 指向它；挂起时不会新建或临时改工作区。可选 `projectRoot`（项目目录的绝对路径；不传时取主工作区的根目录；git 项目传仓库里的任意子目录都行，P4 项目要传登记过的工作区根目录）和 `primaryWorkspace`（`workspaces` 里哪个工作区承载模块目录，省略时取第一个；这个名字会写进 `module.json`，只给 `init` 用）。
- 模式有关参数：`workflow`（`auto` / `A1` / `A2` / `B` / `C`；不传时取插件设置 `defaultWorkflow`，它默认 `auto`，旧宿主没有这一项时按 `C`）；`userQuote`（用户原话：直接开始、预设跳过和 `originalRequest` 都靠它留痕）；`stages` 加可选的 `skipScope`（建模块时就登记预设跳过，`stages` 必须同时有 `userQuote`；范围选 `slice` 但模块还没有 Slice 时会直接报错，这时用 `module`）；`paths` / `focus` / `reviewTier`（给直接开始的 S01 定实现范围和审查档位；`C` 只在用户预设跳过大纲时才会用到，否则按大纲走）。
- 五种模式怎么建：`C` 保留完整流程，大纲为空，先写阶段大纲（普通模式由 Designer 写；原生双 Lead 由切片前 `task` 路由/档位派出的执行 Lead 只读勘察起草，见 `outline-ingest` 与 lead-guide 6.7，不让 Designer 重复起草）。`auto`、`A1`、`A2`、`B` 都不用阶段大纲，插件直接建好 S01，大纲记为已批准、来源是流程模式（`approvalQuote` 为空，不是用户批准过一份大纲）；`A1` 这一片不派 Designer，实现范围取 `paths`（这里是 `init` 给的，`slice-start` 还能补）；设计省了，但基线快照、检查和审查照常拍、照常跑（除非用户另外明确 `skip` 了 `baseline` / `check`）；`A2` 派一次精简设计；`B` 派标准设计并等确认；`auto` 的第一次设计顺便决定后面走 A2、B 还是 C。`C` 模式下用户预设 `stages: ['outline']` 时，`init` 当场把大纲记为"已跳过（直接开始）"、不写假批准，并按 `paths` / `focus` / `reviewTier` 补好 S01，下一步直接 `slice-start`。
- 返回什么：`ok`、`revision`、`workflow`、`originalRequest`、`primaryWorkspace`、`outline`（建好后的大纲状态，`C` 跳过大纲时是"已跳过"）、`outlineReady`，以及"已建好模块……"的摘要（会写明流程模式和下一步）；项目内建模块时还有 `exclude`（`changed`、`path`、`rule`，写不进去时多一个 `problem`，只能靠已有的 `.gitignore` / 全局排除文件挡住时多一个 `fallbackIgnored: true`）或 `p4Isolation`。
- 下一步：`C` 写阶段大纲（普通模式 Designer；原生双 Lead 由执行 Lead 起草），然后 `outline-ingest` → `outline-approve`；其余模式直接 `slice-start` 开始 S01（`paths` / `focus` / `reviewTier` 没给全时在这一步补）。`C` 预设跳过了大纲的，下一步也是直接 `slice-start`。

### `status`

- 什么时候调：每个新会话开头；用户问"现在到哪了"时。
- 必填参数：`moduleDir`（或 `module`）。
- 返回什么：模块版本、模块状态（进行中 / 已结束，已结束的还带结束时间和结束时记为放弃的 Slice；`replan` 重开过的模块另有一行写明旧模块归档在哪）、契约版本、流程模式（旧模块没有记录模式时会注明沿用完整流程）、原始需求（建模块时记的用户原话）、仍在生效的跳过记录、大纲状态（`C` 下被跳过大纲时是"已跳过（直接开始）"，跳过批准时是"草稿（批准已跳过）"）、设计豁免（本模块已豁免几片，括号里点名其中已退回的片——退回的片也算在片数里；模块级豁免是有、已撤销还是无）、每个 Slice 的状态和依赖、按新流程开工的 Slice 名单（没列出的已开工片是旧片）、每个 P4 工作区的 CL 提示（普通原生 P4 显示不限制 CL、历史号仅供参考，旧 strict 模块仍显示模块 CL）、预算用量、快照库大小（超过设置里的提醒值时才提醒）、建议下一步。`status` 恒纯读：不推进跳过、不探测或打开团队模式、不重建或补办任务板、不写模块记录。正式旧双根 / `deliveryV2` 记录、损坏标记和已激活旧授权只读提示、不接管（诊断见 `hostReport.legacy`；非读动作返回 `LEGACY_V2_NOT_TAKEN_OVER`）。Slice 状态里 `可审查`（检查被跳过）、`可报告`（审查被跳过或作废）、`可验收`（报告被跳过）、`已结束（未验收）`（验收被跳过）都是真实落下的状态，下一步会写明该调 `review-render`、`report`、`accept` 还是 `close`。
- 看表那一行：摘要里固定有一行「在途派发」，逐个列出还等着子智能体的 Slice、是哪个子智能体、已经派出多少分钟、有没有超过 `convergenceReminderMinutes`；没有在途就写「没有」，这一项设成 0 时每条后面标「超时提醒已关闭」。超时不只在 `status` 里出现：其他动作返回的 `text` 最前面会插 ⏰ 横幅，并带 `overdue: { role, name, minutes, part, round }`（同时超时几条横幅就逐条列，字段给等得最久的那条）。内置派发还会用宿主 `schedule` 服务安排一次性到点提醒，到点主动叫醒 Lead 的会话、收件后取消，外部 CLI 派发不安排；设 0 时横幅与 `overdue` 字段一并关闭；宿主没有 `schedule` 服务或安排失败时只剩上面这些被动提示。看表怎么写、收件怎么清，见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节。
- 交付尝试那一行只属于旧受控协议：正式旧 `deliveryV2` 记录里的交付尝试按「片 + 计划代次 + 尝试编号」只读列出，供核对历史；普通原生团队不做交付尝试登记，也不会出现新的交付尝试。
- 分代和登记怎么读：普通原生团队与普通历史模块按原有普通流程走，单片交付只认单个汇总 Tasker 的一份 `resultPath` + `receipt`，不需要登记。正式旧双根 / `deliveryV2` 记录（可读的旧受控交付记录）只保留并只读提示，不接管、不自动迁移或清除；交付标记读不出来或形状不认识的一律写作「交付标记待核实（先核对 `module.json`，不要按旧流程继续）」，既不按旧片回退，也不当 V2 推进。旧双根如何操作不再提供；普通历史模块（没有正式 V2 记录）仍可用。
- 未验和实际证据怎么读：插件自己跑出来的命令记录、宿主核实过的运行身份和已归档原件算实跑；手动或转交登记（`evidence-add`）本身不算：请求里的 `passed` 和手写 `output` 不采信，自报成功直接拒；普通旧路照旧看最近一次检查上的登记结果。子智能体自述、日志摘要、退出码、文件名和跳过阶段都不算实跑证明。实跑成功、实跑失败、缺失和人工观察分开列，缺的那几项照实写缺口，不填成通过。只在离线夹具或隔离回放里验证过的能力按未验证写，不能当成目标机、真实宿主、真实模型或真实 P4 已经可用。
- 宿主交付能力（只读诊断）：`status` 会在摘要后面附「宿主交付能力（只读诊断）」段，并把原始 `diagnose()` 结果放进 `hostReport`（只读对象，不含审批原件）。`hostReport` 保留只读诊断结构（`installation`、`scope`、`capabilities`、`facts`、`gaps`、`consent`、`generations`、`workspaces`、`workspaceSummary`、`p4`、`heldOperations`、`listeners`、`nextSteps` 等），并新增 `nativeExecutors`（绑定列表：操作号、执行 Lead 名、片、版本、根、时间）与 `legacy`（旧 V2、损坏标记、旧授权与只读提示）。`canStartV2` 恒为 false（普通入口不再开 V2）；旧双根相关的诊断字段已移除。`hostReport.p4` 与 `workspaces[].p4`：未配 / 未连通报 `unqualified`、只读开关为 false；live 连通报 `live-host-user-approved`、只读开关为 true（只读启用，不代表真实 P4 已现场验收）；隔离模拟仍为 `isolated-simulation`、两开关 false。普通单根原生 P4 的归属核验另走普通 `p4 -ztag info` CLI，不依赖 live P4 端口或 `p4ClientPath`，上面的 `unqualified` 只说明严格受控端口未接通、不拦原生路径。装配不授予任何权限；缺能力或装配失败时受控动作被拒，不退回旧路冒充通过。
- 模块进度（只读摘要）：`status` 仍带 `progress` 与净化后的 `hostSummary`（不含 `rootId`、`sessionId`、`installId` 等内部身份），只根据正式模块记录和净化事实给出协议计数、授权与能力、工作区、各片进度和下一步；它不派发、不登记、不写入、不唤醒任何会话，也不读会话正文。原工作区的模块分组视图已删除，不拿统计页或摘要冒充原工作区的模块行。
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

- 什么时候调：Designer 交回大纲 JSON 后。原生双 Lead 模式下大纲由技术根在切片前用 `task` 低成本路由/档位派出的执行 Lead 只读勘察起草（可委派低成本只读勘察；未受权不调 `slice_module`），技术根集中审定后导入，不要让普通模式 Designer 重复起草。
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

### `schedule`

- 什么时候调：计划已批准、想对未开工的待做片插入、追加、移动或调整依赖时。先和用户谈好计划，再先预览，把预览和 `previewId` 给用户看；用户明确同意后用同一份 `changes` 和 `previewId` 确认。
- 必填参数：`moduleDir`（或 `module`）、`changes`（非空有序数组）。每项是一种操作：`{ op: 'insert', before, slice }`（插到 `before` 之前，`slice` 是新片的大纲字段，不收 `id` 和 `doneOutside`）、`{ op: 'append', slice }`（加到末尾）、`{ op: 'move', sliceId, before? }`（`before` 省略就移到末尾）、`{ op: 'dependencies', sliceId, dependsOn }`（只改未开工片的依赖）。预览再加 `preview: true`（只读、不提问、不写任何记录）；确认加 `previewId`，不能带 `userQuote` 或自述同意。
- 确认怎么才算数：由宿主用 `personVerifier` 向本人发原生二选一审批并走同源 owner 见证 POST、再由 `verify` 核对；`context.scheduleApproval` 由普通安装的 live 宿主在真实问答入口、活根、会话服务、`webServer.register` 见证路由与 `personVerifier` 的 `ask` / `verify` 都齐备时提供，不是工具参数，不能退回裸 `userQuestions.ask`。缺见证通道、无 `webServer` 或路由不可用时 `canAskSchedule` 为 false，只有只读 `preview: true` 可用，确认在发问前拒绝。拒绝、弃答、中断、委派或非活根调用、没有见证通道、`previewId` 对不上、`changes` 变了、期间模块版本或计划内容变了，都整批拒绝且一个字节不写；回退的零提供方宿主只能预览、不能确认。`schedule` 属于技术根，执行 Lead 不能调用。
- 只动未开工的待做项：原片编号、验收、决定、已开工和已完成记录和计划代次不变，不新开计划；插入、追加的新片由插件接着编号。已开工或已完成的片不能移动、改依赖或退回待做；环、无效引用、编号用尽、恶意字段会被拒绝。
- 返回什么：`previewId`、`revision`、`before` / `after`（调整前后的顺序）、`affected`（受影响的片）、`dependencyDiff`（`added` / `removed` 依赖变化）、`blockers`（受阻原因）和摘要；确认成功还会带新版本号。
- 暂停期间：模块里只要有正在停写或已挂起的片，排期预览和确认都会被拒绝，避免改到原片恢复时要核对的条件。这个动作不会自动推进阶段、派发子智能体、写入到点提醒或附加过期横幅。
- 下一步：确认成功后用 `status` 看新的下一步；按计划开工仍走 `slice-start`。

### `suspend`

- 什么时候调：只属于已淘汰的旧受控 V2 流程。普通原生团队不做物理挂起、让位或插队并写；普通入口调用 `suspend` 会在本人提问、store 写入和模块写入之前直接拒绝（`ok:false`），旧受控片的挂起记录只读保留、不接管。`suspend` / `resume` 仍列为技术根保留动作，执行 Lead 不能调用。
- 必填参数（仅旧受控记录的形状）：`moduleDir`（或 `module`）、`sliceId`、`interruptId`；可选 `reason`。普通路径不要调用。
- 普通入口不会发出本人确认，也不会改模块记录；旧受控片的 `suspension` / `interruption` 记录只读保留，不自动接管、迁移或清除。

### `resume`

- 什么时候调：只属于已淘汰的旧受控 V2 流程。普通入口调用 `resume` 同样会在本人提问、store 写入和模块写入之前直接拒绝（`ok:false`）；旧挂起记录只读保留、不接管。
- 必填参数（仅旧受控记录的形状）：`moduleDir`（或 `module`）、`sliceId`（原暂停片）；不要传 `interruptId`（工具入口只允许 `suspend` 带它，`resume` 带了会直接拒绝）。
- 普通路径不要依赖它恢复：缺真实独立区、共同基准和授权时不会放行；需要继续时由技术根按现场重新确认并推进。

### `slice-start`

- 什么时候调：用户说"做 S03"；设计稿过期或设计稿要求拆分时，也用它重新派 Designer。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；需要从 Lead 会话调用（要拿任务板和团队状态）。`slice-start` 属于技术根，执行 Lead 不能调用。原生双 Lead 下切片前已用 `task` 路由/档位派出的执行 Lead 开片时优先复用；本动作后由技术根用 `host-operation` 的 `start-confirmation`（`sliceId` + `executorName`）绑定它。可选 `preview`（布尔；`true` 时只算本片各类别的覆盖情况，不写任务书、不改状态、不扣派发次数）、`waiveDesign`（`true` 时跳过 Designer 派发，必须同时带 `userQuote`；模块级豁免已经打开时可以不带原话；模块级豁免生效时对单片传 `false`，这一片照常派 Designer，旧的 `slice.waiver` 归档进 `waiverHistory`。这是旧契约的兼容入口，新模块要跳设计优先用 `skip`）和 `reviewMode`（`'per-part'` 默认，或 `'whole-slice'` 整片审查；设计优先与直接实现入口都接受，设计优先时不传则留给 `design-confirm` 选、传了就先记下；见 `design-confirm` 条目和 `docs/module/lead-guide.md` 6.2.1；非法值报错，已开工后不接受改动，同值重复传可以）。A1 或用户跳过设计时，还要能给出实现范围：`paths`（工作区相对路径；`init` 给过可以不重复给），可选 `focus` / `reviewTier`（这一片的侧重和审查档位，`init` 给过沿用）。
- 按模式派什么：`A1` 或用户跳过 `design` 的片不派 Designer，直接写实现任务书并派 Tasker（`paths` 都没给会报错说明该补什么）；`A2` 派一次精简设计，收件后自动推进，不要停下来等确认；`B` 派标准设计，等用户确认；`auto` 派一次设计，由设计结果决定后面走 A2、B 还是 C；`C` 派完整设计。`focus` / `reviewTier` 是设计缺失时也能用的真实输入，不会因为跳设计就丢。
- 返回什么：`taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint`、`handoff`（`role` 是 `designer`，指向这次的设计任务书）、设计稿任务编号、`convergenceReminderMinutes`、`waiver`（没走豁免、照常派 Designer 时是 `null`）；新片首次真实开工时在同一次写入里固定审查流程（预览和失败尝试不写，之后重派、恢复、跨段和退回排期都不换）；依赖没交付会直接报错，团队模式、工具或映射实例有问题时返回 `needsUser`，P4 工作区没有允许的代码扩展名时也返回 `needsUser`（这时不派 Designer）。还会带本片六个类别的覆盖情况：`alignment`（`covered` 是已覆盖的类别和决定编号，`missing` 是还缺的必需类别，`unclassified` 是没进覆盖的那几条）和 `alignmentTable`（6 行 Markdown 表，列是类别、对应编号和一句话摘要）。
- 看表和超时提醒：真正派出 Designer 时，这次写操作会在 Slice 上记一条看表 `dispatchWatch = { role, name, part, round, at }`（角色、子智能体名字、哪一段、第几轮、什么时候派出）；任务书写不进去就直接报错、不记看表，所以不会出现「其实没人可等却报了超时」。从派出那一刻起，只要超过 `convergenceReminderMinutes` 还没被 `design-ingest` 收件，之后每次动作返回的 `text` 最前面就插 ⏰ 横幅并带 `overdue: { role, name, minutes, part, round }`，`status` 的「在途派发」行也一直列着它。安排成功时看表会多一个 `scheduleId`：插件用宿主的 `schedule` 服务按「派出时刻 + 设定分钟数」安排一次性到点提醒，到点主动叫醒 Lead 的会话；`design-ingest` 收到设计稿就按角色清掉这条并取消提醒。宿主没有 `schedule` 服务或安排失败时派发照常成功，退回上面这些被动提示；派外部 Designer 时不安排到点提醒，只留看表。带 `preview: true` 和设计被豁免时都不派 Designer，也不写看表。其余角色（Tasker、Reviewer）的看表规则见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节。
- `alignment` 三个字段怎么读：`covered` **只统计六类**（`goal` / `non-goal` / `acceptance` / `constraint` / `edge-case` / `scope`），和 `alignmentTable` 的六行一一对应；`missing` 只列必需的四类里还缺的。`kind` 传的是 `other`、或者当初压根没传 `kind` 的决定**不算覆盖**，改放在 `unclassified` 里，形状是 `{ other: ['D06'], none: ['D07'] }`（记成 `other` 的进 `other`，没记类别的进 `none`）。这几条不进六行表，但不会被悄悄吞掉：返回文字里单独有一行点出它们——「另有 other N 条（编号），没有分类 N 条（编号）：它们不算覆盖，也不进上面的表」，用来分清「还没讨论」和「讨论过、但记的类别不在上面这六类里」。被 `replaces` 作废的决定两边都不出现。
- 缺类别时怎么办：`alignment.missing` 不为空时返回里带 `needsUser`，返回文字里点出缺哪几类。这不是失败：任务书照常写，派发照常能进行。但派之前你要先把 `alignmentTable` 拿给用户，缺哪类问哪类；用户答完用 `decide` 带对应的 `kind` 记一条，不要自己补，也不要用 `other` 凑覆盖。`edge-case` 和 `scope` 是建议类别，缺了不进 `missing`，用户说这回定不下来时可以留空。A1 或用户跳过 `design` 时没有设计要派，缺类别只当提示，不会拦住实现；不要把它当成前置条件硬等。
- 只读预览：带 `preview: true` 时只算本片各类别的覆盖情况，返回 `alignment` 和 `alignmentTable`（`alignment` 同样带 `unclassified`；缺必需类别时还带 `needsUser: true`），不写任务书、不改状态、不扣派发次数。推荐流程是：先用 `preview: true` 调一次，把 `alignmentTable` 给用户看，缺哪类用 `decide` 带对应的 `kind` 补录，再不带 `preview` 调一次 `slice-start` 正式开工。
- 设计被豁免时返回什么（旧模块的兼容路径）：`waived: true`、`dispatched: false`、`waiver`（逐片原话还是引用哪条模块级豁免）、`designPaths`（`design.md` 和 `design.json` 的绝对路径）、`designTemplate`（`design.json` 的最小模板）、`designMdTemplate`（`design.md` 的最小模板），`handoff` 和任务书都是 `null`；没派子智能体、没写任务书，也不占派发次数。带流程模式的新模块传 `waiveDesign` 会按一次真实的跳过设计处理（设计和确认都省、要 `paths` 直接进实现），不返回模板。
- 豁免后怎么办：把 `designTemplate` / `designMdTemplate` 填成真实范围，写到 `designPaths` 指的那两个文件，再 `design-ingest` 交回来（回执的 `role` 写 `lead`）。这是旧契约的兼容路径，设计确认不能省；新模块要连设计和确认一起跳过，用 `skip` 跳过 `design`（只省设计和确认，基线、检查、审查照常），不要拿豁免当跳过测试或检查的手段。
- Designer 开着外部 CLI 时：返回里还有 `externalDispatch`（`cli` 和一份 `args`），这时没有内置的派发消息和 `send_message` 提示。把 `args` 原样交给 `external_agent_run`，成功后再用返回的 `resultPath` 调 `design-ingest`。任务书写在 `<sliceDir>/external-dispatch/<派发编号>/external/` 下，路径、指纹、角色、Schema 和 `sliceDispatch` 都由插件登记，改动会在启动前被拒；同一次派发只能执行一次，重新派发会生成新编号并让旧编号作废。外部 Designer 的首派由技术根 `slice-start` 签发，派发编号与收件凭据绑定这个签发会话：`external_agent_run` 和 `design-ingest` 都必须由同一签发会话（普通原生团队里是技术根）完成，不能把 `args` 或 `resultPath` 交给执行 Lead 跨会话运行；现有核验会以「另一个会话发起」拒绝，换会话要由签发方重新派发。
- 下一步：把 `dispatchMessage` 原样交给 `dispatchHint.tool` 指定的工具实例（按约定找不到实例时才是 `subagent`）；Designer 交回后调用 `design-ingest`。豁免时没有派发消息，直接按上面的模板写两个文件再 `design-ingest`。

### `design-ingest`

- 什么时候调：Designer 写完 `design.md` 和 `design.json` 后；设计走外部 CLI 时，`external_agent_run` 成功返回之后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；外部 Designer 还必须给 `resultPath`（就是 `external_agent_run` 返回的那个），这时不读旧的 `design.md`。可选 `receipt`（Designer 交回的 JSON 回执：对象，或把它回复的原文当字符串传）。
- 返回什么：摘要（侧重、风险等级、范围、需要用户决定的问题）、`handoff`（`role` 是 `designer`，指向这次的 `design.json`；设计被豁免时 `role` 是 `lead`）；设计稿要求拆分时返回 `needsUser`，Slice 停在等你决定。
- 按模式收什么：`C` 和 `B` 收标准设计（`design.md` 加 `design.json`），下一步和用户逐条确认后 `design-confirm`；`A2` 只收一份精简 JSON（`scope`、`guidance`、`risks`、`verification` 必填，`focus`、`focusReason`、`risk`、`reviewTier` 可选，不需要 `design.md`），收件后自动拍基线并返回实现任务书与派发消息，不需要再单独确认；这份 A2 的 `risk` 是 `high` 时不自动推进，返回 `needsUser`，先让用户明确同意风险，再调 `design-confirm` 并带 `highRiskConfirmed: true`。`auto` 收件后按结果里的 `workflow` 分流：`A2` / `B` 按上面走；`C` 只生成待批准大纲，停在 `outline-approve` 之前，让用户确认大纲。
- 设计里的结构化指导补件：B/C 标准设计和 A2 精简设计都可以在 `design.json` 里带可选的 `deliveryGuidance` 对象，后补中高档需要的结构化字段（`interfaces`、`algorithm`、`edgeInputs`、`failureBranches`、`order`、`ownership`、`invariants`、`counterexamples`、`measurement`；`goal`、`constraints`、`done` 仍由任务记录给出，这里只补空缺）。每个值必须是非空字符串；不认识的字段、空对象、空值或 `null` 整份退回。它是正式设计记录的补件，不是影响证据，也不改风险档位；A2 的 `guidance` 仍是一段文字，不会被拆成这些字段。
- 设计稿没有按当前模式交：`A2` 交了标准设计、`auto` 没给 `workflow` 或给了 `A1` / `auto`、`B` 缺 `design.md`，都会整份退回并说明该交什么，不会猜一个模式接着走。
- 回执核什么：内置 Designer 时 `artifactPath` 必须是这个 Slice 目录里的 `design.json`、`designPath` 必须是这个 Slice 的 `design.md`（外部派发时是这次派发的输出目录里那个结果文件），指纹都要和磁盘上的字节一致；`taskBookSha12` 带了就要和这次的任务书对上；`questions` 的条数要和 `design.json` 里的一致。哪一条不对都整份退回，状态不动。
- 重新规划过的模块：内置 Designer 的稿子必须带回执，且回执里的 `taskBookSha12` 要等于本代任务书的指纹；外部 Designer 沿用宿主那套派发凭据，不受影响。外部设计还要求：结果必须就是这次派发返回的那一个文件（同一个目录、同一个文件名），并且带着宿主写的收件凭据；复制到别处或子目录的同名副本、链接、目录外、别片、别轮、已收件、契约已过期、没有凭据或只报告成功却没有文件的结果都不收，也不推进状态。发起这次派发的会话没变才收：换了会话要重新 `slice-start` 派一次，不能接着收上一次的结果。普通原生团队里，外部 Designer 的首派由技术根 `slice-start` 签发，所以 `external_agent_run` 与这次 `design-ingest` 都归技术根同一会话完成，不能交给执行 Lead 跨会话运行；由执行 Lead `review-render` 签发的外部 Reviewer 派发，则归该执行 Lead 同一会话收件。内容用同一套设计校验，通过的稿子由插件写成这一对文件，接口约定和内置路径一致。这次派发对应的团队任务由插件标完成；万一任务板当场没标上，返回里会写原因，再调用一次 `design-ingest` 只补办这个任务，不会重新收件。
- 设计里带 `requirements` 时一起校验：编号从 `REQ-1` 到 `REQ-8`、不重复，`when` 和 `expected` 必填，`never`、`landing`、`frozen`、`examples` 按各自的上限和形状检查，`part` 只在设计分多段时必填。写空数组、`null`、空值、拼错的字段名，或者不是正整数、`endLine` 小于 `startLine` 的行号都整份退回，不会被当成「没启用」；内置和外部两条通道走同一套校验。收件这一步只看行号本身是不是正整数、起止顺序对不对，**不核对那几行在文件里是否存在**：行号真正越出文件末尾只在确认时自动摘录范例那一刻按当时的文件长度跳过，以及交付时按检查快照的行数判失败。这些字段里的路径只能用来查看核对，不能是绝对路径、不能有 `..`、不能指到模块目录，也不会扩大范围。返回的摘要里会列出编号、每条的硬约束和落点线索，方便和用户逐条确认。
- 任务书与设计指南只引导把 `requirements` 用于契约级硬行为与不可动区，不再引导填写行号级的落点或现成范例；插件侧的既有校验与摘录逻辑继续保持向后兼容，旧形态的设计结果照常收件。
- 下一步：`C` / `B` 和用户逐条确认问题后调用 `design-confirm`；`A2` 已自动推进，直接按返回的 `dispatchMessage` 派 Tasker（风险高时先确认风险再 `design-confirm`）；`auto` 按返回的下一步走（`A2` / `B` 已收，`C` 先去 `outline-approve`）。

### `design-confirm`

- 什么时候调：用户确认设计稿后；`A2` 精简设计通常由 `design-ingest` 自动调用，只有风险等级高时才由用户确认后手动调用；用户跳过了 `design-confirm` 时也要调用一次，但不用带 `userQuote`。`design-confirm` 属于技术根，执行 Lead 不能调用。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`（跳过设计确认时可以不传）；可选 `decisions`（`[{ text, reason }]`，每条会得到新的 D 编号）、`highRiskConfirmed`（风险等级 high 时必须传 `true`）、`reviewMode`（`'per-part'` 默认，或 `'whole-slice'`；非法值报错）。多段设计（`design.split.parts` 多于一段）选 `whole-slice` 时，本片按整片实现、整片一次审查：全部 parts 作为并行工作流，只写一份覆盖全部 parts 的实现任务书、只有一个 `resultPath` 和一份汇总 Tasker 交付；不逐段 `review-render` / `review-verify` / 换下一段，`currentPart` 不再作为段间关口；记录 `slice.reviewDeferred = { parts, at }`（延后审查，不是跳过也不是通过）；整片审查的补丁从本片初始基线（`slice.snapshots.base`）到最终检查快照，审查清单和 `requirementEvidence` 覆盖全部 requirements（含各原 part 的编号）；修复轮、复审、报告、验收和预算按整片一次计，`usageKey` 按整片计；`reviewTier` 仍按设计定档。首次确认时记进 `slice.reviewMode`（`slice-start` 已先记下时沿用，传不同值报错），已开工后不接受改动（同值重复传可以）。单段 Slice 或默认 `per-part` 行为不变。详见 `docs/module/lead-guide.md` 6.2.1。
- 返回什么：拍好的基线、`taskBookPath`、`sha12`、`handoff`（`role` 是 `tasker`，指向这次写出的实现任务书）、`implPath`（Tasker 应该写的交付文件绝对路径）、`dispatchMessage`、`dispatchHint`、实现任务编号、新 D 编号；整片审查模式下任务书覆盖全部 parts、只有一个 `resultPath`，返回和任务书会写明整片审查模式并带 `reviewMode` 与延后的 parts；普通原生 P4 不再返回模块 CL（`moduleCl` 为 `null`），实现任务书会写明 P4 不要求固定 CL：复用文件在旧 CL 就地改、不迁移，新文件加入同一旧 CL 或 default（Lead / 用户可指定沿用 CL），Tasker 自己 `p4 edit` / `p4 add`；旧 strict 路径仍按原规则返回模块 CL；这一派同样是真派发，会在 Slice 上写一条 Tasker 看表并安排到点提醒（规则见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节）；设计范围和其他模块改过的文件重叠时给 `otherModules` 和一行提醒。
- 实现任务书带什么：这一片已确认的决定，以及交付规范（`docs/patch-delivery/standard.md`）、代码编写标准（`docs/coding/standard.md`，设计原则、架构简洁、性能、diff 段序和交付要求）和用语规范（`docs/shared/plain-language.md`）的绝对路径；Tasker 按这三份规范写代码和写给人看的文字。Tasker 的实现/修复任务书最前面还有「执行指令（先看这里）」：只从已确认记录摘出目标、改动位置、已知顺序/输入输出、禁止项、正反例、最小验证、何时停与返回物；缺决定性事实会写明并先问 Lead；完整契约仍在后文，派发时仍只发三行的 `dispatchMessage`，不复制任务书或那段指令。
- 设计带 `requirements` 时，确认这一步会挑一次范例并记进这一片：Designer 明确指定的范例优先，只有路径和说明也行；没有指定时才从这条要求自己的 `reuse` 里摘，一条最多一段、整片最多两段，文件只读普通文本且不超过 64 KiB，单段摘录超过 16 行或 2 KiB 就不摘。摘不到就不出现，也不去遍历目录或按词猜。之后的分段和修复都用这次记下的那份，不重新读原稿。
- 任务书里分段写清每条要求的行为、不能动的文件或行为、落点线索和范例，交付格式也多一个逐条举证的字段。关掉这一项时这些都不加，编号和以前一样。
- A1 或跳设计的片：没有设计稿可确认时，`design-confirm` 只是"继续实现"的技术入口，不要求用户原话，也不要求设计稿；如果 `slice-start` 已经派出实现，一般不需要再调它。
- 下一步：把 `dispatchMessage` 原样交给 `dispatchHint.tool` 指定的工具实例（按约定找不到实例时才是 `subagent`）。Tasker 交回后调用 `check`。人工实现或跳 implementation 时不派 Tasker，自己改完直接 `check`。

### `scope-add`

- 什么时候调：Tasker 需要改设计范围以外的文件，用户同意之后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`paths`（工作区相对路径）、`reason`；`paths` 不能是仓库内模块自己的目录或其中的文件。
- 返回什么：新的基线提交；提醒"补进基线的是这些文件现在的内容，Tasker 已经改过的部分不会出现在 patch 里"。
- 下一步：让 Tasker 重新改一遍并交付，然后 `check`。

### `check`

- 什么时候调：Tasker 交回交付文件（实现完或修完）后；用户跳过了实现、改为人工实现时，改完后也用它；用户跳过 `check` 时仍要调用一次，但只收集材料。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`，以及交付文件——以下三选一：`resultPath`（绝对路径，必须在 `<sliceDir>/results/` 下、且是 `.json`）、`implPath`（同一份交付文件的另一个名字）、`receipt`（Tasker 交回的 JSON 回执，路径取里面的 `artifactPath`）；人工实现或跳 check 时不需要交付文件。可选 `findingsPath` 加 `findingsSha12`（修复轮传本轮修复清单的路径和指纹，只收正好是本轮那一份）、`userOwned`（用户确认是自己的范围外改动，必须同时给 `userQuote`；执行 Lead 不能带 `userOwned` 或 `userQuote`，须回技术根）、`run_in_background`（编译和测试放到后台跑，跑完通过任务通知回来）、`full`（末次全量验收：忽略命令上的 `paths` 范围过滤，重新跑一次完整验证；不覆盖用户跳过的编译 / 测试）。
- 普通原生 P4 的改动核对：插件不自动新建或管理模块 CL、不改 CL 描述、不要求固定 CL；只核对这次改动文件已在 P4 check out——任意 pending CL 或 default 都可以，不要求 `p4 reopen` 或迁移旧 CL。未 check out 的文件、非代码 / 不在 `p4CodeExtensions` 白名单的文件仍判失败；`p4 edit` / `p4 add` 由 Tasker 执行，插件只核对。旧 strict / V2 路径仍按原模块 CL 规则核对（default 或别的 CL 按原规则失败 / 停下）。
- 返回什么：通过时给 `checkFile`、patch 文件数与增删行数；缺外部证据时还带 `missingExternalEvidence`（缺哪几项的名称数组）；不通过时给 `checkFile`、失败原因列表、`failureDelta`（`{ stillFailing, newFailures, resolved }`）和 `failureReminder`（非阻塞提醒字符串）；两种情况都带 `handoff`（`role` 是 `tasker`，指向这次留下的检查文件）；后台跑时先返回 `jobId`、`handoff` 是 `null`，结果随后从任务通知里来；需要用户决定（要补范围、要改契约；旧 strict P4 路径下文件已经开在别的 CL 里）时返回 `needsUser`，Slice 停在等你决定。因 `scopeRequests` 停下时没有发检查号，返回会写明要补的范围，补范围后再按 `scope-add` 与 `slice-start` 的提示续办。patch 和其他模块改过的文件重叠时给 `otherModules` 和一行提醒，不影响判断。新片修复轮还会记录结构化观察值：工作区 `tests` 里标了 `observations: true` 的命令按行打印 `SLICE_OBSERVATION {"input":...,"actual":...}`，插件采集、限量和限长，不执行命令数据。
- 验证命令怎么省：工作区 `build` / `tests` 的每条命令可以带 `paths`（能确认本轮改动不命中就不跑，重命名两头都算；未配或无法可靠判断改动时全跑）、`parallel`（只用于同阶段内确实互不依赖的命令）、`reuse`（只在输入、环境、命令和检查快照都能证明一致时复用上一次结果）、`inputs`（额外参与一致性判断的确定性文件）。`external: true` 的外部编译或测试照旧按证据登记，不由插件执行；Designer 新塞的命令不会被执行，命令名对不上就只当参考。
- 下一步：通过就调用 `review-render`；跳 check 后状态是"可审查"，同样调用 `review-render` 审真实改动。整片审查模式（`reviewMode: 'whole-slice'`）下 `check` 通过同样只引导调用一次 `review-render`（整片一次检查、一次审查），不逐段接续。不通过时按新旧片分开：新片返回 `sentBack: true` 和 `dispatchHint.transport: 'continue'`，用 `send_message` 打回当前执行者（正式修复轮里是当前 Fixer；插件不设同一执行者最多退回几次的上限，只要用户预算还有派发余量就继续按返回续修，预算用完才停、由用户决定是否 `resolve` 加次数；`list_agents` 里找不到续聊对象时停下说明「这次续聊对象不在了」，不换人、不新派）；旧片把 `checkFile` 路径用 `send_message` 发给同一个 Tasker。改完都重新 `check`。
- 失败差异与非阻塞提醒：`check` 失败时返回 `failureDelta = { stillFailing, newFailures, resolved }`，对比同一段、同一轮上一份失败检查的 `failures`（以及 `evidenceFailures`，适用时；先归一化路径分隔符、空白和换行再精确比较），列出仍失败、新增、已解决；返回里还有 `failureReminder` 字符串，文字里带失败差异和提醒——执行 Lead 可做只读代码勘察、复现和根因定位，技术 Lead 定技术裁决与修复方案，可续修、换人或问用户。只是提醒，不改状态、不拦派发。旧模块里遗留的 `retryLimit: true` 记录按普通失败处理，不再卡死；`status` 的下一步由 Lead 决定续修、换人、技术 Lead 介入或问用户后重新 `check`。
- 整片审查模式的检查：`check` 的交付 part、`activeExecutor` 和看表都指向整片流程 part，交付和收件不因 part 不匹配失败；`requirementEvidence` 要覆盖全部 requirements（含各原 part 的编号）。
- 外部证据：通过时若还有 `external: true` 的外部编译 / 测试项没登记证据，不再要求先 `evidence-add`；提示可先 `review-render`，外部证据可在合适时机用 `evidence-add` 登记，最终 `report` 前必须登记齐。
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

- 什么时候调：`check` 通过后，要派 Reviewer 时；第 2 轮起可传 `full: true` 强制全量复审；按段实施的多段 Slice 上一轮审查、核实或修复被用户跳过、这一片还有下一段时，也用它接下一段实施（不会重新派 Reviewer 审这一段，也不会把未解决项当成通过）；整片审查模式不逐段接续，全部段一次实现后只做一次整片审查。恢复段完成核实和必要复核后也在这里显式继续下一段，但只有用户明确要求继续时才调。缺外部编译 / 测试证据不再阻止 `review-render`：照常生成材料包和任务书，返回里给提示/warning（`missingExternalEvidence`），派 Reviewer 不受影响；外部证据的登记时机由 Agent 决定，最终 `report` 前必须用 `evidence-add` 登记齐。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；可选 `full`（布尔）。
- 返回什么：审查材料包路径、`taskBookPath`、`sha12`、`handoff`（`role` 是 `reviewer`，指向本轮任务书）、`codeReview`（`{ reviewPath }`，内置 Reviewer 要写的审查结果文件）、`dispatchMessage`、`dispatchHint`、`resultPath`、本轮生效档位 `tier`、基准档位 `baseTier`、定档理由 `tierReason`、`convergenceReminderMinutes`、审查范围（全量还是只看增量）和原因；整片审查模式还会显示整片审查与延后的 parts（`reviewMode: 'whole-slice'`、`reviewDeferred`），审查补丁从本片初始基线（`slice.snapshots.base`）到最终检查快照并强制全量，清单和 `requirementEvidence` 覆盖全部 requirements、全部设计风险和整片改动文件；缺外部证据时返回里带 `warnings` 和 `missingExternalEvidence`（缺哪几项的名称数组）提示，不阻止派发；`dispatchHint` 的工具按 `subagent_reviewer` 约定自动找（设置里 `subagentTools.reviewer` 可覆盖，都没有才是 `subagent`）；它里面的模型和推理档位来自插件设置里该档位的配置，`route` / `effort` 留空时才跟 reviewer 角色，这一档的路由同时用于返回文字里的摘要和 `dispatchHint`，两处说的是同一个模型。那个工具实例支持按次选模型、且这条路由在当前会话允许时，就把有效路由和推理档位作为参数传下去；否则以该实例的 `agentOptions` 为准（回落普通 `subagent` 时继承父会话模型）。被拒时停下说明，让用户去 profile 的 `subagent-model-selection-settings.config.allowedModels` 确认这条路由或新开一个会话，不要换成别的模型。Reviewer 开着外部 CLI 时改给 `externalDispatch`（`cli` 和 `args`）、`codeReview` 是 `null`，把 `args` 原样交给 `external_agent_run`，返回的 `resultPath` 再交给 `review-ingest`。外部审查用完整模型 id，不传内置的推理档位和分档模型。任务书里必读只有审查材料包；用户设定的审查标准（设置项 `reviewStandard`，默认 `docs/review/review-standard.md`；读不到就标注「缺失，请报告这个路径」，让 Reviewer 报给你）、代码编写标准 `docs/coding/standard.md`、共用审查规则全文和侧重文件原文都列成按需查阅的绝对路径，只在材料包确实答不了某个具体问题时才打开。派出（含重派）时会在 Slice 上写一条按 `part` 加 `round` 认人的 Reviewer 看表并安排到点提醒（外部 CLI 派发不安排），交回后由 `review-ingest` 清掉这条并取消提醒，超时提醒见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节。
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
- 审查停在 `reviewing`、这一轮还没收到结果时，可以再调一次 `review-render` 同轮重派，内置和外部两条通道都支持：沿用原来的段、轮次、材料包、生效档位和团队任务，重新生成任务书并刷新看表与提醒，返回 `redispatch: true`，每次占一次派发预算。重派不重新计算档位：内置用首次派发登记的路由与推理档位（设置改过也不跟着变）；内置替换时先把上一轮 Reviewer 认领的团队任务收尾并重新打开，让新的 Reviewer 能认领；新的 Reviewer 会拿到一个带派发编号的新子智能体名字（同名子智能体在同一个 Lead 会话里起不来），任务书和结果文件也换成这次派发自己的，旧 Reviewer 没交回的结果不会被当成这一轮的答复。受控内置重派每次签发都带服务端生成的签发编号，任务书正文相同也会换指纹；旧 Reviewer 的回执和旧结果路径不能当这一轮的答复。换 Lead 会话重派时只在当前会话自己的任务板上重建这一轮的任务，不去查也不去改旧会话的任务号。同一轮不能换交付通道：第一次走外部 CLI 就继续走外部、第一次走内置就继续走内置，要换通道请重新 check 开新的一轮。外部仍然用本轮首次登记的外部模型，若设置里的 `externalAgents.reviewer.model` 已经和登记值不一致，会在写任何文件、扣预算之前直接报错，提示恢复原模型或重新 `check`。外部 CLI 在 Claude 与 AntiGravity 之间切换但模型一致时可以重派，推理档位按本轮首次派发登记的原始 effort 对新 CLI 重新映射（AntiGravity 把 `max` 换成 `xhigh` 并留痕，不支持的取值报错）；外部推理档位只取生效档位自己的 `reviewTiers.<档位>.effort`，不会回退内置的 reviewer 推理档位。任务书按首次渲染记下的规则来源重建，不受之后改设置影响。代码或检查变了要先重新 `check`，不能跳过检查重派。
- 复审触发前先算机器资格（新片）：修复后的检查、冻结用例和改动范围决定下一步——测试 / 接口变动、范围扩大、未绑定、需要独立复核时不能机器通过；全部合格时直接收口，不再派 Reviewer、也不要求再调 `review-verify`（单段或末段进 `report`、多段按返回接下一段）；部分通过时机器关掉已过项，只把剩余项和直接回归交 Reviewer 定向复核（同段可复用就续聊）。
- 独立终审不设每段次数上限（新片）：只要还有需要独立终审的问题，每轮都由新派独立 Reviewer 复核；仍按派发次数和修复轮预算计，预算耗尽仍停。独立终审不能被普通复审冒充，也不能由机器验收放行；Designer 技术裁决每段最多一次不变。
- 下一步：内置 Reviewer 按 `dispatchHint.transport` 派发——`'continue'` 用 `send_message` 发给 `dispatchHint.name` 续聊，不换模型和档位；`'new'` 把 `dispatchMessage` 原样交给 `dispatchHint.tool` 指定的工具实例（按约定找不到实例时才是 `subagent`）。Reviewer 交回后调用 `review-ingest`。整片审查模式只在这一步审一次整片，不逐段接续；缺外部证据不拦这一步，报告前再 `evidence-add` 登记齐即可。

### `review-ingest`

- 什么时候调：Reviewer 交回审查结果后。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`，以及审查结果文件——以下三选一：`resultPath`（审查结果 JSON 的绝对路径）、`codeReview`（`{ reviewPath, sha12? }`，审查结果文件的另一个名字，带了指纹就要和磁盘字节一致）、`receipt`（Reviewer 交回的 JSON 回执，路径取里面的 `artifactPath`，`role` 要是 `reviewer`）。`resultPath`、`codeReview.reviewPath`、`receipt.artifactPath` 是同一份文件的三个名字：任选一个就够，也可以同时传；同时传两个以上必须指向同一个文件，指向不同文件会被拒绝。
- 返回什么（新片）：收件后插件按规则判定并返回下一步；有阻塞时把问题记成 `verifying` 并返回核实标识，**不会在这一步直接开修复轮**，下一步是用 `review-verify`（不带 `verdicts`）消费 Reviewer 的结论；没有阻塞时进报告或按返回接下一段（整片审查模式直接进报告，不逐段接续）。有普通组待取舍时，响应还带只读的完整 `pendingChoices` 清单（含计划代次、候选、段、轮次、证据版，以及每个待选普通组的编号、可选处置、关联问题编号和依据，不截断、不替 Lead 预选），可直接据此组批；纯普通组轮的 `verifyIds` 可以为空。收件成功后照旧按 `role` 加 `part` 加 `round` 清掉这一轮 Reviewer 的看表并取消提醒。
- 返回什么（旧片）：各级问题数量、问题编号、`handoff`（通过时 `role` 是 `reviewer`、指向这轮结果文件）、下一步（逐条核实、进入报告、还是停下等用户）；有 🔴 或必须修时给一张核实清单（见下一条）。收件成功后按 `role` 加 `part` 加 `round` 清掉这一轮 Reviewer 的看表并取消它的到点提醒，别的轮次、别的角色不动。修复清单的 `findingsPath`、`findingsSha12` 和 `implPath` 改由 `review-verify` 判定还有要修的项时给出。
- 重新规划过的模块：内置 Reviewer 的结果必须带回执，且回执里的 `taskBookSha12` 要等于本轮本代任务书的指纹；外部审查沿用宿主凭据，不受影响。外部审查还要求：`resultPath` 必须是当前这次派发成功返回的那个文件，同一个目录同一个文件名，不接受复制件、子目录副本、链接或旧的 `results/` 文件；发起这次派发的会话没变才收，换了会话要重新 `review-render`。普通原生团队里 `review-render` 由执行 Lead 调用，外部 Reviewer 的派发与收件就归该执行 Lead 同一会话，不能交给技术根或其他会话代跑。插件核对派发编号、任务书指纹、宿主写的收件凭据、当前段和轮次，并检查工作区是否还和最后一次检查一致。核对通过后走同一套问题校验和分类，结论、计数、修复轮、下一段和任务板都按原规则处理；不通过就什么都不写。团队任务没标上时返回里写明原因，再调用一次 `review-ingest` 只补办那个任务。
- 外审结果文件的 Schema 比内置通道宽：`triggerPath`、`failureCondition`、`continues`、`whyNotClosed` 已经不在必填项里，`entry`、`reachability` 也不再限定枚举。判据缺失的条目不再整轮拒收，而是和内置通道落到同一个疑问分类器上——缺 `triggerPath`、`failureCondition` 三要素不齐、没显式给出 `continues` 的 🔴 或必须修项照样只当疑问、不开修复轮；`entry` / `reachability` 写了别的值也不拒收，只在核实清单里标出来。
- 上面这段放宽有个例外要记清：类型约束还在。外置通道里 `triggerPath`、`whyNotClosed`、`entry`、`reachability` 必须是字符串，`continues` 必须是字符串或 `null`，`failureCondition` 必须是对象；写成数字这类对不上的值会被宿主 Schema 直接拒收，走不到疑问分类器。内置通道对 `failureCondition`、`continues`、`whyNotClosed`、`entry`、`reachability` 的类型错误是照收的（当疑问或线索处理），只有 `triggerPath` 不是字符串时也会退回整轮。所以「两条通道一样宽」只在判据缺失这件事上成立。
- 每条问题要带的字段：`entry`（这条问题从哪个真实入口进来，五值见 `docs/review/review-standard.md` 第 4 节；它只当核实时的入口线索，不决定开不开修复轮）、`reachability`（这条分支走不走得到，四档见 `docs/review/review-standard.md` 第 4 节；阻塞项要写，缺了不拦它进核实清单）、`failureCondition`（`when` 触发条件 / `actual` 实际表现 / `expected` 期望表现，三要素缺一不可，要能判真假，只写「存在风险」「理论上可能」的不算）、`continues`（这条是不是前面某一轮同一个洞的延续，不是延续就写 `null`，不能省略这个字段）、`whyNotClosed`（`continues` 点名了编号时必填，写清上一轮那次修复为什么没堵住这个洞）。降级口径：🔴 或必须修项缺 `triggerPath`、`failureCondition` 三要素不齐、或者没有显式给出 `continues` 的，一律按疑问处理——只写进结果，不开新修复轮；`reachability` 不在这个口径里，缺了或写错只让清单那行显示「审查者没写可达性」，不影响这条算不算疑问。
- 旧片有 🔴 或必须修项时停在 `verifying`，不直接开修复轮：插件把 Slice 置成 `verifying`，不扣派发次数、不写修复任务书、也不派修复，返回一张核实清单，逐条列出这一轮要核实的阻塞项——编号、级别、审查者原话、影响、`failureCondition` 三要素、触发路径、`entry`、`reachability`（缺了或不在四档里时照样进清单，那行显示「审查者没写可达性」）、`continues`（这一项点名了已经关闭的问题时，清单里写明「接的是已关闭的 X，多半是老洞换个说法——复现不了先判 `unverified` 保留，有反证才判 `refuted`」）。清单是给 Lead 实测用的线索：去跑命令、构造输入、读代码，看这条在现实中到底会不会发生。没有 🔴 或必须修项时照旧置 `reviewed`。
- 旧片的 `entry` 缺失或不在五个值里、`reachability` 缺失或不在四档里，都不另设停下：它们只进核实清单，要不要修由接下来的实测决定（`review-verify` 的写法见下一个动作条目）。
- 其他停下照旧：派发预算用尽（`budget`）、争议两轮（`dispute`）、要改契约（`review-contract`）三种和以前一样；修满轮次（`fix-limit`）这一步不会再出现——每条阻塞项都得先有本轮的实测结论，读修复轮上限的动作因此落在 `review-verify` 和 `resolve` 上。
- 旧片的新提出阻塞项、或者 `continues` 指向一条已关闭问题的（原来叫 `same-root` 停下，这个停下已经取消）：这一类不再停下，照常进 `verifying` 的核实清单，那行写明「接的是已关闭的 X，多半是老洞换个说法——复现不了先判 `unverified` 保留，有反证才判 `refuted`」，由 Lead 实测决定，不自动开修复轮，也不问用户。
- 查不清的怎么交：Reviewer 按合法交卷口径写 `unknown`（有些结论拿不到）或 `unverifiable`（材料不足、环境不允许验证）时回执照常收，原始摘要和 `issue.questionReason` 都保留进报告和待办；这类不是自动阻塞项，不会因为写了就开修复轮，也不会被当成没有。旧片用户跳过 `verify` 时不再调用 `review-verify`：单段或末段没核实的问题转到"可报告"并写进报告；按段实施的多段 Slice 还有下一段时保留未解决项，经 `review-render` 接下一段实施，不能直接去报告（整片审查模式不逐段审查，直接去报告并写明各段未单独审查）。
- 下一步（新片）：有阻塞就调 `review-verify`（不带 `verdicts`）消费结论；开修复轮后按 `dispatchHint.transport: 'new'` 把 `dispatchMessage` 交给新 Fixer，修完 `check`、`review-render`；没有阻塞就进报告或接下一段（整片审查模式直接进报告）；停下的按返回说明交用户。
- 下一步（旧片）：有 🔴 或必须修项时状态是 `verifying`——先逐条实测核实，再用 `review-verify` 交回每条结论和证据（实测办法见 `docs/module/lead-guide.md` 第 6.5 节）；还有 `confirmed` 的项才开修复轮；没有 `confirmed` 时（`refuted` / `downgrade` / `unverified` 都算）进 `reviewed`。`review-verify` 判定还有 `confirmed` 的项、开好修复轮之后，把修复任务书用 `send_message` 发给同一个 Tasker（外部审查也一样，修复不走外部 CLI），Tasker 交回后 `check`、再 `review-render`。修复轮里 Tasker 反过来驳某条时，它在交付文件的 `replies` 里答复 `refuted` 并附代码位置或命令输出（`refuted` 的 `evidence` 不能为空，否则检查不通过）；进了 `fixing` 之后不能改用 `resolve` 的 `issueOutcomes` 驳回。进 `reviewed` 就调用 `report`；需要用户决定时写明原因。

### `review-verify`

- 什么时候调：新片 `review-ingest` 把 Slice 置成 `verifying` 后，按返回调它消费 Reviewer 已收件的证据和结论；需要 Designer 技术裁决时也用它派发和收件。旧片在 `review-ingest` 把 Slice 置成 `verifying` 并给了核实清单、Lead 逐条实测完之后。执行 Lead 可做新流的常规消费和普通组 `choices` 取舍，但不能带 `verdicts`（旧片实测裁决归技术根）。
- 必填参数（新片）：`moduleDir`（或 `module`）、`sliceId`；**不传 `verdicts`**，新片传了会被拒绝。只带模块和 Slice 调用就是继续消费已收件结论或等在途裁决；需要裁决时按返回走——内置 Designer 交回用 `receipt`（裸 JSON 回执，带 `taskBookSha12`、`role` 是 `designer`），外部 CLI 用 `external_agent_run` 返回的 `resultPath`；原人已经停止、确实需要重派时带 `redispatch: true`，刷新任务书和收件凭据。
- 核对什么（新片）：消费已收件的 Reviewer 证据、修复方案和检查快照——普通阻塞开正式修复轮，给修复任务书、修复清单和派发消息（`taskBookPath`、`sha12`、`findingsPath`、`findingsSha12`（本轮修复清单及指纹）、`implPath`（Fixer 应写的交付文件）、`dispatchMessage`、`dispatchHint.transport: 'new'`），并冻结本轮验收用例；修复轮 `check` 可带 `findingsPath` + `findingsSha12`（只收本轮那一份）；同根争议或冲突改为派 Designer，返回可派发内容——内置给 `taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint`，外部给 `externalDispatch.args`；证据不足或预算用尽就停下说明。裁决有回执时核对派发登记、任务书指纹、角色、会话、段、轮和检查快照，外部还核对宿主收件凭据和文件指纹，返回裁决结果和下一步。
- 独立终审不设每段次数上限（新片）：`review-verify` 消费结论后，只要还有需要独立终审的问题，就照常开下一轮修复，修完由新派独立 Reviewer 复核；仍按派发次数和修复轮预算计，预算耗尽仍停，不能被普通复审冒充，也不能由机器验收放行。Designer 技术裁决每段最多一次不变；`redispatch: true` 只是重派同一次裁决，不开第二次。
- 必填参数（旧片）：`moduleDir`（或 `module`）、`sliceId`、`verdicts`（`[{ id, result, evidence }]`；`id` 是核实清单里的问题编号；`result` 四选一——`confirmed` 复现了、确实要修；`refuted` 有反证、确实不成立，才关掉；`downgrade` 能复现但后果不严重、降成 🟡 且不再是阻塞项；`unverified` 测不了或条件不足、无法证明也无法否证，问题保留、记进模块待办并在报告里明示；`evidence` 必填且不能是空串，写实际跑的命令和输出，或者代码位置）。
- 核对什么（旧片）：Slice 必须停在 `verifying`；`verdicts` 必须正好覆盖这一轮的核实清单——缺一条、多一条、编号重复都直接报错，一条结论都不记。已经交出结论的项不用再交一次，只需给还没有结论的那几条（全都有结论时不传 `verdicts` 也能调）。黄色必须修不会再被普通黄色自动待办规则提前关闭；旧清单里只有能由编号、段、发现轮和关闭时间证明属于这次误自动关闭的红色或必须修项才重开；较早轮次的结论不顶替本轮结论，本轮已有合法结论的项不要求重交，残缺或非法结论按记录有歧义拒绝。用户明确转待办或否决的结局不改；旧轮 `fix` 只保留用户曾要求修复的记录，不阻止有确凿自动关闭证据的问题重新核实。重开后的有效结论会同步处理原自动待办：确认要修或驳回的条目移出当前待办并保留处理历史，降级或未核实只保留一条最新待办。
- 落结论前先确认工作区还是被审的那一版（旧片）：插件再比一次工作区，和最后一次 `check` 对不上就拒绝这次核实，并当场作废这一轮的审查记录和核实清单（这一轮的问题一并关掉，结论记 `invalidated`），状态按最后一次 `check` 的来源回到 `implementing`（那次 `check` 来自修复轮则回 `fixing`）。重检路径写在报错里：让 Tasker 把改动重新交回来 → `check` → `review-render` 开新的一轮，不要拿旧清单交结论。
- 预算不够不丢结论（旧片）：结论先写进问题记录，再去看派发额度。额度不够时结论照样留着，只把待核实清单收窄——`verify.issueIds` 清空并标 `pendingDispatch`，Slice 停在预算停下；用户同意加次数后用 `resolve` 回到 `verifying`，再调一次 `review-verify` 就只用补还没结论的项，已经交过的不会再问一遍。已经关掉的问题不会被后来的结论改写：用户判 `backlog` 或 `user-rejected` 关掉的那条，即使本轮的结论是 `refuted` 也不会变成 `refuted-by-verify`，它保留用户给的结局。`unverified` 是保留不是驳回：问题保持未结束、进模块待办，不能当成通过，也不能拿「复现不了」当证伪。
- 返回什么（旧片）：每条结论的结局和还剩几条要修；还有 `confirmed` 的项时当场开修复轮——扣一次派发次数、写修复清单和修复任务书，给 `findingsPath`、`findingsSha12`（这轮修复清单和它的指纹）、`implPath`（Tasker 应该写的交付文件）、`taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint` 和 `handoff`（`role` 是 `tasker`、指向修复任务书），Slice 置为 `fixing`；没有 `confirmed` 的项时（驳回、降级或未核实）这一轮算过，Slice 进 `reviewed`，`handoff` 是 `reviewer`、指向这一轮的审查结果文件。这一段后面还有下一段时，返回的是下一段的实现任务书和派发消息。开了修复轮（或交出下一段）就是又真的派给 Tasker 一次，会写一条新的 Tasker 看表并安排到点提醒，超时提醒见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节。
- 停下（旧片）：修满轮次（`fix-limit`）只在每条阻塞项都有本轮结论之后才判定，预算不足也先留住结论再停；两种情况都不开修复轮，等用户决定。
- 下一步（旧片）：开了修复轮就把 `dispatchMessage` 原样发给同一个 Tasker，交回后 `check`、再 `review-render`；进 `reviewed` 就调用 `report`；还有下一段就按 `dispatchHint` 派下一次实现。恢复段的补办不一样：核实和必要复核完成后先停在该段，用户明确要求继续时才用 `review-render` 衔接下一段，不会在这一步自动派发。

### `review-recover`

- 什么时候调：按段实施的多段 Slice 的上一段跳过 `verify` 后，用户又明确要求返回补做核实：插件已经进入相邻下一段的 `implementing` 时可以返回相邻上一段；如果跳过核实被停在待换段（Slice 是 `checked` 或 `review-ready` 且带着待换段标记），也在这里回到原段核实，待换段未收口时不会继续换段。整片审查模式不逐段审查、没有待换段，不适用。`userQuote` 必须写明当前段尚未开始实施、相关 Tasker 已停手。只能返回相邻上一段或当前挂起的原段，不能指定任意目标段、问题编号、路径或强制开关。
- 什么情况下拒绝：当前段已有有效交付（包括还没收但可识别的交付）、在途或已有检查、审查记录，或者段与轮的旧记录无法唯一证明相邻关系时直接拒绝；还有生效的跳过规则时也拒绝，先按用户授权 `unskip`。拒绝时不改模块状态，也不取消提醒。
- 工作区没再变过：恢复上一段原来的待核实清单，状态回到 `verifying`，下一步用 `review-verify` 交结论。旧记录中只有能由编号、段、发现轮、关闭时间和自动待办写入记录共同证明是插件误关的红色或必须修项才重开；普通黄色、用户明确转待办或否决的结局不改。恢复后又发现工作区已变时，旧核实结论和旧轮次作废，但恢复编号保留，插件生成独立恢复任务书并转到可交付的重检状态，不会回到没有新凭据的普通实现状态。
- 工作区已经手工修过：状态回到上一段的 `implementing`，插件另写一份独立的恢复任务书。写这一段的新交付 JSON 时，顶层 `recoveryId` 必须填动作返回的恢复编号，再带 `resultPath` 和这次相同的 `userQuote` 调 `check`，然后正常 `review-render`、收新审查并核实。Tasker 交付则必须在回执里带这份恢复任务书的指纹；缺指纹的旧回执不收。旧交付即使换路径、只改格式，或被撤回派发换了说法，也不能冒充新交付；用户原话或“现在不复现”不能代替构建、测试、交付、快照检查和必要复核，也不能据此把旧问题判成已修或驳回。恢复要求的这一轮审查不能再用后来登记的 `review` / `recheck` 跳过规则省掉。
- 返回什么：`fromPart`（撤回的当前段）、`recoveredPart`（返回的上一段）、关联审查 `round`、当前 `status` 和 `next`；需要新交付时还有 `recoveryId`、独立恢复任务书 `taskBookPath` 和它的 `sha12`；`handoff` 为 `null`，不派下一段。恢复形成的待续记录绑定当时的检查编号、快照提交和审查轮，而且该轮必须已经收件并与当前检查同版本；此后又重检出另一版本时，旧待续会撤下，必须先完成新版本审查。用户明确要求继续时再调 `review-render`，这时才生成下一段的新任务书并计数。

### `resolve`

- 什么时候调：Slice 停在"等你决定"（`blocked`）、用户给出处理意见后；或者它没停下、但依赖的 Slice 已经退回/放弃而用户决定不等它们时（见下面"依赖豁免"）。要驳回旧片的问题不走这里：核实时用 `review-verify` 判 `refuted`；新片的问题结论由 Reviewer 和插件给出，用户要否决或转待办时用这里的 `issueOutcomes`。修复轮已经开起来（Slice 是 `fixing`）时走修复任务书里的 `refuted`（见 `review-ingest`）。
- 依赖豁免：下游 Slice 的推进动作（`design-ingest`、`design-confirm`、`check`、`review-render`、`review-ingest`、`review-verify`、`report`）会先核对依赖；依赖已经退回或放弃、又没被豁免时直接拒绝并说明。和用户商量后，用 `resolve` 记下"这一片不等那些依赖"（`userQuote` 必填），返回 `waived` 列表；接着原来的下一步就能继续。依赖还在交付中的不能这样豁免。
- 中断：这个动作的每次状态写入都按宿主的中断信号重新核对——等锁、准备候选文件、首次改名忙后重试之前被中断，都不写任何状态；没有被中断的重试仍然只记一次。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`；可选 `issueOutcomes`（`[{ id, outcome }]`，`outcome` 三选一：`fix` 要修，`user-rejected` 用户否决这条，`backlog` 转进模块待办；后两种都把问题关掉，`backlog` 另外记一条待办）、`addFixRounds`、`addDispatches`（非负整数，给这个 Slice 加预算）。停下时用 `issueOutcomes` 表态：`user-rejected` 判定这条不成立、把问题关掉，`fix` 判定还要修、接着开修复轮。
- 返回什么：解除停下后的状态，以及下一步（继续修、进入报告、或者再次停下并说明原因）；开修复轮时给 `findingsPath`、`findingsSha12`、`implPath`、`taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint` 和 `handoff`（`role` 是 `tasker`、指向修复任务书）。补发这一次、或者派下一段，都是真的又交给 Tasker 一次，会建一条新看表并安排到点提醒；只把预算加回去、没有真派发的停下不建表。之后超过 `convergenceReminderMinutes` 没交回，动作返回的 `text` 最前面会插 ⏰ 横幅并带 `overdue` 字段（见 `docs/shared/agent-dispatch.md` 的「催促提醒」一节）。依赖的 Slice 被 `revert` 退回、或者被 `abandon` 放弃时，下游的停下也用 `resolve` 解除，状态回到停下前的样子。
- 加预算不等于放行：只传 `addFixRounds` / `addDispatches`、不传 `issueOutcomes` 时，插件只把预算加回去，不会顺势开修复轮。这一轮还没有实测结论的阻塞项会带着核实清单回到 `verifying`——返回 `next: "verify"`、`round` 和 `verifyIds`，下一步是先调 `review-verify` 交结论。内部那个跳过核实的开关（`skipVerify`）只对「这一轮已经实测出结论」的项、或者「用户用 `issueOutcomes` 逐项裁决成 `fix`」的项生效；加轮次、加派发次数都不算对某条问题表过态，所以它们挡不住那几条回去核实。
- 独立终审不设每段次数上限（新片）：`issueOutcomes: fix` 之后只要还有需要独立终审的问题，就照常开修复轮，修完由新派独立 Reviewer 复核；仍按派发次数和修复轮预算计，预算耗尽仍停，不能被普通复审冒充，也不能由机器验收放行。Designer 技术裁决每段最多一次不变。
- 审查重派把派发预算用完的停下另算：它标着这一轮没有收到结果，`resolve` 加完次数后只把状态放回 `reviewing` 并提示 `review-render`，不动审查记录、问题数量和计数。
- `scope`、`contract` 两类停下不能用它：`scope` 停下（改到了范围外的路径）先用 `scope-add` 把路径补进范围，`contract` 停下（要改契约）先用 `decide` 记下用户的决定；`issueOutcomes` 只处理审查相关的停下（争议、修满轮次、派发预算这三种）。
- 下一步：按返回的下一步继续，多半是 `send_message` 给 Tasker 或 `report`。

### `report`

- 什么时候调：审查通过后；审查被跳过或作废时，状态是"可报告"，也用它。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`；可选 `style`（不传写完整版，旧模块的默认输出不变；显式传 `brief` 才写短版）。短版只把先要人看的结论和真要注意的项放前面、砍掉非证据叙述和空小节，跳过、失败、未验证、未解决项和证据附录照样写清，不能省略。
- 缺外部证据仍不能出报告：工作区标了 `external: true` 的编译 / 测试项没有登记齐证据时，`report` 直接拒绝并列出缺哪几项（外部证据不再拦 `review-render`，但最后交付要真实验证）；先用 `evidence-add` 登记，再重新 `report`。
- 返回什么：`report.md` 路径、`humanPatch` 和 `handoff`（`role` 是 `lead`，指向这份报告）；报告正文按人看的顺序排好，后面跟这些附录：插件检查发现的问题、审查结果、证据、改动文件、画面证据、手动证据、Tasker 说需要你处理的场景或资产、Tasker 申报的 include 例外、Tasker 自述；设计带编号要求时，证据后面还会多一节按编号交的要求证据。新片报告另有一节「附：复核方式」，按机器验收（只统计显式支持观察值的预配置测试）、定向复核、独立终审、技术裁决、`专家兜底`、未核实、待办分类；有 Designer 裁决结论时逐条列出编号、结论和证据，否则只显示裁决次数。旧片报告逐字不变。正文有用词不够日常时会给出提醒和命中位置。检查被跳过、没有基线、人工实现或审查被跳过时，报告会逐项写明"不是通过 / 没有验证"，不会拿跳过当通过。普通原生 P4 的报告不再显示或依赖模块 CL（旧 strict / V2 模块仍按原规则）。
- 返回什么：`report.md` 路径、`humanPatch` 和 `handoff`（`role` 是 `lead`，指向这份报告）；报告正文按人看的顺序排好，后面跟这些附录：插件检查发现的问题、审查结果、证据、改动文件、画面证据、手动证据、Tasker 说需要你处理的场景或资产、Tasker 申报的 include 例外、Tasker 自述；设计带编号要求时，证据后面还会多一节按编号交的要求证据。新片报告另有一节「附：复核方式」，按机器验收（只统计显式支持观察值的预配置测试）、定向复核、独立终审、技术裁决、`专家兜底`、未核实、待办分类；有 Designer 裁决结论时逐条列出编号、结论和证据，否则只显示裁决次数。整片审查模式的报告另附「附：整片审查模式（whole-slice）」，写明分段/并行实施、整片审查、各段未单独审查（不是跳过，也不是各段通过）。旧片报告逐字不变。正文有用词不够日常时会给出提醒和命中位置。检查被跳过、没有基线、人工实现或审查被跳过时，报告会逐项写明"不是通过 / 没有验证"，不会拿跳过当通过。普通原生 P4 的报告不再显示或依赖模块 CL（旧 strict / V2 模块仍按原规则）。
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
- 返回什么：给 Slice 记下 `commit`（时间、用户原话、那次检查的编号），状态仍然是已验收；插件删掉对应快照引用、保留 patch 和报告。普通原生 P4 不再读取或核对模块 CL，也不再提示「模块 CL 未提交」或「会自动建新 CL」，只登记提交记录。旧 strict / V2 与旧两代仍按原约定核对（旧两代比对可信基线到检查提交的树差别，改名按「一删一加」算），不一致只提示不阻止。批量登记（`all: true`）只处理还没登记过的已验收 Slice；显式点名一个已经登记过的 Slice 会报错说明不用重复；`all` 和 `sliceId` 同传会报错且不写；模块结束之后也能用它补登记。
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
- 下一步：按新方向重写阶段大纲（普通模式 Designer；原生双 Lead 由执行 Lead 起草），然后 `outline-ingest` → 和用户确认 → `outline-approve`；流程模式不是 `C` 时直接 `slice-start` 开始 S01。

### `evidence-add`

- 什么时候调：编译、测试、截图、抓帧这些证据不是插件自己跑出来的时候（比如 Unity MCP 编译、用户手动编译、用户截的图）。外部编译 / 测试证据的登记时机由 Agent 决定：可以在 `check` 之后、审查前后或修复后的合适时机登记，不再要求审查前登记齐；最终 `report` 前必须登记齐。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`evidenceKind`（`build` / `test` / `screenshot` / `capture` / `manual`）、`by`（`lead` 转交还是 `user` 手动）；登记编译或测试时还要 `name`（工作区里 `external: true` 的那一项）；`manual` 要 `caption` 和用户原话，截图和抓帧要 `files`。
- 返回什么：记下的证据和它属于哪一次检查，并保留是谁登记、用户原话等真实手工资讯。旧两代协议里，工作区标了 `external: true` 的编译或测试（以及审查/报告）继续按原有口径看最近一次检查上的登记结果。
- 看表和提醒：外部编译或测试没通过会当场把这一次检查判为没通过、Slice 退回 Tasker——这是一次真派发，会写一条新的 Tasker 看表并安排到点提醒；同时作废还在途的审查轮次，并取消那一轮 Reviewer 的到点提醒。派发次数用完、这次退回发不出去时不建看表，只停下等用户加次数。
- 下一步：外部证据不再阻止 `review-render`——缺证据时也能先 `review-render`（返回会提示缺哪几项）；最终 `report` 前必须把外部编译 / 测试证据登记齐，否则 `report` 拒绝出报告。报告里这些证据会带上是谁给的、用户原话是什么。

### `delivery-attempt`

- 这是旧受控交付协议的登记动作，普通原生团队不复用、不需要它：普通入口的切片交付只用单个汇总 Tasker 的一份 `resultPath` + `receipt`，不登记、不复活旧受控协议。只有另行获准的隔离构造器或历史受控记录还保留该动作名（参数与旧行为见 `lib/slice-module/delivery-attempt.js`）；执行 Lead 不能调用它。普通安装的 live 宿主不再装配受控派发适配器、写区门或旧 V2 授权端口；正式旧 `deliveryV2` 记录只读提示、不接管。

### `revert`

- 什么时候调：Slice 已经检查过、还没提交，用户说这次改动不要了。已放弃（`abandoned`）的 Slice 也可以用它退回改动。插件会改用户的工作区文件，所以必须带用户原话；已经登记过提交（`submitted` 记过 `commit`）的 Slice 会被拒绝，撤销提交请自己用 `git revert` 或 P4。普通原生退回不调用也不需要 `host-operation` 的 `rollback`：对非 `deliveryV2` 片，`revert` 只凭技术根身份、用户原话、最后一次检查留下的快照与前后冲突保护执行。
- 必填参数：`moduleDir`（或 `module`）、`sliceId`、`userQuote`。
- 返回什么：退回的是最后一次检查留下的那份 patch（不是现在的工作区，因为后面的 Slice 可能已经改过同一批文件）；`files` 列出退回了哪些文件，`changedSinceCheck` 列出检查之后工作区又改过、**没有**退回的文件；依赖它的、已经开工的下游 Slice 改成等你决定，已验收或已提交的只提醒。退回和后来的改动冲突时 `ok: false`、`needsUser: true`，工作区和 `module.json` 都不动，只把冲突位置列给你。写一半失败时按快照把工作区恢复，但不覆盖这期间新出现的内容，并如实说明工作区已经退回到哪一步。普通原生 P4 的 `revert` 只还原工作区文件内容，不自动改 P4 打开状态：不执行 `p4 revert` / `p4 print`，也不把文件从原来的 CL 或 default 撤出；已 check out 的文件请按需在 P4 中处理（返回的 P4 说明会提示这一点）。旧 strict 受控路径仍按原规则处理 P4 打开状态。
- 看表和提醒：退回会把 Slice 上残留的看表清掉，并取消它的到点提醒，不会再出现「其实没人可等」的横幅。
- 下一步：这个 Slice 退回后不能重新开工；要重做就和用户商量重新安排。下游被停下的用 `resolve` 解除。

### `host-operation`

- 什么时候调：用于请本人做一次人工操作：`start-confirmation`（按片指定执行 Lead 并正式开工确认）、`revoke`（整计划撤权：撤销这个模块、这个计划当前的全部授予并使执行 Lead 绑定失效，不是只撤某一片；带 `sliceId` 时仅当全部授予都属于该片才兼容，否则会在发问前拒绝并提示去掉 `sliceId` 按整计划重新发起；不自动终止进程或写者；也用于本人明确解除残留的旧开工确认）、`rollback`（旧受控协议遗留的单独退回授权；普通原生团队不使用，也不是普通 `revert` 的前提或有效授权），以及旧受控记录仍保留的 `design-confirmation` / `acceptance`（普通原生团队不需要）。普通安装的 live 宿主能力齐备时会自动发布本动作；零提供方回退、缺审批/身份能力或当前不是活普通根时不会发布或调用会被拒。`host-operation` 属于技术根，执行 Lead 不能调用。
- 必填参数：`moduleDir`（或 `module`）、`leadOperation`；`start-confirmation` 还必须带 `executorName`（技术根指名的真实一级、可直接续聊的执行 Lead 成员名，来自宿主会话树里当前根直属的 `kind: 'child'`、`mode: 'continuable'` 成员）。`start-confirmation` 必须带 `sliceId`（已开工的具体片，没有整模块级）和 `executorName`；`design-confirmation` / `acceptance` 也必须带 `sliceId`；`rollback`（旧受控遗留）可带 `sliceId`。`executorName` 只用于 `start-confirmation`，其它操作带它会报错。
- 绑定怎么算数：`start-confirmation` 由宿主向本人发起真实问答，同意后把**当前实际调用的根会话**、`executorName` 对应的成员 ID、模块、计划代次、片和版本绑定成一条开工确认。模型参数、`userQuote`、手填会话或仓库里的文件都不构成授权；弃答、拒绝、中断、委派调用、确认期间现场变化一律不记。`sliceId` 必须是一个已开工的具体片；只授权该片，不能给别的片复用，也没有整模块级开工确认。`revoke` 释放绑定，但不自动终止已在运行的进程或写者，要按实际状态核对是否已停写；同代撤权后旧执行 Lead 不复活，要重新 `start-confirmation`；同一片只允许一条绑定，要换执行 Lead 时先 `revoke` 旧绑定，再用同一 `sliceId` + 新 `executorName` 重新 `start-confirmation` 重授。旧正式 `deliveryV2` 记录、损坏标记和已激活旧授权只读保留、不接管；根可对旧授权发起 `host-operation` 的 `revoke` 止损，撤销后普通模块恢复可用；没有 `native-executor` 配对的残留（孤立）开工确认不会自动清理，也不被当作有效绑定；普通读写不因它被拦，但同一范围重新发起 `start-confirmation` 时会返回 `NATIVE_ORPHAN_START_HOLD`，须由本人通过 `host-operation` 的 `revoke` 明确解除后再重新发起。
- P4 工作区的 `start-confirmation`：普通单根原生团队走普通 P4 CLI 读取路径（`p4 -ztag info`，与 `init` / `check` 的旧 P4 行为一致）。工作区记录必须先带齐四个 P4 锚点（`client` / `port` / `user` / `charset`），原生 `p4` 从宿主 PATH 的绝对目录解析（不在工作区当前目录找同名程序）；缺任一锚点或找不到 `p4` 时，入口在发任何 P4 命令、弹任何确认之前就拒绝（零 P4 命令、不弹确认）。锚点齐全后，只读核验真实 `clientName` / `clientRoot` / `unicode`、user 身份与覆盖关系（工作区根与模块目录都在 client root 内），通过后只发原生开工确认，不会先请求只读 P4 范围授权。`port` 是显式连接入口（作为 `-p` 传给 `p4`），不拿 `p4 info` 的 `serverAddress` 与它直接比较：broker 场景下 `serverAddress` 可与 `P4PORT` 不同。不依赖 `p4ClientPath` 或 live P4 受信端口（二者仍是严格 P4 / 旧受控路径与诊断能力，不是原生必需），不要求也不写旧 `preRegistered` pending CL。归属核验只读 `p4 info`、不新建或改写 CL；普通原生 P4 动作也不再自动新建或管理模块 CL、不改 CL 描述（Tasker 自己 `p4 edit` / `p4 add`，`check` 只核对改动文件已开在任意 pending CL 或 default，`revert` 只还原工作区内容）；旧受控 V2 / 隔离严格路径仍按原要求预登记并按模块 CL 核对；Git 工作区不加这一步，流程不变。
- 执行 Lead 边界：执行 Lead 不能发起或改写开工确认；入口会先读宿主 admission，发现是执行 Lead 就拒绝并说明「执行 Lead 只能对被授权片做常规动作，不能调用 host-operation 发起本人操作或审批」。
- 返回什么：成功时返回宿主记下的操作（`operation`）和中文摘要，`changed: false`；撤权成功时还带 `stopRequested` 和可能的 `stopProblem`，但撤权不自动终止已在运行的进程或写者，要按实际状态核对是否已停写。本人拒绝或宿主拒绝时返回 `{ ok: false, text }`，这次没有写任何授予、没有投递任何消息。
- 开工前的能力要求：宿主按同一套要求核对独立本人复核、受信持久记录端口、受信路由分类、写区占用权威、可信读件与实际档位、受信实跑原件和受信交件身份；缺接口、只给异步结果、自报试验来源或状态未知都不算接通，在写授予之前就拒绝，并在 `status` 的诊断里点名。
- 重启之后：宿主按持久记录恢复绑定与受控范围，不要求已有片重新审批，也不重派；读不到在途范围时保持封闭，并在诊断里写明。
- 下一步：`start-confirmation` 成功后，技术根用 `send_message` 把首份任务书路径、指纹、派发消息和派发信息（`taskBookPath`、`sha12`、`dispatchMessage`、`dispatchHint`）交给执行 Lead（第一次签发交接）；`revoke` 之后按实际状态核对旧写者是否已停写，要重新生效须重新取得 `start-confirmation`；普通原生 `revert` 由技术根按用户原话、最后一次检查留下的快照与冲突保护执行，不使用也不需要 `host-operation` 的 `rollback` 独立授权（对非 `deliveryV2` 片不走那条检查；`rollback` 只是旧受控协议遗留，不是普通退回的前提或有效授权）。普通原生路径的 `design-confirm` / `accept` 由技术根在用户原话下直接调用，不需要 `design-confirmation` / `acceptance`。
