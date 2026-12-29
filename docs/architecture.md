# Lite Code 开发与架构文档

本文档面向开发者与贡献者，概述 Lite Code 的 14 模块 TypeScript 单仓库架构、核心工程设计及本地构建与分层验证流程。

## 14 模块架构总览

| # | 模块路径 | 核心职责 |
| :--- | :--- | :--- |
| 1 | `packages/kernel` | 轻量 DI（`inject`/`optional`）、LIFO Fiber 自动释放、`emit`/`serial`/`bail`/`waterfall` 事件总线、YAML 配置热监听、运行期不变量守卫 |
| 2 | `packages/session` | 追加式 JSONL 事件存储、内容寻址 `ContentAddressedBlobStore`、隔离 Git 树 `WorkspaceSnapshotStore`（`/undo` 与非破坏性 `session.fork`）、非破坏性 `SessionSurface`、纯函数 `SessionProjection`、WAL 刷盘、按 Magic Bytes 强制落盘合法扩展名的 SHA-256 附件库、轮次分页冷加载 |
| 3 | `packages/llm` | 统一 SSE 流式网关、HTTP `429`/`5xx` 限流自动退避重试（`Retry-After` 秒数/HTTP 日期 + 指数退避加抖动 + `AbortController` 秒级中断）、Anthropic-compatible `cache_control` 400 自动降级重试、跨厂商上下文清洗器（`sanitizer.ts`）、OpenCode Go 动态端点与 `User-Agent` 协议适配、15s 连接 / 85s TTFT 分离超时与 HTML 504 容错、1M 上下文窗口推断与手动覆盖保护、多模态图像/视频适配、密钥隔离 |
| 4 | `packages/loop` | 扁平异步生成器状态机、纯净双段式 System Prompt 与物理缓存边界（`<!-- __SYSTEM_PROMPT_DYNAMIC_BOUNDARY__ -->`）、重写后的 `StreamingToolExecutor`（流式 Schema 预校验、只读并发池与写操作独占串行栅栏、断流 `tombstone` 作废回滚、`max_output_tokens` 自动续写上限 3 次）、双队列 `Inbox`、轮次级不可变权限快照 |
| 5 | `packages/tools` | `buildTool()` Fail-Closed 工厂、5 阶段工具管线、内置文件读写与 Windows CRLF 容错 `edit_file`、并发安全 `glob_files`、终端 `run_shell`（前后台切换、PowerShell UTF-8 输出编码修复与退出清理）、原生 `ripgrep` 搜索、静音离屏页面截图（`preview_page_capture`）、纯 Node 办公/PDF 解析器、双引擎静默视频解包管线、`fs-observation` CAS 与 2MB CRLF 归一化 Myers Diff 快照 |
| 6 | `packages/code-mode` | 可选 `run_code` 编排模式、TS/Python SDK 生成、隔离 Worker Thread 沙箱与 CPU 忙时配额 |
| 7 | `packages/sandbox` | 跨平台 OS 级进程沙箱（Windows `CreateRestrictedToken`、Linux `bwrap`+Landlock、macOS Seatbelt）、多策略 Windows `pwsh` 探测与权限升级阶梯 |
| 8 | `packages/permissions` | Deny-First 拒绝规则、9 项 `bypassImmune` 硬熔断、三档描述型权限（`strict` / `review` / `full`）与三轴评估、单调权限格、交互式审批转发 |
| 9 | `packages/compaction` | `TokenMeter`、码点安全截断、KV-Cache 前缀锁定、3 级智能压缩管线（L1 保留最近 5 条工具结果原文微压缩 / L2 逐字保留用户约束的结构化 `<summary>` / L3 HTTP 413 应急压缩 + 压缩后自动从磁盘重读最近 5 个工作文件并重新挂载项目规则） |
| 10 | `packages/subagents` | 缓存对齐并行 `fork`、可持续子代理、反中继同意与禁止落盘 `.md` 报告铁律及外部任务编排基础原语 |
| 11 | `packages/memory` | 懒加载 SQLite FTS5 全文检索（严格按 `sessionId` 去重与命中计数）、基础记忆与技能存储原语 |
| 12 | `packages/hooks` | 进程内瀑布流 Hook 总线、声明式生命周期钩子与 MCP JSON-RPC 桥接 |
| 13 | `packages/host-rpc` | 本地 WebSocket RPC（64 MB 安全上限与连接错误隔离）、分层 `AGENTS.md` / `.lite/rules/**` / `.litecode/rules.md` 规则发现、`/media/:id`（HTTP `206` Range）流媒体服务、首轮智能摘要命名（`max_tokens: 30, temperature: 0.2`）、工作区目录管理、单一数据源权限同步、延迟 Diff 水合、本地使用统计聚合与 GitHub Releases 自动更新检查 |
| 14 | `apps/desktop` | Electron + React 19 + Vite 桌面端：Achromatic Minimalism 浅/暗双主题、`@lobehub/icons-static-svg` 离线正版厂商图标、模型详情卡级联上下文窗口自选（`300K / 600K / 1M`）、延迟落库空白会话与 `+ 新建任务` 工作区文件夹继承、统一科技蓝拖拽文件标签 / 相对路径 Markdown 文件胶囊 / 7 项桌面级右键菜单、发送触发模型切换分割条、单列行号 Myers 精准 Diff 审查抽屉（含请求序号竞态防护与源码降级）、指针中心 `25%–500%` 滚轮缩放看图抽屉、虚拟化对话流与 `Ctrl+F` 检索、使用统计看板与趋势悬浮提示 |

## 本地开发与验证

环境要求：Node.js 22+、pnpm 10+。

```bash
# 1. 安装依赖
pnpm install

# 2. 全量编译（13 个后端包 + Renderer + Electron 主进程/预加载）
pnpm build

# 3. 全仓 TypeScript 严格类型检查（14/14 包）
pnpm typecheck

# 4. 运行高内聚业务域集成测试（6 个核心测试域 / 18 项端到端回归测试）
pnpm test

# 5. 日常快路径验证（typecheck + 桌面端打包构建 + 域测试）
pnpm run verify:fast

# 6. 发布级全链路验证（全仓编译 + 测试 + Windows 安装包/便携版打包 + PE 图标/冷启动/实机 RPC 冒烟）
pnpm run verify:release

# 7. 本地开发预览（Host RPC + Vite 热更新）
pnpm dev

# 8. 启动桌面客户端
pnpm start

# 9. 单独构建 Windows 安装包与便携版（产出位于 apps/desktop/release/）
pnpm --filter @lite-agent/desktop pack:win
```
