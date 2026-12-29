# Changelog & Release Policy

## 版本迭代规则

1. **Bug 修复不迭代版本号**：单纯修复 Bug 时保持当前版本号不变，所有修复条目持续追加记录在本文件 `## Unreleased Bug Fixes` 下；后续推送 GitHub Release 时，自动汇总列出自上一 Release 以来的全部累计 Bug 修复。
2. **仅 UI 更新或新功能迭代版本号**：只有引入 UI 变更或新功能时才递增版本号（同步更新 `apps/desktop/package.json`、`packages/host-rpc/src/runtime.ts`、`packages/llm/src/protocol.ts` 等处）。

---

## Unreleased Bug Fixes（待下次 Release 汇总）

- （暂无）

---

## v0.5.3（已发布 Release）

- 已发布至 GitHub Release：https://github.com/JeffKeeping/LiteCode/releases/tag/v0.5.3

### 交互精简、压缩阈值调优与纯代码预览高亮
- **P1 移除后台 AI 会话标题摘要请求**：彻底删除首轮发送后后台调用大模型生成标题的异步请求（零额外 Token 消耗并彻底消除低并发渠道下与主对话撞车触发 429 的风险），改为纯本地首句自动切分（剔除换行、多余空格与文件引用标记，中文约 14–18 字 / 英文自然词边界，完整保护 `userRenamed` 手动重命名）。
- **P2 精简「删除会话」确认弹窗**：移除弹窗内冗长的内部哈希日志与附件文件滚动列表，仅保留简洁明确的标题与删除提示文案，后台完整清理 `.jsonl` 日志与关联附件逻辑不变。
- **P1 上下文压缩引擎阈值与计数口径调优**：L2 自动压缩阈值动态绑定至 `min(contextWindow * 0.80, contextWindow - 32000)`（如 `1M -> 800K`、`300K -> 240K`、`128K -> 96K`），L1 轻量工具输出微压缩门槛提升至 `max(contextWindow * 0.50, 120000)`；上下文浮层 `压缩次数` 仅统计真实 L2/L3 摘要压缩（不再将 L1 `compaction/prune` 混计入压缩次数）。
- **P1 右侧纯代码预览与浮窗预览统一单列行号与语法高亮**：抽离共享多语言语法高亮分词器（支持 JS/TS/HTML/CSS/JSON/Python/Shell/Markdown 等浅/暗双主题配色），右侧未修改源码预览统一复用单列 `tabular-nums` 行号槽与横向滚动布局，并支持点击 `#L18-34` 链接自动滚动至目标行并柔和背景高亮（HTML 文件支持源码/预览一键切换）。

---

## v0.5.2（本地构建，未推送 GitHub）

### 界面字体升级
- **全局 UI 字体切换为离线内置 Inter（v3.19 可变字体）**：从 `ohsevin/inter` 离线集成 `Inter-roman.var.woff2` 与 `Inter-italic.var.woff2`（覆盖 `100–900` 全字重与斜体，含 SIL OFL 许可证），将全局界面字体栈首选项切换为 `"Inter"` 并平滑回退系统中文无衬线字体；同步补齐 `--font-sans` 变量定义以统一批注框与会话内检索栏字体。

---

## v0.5.1（已发布 Release）

- 已发布至 GitHub Release：https://github.com/JeffKeeping/lite-agent/releases/tag/v0.5.1

### 稳定性、交互体验与交付渲染升级
- **P1 429 限流自动退避重试与状态倒计时**：修复流式 `timing` 事件阻断 429/5xx 重试的隐患；支持严格遵循服务端 `Retry-After`（秒数或 HTTP 日期）或指数退避加抖动（`2s -> 4s -> 8s -> 16s`，单次上限 `30s`，默认最多重试 4 次），同步覆盖非流式短请求，完整绑定 `AbortController` 秒级中断，并在执行状态行以中性灰展示轻量化倒计时（如 `触发限流，4s 后自动重试 (1/4)...`）。
- **P1 全站文件引用标签统一科技蓝与拖拽排序**：底部输入框内文件标签与已发用户消息气泡内文件胶囊统一采用科技蓝（浅色 `#F3F4F6` / `#2563EB`，暗色 `#262626` / `#60A5FA`），移除原生 `title` 悬浮噪声并补齐一键 `×` 移除及右键菜单；支持在输入框内左键按住拖拽移动文件标签位置/排序（带 `2px` 垂直落点指示线），不破坏输入文本与键盘编辑。
- **P1 修复新建任务工作区归属**：追踪侧边栏当前选中的工作区文件夹（`selectedWorkspacePath`，点击/挂载/新建文件夹或切换会话时自动同步并高亮）；点击顶部 `+ 新建任务` 自动继承当前选中文件夹而非重置为「无文件夹」，首条消息落库精准归入目标文件夹并绑定 Agent 工作目录 `cwd`。
- **P1 交付渲染防 Markdown 相对路径源码裸露与收尾精简**：升级 [markdownParser.ts](apps/desktop/src/components/markdownParser.ts) 与 [MarkdownRenderer.tsx](apps/desktop/src/components/MarkdownRenderer.tsx)，自动将 `[index.html](index.html)`、`[assets/base.css](assets/base.css)` 等相对路径链接渲染为可点击、可右键 7 项菜单的科技蓝文件胶囊；原地优化系统提示词 `# Communicating with the user`，收敛行内文件引用与收尾清理规范。

---

## v0.5.0（本地构建，未推送 GitHub）

### 核心架构重写、纯净双段式系统提示词与全仓审计
- **彻底移除「浏览器插件」功能**：移除设置页「浏览器插件」配置卡片与样式、移除主进程本地桥接服务与端口监听、从工具注册表删除 6 个 `browser_*` 工具，并删除 `packages/browser-extension/` 与相关打包资源配置；同时保持对旧版 `settings.yaml` 中遗留 `browserControl` 字段的安全忽略与向下兼容。
- **全量清零第三方品牌残留与统一规则发现**：清理全仓代码注释、提示词与规则加载中的第三方 Agent 品牌名，项目级规则统一识别 `AGENTS.md`、`.lite/rules/**` 与 `.litecode/rules.md`，不再读取外部产品规则文件名。
- **双段式纯净 System Prompt 与 Prompt Cache 物理边界**：彻底清空此前多轮堆叠的自定义提示词补丁，重写为高信噪比双段式系统提示词（以 `<!-- __SYSTEM_PROMPT_DYNAMIC_BOUNDARY__ -->` 分隔跨会话静态核心与单会话动态工作区/环境/项目规则）；`LlmGateway` 新增 Anthropic-compatible 中转渠道 `cache_control` 400 自动降级重试。
- **Agent 执行引擎、3 级压缩与 Subagent 隔离重写**：
  - `StreamingToolExecutor` 支持流式 Schema 预校验、只读工具并发与写操作独占串行栅栏、流中断 `tombstone` 作废回滚及 `max_output_tokens` 自动续写（上限 3 次）；
  - `CompactionPipeline` 升级为 L1 保留最近 5 条工具结果原文的微压缩 + L2 逐字保留用户约束的结构化 `<summary>` + L3 413 应急压缩与压缩后自动从磁盘重读最近 5 个文件并重新挂载项目规则；
  - 新增并发安全 `glob_files` 工具、`run_shell` 前后台切换与退出清理、`edit_file` Windows CRLF 容错匹配、PowerShell UTF-8 输出编码修复及 Subagent 反中继同意与禁止落盘 `.md` 报告铁律。

### 累计 Bug 修复（自 v0.4.9 起）
- **P1 修复代码 Diff 预览行数暴涨（如 `+2 -3` 误爆 `+1437 -1437`）与单列行号精简**：前后端统一升级为 CRLF 归一化 Myers `O((N+M)*D)` 算法并提升快照上限至 `2_000_000` 字符；`DiffInspectorDrawer` 左侧冗余双列行号精简为单列行号 `diff-ln single`。
- **测试集瘦身与分层构建提速**：将 41 项单体回归测试归并为高内聚业务域测试文件，并拆分日常快路径 `verify:fast` 与发布打包校验 `verify:release`。

---

## v0.4.9（本地构建，未推送 GitHub）

### 核心修复与交互升级
- **P0 修复右侧代码/Diff 预览偶发白屏**：为右侧 `DiffInspectorDrawer` 绑定步骤级稳定 `key` 并自动重置滚动位置，加入请求序号竞态防护（丢弃过期异步响应），加载中渲染骨架屏，Diff 为空或拉取失败时自动降级展示完整源码或明确不可用提示。
- **右侧图片预览指针中心滚轮缩放与拖拽平移**：改用原生非被动 `wheel` 监听实现 `25%–500%` 以鼠标指针为中心的平滑缩放，支持放大后左键拖拽平移（`grab` / `grabbing`）、双击切换与顶部 `- / % / +` 复位控件。
- **附件图片强制落盘合法扩展名**：`ContentAddressedAttachmentStore` 按文件头 Magic Bytes / MIME 自动补全 `.png` / `.jpg` / `.webp` 等扩展名；打开文件夹/默认程序/另存为历史无扩展名附件时自动补全可识别副本，确保系统直接识别为图片。
- **文件/图片蓝字 7 项桌面级右键上下文菜单**：所有正文蓝字文件胶囊及时间线 `创建文件` / `编辑文件` / `分析图片` / `读取文件` 均支持右键呼出 Portal 顶层防溢出菜单，完整支持「在侧边栏打开 / 在浮窗中打开 / 在文件夹显示 / 使用默认应用打开 / 复制文件路径 / 另存为... / + 添加到对话」。
- **视觉悬浮降噪**：彻底移除执行日志行与文件蓝字链接上的原生 `title` 悬浮提示，保持鼠标静止悬停时的纯净桌面观感。

---

## v0.4.8（本地构建，未推送 GitHub）

### 界面精简与交互升级
- **彻底移除「↓ 回到底部」悬浮按钮**：清理主对话区悬浮胶囊按钮组件、关联状态、CSS 样式与词条，同时完整保留原生滚动与流式输出自动跟随机制。
- **取消执行状态栏吸顶（Sticky Header）**：移除 `.master-timeline-header` 的 `position: sticky` 吸顶定位与悬浮遮罩样式，恢复普通文档流随内容自然滚动。
- **模型选择器内支持快捷自选上下文窗口**：悬停模型通过 Portal 弹出带防溢出翻转的极简「模型详情卡」，底部新增 `上下文窗口` 级联子菜单；依据模型真实上限（`maxContextWindow`）动态生成档位（如 1M 模型提供 `300K` / `600K` / `1M`、200K/262K 提供 `128K` / `200K|262K`、128K 提供 `64K` / `128K`），切换后立即同步模型标签、底部上下文进度环、当前会话自动压缩触发阈值，并持久化标记 `isContextManuallyEdited = true`。

---

## v0.4.7（本地构建，未推送 GitHub）

### 新增与交互优化
- **「分析图片」蓝字样式统一与右侧图片预览抽屉**：执行日志中的 `分析图片` 行统一为单行极简结构与科技蓝可点击目标，移除对话流内联缩略图与 `截图完成 · 无控制台报错` 冗余文案；点击后滑出右侧预览抽屉展示原图、分辨率标签与点击/滚轮缩放。
- **1M 上下文窗口全量对齐与旧缓存自动刷新**：扩展 `/v1/models` 上下文字段解析（含 `limits.context`、`top_provider.context_length`、`max_input_tokens` 及字符串数值）与内置 1M 模型家族映射表；新增 `isContextManuallyEdited` 标记，升级启动与重新拉取模型时自动刷新未手动修改过的旧缓存模型。
- **首轮消息智能摘要命名升级**：轻量异步摘要请求设置 `max_tokens: 30` 与低温度 `0.2` 并自动透传 `x-opencode-session` 与 `User-Agent`；兜底截断按自然词边界拆分、保留英文词间空格并自动清理未闭合引号。
- **「Token 消耗趋势」柱状图悬浮提示（Tooltip）**：近 7 日 / 近 30 日视图支持全列垂直热区高亮、极简等宽数字悬浮卡片（日期、总 Token 与输入/输出明细）及左右边缘防溢出对齐。

### 视觉与布局修复
- **吸顶执行状态栏顶部零漏字穿透**：移除滚动容器顶部外缝隙并将 `padding-top` 下移至内容容器，展开态吸顶头固定 `top: 0; z-index: 12; border-radius: 0` 与实色底色及顶部遮罩阴影，彻底消除滚过日志从吸顶栏上方漏出。
- **分栏窄态输入舱浮层零遮挡**：将上下文详情卡片、权限菜单与模型选择器通过 `createPortal(..., document.body)` 提升至顶层（`z-index: 1200`）并接入动态边界防溢出偏移算法，右侧预览抽屉展开时不再被左侧边栏遮挡裁切。

---

## v0.4.6（已发布 Release）

- 已发布至 GitHub Release：https://github.com/JeffKeeping/lite-agent/releases/tag/v0.4.6
