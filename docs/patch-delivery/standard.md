# 补丁交付规范

> 适用范围：实现和修复阶段往 patch 里写代码时；也是机械检查和代码审查的判据。由 `slice-module` 流程注入给 Tasker。
> 这份文档只管**语言无关的交付总则**：改动里放什么、文件段顺序谁排、交付 JSON 怎么填。**代码放置与 include 顺序已按语言分家**，从第 2 节的分流入口找对应文档。

## 1. 改动纯净度与最小改动

- **patch 只含源码变更，不含构建产物**：编译输出、日志、`.obj` / `.o` / 可执行文件、打包产物与截图中间文件都不进改动。
- 只改本片 `scope` 内的文件；确实必须动范围外的文件，用 `scopeRequests` 申报，不自己扩大范围。
- **不顺手重排无关既有行**：格式化、改名、导入整理都不混进本片的 diff。
- 不提交、不 `stash`、不 `checkout --`、不 `reset`：改动留在工作区，由用户提交。

## 2. 按语言分流：代码怎么放置

代码放置、文件组织与 include 顺序**按代码类型分别适用**，本文件不再重复：

| 代码类型 | 适用文档 | 要点 |
| :--- | :--- | :--- |
| C 族文件（`.h` / `.hpp` / `.hxx` / `.hh` / `.inl` / `.c` / `.cc` / `.cpp` / `.cxx` / `.mm`） | [`../coding/cpp.md`](../coding/cpp.md) | 内嵌类型先声明且新增项字典序、新增函数与变量按原有分块放、实现顺序 = 声明顺序、include 本类头文件在最上 + 三块分组 + 块内字典序。**违反任一条 = 必须修** |
| C#（`.cs`） | [`../coding/csharp.md`](../coding/csharp.md) | 一文件一职责、大文件用 `partial` 按职责拆、命名空间与目录结构一致、`MonoBehaviour` 生命周期连续且顺序固定。**不适用 include 顺序与声明字典序** |
| Shader（`.shader` / `.hlsl` / `.cginc` / `.compute`） | [`../coding/shader.md`](../coding/shader.md) | GPU 开销与变体数量、移动端精度、改前改后证据、循环与分支要理由、新 pass 与新关键字抽公共函数。**不适用 include 顺序** |
| 其余语言与文档（`.js` / `.ts` / `.py` / `.md` 等） | [`../coding/standard.md`](../coding/standard.md) | 通用设计原则、架构简洁、性能与交付要求；机械检查跳过 |

- 一片同时改多种语言时，每个文件按各自那份标准执行；机械检查只对 C 族文件跑三条：本类头文件在最上、新增 include 块内有序、头文件不 include 自己。
- 项目 `AGENTS.md` / `CLAUDE.md` 有更具体约定时项目优先；项目没写到的按上表执行。

## 3. patch 文件段顺序与工作区纪律

- **走 `slice-module` 流程时，文件段顺序由插件排**：`check` 动作用独立快照生成 patch，按文件类型分组（纯改名在最前、头文件在前、其余源码居中、构建脚本与测试在后），组内按路径排序。Tasker 不排段、不手工生成 patch、不碰用户的 `.git` 与索引。
- 手工产出独立 `.patch` 文件时，段序自己排且三条自证全做，见 [`../coding/standard.md`](../coding/standard.md) 第 6.2 节。
- 段序由插件排，不等于代码可以乱放：该新建头文件就新建、声明与实现分开放，插件才有文件段可排；整片塞进一个已存在的大文件，段序排出来也不成立。

## 4. 交付 JSON 填报口径

- `filesTouched`：本片实际改动的全部文件，写工作区相对路径，一个不漏。
- `report`：`done`（做了什么）、`issues`（问题和取舍）、`next`（下一步要注意什么），用中文说人话。
- `requirementEvidence`：设计里带编号要求时才要。这一轮到期的每一条要求各一条记录，字段是 `id`、`locations`（1–4 项 `{ path, kind, line? }`，`kind` 写 `changed` 或 `existing`）、`verification`（实跑的命令和实际结果，或者能重现的手工观察和结果），换成等价实现时再用 `equivalent` 写清实际入口、没沿用线索的原因和怎么保持原行为。它只说明做到了什么，不能拿来申请范围外改动，也不能拿来放宽设计里写死的约束。
- `designConflicts`：可选，最多 8 项 `{ id, reason, path? }`，`id` 取这次设计里的编号。它只是给 Lead 看的附带记录：不单独让流程停下，不改变检查结论，也不传给 Reviewer。
- `selfCheck`：跑了哪些命令、结果如何，并写上命中的语言标准的自检结论句（C 族如 `style: 2.1–2.4 已自检`，C# 如 `coding: csharp 1–4 已自检`）。
- `scopeRequests` / `assetRequests` / `contractQuestions`：要动范围外的文件、要用户准备的场景或资产、要用户拍板的约定，写在这里。
- `includeExceptions`：**只用于 C 族文件的 include 例外**（`{ file, reason }`）。本片没有 C 族文件时留空数组 `[]`，不拿它报别的语言的格式问题。
