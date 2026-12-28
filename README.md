# Lite Code

**轻量、克制、真正能帮你把工程干完的本地桌面端 AI 编程与自动化助手。**

无论是写代码、重构项目、排查线上问题、审查 Diff，还是看图、看视频、整理办公文档、在后台静默操控 Chrome / Edge 浏览器完成网页交互，你只需要说明目标，Lite Code 就能在你的电脑上一步步规划、动手、自检并交付结果。

> **立即下载（Windows x64 安装包 / 便携版）**：前往 [GitHub Releases — v0.4.6](https://github.com/JeffKeeping/lite-agent/releases/tag/v0.4.6) 获取最新版本（支持应用内检测与一键更新）。

## 为什么选择 Lite Code？

### 1. 无彩极简桌面美学与正版厂商图标

- **Achromatic Minimalism 双主题**：浅色模式采用纯白画布（`#FFFFFF`）与极淡中性灰侧边栏（`#F7F7F7`），暗黑模式采用低眩光炭黑（`#121212`）；全局克制去紫，仅在增删 Diff 与正文文件引用胶囊（`#2563EB` / `#60A5FA` 科技蓝）使用低饱和功能语义色。
- **正版厂商单色品牌图标**：离线集成 `@lobehub/icons-static-svg` 矢量图标库，按模型 ID 自动识别真实上游厂商（DeepSeek、Claude、Gemini、OpenAI、GLM、Kimi、MiniMax、Qwen、StepFun、Doubao、Grok 等），即使挂在 OpenCode Go、OpenRouter 等聚合中转商下也能精准呈现，悬停级联切换思考深度。
- **零残留工作区体验**：新建任务采用延迟落库草稿态（未发消息切走零侧栏残留）；支持按文件夹分组工作区、会话置顶/重命名/无损分支（Fork）与原子级 `/undo` 文件快照回滚。

### 2. 后台浏览器控制（配套 Chrome / Edge MV3 扩展）

- **静默操控不抢焦点**：在 **「设置 → 工具与编排 → 浏览器插件」** 开启后，桌面端会在本地启动带鉴权 Token 的 WebSocket 桥接服务，与内置随包分发的 Manifest V3 扩展程序（`packages/browser-extension/`）建立长连接。
- **6 项标准浏览器工具**：向 Agent 暴露 `browser_open`、`browser_snapshot`（精简无障碍树与稳定 `ref_id`）、`browser_click`、`browser_type`、`browser_scroll`、`browser_screenshot`，全部通过 `chrome.debugger` 可信 CDP 指令在后台标签页执行，不劫持前台窗口与物理鼠标，并受底部权限模式统一管控与扩展弹窗一键暂停。

### 3. 长会话稳如磐石，跨厂商无缝切换

- **抗断流与防崩溃护航**：全局主进程异常捕获与日志落盘、连接/首字（85s TTFT）分离超时与 HTML 504 容错、`Ctrl+C` / 停止按钮 `<16ms` 瞬时解锁；大文件 Diff 与多模态载荷采用内容寻址 Blob 存储（CAS）按需水化，百万字长会话依旧流畅不卡顿。
- **跨厂商上下文清洗与精准模型切换分割条**：同一会话内随时从 Claude、DeepSeek、GLM、Kimi、Gemini、OpenAI 之间自由接力，自动清洗私有思考块与不兼容字段；仅在真正发送新消息且模型或思考档位发生变化时，于上一轮 `总耗时 · token/s` 下方精准插入持久化分割条（不参与 LLM 请求体）。
- **OpenCode Go 原生适配与全量模型选择器**：动态识别 `opencode.ai` 端点注入单会话粘性头与显式 `User-Agent`；`/v1/models` 零截断全量拉取，支持实时搜索、全选/半选、已添加回显与三档自动最大上下文窗口识别。

### 4. 过程透明、多模态直拖与本地隐私优先

- **IDE 级代码审查与精准导航**：每轮完成后依次展示正文、默认收起的「已更改文件」摘要栏与逐轮 `总耗时 · token/s`；点击审查展开滑出式双栏 Diff 抽屉，支持按行添加审查批注直接回填输入框；长对话配备右侧悬浮目录条与 `Ctrl+F` 会话内检索。
- **文档、图片、视频直接拖入**：支持 Word（`.docx`）、PPT（`.pptx`）、PDF、Markdown、图片与本地视频（`.mp4` 等）拖拽导入，内置静音离屏视觉自检与全屏灯箱预览。
- **数据完全留在本地**：所有会话 JSONL、Git 树隔离快照、长期记忆（FTS5）、API 密钥与项目文件均严格保存在本机，无需注册账号，不经过任何第三方云端中转。

## 界面预览

### 主工作台与正版厂商图标模型选择器（浅色模式）

![Lite Code 主工作台与厂商图标模型选择器](docs/screenshots/home-light.png)

### 科技蓝文件标签、逐轮耗时、发送触发模型切换分割条与 Diff 审查抽屉

![Lite Code 执行流、模型切换分割条与 Diff 审查视图](docs/screenshots/workflow-timeline-diff.png)

### 暗黑模式工作台

![Lite Code 暗黑模式工作台](docs/screenshots/dark-mode-workspace.png)

### 设置页：后台浏览器控制与扩展连接管理

![Lite Code 后台浏览器插件设置页](docs/screenshots/settings-browser-control.png)

## 30 秒快速上手

1. **下载运行**：在 [Releases 页面](https://github.com/JeffKeeping/lite-agent/releases) 下载最新安装包（`Lite-Code-Setup-0.4.6.exe`）或便携版（`Lite-Code-Portable-0.4.6.exe`），双击即可使用。
2. **配置模型与密钥**：点击左下角 **「设置 → 模型」**，添加任意第三方平台或兼容网关，点击 **「拉取模型」** 勾选所需模型并保存。
3. **可选开启浏览器控制**：在 **「设置 → 工具与编排 → 浏览器插件」** 点击 **「安装 / 开启」**，随后点击 **「获取扩展程序」**，在 Chrome / Edge 的 `chrome://extensions`（`edge://extensions`）开启开发者模式并加载已解压的扩展目录即可自动配对连接。
4. **开始任务**：点击 **「+ 新建任务」**，输入目标或直接拖入文件/图片/视频，剩下的交给 Lite Code。

## 开发者与贡献

如果你对 Lite Code 的 14 模块微内核架构、本地源码构建、MV3 扩展开发或参与贡献感兴趣，欢迎查阅 [开发与架构文档](./docs/architecture.md)。
