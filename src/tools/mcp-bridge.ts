import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import type { ToolCallResult, ToolSpec } from '../shared/types.js';
import { sanitizeToolName, truncate } from '../shared/util.js';

export interface McpServerDef {
  command: string;
  args?: string[];
  env?: Record<string, string>;
  cwd?: string;
}

/**
 * Runs a local MCP server (same shape as Claude/Cursor "mcpServers" config)
 * and re-exports its tools to the room, so one machine's MCP tools (a DB,
 * a browser, a filesystem, a GPU box...) become usable by every agent.
 */
export class McpBridge {
  private client = new Client({ name: 'aexting-share', version: '2.0.0' }, { capabilities: {} });
  /** room tool name -> upstream MCP tool name */
  private names = new Map<string, string>();

  constructor(public readonly prefix: string, private def: McpServerDef) {}

  async start(): Promise<ToolSpec[]> {
    const env: Record<string, string> = {};
    for (const [k, v] of Object.entries(process.env)) if (v !== undefined) env[k] = v;
    const transport = new StdioClientTransport({
      command: this.def.command,
      args: this.def.args || [],
      env: { ...env, ...this.def.env },
      cwd: this.def.cwd,
      stderr: 'ignore',
    });
    await this.client.connect(transport);
    const { tools } = await this.client.listTools();
    return tools.map((t) => {
      const name = sanitizeToolName(this.prefix ? `${this.prefix}_${t.name}` : t.name);
      this.names.set(name, t.name);
      return {
        name,
        description: t.description || `${t.name} (via MCP server "${this.prefix}")`,
        inputSchema: (t.inputSchema as any) || { type: 'object', properties: {} },
      };
    });
  }

  handles(name: string) {
    return this.names.has(name);
  }

  async call(name: string, args: Record<string, unknown>): Promise<ToolCallResult> {
    const upstream = this.names.get(name);
    if (!upstream) return { ok: false, error: `Unknown tool ${name}` };
    const res: any = await this.client.callTool({ name: upstream, arguments: args });
    const parts = (res.content || []).map((c: any) => {
      if (c.type === 'text') return c.text;
      if (c.type === 'resource') return c.resource?.text ?? `[resource ${c.resource?.uri}]`;
      return `[${c.type} content]`;
    });
    const output = truncate(parts.join('\n'), 128 * 1024);
    return {
      ok: !res.isError,
      output,
      data: res.structuredContent,
      error: res.isError ? output.slice(0, 500) : undefined,
    };
  }

  async close() {
    await this.client.close().catch(() => {});
  }
}
