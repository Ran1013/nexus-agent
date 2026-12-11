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

## 8. 测试与状态隔离

- 全部测试使用 `os.tmpdir()` 下的临时目录作为 `stateRoot`，**不会**写入真实的 `~/.nexus-agent`
- 单元测试覆盖：密钥加解密、日志崩溃自愈与投影一致性、两种协议的真实 SSE 流式解析与取消、
  权限围栏与符号链接逃逸、`/plan` 硬拦截、`/goal` 自动续跑与重启不偷跑、MCP stdio 真实联调、
  子 Agent 并行委派与 worktree 隔离、守护服务 HTTP + SSE 端到端、CLI 子命令与单次执行流程

```bash
pnpm typecheck && pnpm test && pnpm build
```
