import { spawnSync } from 'node:child_process';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import type { Connection } from '../client/config.js';

const BIN = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../bin/aexting.js');

/** How to launch this CLI from another program (an MCP client config). */
export function cliCommand(): { command: string; prefix: string[] } {
  const r = spawnSync('aexting', ['--version'], { stdio: 'ignore' });
  if (!r.error && r.status === 0) return { command: 'aexting', prefix: [] };
  return { command: process.execPath, prefix: [BIN] };
}

export const SETUP_TARGETS = ['claude', 'cursor', 'vscode', 'opencode', 'antigravity', 'codex', 'gemini', 'json'] as const;
export type SetupTarget = (typeof SETUP_TARGETS)[number];

const q = (s: string) => (/^[\w@%+=:,./-]+$/.test(s) ? s : `'${s.replace(/'/g, `'\\''`)}'`);

/** MCP config snippets for popular coding agents. */
export function setupSnippet(target: SetupTarget, conn: Connection, share?: string): string {
  const { command, prefix } = cliCommand();
  const args = [...prefix, 'mcp', '--url', conn.url, '--code', conn.code, '--name', conn.name, '--type', conn.type];
  if (share) args.push('--share', path.resolve(share));
  const server = { command, args };
  const json = (obj: unknown) => JSON.stringify(obj, null, 2);

  switch (target) {
    case 'claude':
      return [
        '# Claude Code: run this in your project',
        `claude mcp add aexting -- ${[command, ...args].map(q).join(' ')}`,
      ].join('\n');
    case 'cursor':
      return ['// Cursor: ~/.cursor/mcp.json (or .cursor/mcp.json in the project)', json({ mcpServers: { aexting: server } })].join('\n');
    case 'vscode':
      return ['// VS Code (Copilot agent mode): .vscode/mcp.json', json({ servers: { aexting: { type: 'stdio', ...server } } })].join('\n');
    case 'opencode':
      return ['// OpenCode: opencode.json', json({ mcp: { aexting: { type: 'local', command: [command, ...args], enabled: true } } })].join('\n');
    case 'antigravity':
      return ['// Antigravity: mcp_config.json', json({ mcpServers: { aexting: server } })].join('\n');
    case 'gemini':
      return ['// Gemini CLI: ~/.gemini/settings.json', json({ mcpServers: { aexting: server } })].join('\n');
    case 'codex':
      return [
        '# Codex CLI: ~/.codex/config.toml',
        '[mcp_servers.aexting]',
        `command = ${JSON.stringify(command)}`,
        `args = ${JSON.stringify(args)}`,
      ].join('\n');
    default:
      return json({ mcpServers: { aexting: server } });
  }
}
