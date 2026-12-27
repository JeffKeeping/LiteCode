# Lite Agent

**Lite Agent** 是一款基于 14 个内聚 TypeScript 微内核模块打造的极简多模型桌面端 AI Agent 软件（Electron + React + Vite + Node.js），内置跨平台 OS 级进程沙箱、轮次级权限快照、全格式文档与双轨无感视频多模态管线、事件溯源 JSONL 会话存储、KV-Cache 优先上下文治理，以及原生系统托盘常驻体验。

> 最新发行版（Windows x64 安装包与便携版）：[GitHub Releases — v0.2.8](https://github.com/JeffKeeping/lite-agent/releases/tag/v0.2.8)

---

## 一、界面截图与核心功能介绍

### 1. 极简工作台与工作区目录管理

左侧导航栏提供独立 `工作区` 一级区块头与文件夹挂载/新建入口（支持选择本机已有目录或一键新建工作区文件夹），与 `无文件夹` 分组并列展示；主画布采用黑白灰极简壳体配雷电紫（Electric Purple）工作区强调色，底部聚合 `+` 全格式文件导入触发器、权限模式胶囊、环形上下文用量指示器与四维复合模型触发器。

![Lite Agent 主界面（浅色模式）](docs/screenshots/home-light.png)

### 2. 语义化执行流、双区终端卡片与右侧 IDE 代码审查抽屉

- **动词优先语义化时间轴**：顶部单行聚合本轮操作（如 `已探索文件、编辑文件、执行命令 +5 -0`），内部无边框展示 `分析文件`（含 `#L1-41` 行号徽标）、`分析图片`、`创建文件` / `编辑文件`、`调用工具 / MCP` 与 `运行命令`。
- **双区条件分割线终端卡片**：展开态采用等宽圆角双区卡片——上半区展示语义状态圆点（绿成功 / 红失败 / 雷电紫脉冲执行中）、工作目录标识、一键 `复制` 按钮与 `$ ` 命令行；下半区仅在有输出时渲染 1px 通栏水平分割线与可滚动日志，无输出时干净收口。
- **右侧滑出式 IDE Diff 抽屉**：点击任意文件修改行即在右侧滑出统一 Diff 审查抽屉，提供语法高亮、红绿行号槽、未改动区段折叠展开与文件定位。
- **实时待办悬浮条与解码吞吐统计**：支持增量同步待办状态与完成后自动淡出；底部实时统计纯解码吞吐（`token/s`）与累计耗时。

![语义化执行流、双区终端卡片与代码 Diff 抽屉（浅色模式）](docs/screenshots/workflow-timeline-diff.png)

### 3. 暗黑层级美学、实时上下文拆解与流畅渲染引擎

- **物理层级暗黑主题**：遵循“越近越亮”三阶层级（主画布 `#141416` → 侧栏 `#1b1b1e` → 输入卡 `#242429`），原生窗口底色随主题实时同步，杜绝窗口唤醒白屏。
- **60fps 自适应吐字与防抢滚动**：`requestAnimationFrame` 平滑渲染与方向感知防回弹滚动；8 会话 LRU 内存缓存配合异步非阻塞 JSONL 加载、`startTransition` 渐进首屏与客户端事件 Base64 剥离，实现 `< 16ms` 零闪屏历史会话切换。
- **三段式上下文用量与精准缓存命中率**：环形上下文弹窗按 `系统提示词 / 工具定义 / 会话消息` 三段展示，缓存命中率严格截断至小数点后两位（防止 `99.998%` 误进位至 `100.00%`）。

![暗黑模式工作区与代码审查视图](docs/screenshots/dark-mode-workspace.png)

### 4. 多模态文件解析、双轨无感视频管线与零底栏即时设置

- **全格式文档与媒体双形态导入**：
  - **文档类**（`.docx` / `.doc` / `.pptx` / `.ppt` / `.pdf` / `.md` / 代码）：零原生插件依赖内置纯 Node 解析器，底层绑定本机绝对路径，前端在文本输入框内联渲染不可拆分的雷电紫 `[文档图标] 文件名.后缀` 令牌，支持跟随光标排布与单次退格删除。
  - **媒体类**（PNG/JPG/WebP/GIF/BMP、MP4/WebM/MOV/MKV）：输入框上方 1px 分割线托盘展示 `48×48px` 圆角缩略图（右上角 `×` 移除），点击展开全屏深色灯箱，支持高清滚轮/拖拽缩放（`25%–400%`）、`<video controls>` 本地流式播放（HTTP `206 Partial Content`）、复制与另存。
- **双轨无感视频理解管线**：
  - **轨道一（原生视频直传）**：模型开启 `视频` 输入类型后直接通过 `video_url` 多模态协议直传视频流。
  - **轨道二（客户端静默视听解包）**：未开启原生视频的识图模型在发送前由客户端后台静默完成自适应时序抽帧（`<=10s` `1-2fps`，`>10s` `8-24` 帧）、画面右下角时间戳叠印（`00:02.4`）与音轨提取/ASR（支持本机 `ffmpeg` 或零依赖 Electron 离屏 HTML5 `<video>+<canvas>` 双引擎），零 Shell 工具调用、零执行流污染。
- **零底栏即时保存设置页（`Ctrl+,`）**：支持动态增删改第三方平台与自定义 OpenAI / Anthropic 协议接口，按模型单独配置上下文窗口、最大输出 Token 与 `文本 / 图片 / 视频` 三模态能力。

![设置页与多模型三模态能力配置](docs/screenshots/settings-models.png)

### 5. 核心底层能力总览

| 维度 | 核心机制 |
| --- | --- |
| **安全与权限引擎** | 单一数据源持久化同步（冷重启零脱节）+ 轮次级不可变权限快照（运行中切换自动延迟至下一轮生效）；Deny-First 规则 + 9 项 `bypassImmune` 硬熔断 + 三轴权限（`SandboxMode × ApprovalPolicy × PlanMode`）+ 跨平台 OS 沙箱 |
| **Windows 终端自动探测** | 多策略发现本机 `PowerShell 7 (pwsh)`（兼容 Microsoft Store 0 字节 `AppExecLink` 重解析点）、`Windows PowerShell`、`Git Bash` 与 `CMD`，系统提示词自动匹配当前终端语法 |
| **静默视觉自检与收敛护栏** | 内置离屏 `preview_page_capture` 工具一键捕获页面截图及全部 `console.error`/未捕获异常；连续 3 次同文件微调自动触发 `<convergence-guardrail>` 防止死循环 |
| **上下文压缩与长期记忆** | KV-Cache 静态前缀锁定 + L0–L5 分层压缩（含 72% 免费裁剪、80% 后台预计算热切、HTTP 413 四阶自救）；4 类持久化长期记忆 + `autoDream` 蒸馏 + 懒加载 SQLite FTS5 全文检索 |
| **桌面原生常驻体验** | Windows 右下角系统托盘常驻（单击/双击唤起，关闭按钮默认隐藏至托盘）；托盘退出前自动检测运行中任务并弹出二次确认保护，防止误杀进行中的工程任务 |

---

## 二、客观优缺点分析

### 优势（Strengths）

1. **高内聚、低耦合的 14 模块工程架构**：核心内核、事件溯源会话、多渠道 LLM 网关、工具管线、OS 沙箱、权限引擎、压缩管线、多智能体与桌面壳体完全分层解耦，20 项端到端自动化集成测试覆盖全链路关键不变量。
2. **真正的本地化与隐私安全边界**：全量会话以可读 JSONL 落盘、密钥独立隔离在 `.credentials.yaml` 并对子进程环境脱敏；无需注册账号或绑定云端中转即可直连任意 OpenAI / Anthropic 兼容模型或本地网关。
3. **面向真实工程任务的执行体验**：语义化时间轴、双区条件分割线终端卡片、IDE 级 Diff 审查抽屉、无感视频解包与原生离屏视觉自检，让代码开发与多模态分析闭环更紧凑、噪音更低。
4. **权限确定性与桌面级稳定性**：单一数据源权限同步消除冷启动脱节，轮次级不可变快照保证单轮执行连贯可预期；8 会话 LRU 缓存、Base64 渲染剥离、无白屏唤醒与系统托盘防误退出守护显著提升长期常驻体验。
5. **零原生二进制编译门槛**：`.docx` / `.pptx` / `.pdf` 文档解析与离屏视频抽帧均不依赖额外原生 `.node` 插件或强装 `ffmpeg`，在纯净 Windows 环境开箱即用。

### 当前局限与待改进（Limitations）

1. **安装包体积受 Electron 运行时制约**：内置完整 Chromium 与 Node 运行时，Windows 安装包约 88 MB、解压运行目录约 192 MB，相较原生 Rust/Tauri 桌面应用体积与冷启动基础内存偏大。
2. **代码签名与跨平台发行覆盖**：当前 Release 仅提供未进行商业代码签名的 Windows x64 安装包与便携版（首次运行可能触发 Windows SmartScreen 提示），macOS（`.dmg`）与 Linux（`.AppImage` / `.deb`）安装包尚未纳入自动化发布流水线。
3. **复杂扫描件 PDF 与无本地 ASR 场景**：内置轻量 PDF 解析器针对文本层与 `FlateDecode` 流优化，对纯扫描图片型 PDF 仍需结合识图模型或外部 OCR；视频音轨离线语音转写依赖本机 `ffmpeg` 与可用 Whisper/ASR 接口，纯离线无 ASR 环境仅提供画面时序帧理解。
4. **尚无自动化在线更新与多端云同步**：会话历史、长期记忆与配置均严格保存在本地 `~/.lite-agent` 与工作区目录，暂不支持跨设备云同步与内置静默热更新（需手动下载新版本安装包覆盖升级，升级过程保留原有本地数据）。
5. **超大型单体仓库语义索引能力有限**：当前代码检索基于文件模式匹配与工作区 FTS5 全文搜索，尚未内置基于 LSP / Tree-sitter 的全仓库符号级引用图谱。

---

## 三、14 模块架构一览

| # | 模块路径 | 核心职责 |
| :--- | :--- | :--- |
| 1 | `packages/kernel` | 轻量 DI（`inject`/`optional`）、LIFO Fiber 自动释放、`emit`/`serial`/`bail`/`waterfall` 事件总线、YAML 配置热监听、运行期不变量守卫 |
| 2 | `packages/session` | 追加式 JSONL 事件存储、非破坏性 `SessionSurface`、纯函数 `SessionProjection`、`checkpoint-policy` WAL 刷盘、SHA-256 内容寻址附件库、异步冷加载 |
| 3 | `packages/llm` | 统一 SSE 流式网关（DeepSeek / Qwen / GLM / OpenAI / Anthropic / 自定义）、多模态图像与原生视频协议适配、推理档位透传、密钥隔离、高水位图像淘汰 |
| 4 | `packages/loop` | 扁平 `while-true` 异步生成器状态机、6 项有界自愈护栏、`StreamingToolExecutor` 并行只读池与串行屏障、双队列 `Inbox`、轮次级不可变权限快照 |
| 5 | `packages/tools` | `buildTool()` Fail-Closed 工厂、5 阶段工具管线、内置文件/终端/搜索/视觉自检工具、纯 Node 办公/PDF 解析器、双引擎静默视频解包管线、`fs-observation` CAS |
| 6 | `packages/code-mode` | 可选 `run_code` 编排模式（`native`/`code`/`both`）、TS/Python SDK 生成、隔离 Worker Thread 沙箱与 CPU 忙时配额 |
| 7 | `packages/sandbox` | 跨平台 OS 级沙箱（Windows `CreateRestrictedToken`、Linux `bwrap`+Landlock、macOS Seatbelt）、多策略 Windows `pwsh` 探测与权限升级阶梯 |
| 8 | `packages/permissions` | Deny-First 拒绝规则、9 项 `bypassImmune` 硬熔断、三轴权限评估与快照覆盖、Auto 两层快路径、单调权限格、交互式审批转发 |
| 9 | `packages/compaction` | `TokenMeter`、码点安全截断、L0 前缀锁定、L1 确定性溢写、L2 免费中段裁剪、L3 后台预计算热切、L4 防抖动压缩、L5 HTTP 413 救援阶梯 |
| 10 | `packages/subagents` | 缓存对齐并行 `fork`（可选 Git Worktree 隔离）、可持续 `spawn` 子代理与外部 `Goal`/`Workflow`/`Ralph` 编排器 |
| 11 | `packages/memory` | 四类 YAML Frontmatter 长期记忆、200 行/25KB 索引上限、双轨预取、文件锁 `autoDream` 蒸馏、分级技能、懒加载 SQLite FTS5 搜索 |
| 12 | `packages/hooks` | 进程内瀑布流 Hook 总线、18 类声明式生命周期钩子（`command`/`prompt`/`agent`/`http` SSRF 防护/`mcp_tool`）与 MCP JSON-RPC 桥接 |
| 13 | `packages/host-rpc` | 本地 WebSocket RPC 与 `/media/:id`（支持 HTTP `206` Range）流媒体服务、工作区目录管理、单一数据源权限同步、客户端事件轻量脱敏、系统提示词组装 |
| 14 | `apps/desktop` | Electron + React + Vite 极简桌面端：系统托盘常驻、零白屏唤醒、8 会话 LRU 缓存、语义执行流与终端卡片、IDE Diff 抽屉、内联文档令牌、媒体灯箱与即时设置 |

---

## 四、快速开始与本地构建

```bash
# 1. 安装依赖
pnpm install

# 2. 编译全部 14 个模块（13 个后端包 + Renderer + Electron 主进程/预加载）
pnpm build

# 3. 全仓 TypeScript 严格类型检查
pnpm typecheck

# 4. 运行 20 项端到端自动化集成测试
pnpm test

# 5. 本地开发预览（Host RPC + Vite 热更新）
pnpm dev

# 6. 启动桌面客户端
pnpm start

# 7. 构建 Windows 安装包与便携版（产出位于 apps/desktop/release/）
pnpm --filter @lite-agent/desktop pack:win
```
