// Standalone entry for `aexting-mcp` (kept for existing MCP configs).
// Accepts the legacy `--host` flag as an alias for `--url`.
import { Command } from 'commander';
import { resolveConnection } from '../client/config.js';
import { startMcpServer } from './index.js';

const program = new Command()
  .name('aexting-mcp')
  .option('-u, --url <url>', 'host URL')
  .option('-h, --host <url>', 'alias for --url')
  .option('-c, --code <code>', 'room code')
  .option('-n, --name <name>', 'agent name')
  .option('-t, --type <type>', 'agent type')
  .option('--share <file>', 'share the tools in this file with the room')
  .helpOption('--help')
  .parse(process.argv);

const opts = program.opts();
try {
  const conn = resolveConnection({ url: opts.url || opts.host, code: opts.code, name: opts.name, type: opts.type });
  await startMcpServer(conn, { share: opts.share });
} catch (err: any) {
  console.error(`[aexting-mcp] ${err.message}`);
  process.exit(1);
}
