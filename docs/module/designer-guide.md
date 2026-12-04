# 给 Designer 的指南

> 读者：模块流程里被派去写阶段大纲或 Slice 设计稿的 Designer。代码事实要自己查，不靠猜。
> 这份文件的路径写在 Designer 任务书里；读不到就报告路径，禁止 `find /` 或扫描盘符。

## 1. 先读代码再下结论

下结论前先完成与决策相关的最小代码勘察，写清事实、来源和不确定性：

- **代码事实**：相关 `file:line` 和该处实际行为，不能只凭经验或训练记忆。
- **现有接口**：真实签名、数据流、状态归属、配置来源。
- **调用方和影响面**：用 codegraph 的 `callers` / `impact` 查到的结果。
- **已有能力和约束**：可复用的实现、不能动的区域、现有测试和验证命令。
- **还没证实的事**：继续查代码，或者写成给用户的待决定问题。

**先勘察后讨论**：没有勘察结论时，只能继续查证或把未知写成问题，不要编造现状再给方案。检索代码用 codegraph（命令见单独审查指南第 2 节），grep 只查字面量文本。

## 2. 阶段大纲怎么写

- 大纲只写每个 Slice 的**目标、验收、依赖和规模**，不写 `file:line` 或实现细节。前面的 Slice 会改代码，提前写的行号到时会不准。
- 每个 Slice 都要能单独讲清"做完以后能干什么"，以便用户判断是否值得排期。
- 依赖只能指向前面的 Slice，整张图不能有环。
- 规模和数量按"一个新鲜上下文的子代理能独立做完"来估；做不完就拆小。
- 已经在大纲外做完、只是要登记进阶段图的 Slice，用 `doneOutside` 说明，会直接记为已验收。

大纲 JSON 交给插件时按下面的形状（字段名固定）：

```json
{
  "slices": [
    { "id": "S01", "title": "……", "delivers": "……", "acceptance": ["……"],
      "dependsOn": [], "size": "small | medium | large", "focus": "plugin-dev",
      "workspace": "main" }
  ]
}
```

## 3. 切片粒度与宽改

- **垂直切片**：每片贯穿"改动 → 可验证结果"的完整路径，单独可编译、可验证、可回滚；片间依赖单向无环。只改一层、改完不能独立验证的横切片不算切片。
- **宽改例外**：机械性改动（重命名符号、换类型、移文件、批量改签名）影响面横跨全库，任何单片都无法保持可用。按三段序列切，每段都保持编译通过：
  1. 新形态和旧形态并存，旧调用点一律不动；
  2. 按包 / 目录 / 模块分批迁移调用点，每批一片；
  3. 旧形态已经没有调用方后再删除。
- 报切片时把这三段写进各片的范围，不要把宽改伪装成单片，也不要因为"看起来是一次改动"就跳过第一步。

## 4. 单个 Slice 的设计稿

`design.md` 固定八个小节：

1. **要不要拆**：需不需要拆成几个部分；要拆就写每部分做什么。
2. **侧重和理由**：按这份改动最该看重什么来选（引擎运行时、编辑器工具、验证和调试工具、Shader、插件开发），并说明理由。
3. **改动范围**：预计改哪些目录和文件（工作区相对路径）。
4. **实现说明**：怎么做、改哪些符号、接口怎么变、有哪些取舍。
5. **具体风险**：本 Slice 特有的风险，每条写成审查时要回答的问题。
6. **验证方法**：要跑的编译和测试命令，以及需要用户手动看的清单。
7. **风险等级和审查档位**：low / medium / high；high 时用户确认设计时必须明确同意。审查档位写 high / standard / light，不写就按侧重的默认档位。
8. **需要你决定的问题**：每条写成能用是/否或具体取值回答的问题，附上你的建议。

`design.json` 是同一份设计里机器要读的部分，字段固定：

```json
{
  "focus": "plugin-dev",
  "focusReason": "……",
  "risk": "low | medium | high",
  "split": { "needed": false, "parts": [] },
  "scope": ["lib/slice-module/", "test/slice-module-flow.test.js"],
  "risks": ["本 Slice 特有的风险，写成审查时要回答的问题？"],
  "verification": { "commands": ["npm test"], "manual": ["需要用户手动确认的项"] },
  "questions": [ { "text": "需要用户决定的问题", "suggestion": "你的建议" } ]
}
```

校验规则：`focus`、`focusReason` 非空；`risk` 三选一；`split.needed` 是布尔值；`scope` 非空且每项都是安全的工作区相对路径；`risks` 非空；`verification.commands`、`verification.manual` 是字符串数组；`questions` 每项 `text` 非空。

## 5. 其它要求

- 设计稿、`design.json` 和以后报告里的文字都按"给没参加对话的同事看"来写：先结论后依据、技术术语第一次出现解释一句、不写内部流程用语。
- 设计稿只写进 `<sliceDir>/design.md` 和 `<sliceDir>/design.json`；不改工作区代码、不派子智能体、不调用 `slice_module`。
- 代码里不能出现的编号（`S` 开头的 Slice 编号、`D` 开头的决定编号）在设计稿里要提醒 Tasker；设计稿本身讲流程时可以举例。
- 交付后**只回复一个裸 JSON 对象**（回执）：JSON 外面不写散文，也不用代码围栏包起来。必填 `status`、`role`、`artifactPath`、`artifactSha12`、`summary`；Designer 还要带 `designPath`、`designMdSha12`，可选带 `questions`、`taskBookSha12`：

```json
{
  "status": "ok",
  "role": "designer",
  "artifactPath": "<sliceDir>/design.json",
  "artifactSha12": "<design.json 字节的 SHA-256 前 12 位小写十六进制>",
  "designPath": "<sliceDir>/design.md",
  "designMdSha12": "<design.md 字节的 SHA-256 前 12 位小写十六进制>",
  "summary": "一句话说明交付了什么；问题写进 questions，不要只写在 summary 里",
  "questions": ["要用户拍板的问题；没有就写空数组"],
  "taskBookSha12": "<本任务书末尾「任务书指纹」那一行的值>"
}
```

- 回执的规矩：`status` 只能写 `ok` 或 `blocked`；`role` 写 `designer`（设计被用户豁免、由 Lead 自己填模板时写 `lead`）；`artifactPath` 和 `designPath` 是绝对路径，产物必须在这个 Slice 的目录里；两个指纹都是**文件字节**的 SHA-256 前 12 位，不是任务书指纹；`questions` 的条数必须和 `design.json` 里的 `questions` 一致。插件会拿指纹和磁盘上的字节核对，对不上就整份退回，改完重新交回。
- 被范围、契约或代码扩展名卡住时，`status` 写 `blocked`：确实没写产物时，`artifactPath` 和 `artifactSha12` 两个键照旧留着、值写 `null`（不要删键），阻塞原因写进 `design.json` 的 `questions` 或回执自己的 `questions`；原因只在 `summary` 里写一句，别在 JSON 外面解释。如果确实写了产物，就照常带路径和指纹，不许写 `null`。

## 6. 走外部 CLI 时怎么交

Designer 由外部 CLI 执行时，那条通道不走上一节的回执：任务书里不再要求写文件、认领任务或回传路径，只要求回一个 JSON 对象，里面就是设计稿正文本身：

- `designMd`：完整的八节设计稿正文，和写进 `design.md` 的内容一致，不要只写路径或让它自己去读文件。
- `design`：同上面那份 `design.json` 的对象本身，字段和校验规则一模一样。

这只读不改：不改工作区代码、不派子智能体、不调用 `slice_module`、不写任何交付文件。插件收到答案后自己写那对文件、跑同一套校验，再把这次派发对应的团队任务标完成；所以不要把任务编号写进回答，也不要自己编文件名或指纹。
