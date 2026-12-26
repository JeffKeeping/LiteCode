# Lite Agent

Minimalist microkernel, multi-model desktop AI Agent software built on 14 cohesive TypeScript workspace modules, OS-level process sandboxing, KV-Cache-first prompt engineering, event-sourced JSONL sessions, and a Minimalist Utility Electron/React desktop shell.

## 14-Module Architecture

| # | Package | Responsibility |
| :--- | :--- | :--- |
| 1 | `packages/kernel` | Lightweight DI (`inject`/`optional`), LIFO Fiber auto-disposal, `emit`/`serial`/`bail`/`waterfall` bus, declarative YAML config hot-reload, Runtime Invariants guard |
| 2 | `packages/session` | Append-Only JSONL event store, non-destructive `SessionSurface` (`surfaceOp: replace` / `shadowed`), pure `SessionProjection` (`Object.is` diff), semantic WAL `checkpoint-policy`, SHA-256 attachment store |
| 3 | `packages/llm` | Unified SSE streaming gateway (DeepSeek / Qwen / GLM / OpenAI / Anthropic / Custom), `compat` matrix cascade, dynamic `reasoningEfforts`, `.credentials.yaml` secret isolation, high-water quantum image eviction |
| 4 | `packages/loop` | Flat `while-true` async generator state machine, 6 bounded self-healing guards, `StreamingToolExecutor` (bounded parallel read-only pool + serial barrier), persistent dual-queue `Inbox` (`followup`/`steer`/`inject`), `RuntimeContextProjection` |
| 5 | `packages/tools` | `buildTool()` 6-fold Fail-Closed factory, 5-stage pipeline, decoupled UI card views (`generic`/`terminal`/`diff`/`search`/`read`/`web`), built-in core tools, `fs-observation-policy` read-before-edit CAS |
| 6 | `packages/code-mode` | Optional `run_code` transport (`native`/`code`/`both`), deterministic TS/Python SDK generator, non-pooled isolated Worker Thread (`env: {}`, 512MB heap, `eventLoopUtilization()` CPU busy-time quota) |
| 7 | `packages/sandbox` | Cross-platform OS sandbox (Windows `CreateRestrictedToken` + `workspaceWriteSid`/`tempWriteSid`, Linux `bwrap`+Landlock, macOS Seatbelt) & `WIDER_MODES` escalation ladder |
| 8 | `packages/permissions` | Deny-First `alwaysDenyRules`, 9 `bypassImmune` hard circuit breakers, 3 orthogonal axes (`SandboxMode` x `ApprovalPolicy` x `PlanMode`), Auto two-tier fast path, monotonic lattice, `bubble` approval forwarding, `PermissionPresets` (`请求审查`/`完全权限`) |
| 9 | `packages/compaction` | `TokenMeter`, Unicode code-point safe truncator, L0 static prefix guard, L1 deterministic spill freeze (`read` exemption), L2 free middle prune (>=72%), L3 80% background precompute hot-swap, L4 balanced AutoCompact + anti-thrash breakers, L5 HTTP 413 rescue ladder |
| 10 | `packages/subagents` | Cache-Aligned `fork` (uniform sibling placeholders + optional Git Worktree + recursion guard), `continuable` `spawn` (`send_message`/`list_agents`/`report`), external `Goal`/`Workflow`/`Ralph` orchestrators |
| 11 | `packages/memory` | 4-category YAML Frontmatter memories (`user`/`feedback`/`project`/`reference`), `MEMORY.md` cap (200 lines / 25KB), dual-track BM25+fast-model prefetch, file-locked 4-phase `autoDream`, Scoped Skills, lazy SQLite FTS5 (`unicode61`, `openAt: first-search`) |
| 12 | `packages/hooks` | In-process waterfall bus + 18 declarative lifecycle hooks (`command` exit-code-2 block, `prompt`, `agent`, `http` with SSRF guard, `mcp_tool`) + MCP JSON-RPC bridge |
| 13 | `packages/host-rpc` | Local WebSocket RPC server (`ws://127.0.0.1:17321`), `SessionProjection` push stream, bidirectional Approval channel, `SettingsScope` optimistic-lock instant persistence |
| 14 | `apps/desktop` | Electron + React + Vite monochrome utility desktop app with workspace-scoped Electric Purple accents, original custom 24x24 linear iconography, nested execution timeline, slide-out IDE Unified Diff drawer, floating Todo bar, conditional top-right subagent pill, 2-hour rotating hero headlines, auto-detected OS terminal binding, and Zero-Footer Auto-Save Settings (`Ctrl+,`) |

## Quick Start

```bash
# 1. Install dependencies
pnpm install

# 2. Build all 14 modules (13 backend packages + Electron + Renderer)
pnpm build

# 3. Typecheck all 14 modules
pnpm typecheck

# 4. Run the 14-module integration test suite
pnpm test

# 5. Launch Host RPC + Web Desktop UI dev preview (http://127.0.0.1:5173)
pnpm dev

# 6. Launch native frameless Electron desktop app ("Lite Agent")
pnpm start
```
