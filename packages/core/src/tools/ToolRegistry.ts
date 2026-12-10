import { ToolDeniedError, type ToolContext, type ToolDefinition, type ToolResult } from './types.js';

export type ToolMiddleware = (
  tool: ToolDefinition,
  args: Record<string, unknown>,
  ctx: ToolContext,
) => Promise<ToolResult | null>;

/**
 * 工具注册表：统一承载内置工具、MCP 工具与插件工具。
 */
export class ToolRegistry {
  private readonly tools = new Map<string, ToolDefinition>();
  private readonly middleware: ToolMiddleware[] = [];

  register(tool: ToolDefinition): void {
    this.tools.set(tool.name, tool);
  }

  unregister(name: string): void {
    this.tools.delete(name);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): ToolDefinition | undefined {
    return this.tools.get(name);
  }

  list(exclude: string[] = []): ToolDefinition[] {
    return [...this.tools.values()].filter((t) => !exclude.includes(t.name));
  }

  use(mw: ToolMiddleware): void {
    this.middleware.push(mw);
  }

  /** 执行工具调用；被拒绝或异常都会以结构化结果返回给模型。 */
  async execute(
    name: string,
    args: Record<string, unknown>,
    ctx: ToolContext,
  ): Promise<ToolResult> {
    const tool = this.tools.get(name);
    if (!tool) {
      return { content: `工具不存在：${name}`, isError: true };
    }
    try {
      for (const mw of this.middleware) {
        const intercepted = await mw(tool, args, ctx);
        if (intercepted) return intercepted;
      }
      return await tool.execute(args, ctx);
    } catch (err) {
      if (err instanceof ToolDeniedError) {
        return { content: err.message, isError: true };
      }
      return {
        content: `工具执行失败：${(err as Error).message}`,
        isError: true,
      };
    }
  }

  /** 转换为 LLM 工具定义。 */
  toLlmTools(exclude: string[] = []): {
    name: string;
    description: string;
    parameters: Record<string, unknown>;
  }[] {
    return this.list(exclude).map((t) => ({
      name: t.name,
      description: t.description,
      parameters: t.parameters,
    }));
  }
}
