import { readFileSync } from 'node:fs';
import path from 'node:path';
import type { ToolCallResult, ToolSpec } from '../shared/types.js';
import type { ToolHandler } from '../client/socket.js';
import { commandToolSpec, runCommandTool, type CommandToolDef } from './command.js';
import { McpBridge, type McpServerDef } from './mcp-bridge.js';

/**
 * `aexting.tools.json`:
 * {
 *   "tools": [{ "name": "run_tests", "command": ["npm", "test"], "description": "..." }],
 *   "mcpServers": { "fs": { "command": "npx", "args": ["-y", "@modelcontextprotocol/server-filesystem", "."] } }
 * }
 */
export interface ToolsFile {
  tools?: CommandToolDef[];
  mcpServers?: Record<string, McpServerDef>;
}

export function loadToolsFile(file: string): { config: ToolsFile; baseDir: string } {
  const abs = path.resolve(file);
  const config = JSON.parse(readFileSync(abs, 'utf8')) as ToolsFile;
  return { config, baseDir: path.dirname(abs) };
}

/** Collects command tools + bridged MCP servers into one tool handler. */
export class ToolProvider {
  private commands = new Map<string, { def: CommandToolDef; baseDir: string }>();
  private bridges: McpBridge[] = [];
  readonly specs: ToolSpec[] = [];

  addCommand(def: CommandToolDef, baseDir = process.cwd()) {
    const spec = commandToolSpec(def);
    if (!spec.name) throw new Error(`Invalid tool name: ${def.name}`);
    this.commands.set(spec.name, { def, baseDir });
    this.specs.push(spec);
    return spec;
  }

  async addMcpServer(prefix: string, def: McpServerDef) {
    const bridge = new McpBridge(prefix, def);
    const specs = await bridge.start();
    this.bridges.push(bridge);
    this.specs.push(...specs);
    return specs;
  }

  async addFile(file: string) {
    const { config, baseDir } = loadToolsFile(file);
    for (const def of config.tools || []) this.addCommand(def, baseDir);
    for (const [prefix, def] of Object.entries(config.mcpServers || {})) {
      await this.addMcpServer(prefix, { ...def, cwd: def.cwd ? path.resolve(baseDir, def.cwd) : baseDir });
    }
  }

  handler(): ToolHandler {
    return async (tool, args): Promise<ToolCallResult> => {
      const cmd = this.commands.get(tool);
      if (cmd) return runCommandTool(cmd.def, args, cmd.baseDir);
      const bridge = this.bridges.find((b) => b.handles(tool));
      if (bridge) return bridge.call(tool, args);
      return { ok: false, error: `Tool ${tool} is not provided here` };
    };
  }

  async close() {
    await Promise.all(this.bridges.map((b) => b.close()));
  }
}
