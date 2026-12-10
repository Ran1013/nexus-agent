import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { StreamableHTTPClientTransport } from '@modelcontextprotocol/sdk/client/streamableHttp.js';
import { SSEClientTransport } from '@modelcontextprotocol/sdk/client/sse.js';
import type { McpServerConfig } from '@nexus/protocol';
import type { ToolDefinition, ToolContext, ToolResult } from '../tools/types.js';

export interface McpServerStatus {
  name: string;
  connected: boolean;
  toolCount: number;
  error?: string;
  transport: McpServerConfig['transport'];
}

interface McpConnection {
  client: Client;
  close(): Promise<void>;
}

/**
 * MCP Hub：连接 stdio / http / sse 三种 MCP Server，
 * 拉取工具清单并以 `mcp__<server>__<tool>` 命名注册进 ToolRegistry。
 * 单个 Server 崩溃不会影响主进程。
 */
export class McpHub {
  private readonly connections = new Map<string, McpConnection>();
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly statuses = new Map<string, McpServerStatus>();

  constructor(private readonly onLog?: (message: string) => void) {}

  /** 连接（或重连）一个 MCP Server，并注册其工具。 */
  async connect(config: McpServerConfig): Promise<McpServerStatus> {
    await this.disconnect(config.name);
    const status: McpServerStatus = {
      name: config.name,
      connected: false,
      toolCount: 0,
      transport: config.transport,
    };
    try {
      const client = new Client({ name: 'nexus-agent', version: '1.0.0' }, { capabilities: {} });
      const transport =
        config.transport === 'stdio'
          ? new StdioClientTransport({
              command: config.command ?? '',
              args: config.args ?? [],
              env: { ...(process.env as Record<string, string>), ...(config.env ?? {}) },
              stderr: 'ignore',
            })
          : config.transport === 'http'
            ? new StreamableHTTPClientTransport(new URL(config.url ?? ''), {
                requestInit: { headers: config.headers ?? {} },
              })
            : new SSEClientTransport(new URL(config.url ?? ''), {
                requestInit: { headers: config.headers ?? {} },
              });

      await client.connect(transport);
      const listed = await client.listTools();
      const prefix = `mcp__${config.name}__`;
      for (const tool of listed.tools) {
        const toolName = `${prefix}${tool.name}`;
        this.tools.set(toolName, this.wrapTool(config.name, toolName, tool.name, tool));
      }
      status.connected = true;
      status.toolCount = listed.tools.length;
      this.connections.set(config.name, {
        client,
        close: async () => {
          await client.close().catch(() => undefined);
        },
      });
      this.onLog?.(`MCP ${config.name} 已连接，工具 ${listed.tools.length} 个`);
    } catch (err) {
      status.error = (err as Error).message;
      this.onLog?.(`MCP ${config.name} 连接失败：${status.error}`);
    }
    this.statuses.set(config.name, status);
    return status;
  }

  private wrapTool(
    serverName: string,
    toolName: string,
    originalName: string,
    tool: { description?: string; inputSchema?: Record<string, unknown> },
  ): ToolDefinition {
    return {
      name: toolName,
      description: `[MCP:${serverName}] ${tool.description ?? originalName}`,
      parameters: tool.inputSchema ?? { type: 'object', properties: {} },
      readOnly: false,
      mutates: true,
      execute: async (args: Record<string, unknown>, ctx: ToolContext): Promise<ToolResult> => {
        const connection = this.connections.get(serverName);
        if (!connection) {
          return { content: `MCP Server ${serverName} 未连接。`, isError: true };
        }
        try {
          const result = (await connection.client.callTool({
            name: originalName,
            arguments: args,
          })) as {
            content?: { type: string; text?: string }[];
            isError?: boolean;
          };
          const text = (result.content ?? [])
            .map((c) => (c.type === 'text' ? (c.text ?? '') : `[${c.type}]`))
            .join('\n');
          return { content: text || '(MCP 工具无输出)', isError: result.isError === true };
        } catch (err) {
          return { content: `MCP 工具调用失败：${(err as Error).message}`, isError: true };
        }
      },
    };
  }

  /** 从注册表移除该 Server 的全部工具。 */
  unregisterTools(serverName: string): void {
    const prefix = `mcp__${serverName}__`;
    for (const key of [...this.tools.keys()]) {
      if (key.startsWith(prefix)) this.tools.delete(key);
    }
  }

  async disconnect(serverName: string): Promise<void> {
    const connection = this.connections.get(serverName);
    if (connection) {
      await connection.close();
      this.connections.delete(serverName);
    }
    this.unregisterTools(serverName);
    const status = this.statuses.get(serverName);
    if (status) {
      status.connected = false;
      status.toolCount = 0;
    }
  }

  listTools(): ToolDefinition[] {
    return [...this.tools.values()];
  }

  listStatuses(): McpServerStatus[] {
    return [...this.statuses.values()];
  }

  async shutdown(): Promise<void> {
    for (const name of [...this.connections.keys()]) {
      await this.disconnect(name);
    }
  }
}
