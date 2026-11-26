# 子代理派发与消息协作（Lead 必读）

> 读者：Lead（主会话）。派发 Designer / Tasker / Reviewer 之前读这一份。
> 本文只讲「任务怎么交出去、后续怎么继续对话」；任务内容与输出契约在各自的任务书里。

## 一句话结论

`subagent` 一返回名字，这一轮就该结束：子代理干完活，结论会作为**新回合**自动送回；
用 `wait_agent` 等子代理只会一路等到超时，什么也不会发生。

## 工具真实语义

| 工具 | 真实语义 | 不要把它当成 |
| :--- | :--- | :--- |
| `subagent` | 派发即返回名字；子代理可续聊；完成通知作为**新回合**到达 Lead | 把返回当「已完成」 |
| `send_message` | 投递即返回；运行中的子代理在**下一步**消费，空闲的会开启新回合；`message delivered` 只表示投递成功 | 用它验证「子代理已看过 / 已照做」 |
| `list_agents` | 只报 `running` / `inactive`；`inactive` 只是没在跑回合 | 把它当完成判据或成败信号 |
| `wait_agent` | 只等**用户**插话这类新输入到达 `next-step`；超时返回 `timedOut:true` | **禁止用它等子代理完成** |
| `interrupt_agent` | 请求子代理停止当前工作；之后仍可 `send_message` 续聊 | 用它当唯一的取消手段（非强杀） |

原因：子代理的完成通知走 `next-turn`（会为 Lead 开启新回合），而 `wait_agent` 只看 `next-step`
（用户插话那条队列）。两者不是同一条队列，所以等子代理必然空转到超时。

## 派发协议

1. **渲染任务书**：`slice_pipeline_run` 的 `design` / `render-*` / `review`（带 `renderDesign` / `renderReview`）
   返回 `taskBookPath`、`sha12`、`dispatchMessage`，并把任务书写进 `<outDir>/prompts/`；
   回包**不内联任务书全文**，只给路径、指纹和开头预览。
   外部通道（`externalAgents.<role>.enabled`）另给 `promptPath`（`<outDir>/external/` 下、正文恰好等于被指纹的 prompt）
   且不给 `dispatchMessage`：那一档走 `external_agent_run`，`promptPath` / `promptSha12` 照 `dispatchHint` 抄。

2. **派发**：`subagent({ name, description, provider, model, reasoning_effort, cwd, prompt: dispatchMessage })`。
   `prompt` **原样用 `dispatchMessage`**，不要复制任务书全文——子代理自己会 `read` 那个文件。
3. **结束回合**：派发完就把本轮收尾（一句话说明在等谁），**不要紧接着 `wait_agent`**。
   子代理完成会自动开新回合，届时再继续（机械预检、下一轮渲染等）。
4. **中途补信息**：`send_message({ agent, message })` 后同样结束回合。
   运行中的子代理在下一步收到；空闲的会被拉起来开新回合。
5. **修复轮（fix）**：`render-fix` 重新渲染任务书（同一片同一轮覆盖同名文件），
   再用 `send_message` 把新的 `dispatchMessage` 发给**同一个** tasker；不要重新 `subagent` 同名。
6. **要打断**：`interrupt_agent`；打断后要它继续做，仍用 `send_message`。

## 回收也走路径，不搬正文

| 子代理产出 | 落盘位置 | Lead 传给 `slice_pipeline_run` 的字段 |
| :--- | :--- | :--- |
| tasker 实现结果 | `render-implement` 回包给的 `implPayloadPath`（`<outDir>/impl/<sliceId>-impl-r<n>.json`） | `implPath` |
| tasker 修复结果 | `render-fix` 回包给的 `implPayloadPath`（`<outDir>/impl/<sliceId>-fix-r<n>.json`） | `implPath` |
| reviewer 审查结果 | `<outDir>/reviews/<sliceId>-review-r<n>.payload.json` | `codeReview:{reviewPath}` |
| 上一轮审查（供修复/复审） | `<outDir>/reviews/<sliceId>-review-r<n>.json` | `findingsPath` |
| 设计结果 | 宿主自动写 `design.json` + `plan.json` | `codeDesign:{...}`；之后 `planFile` 可省略 |
| 本片讨论结论 | 宿主合并进 `plan.json` 的 `slices[i].discussion` | `discussion` 对象 |

实现轮与修复轮的文件名带阶段名，因为两轮都从 `round=1` 起算：只按轮次命名会让修复轮的输出盖掉实现轮的输入 payload。

`render-fix` 的任务书只带 findings 的**文件路径**，整份审查 JSON 不内联：条数一多就会顶过工具的单次回包上限，
而截断等于丢条目。`findings` 对象与 `findingsPath` 两种交法都由宿主统一落盘到
`<outDir>/reviews/<sliceId>-findings-r<n>.json`，任务书拿到的就是这个绝对路径；文件正文是宿主拆掉 review 落盘信封
`{round, codeReview, …}` 之后的 `codeReview` 本体，与脚本回收时拿到的表示一致，任务书按其中的 `findings` 数组逐条处理。

Lead 全程只认路径和 `sha12`：不抄 payload、不改 `plan.json`、不重述任务书。

## 名字与生命周期

- 建议命名：`designer-<task>`、`tasker-<sliceId>`、`reviewer-<sliceId>-r<round>`。
- 一片只有一个 tasker，常驻到该片交付；复审默认**每个 round 一个新 reviewer**（保盲审）。
- `inactive` 不是死亡：`send_message` 会让它开新回合。
- 对同一角色同一片再派一次 `subagent` 会得到**第二个**子代理，两边会抢同一工作区。

## 常见症状对照

| 症状 | 真因 | 正确做法 |
| :--- | :--- | :--- |
| Lead 长时间没进展，日志里一串 `wait_agent` `timedOut:true` | 用 `wait_agent` 等子代理 | 派发后结束回合，等完成通知开新回合 |
| 同一个 tasker 被反复 `send_message` 十几 KB 任务书 | 没有任务书落盘，只能复制正文 | 只发 `dispatchMessage`，正文留在 `taskBookPath` |
| 子代理说没看到任务 / 输出对不上 | 内联任务书被截断或二次改写 | 让子代理 `read` `taskBookPath`，核对 `sha12` |
| 同一 tasker 派了两次、工作树互相覆盖 | 用 `subagent` 重名再派 | 复用名字，只 `send_message` |
| 消息发出去了但子代理没反应 | 把 `delivered` 当成已处理 | 看 `message delivered` 只作投递凭据；观察它下一步动作，别重复刷同一段 |

## 什么时候才可以用 `wait_agent`

只有一种：问题已经交给**用户**、本轮没有别的可做，等用户回话。此时 `timedOut:true` 属正常，
直接结束回合即可，不要拿它当子代理的等待手段。
