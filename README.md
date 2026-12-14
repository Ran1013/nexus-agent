# Nexus Agent

本地可扩展的 AI Agent 工具：**一个守护进程内核 + CLI 与本地 Web 双入口**，会话、日志、任务队列完全共享。
支持多模型协议（OpenAI 兼容 / Anthropic 兼容）、本地文件与终端工具链、权限三预设与审批、`/plan` 规划闭环、`/goal` 自动续跑、`SKILL.md` 技能、MCP Server 接入与主子 Agent 委派。

---

## 1. 环境要求

- Node.js >= 22（开发使用 v24 验证）
- pnpm >= 9（`pnpm-workspace.yaml` 单仓多包）
- 无外部数据库、无 Docker、无云服务依赖，全部本地运行

## 2. 安装与构建

```bash
cd nexus-agent
pnpm install          # 安装依赖
pnpm build            # 构建 protocol / core / server / cli / web
pnpm typecheck        # 全仓类型检查
pnpm test             # 全仓测试
```

> **受限沙箱提示**：部分沙箱环境禁止 pnpm 创建内容寻址存储锁
> （`ERR_PNPM_STORE_DIR_OPEN_OPERATION_LOCK`），此时可用等价的 npm 回退安装：
>
> ```bash
> node scripts/install-fallback.mjs   # 临时改写 workspace:* 后用 npm 安装，再还原 package.json
> ```
>
> 安装完成后 `pnpm build / typecheck / test` 均可正常使用。

## 3. 配置第一个模型

模型配置存放在 `~/.nexus-agent/config/models.json`（可用 `NEXUS_HOME` 覆盖整个状态目录）。
API Key 使用 **AES-256-GCM** 加密落盘（密钥在 `~/.nexus-agent/secrets/local.key`，权限 0600），
Web 与 CLI 展示时只返回掩码（如 `***a1b2`）。

### 命令行方式

```bash
nexus model add                 # 交互式新增提供商（ID / 名称 / 协议 / Base URL / API Key / 模型 ID）
nexus model list                # 查看已配置的提供商（密钥已掩码）
nexus model use deepseek deepseek-chat   # 设为默认模型
```

### 手动写入（首次配置最省事）

```json
{
  "providers": {
    "deepseek": {
      "id": "deepseek",
      "name": "DeepSeek",
      "protocol": "openai",
      "baseUrl": "https://api.deepseek.com/v1",
      "apiKey": "sk-你的密钥",
      "models": [{ "id": "deepseek-chat", "name": "DeepSeek Chat" }],
      "enabled": true,
      "headers": {}
    }
  }
}
```

`protocol` 取 `openai`（OpenAI Chat Completions 兼容：OpenAI / DeepSeek / MiniMax / OpenRouter / Kimi / Ollama）
或 `anthropic`（Anthropic Messages 兼容：Claude 及兼容端点）。

## 4. 启动方式

### CLI 交互式会话

```bash
nexus                # 在当前目录绑定目录（Build 模式）启动交互式会话
nexus --chat         # 不绑定目录的普通对话
nexus run "检查当前目录的 TypeScript 编译错误"   # 单次非交互执行，适合脚本调用
```

顶部状态栏显示工作目录、当前模型、权限预设与 `/plan`、`/goal` 徽标；
流式输出思考与正文，工具调用以 `⚙ bash: pnpm test (1.2s, exit 0)` 形式摘要；
遇到审批 / Plan 审阅 / `ask_user` 提问会在终端内联弹出选择器；`Ctrl+C` 中断当前轮次。

### 本地 Web 工作台

```bash
nexus web            # 确保守护进程运行并打开浏览器
```

浏览器打开 `http://127.0.0.1:3721/#token=<token>`，前端把 Hash 中的 token 存入 `sessionStorage` 并清除地址栏 Hash，
之后所有请求携带 `Authorization: Bearer <token>`。守护进程只监听 `127.0.0.1`，除静态资源与 `/api/health` 外的接口
同时校验 Bearer Token 与 `Origin`，防止本地网页 CSRF / DNS Rebinding。

Web 端包含：会话侧栏（Chat / Build 绑定目录、搜索、删除、待审批角标）、对话区（模型与权限切换、Goal 横幅、
Markdown 消息流、折叠工具步骤卡、子 Agent 执行记录）、内联审批卡 / Plan 审阅卡 / 提问卡、`/` 补全菜单、
定时任务管理页、能力中心（Models / Skills / MCP）与全局设置页。

### 守护进程管理

```bash
nexus daemon start | stop | status
```

守护进程启动时把 `pid / port / token / startedAt` 写入 `~/.nexus-agent/daemon.json`（0600），
端口默认 3721，被占用时自动顺延；CLI 与 Web 会自动复用已在运行的守护进程。

## 5. 常用斜杠命令

| 命令 | 说明 |
| :--- | :--- |
| `/new` | 新建会话 |
| `/model [provider/model]` | 查看或切换模型 |
| `/permissions <read-only\|workspace-write\|danger-full-access>` | 切换权限预设 |
| `/plan [任务描述]` / `/plan off` | 进入规划模式（只读探索 + 方案审批）后执行 |
| `/goal [目标]` / `/goal pause` / `/goal resume` / `/goal clear` | 无人值守自动续跑 |
| `/compact` | 把历史对话压缩为结构化摘要 |
| `/stop` | 中止当前轮次 |
| `/skills` | 列出已发现的技能 |
| `/<skill-name>` | 直接以某个技能的方式执行 |
| `/memory` | 查看当前生效的三层长期记忆 |
| `/drafts` | 列出待审阅的记忆 / 技能草稿 |
| `/remember [补充说明]` | 从当前会话提炼长期记忆**草稿**（确认后才落盘） |
| `/distill [技能名或主题]` | 把当前会话的解决过程沉淀为 `SKILL.md` **草稿**（确认后才落盘） |

## 5.1 V2：长期记忆与自进化

### 三层 Markdown 长期记忆

| 层级 | 磁盘位置 | 注入范围 | 单层上限 |
| :--- | :--- | :--- | :---: |
| 用户档案 | `<stateRoot>/memory/USER.local.md` | 所有会话 | 8 KB |
| 全局记忆 | `<stateRoot>/memory/MEMORY.local.md` | 所有会话 | 8 KB |
| 项目记忆 | `<stateRoot>/projects/<projectHash>/AGENTS.local.md` | 仅该项目的 Build 会话 | 8 KB |

- `projectHash = sha256(realpath(workspaceRoot)).slice(0, 16)`，项目私有记忆**绝不写入业务代码仓库**。
- 注入方式：`MemoryPlugin` 通过 `onBeforeStep` 钩子把三层记忆以 `<nexus_memory>` 块追加到本步 system 消息末尾。
- 超过 8 KB 时按完整行边界截断，并推送 `runtime/memory-warning` 事件提示精简。
- 每次写入前自动拍版本快照（每层最多 30 份），可随时一键回滚；回滚走同一条写路径，**回滚前的当前状态同样会被备份**。

### 草稿审阅闭环（审批铁律）

任何记忆或 `SKILL.md` 的变更都先生成 `pending` 草稿，**只有用户显式「采纳」才会落盘**；「丢弃」不会在记忆文件或技能目录留下任何写入痕迹。

- 落盘前会经过 `MemoryGuard` 双重校验：疑似密钥（`sk-…`、`ghp_…`、`AKIA…`、PEM 私钥、Bearer 令牌等）与提示注入语句（`ignore all previous instructions`、「忽略之前的指令」等）一律拒绝。
- `<stateRoot>/memory`、`projects`、`drafts` 是模型**写禁区**：`write_file` / `edit_file` / `bash` 在任何权限预设下都无法直接篡改。

### 复盘提炼（DistillEngine）

- **自动**：主会话 `user` / `goal` 来源的轮次正常结束且本轮工具调用 ≥ `distillMinToolCalls`（默认 8）时，后台异步调用辅助模型复盘。
  子 Agent 轮次（`depth > 0`）与 Cron 无人值守轮次**绝不触发**。
- **手动**：`/remember`（提炼记忆草稿）、`/distill`（提炼技能草稿，同名技能生成增量改进版）。
- **对话内**：`propose_memory` / `propose_skill` 工具只写入待审草稿，绝不直接落盘。
- 辅助模型优先使用设置里的 `auxiliaryProviderId` + `auxiliaryModelId`，留空则跟随当前会话模型。

### V2 管理命令

```bash
nexus memory show [--project <dir>]        # 查看三层记忆
nexus memory versions <user|global|project> # 历史版本快照
nexus memory rollback <scope> <versionId>  # 一键回滚
nexus drafts list                          # 列出草稿
nexus drafts accept <id> [--scope user|project]
nexus drafts discard <id>
nexus search <关键词>                       # 跨会话对话正文检索
```

### V2 HTTP 接口

`GET /api/memory`、`PUT /api/memory`、`GET /api/memory/versions`、`POST /api/memory/rollback`、
`GET /api/drafts`、`POST /api/drafts/:id/accept`、`POST /api/drafts/:id/discard`、`GET /api/sessions/search`。

## 6. 架构

```mermaid
flowchart LR
  subgraph 入口层
    CLI[apps/cli<br/>nexus CLI]
    WEB[apps/web<br/>Vite + React 19 工作台]
  end

  subgraph 服务层
    SRV[packages/server<br/>Hono · Bearer 鉴权 · SSE · 静态托管]
  end

  subgraph 内核层
    HOST[packages/core<br/>HarnessHost]
    LOOP[AgentLoop]
    TOOLS[ToolRegistry]
    SKILL[SkillManager + SkillLoader]
    PLUG[PluginRegistry]
    MEM[MemoryGuard + MemoryStore]
    FENCE[PathFence + Seatbelt]
    CRON[CronScheduler + CronRunStore]
    DEP[ServiceGenerator<br/>launchd / systemd]
  end

  subgraph 状态层
    STATE[(~/.nexus-agent<br/>sessions · memory · skills<br/>config · secrets)]
  end

  CLI -->|HTTP + SSE 127.0.0.1| SRV
  WEB -->|HTTP + SSE 127.0.0.1| SRV
  SRV --> HOST
  HOST --> LOOP
  LOOP --> TOOLS
  LOOP --> SKILL
  LOOP --> MEM
  TOOLS --> FENCE
  HOST --> PLUG
  HOST --> CRON
  HOST -.->|服务文件生成| DEP
  LOOP <-->|读写| STATE
  HOST <-->|读写| STATE
  DEP -.->|LaunchAgent / systemd unit| OS[操作系统服务管理器]
```

文字版结构：

```text
apps/cli  ─┐
           ├─ HTTP + SSE (127.0.0.1) ─> packages/server ─> packages/core (HarnessHost)
apps/web  ─┘                                        │
                                                   ├─ ~/.nexus-agent/sessions/<id>/log.jsonl（唯一事实源）
                                                   ├─ ExecutionEnvironment（v1 本地 / v2 可换 SSH）
                                                   ├─ LlmProvider（OpenAI 兼容 / Anthropic 兼容）
                                                   ├─ ToolRegistry（内置工具 + MCP + 插件）
                                                   └─ McpHub / SubagentManager / GoalDriver / CronScheduler
```

- `packages/protocol`：Zod 契约（事件、REST 契约、权限与配置类型），零 Node 依赖。
- `packages/core`：内核。`Host / Loop / Session / LLM / Env / Sandbox / Approval / Tools / Commands / Plan / Goal / Subagent / Skills / MCP / Cron / Plugins / Security`。
- `packages/server`：Hono 守护服务，Bearer 鉴权 + Origin 校验 + SSE 广播 + 静态资源托管。
- `apps/cli`：`nexus` 可执行入口（交互式 TUI、单次执行、管理子命令）。
- `apps/web`：Vite + React 19 + Tailwind v4 本地工作台。

### 日志即事实源

任何发给模型的内容（系统提示词、用户消息、模型回复、工具调用与结果）都会先追加写入
`~/.nexus-agent/sessions/<id>/log.jsonl`，再由日志投影出模型请求与前端视图。
进程崩溃重启时会自动截断半截 JSON 行、补齐未闭合的 `approval/asked`、`tool/call`、`step/end`、`turn/end`，
确保历史会话完整可恢复，且不会给模型发送缺结果的工具调用。

### 权限与审批

- 受保护路径（任何模式禁止）：`<stateRoot>/secrets/`、`<stateRoot>/config/`、`<stateRoot>/daemon.json`
- V2 追加写禁区（模型任何情况下都不得直接改写）：`<stateRoot>/memory/`、`<stateRoot>/projects/`、`<stateRoot>/drafts/`
- 高敏凭据区（永远禁写）：`~/.ssh`、`~/.aws`、`~/.config/gcloud`、`~/.gnupg`、`~/.netrc`、`~/.docker/config.json`
- `read-only`：写文件与非只读命令需要一次性批准
- `workspace-write`（默认）：工作区与系统临时目录内自由写入，越界写入或高危命令需要一次性批准
- `danger-full-access`：除受保护路径外不设围栏
- 拦截发生在工具网关层（`packages/core/src/tools/guards.ts`），不依赖模型自觉；`/plan` 期间连
  `danger-full-access` 也会被硬拦截写操作；子 Agent 的审批策略固定为 `never`，绝不弹窗阻塞用户。

## 7. 扩展开发

### 插件（`NexusPlugin`）

```ts
import type { NexusPlugin } from '@nexus/core';

export const myPlugin: NexusPlugin = {
  id: 'my-plugin',
  version: '1.0.0',
  setup(api) {
    api.registerTool(myTool);
    api.registerSlashCommand(myCommand);
    api.registerEnvironment('ssh', sshFactory);   // v2 远程执行环境
    api.registerChannel(larkAdapter);             // v2 外部 IM 通道
    api.onBeforeStep(async (ctx) => { /* 注入长期记忆等 */ });
    api.onAfterTurn(async (ctx) => { /* 提炼 SKILL.md 等 */ });
  },
};
```

内置示例插件 `session-stats-plugin`（`packages/core/src/plugins/examples/`）覆盖了全部六个扩展点，
并由单元测试验证其真实生效。

### 技能（SKILL.md）

扫描源（优先级从高到低）：`<workspace>/.nexus/skills/<name>/SKILL.md`、`<workspace>/.agents/skills/<name>/SKILL.md`、`~/.nexus-agent/skills/<name>/SKILL.md`。
系统提示词只注入 `name + description` 目录，模型调用 `skill_read` 或用户输入 `/<skill-name>` 时才加载全文。

```markdown
---
name: my-skill
description: 这个技能做什么
---

正文……
```

### MCP Server

`~/.nexus-agent/config/mcp.json` 兼容 Claude Desktop / Cursor 的 `mcpServers` 结构：

```json
{
  "mcpServers": {
    "echo": {
      "command": "node",
      "args": ["/abs/path/server.mjs"],
      "env": { "TOKEN": "xxx" },
      "enabled": true
    },
    "remote": { "transport": "http", "url": "https://example.com/mcp", "headers": {} }
  }
}
```

工具统一以 `mcp__<server>__<tool>` 命名注册进工具表，可在 Web 能力中心或 `nexus mcp add/remove` 中管理。

## 8. V11：技能插件可视化工作台 + 生产级打包部署

### 8.1 技能工作台（Web / CLI / REST 三入口）

技能不再只能靠手写 `SKILL.md` 文件管理，现在可以在 Web 工作台里可视化完成全生命周期：

| 能力 | 说明 |
| :--- | :--- |
| 列表 | 展示全部技能的来源（`user` / `project`）、启停状态、描述与文件路径，支持搜索 |
| 详情 | 读取完整 `SKILL.md` 正文与同目录附属资源清单 |
| 在线编辑 | 直接在浏览器里改写 `SKILL.md` 并保存；覆盖前自动备份旧版本到版本目录 |
| 启停 | 一键停用后该技能**不再注入系统提示词**，状态落盘到 `<stateRoot>/skills-state.json`（0600） |
| 删除 | 删除前自动备份旧版本，可回溯 |
| 导入 | 粘贴或选择 `.md` 文件导入，走完整安全校验链 |
| 导出 | 单技能导出为 `.md` 下载，响应强制 `Content-Disposition: attachment` + `X-Content-Type-Options: nosniff` |
| 模板市场 | 5 个开箱即用的内置模板，一键安装并热生效 |

安全铁律（`SkillManager` 全部复用既有实现，绝不重写）：

- 技能名必须通过 `SKILL_NAME_PATTERN`（`^[a-z0-9][a-z0-9-_]{1,62}$`），
  杜绝 `../` 路径穿越与大小写歧义。
- 正文必须通过 `assertSkillMarkdown`（YAML Frontmatter 合法、`name` 与 `description` 非空、正文非空），
  且 Frontmatter 里的 `name` 必须与请求名一致。
- 正文必须通过 `MemoryGuard.assert`：明文密钥（`sk-…`、`ghp_…`、`AKIA…`、PEM 私钥、Bearer 令牌等）
  与提示注入语句（`ignore all previous instructions`、「忽略之前的指令」等）一律拒绝落盘。
- `<stateRoot>/skills-state.json` 纳入 `PathFence.protectedPaths` 与 Seatbelt 拒绝列表，
  模型在任何权限预设下都**无法篡改技能启停开关**。

### 8.2 内置技能模板库

| 模板名 | 用途 |
| :--- | :--- |
| `code-review` | 代码审查清单与安全红线 |
| `daily-briefing` | 每日工作简报与巡检汇总 |
| `doc-summarizer` | 长文档结构化提炼 |
| `browser-qa` | 网页巡检与前端页面验收 |
| `bug-triage` | 故障定位与复现分析 |

全部模板在构建期就通过了 `assertSkillMarkdown` 与 `MemoryGuard` 校验，并由单元测试逐个复验。

### 8.3 插件可观测面板

`PluginRegistry` 在注册时按插件 ID 分别记录其挂载的 `tools / commands / channels / environments /
beforeStepHooks / afterTurnHooks` 数量与名称，暴露 `listSummaries(): PluginSummary[]`，
经 `GET /api/plugins` 只读接口与 Web 工作台的「已加载插件」区域展示，一眼看清内核挂了哪些扩展点。

### 8.4 首次启动引导向导

首次启动且**尚未配置任何模型提供方**时，Web 前端展示 3 步轻量向导：

1. 配置首个模型提供方（OpenAI 兼容 / Anthropic），可一键测试连通；
2. 确认默认工作目录，并速览飞书通道 / 浏览器 CDP / 离线知识库 / 定时任务四项核心能力；
3. 完成引导进入对话（写入 `settings.onboardingCompleted: true`）。

支持随时「跳过引导」，也可在全局设置页点击「重新打开新手引导」。

### 8.5 四种启动方式

#### 方式一：本地开发

```bash
pnpm install
pnpm build
nexus                 # CLI 交互式会话
nexus web             # 本地 Web 工作台
```

#### 方式二：CLI 技能与部署命令

```bash
nexus skills list                    # 列出全部技能（含启停状态）
nexus skills show <name>             # 查看完整 SKILL.md
nexus skills enable <name>           # 启用（重新注入系统提示词）
nexus skills disable <name>          # 停用
nexus skills install-template code-review
nexus skills delete <name>
nexus plugins list                   # 列出已注册插件与扩展点计数
```

#### 方式三：Docker Compose（默认只绑定本机）

```bash
docker compose up -d --build
curl http://127.0.0.1:4318/api/health
```

`docker-compose.yml` 默认端口映射为 `127.0.0.1:4318:4318`，**绝不把本地 Agent 暴露到公网**；
状态卷挂载到容器内 `/data`（对应 `NEXUS_HOME=/data`）。如需对外访问，请自行配置反向代理与鉴权后再放开绑定地址。

`Dockerfile` 为多阶段构建（Node 22 + pnpm build → 精简运行层），运行时使用**非 root 用户 `node`**，
内置 `HEALTHCHECK` 探测 `/api/health`；`.dockerignore` 排除 `node_modules`、`.git`、`dist` 与本地密钥。

#### 方式四：macOS launchd / Linux systemd 守护进程

```bash
# 预览将要写入的服务文件（不落盘）
nexus daemon install --dry-run

# 生成并安装（默认平台按当前系统推断）
nexus daemon install
nexus daemon service-status
nexus daemon uninstall
```

- macOS 生成 `com.nexus-agent.daemon.<name>.plist`（LaunchAgent，XML 特殊字符 `& < > " '` 严格转义）；
- Linux 生成 `<name>.service`（systemd user unit，含 `[Unit]` / `[Service]` / `[Install]` 与 `Restart=on-failure`）。

两个命令都支持 `--platform darwin|linux` 与 `--target-dir <dir>`（便于隔离测试）。
**本命令只生成服务文件，绝不自动调用 `launchctl` / `systemctl`**：加载服务由用户自行决定。

### 8.6 安全模型小结

| 面向 | 机制 |
| :--- | :--- |
| 密钥存储 | AES-256-GCM 加密落盘（`nx1:iv:tag:ciphertext`），本地密钥文件 0600，界面永不回显明文 |
| 路径隔离 | `PathFence`（realpath 归一 + 受保护路径表 + 高敏凭据区）+ macOS Seatbelt profile |
| 内核私有区 | `secrets` / `config` / `memory` / `projects` / `drafts` / `checkpoints` / `usage` / `attachments` / `channels` / `cron` / `webhooks.json` / `skills-state.json` 全部写禁区 |
| SSRF | 联网工具仅允许 http/https，拦截内网地址与回环地址（可配置） |
| Webhook | HMAC-SHA256 签名 + 时间戳窗口防重放 + 请求体上限 + 单 Hook 限流 |
| 本地接口 | Bearer Token + `Origin` 同源校验，防 DNS Rebinding 与本地网页 CSRF |
| 内容安全 | `MemoryGuard` 拦截明文密钥与提示注入；技能导出强制附件下载 + `nosniff` |

## 9. V12：Tauri 2.0 跨平台桌面客户端（macOS / Windows）

`apps/desktop` 在既有 `packages/server` + `apps/web` 之上封装了一层 **Tauri 2.0 Rust 宿主**，
产出可独立安装、双击即用的桌面客户端。用户电脑**无需预装 Node.js 或 pnpm**。

### 9.1 下载安装包

| 平台 | 产物 | 说明 |
| :--- | :--- | :--- |
| macOS（Apple Silicon） | `Nexus Agent_<version>_aarch64.dmg` | 拖入「应用程序」即可 |
| macOS（Intel） | `Nexus Agent_<version>_x64.dmg` | 同上 |
| Windows（x64） | `Nexus Agent_<version>_x64-setup.exe` | NSIS 安装包，当前用户模式，无需管理员权限 |

安装包由 `.github/workflows/desktop-release.yml` 在 `v*` tag 推送时自动构建并上传 Release。

### 9.2 本地调试与打包

```bash
# 依赖：Node 22+、pnpm、Rust stable（macOS 需 Xcode Command Line Tools）
pnpm install
pnpm run build                      # 构建 Web 前端 + 单文件 Sidecar

# 开发调试（Rust 宿主 + 本地 Sidecar 热更新）
pnpm --filter @nexus/desktop run tauri:dev

# 打包当前平台的安装包
pnpm --filter @nexus/desktop run build:sea    # 生成独立可执行 Sidecar（Node 22 SEA）
pnpm --filter @nexus/desktop run tauri:build  # 产出 .dmg / .exe
```

`build:sea` 会把 `apps/desktop/dist/nexus-daemon.cjs` 打成**独立可执行文件**
（`src-tauri/binaries/nexus-daemon-<target-triple>`），随安装包分发，用户机器无需安装 Node.js。
macOS 下该步骤会自动做一次临时签名（ad-hoc），Windows 下无需额外操作。

### 9.3 与 CLI 共享同一份数据

桌面端**不是另一套数据**：它与 `nexus` CLI、`launchd` / `systemd` 守护进程共用同一个状态根目录。

- 默认：`~/.nexus-agent`（Windows 为 `%USERPROFILE%\.nexus-agent`）
- 可用环境变量 `NEXUS_HOME` 覆盖（桌面端与 CLI 行为一致）
- 桌面端拉起 Sidecar 时会显式注入 `NEXUS_HOME`，因此两边看到的会话、记忆、技能、Cron 完全一致

### 9.4 生命周期与托盘

| 场景 | 行为 |
| :--- | :--- |
| 关闭主窗口 | 默认**最小化到系统托盘**（不退出），保证 Cron 定时任务与飞书渠道持续在线 |
| 托盘菜单 | 显示主窗口 / 在浏览器中打开 / 重启本地引擎 / 打开数据目录 / 退出 Nexus Agent |
| 已存在外部守护进程 | 桌面端自动探测 `/api/health` 并**复用**，退出时**不会**误杀用户的 CLI / launchd 守护进程 |
| 桌面端自己拉起的 Sidecar | 退出时先写 `daemon.stop` 请求优雅停机（最多等 3 秒），超时再强制回收子进程，零孤儿进程 |

### 9.5 跨平台细节

- **macOS**：拉起 Sidecar 前通过登录 shell（`$SHELL -lc`）补全 `PATH`（2 秒超时），
  并合并 `/opt/homebrew/bin:/usr/local/bin:/usr/bin:/bin` 兜底，
  避免 `.app` 启动后 Agent 调用 `git` / `node` / `python3` 报「找不到命令」。
- **Windows**：拉起 Sidecar 时设置 `CREATE_NO_WINDOW`（`0x08000000`），彻底杜绝弹出黑色控制台窗口；
  发行版二进制使用 `windows_subsystem = "windows"`，同样不弹黑框。
- **同源加载**：主窗口直接导航到 `http://127.0.0.1:<port>/#token=<token>`，
  完整复用 `apps/web/dist` 的同源接口与 SSE，规避 `tauri://localhost` 的跨端 CORS / Cookie 差异；
  令牌在前端读取后立刻从地址栏清除，不会进入浏览器历史记录或截图。
- **启动过渡页**：Tauri 内置零外链启动页（`apps/desktop/splash/index.html`）秒开展示引擎状态，
  启动失败时给出可读原因与「重试启动」按钮。

## 10. V1–V12 能力矩阵

| 版本 | 主题 | 关键能力 |
| :--- | :--- | :--- |
| V1 | 内核骨架 | HarnessHost / AgentLoop / 双协议 Provider / 工具注册表 / 权限三预设与审批 / `/plan` 规划闭环 |
| V2 | 长期记忆与自进化 | 三层 Markdown 记忆 + 草稿审阅闭环 + 复盘提炼（DistillEngine）+ 跨会话检索 |
| V3 | 多模态与外部通道 | 图片附件与识图 / 飞书通道与卡片交互 / 联网搜索与抓取（SSRF 硬拦截） |
| V4 | 远程与回滚 | SSH 执行环境（系统 OpenSSH）/ 零侵入工作区快照与一键回滚 / 工作区变更审查 |
| V5 | 成本治理 | 多模型角色路由（429/5xx 单次回退）/ 按月 JSONL 用量账本 / 分级预算熔断（80% 预警、100% 拦截） |
| V6 | 文档附件 | PDF / Word / Excel / PPT 纯 TS 提取、附件引用与模型闭环 |
| V7 | 离线知识库 | 纯 TS BM25 倒排索引、集合管理、知识库工具与 `/kb` 命令 |
| V8 | 飞书文档与语音 | 云文档互通（导入 / 导出）、OpenAI 兼容语音 STT / TTS、飞书文件通道 |
| V9 | 浏览器与子任务 | 纯 TS CDP 浏览器引擎与 SSRF 守卫 / 后台并行子任务与 worktree 隔离 |
| V10 | 主动巡检与可观测 | Cron 运行历史与重试 / HMAC 入站 Webhook / 上下文 Token 水位与压缩 / 记忆冲突检测与标签 |
| V11 | 技能工作台与生产部署 | 技能插件可视化工作台 + 内置模板库 + 插件可观测面板 + 首次启动引导向导 + launchd/systemd 安装器 + Docker 容器化 + 生产级文档 |
| V12 | 跨平台桌面客户端 | Tauri 2.0 Rust 宿主 + 单文件 Sidecar（Node SEA）+ 系统托盘与优雅停机 + macOS/Windows 双端安装包 + 双端 CI |

## 11. 测试与状态隔离

- 全部测试使用 `os.tmpdir()` 下的临时目录作为 `stateRoot`，**不会**写入真实的 `~/.nexus-agent`
- 单元测试覆盖：密钥加解密、日志崩溃自愈与投影一致性、两种协议的真实 SSE 流式解析与取消、
  权限围栏与符号链接逃逸、`/plan` 硬拦截、`/goal` 自动续跑与重启不偷跑、MCP stdio 真实联调、
  子 Agent 并行委派与 worktree 隔离、守护服务 HTTP + SSE 端到端、CLI 子命令与单次执行流程

### 门禁验收命令

```bash
pnpm run build && pnpm run typecheck && pnpm run test && node scripts/verify-delivery.mjs
```

`scripts/verify-delivery.mjs` 是**全离线**交付自检：它会拉起真实守护进程与本地 mock 模型，
逐项验证 Web 静态托管、Bearer 鉴权、Origin 校验、记忆草稿闭环、密钥密文落盘、
V11 技能工作台 API 与模板安装、插件摘要、守护进程服务生成器、Docker 配置与文档完整性，
V12 桌面端门禁（Sidecar 单文件冒烟、静态资源同步、`tauri.conf.json` 配置、Windows 防黑框与
`daemon.stop` 优雅停机、启动页零外链、双端工作流矩阵、桌面端源码零占位实现、
可选的 `cargo test --offline`），
并确认四个参考仓库零改动、真实 `~/.nexus-agent` 未被创建。

```bash
pnpm typecheck && pnpm test && pnpm build
```
