# Lite Agent 开发与架构文档

本文档面向开发者与贡献者，概述 Lite Agent 的 14 模块 TypeScript 单仓库架构、核心工程设计及本地构建测试流程。

## 14 模块架构总览

| # | 模块路径 | 核心职责 |
| :--- | :--- | :--- |
| 1 | `packages/kernel` | 轻量 DI（`inject`/`optional`）、LIFO Fiber 自动释放、`emit`/`serial`/`bail`/`waterfall` 事件总线、YAML 配置热监听、运行期不变量守卫 |
| 2 | `packages/session` | 追加式 JSONL 事件存储、非破坏性 `SessionSurface`、纯函数 `SessionProjection`、WAL 刷盘、SHA-256 内容寻址附件库、轮次分页冷加载 |
| 3 | `packages/llm` | 统一 SSE 流式网关（DeepSeek / Kimi / Qwen / GLM / OpenAI / Anthropic / 自定义）、多模态图像与原生视频协议适配、推理档位透传、长连接保活与断流自动重试、密钥隔离 |
| 4 | `packages/loop` | 扁平异步生成器状态机、`StreamingToolExecutor` 并行只读池与串行屏障、双队列 `Inbox`、轮次级不可变权限快照、`VerificationGovernor` 分模型 Max 模式防空转治理与流式字节体积追踪 |
| 5 | `packages/tools` | `buildTool()` Fail-Closed 工厂、5 阶段工具管线、内置文件/终端/搜索/静默页面截图工具、纯 Node 办公/PDF 解析器、双引擎静默视频解包管线、`fs-observation` CAS |
| 6 | `packages/code-mode` | 可选 `run_code` 编排模式、TS/Python SDK 生成、隔离 Worker Thread 沙箱与 CPU 忙时配额 |
| 7 | `packages/sandbox` | 跨平台 OS 级进程沙箱（Windows `CreateRestrictedToken`、Linux `bwrap`+Landlock、macOS Seatbelt）、多策略 Windows `pwsh` 探测与权限升级阶梯 |
| 8 | `packages/permissions` | Deny-First 拒绝规则、9 项 `bypassImmune` 硬熔断、三档描述型权限（`strict` / `review` / `full`）与三轴评估、单调权限格、交互式审批转发 |
| 9 | `packages/compaction` | `TokenMeter`、码点安全截断、KV-Cache 前缀锁定、L0–L5 分层压缩与 HTTP 413 救援阶梯 |
| 10 | `packages/subagents` | 缓存对齐并行 `fork`、可持续子代理与外部任务编排基础原语 |
| 11 | `packages/memory` | 懒加载 SQLite FTS5 全文检索（严格按 `sessionId` 去重与命中计数）、基础记忆与技能存储原语 |
| 12 | `packages/hooks` | 进程内瀑布流 Hook 总线、声明式生命周期钩子与 MCP JSON-RPC 桥接 |
| 13 | `packages/host-rpc` | 本地 WebSocket RPC（64 MB 安全上限与连接错误隔离）、`/media/:id`（HTTP `206` Range）流媒体服务、工作区目录管理、单一数据源权限同步、延迟 Diff 水合、本地使用统计聚合与 GitHub Releases 自动更新检查 |
| 14 | `apps/desktop` | Electron + React + Vite 桌面端：系统托盘常驻、单实例唤醒锁、12 会话 LRU 缓存、虚拟化对话流与右侧锚点目录、回合变更文件汇总卡片与 IDE Diff 抽屉、使用统计看板与灵动电光风浅/暗双主题 |

## 本地开发与构建

环境要求：Node.js 22+、pnpm 10+。

```bash
# 1. 安装依赖
pnpm install

# 2. 全量编译（13 个后端包 + Renderer + Electron 主进程/预加载）
pnpm build

# 3. 全仓 TypeScript 严格类型检查
pnpm typecheck

# 4. 运行端到端自动化集成测试（27 项全链路回归测试）
pnpm test

# 5. 本地开发预览（Host RPC + Vite 热更新）
pnpm dev

# 6. 启动桌面客户端
pnpm start

# 7. 构建 Windows 安装包与便携版（产出位于 apps/desktop/release/）
pnpm --filter @lite-agent/desktop pack:win
```
