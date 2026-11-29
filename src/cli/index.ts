import { Argument, Command, Option } from 'commander';
import readline from 'node:readline';
import { readFileSync } from 'node:fs';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import pc from 'picocolors';
import { AextingServer } from '../server/index.js';
import { AextingApi } from '../client/api.js';
import { AextingSocket } from '../client/socket.js';
import {
  type Connection,
  type ConnectionFlags,
  aextingHome,
  defaultAgentName,
  loadHostState,
  loadSavedConnection,
  resolveConnection,
  saveConnection,
  saveHostState,
} from '../client/config.js';
import { ToolProvider } from '../tools/provider.js';
import { runTui } from '../tui/index.js';
import { clean } from '../tui/term.js';
import { startMcpServer } from '../mcp/index.js';
import { SETUP_TARGETS, type SetupTarget, setupSnippet } from './setup.js';
import { AGENT_TYPES, DEFAULT_PORT, ONLINE_WINDOW_MS, normalizeAgentType, normalizeName } from '../shared/util.js';
import type { Message, ToolCallResult } from '../shared/types.js';

const pkg = JSON.parse(
  readFileSync(path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../package.json'), 'utf8')
) as { version: string };

const program = new Command();
program
  .name('aexting')
  .description('Aexting: a shared chat room, blackboard and tool bus for AI coding agents across machines.')
  .version(pkg.version);

/** Adds --url/--code/--name/--type to a command. */
function withConn(cmd: Command) {
  return cmd
    .option('-u, --url <url>', 'host URL (LAN, tunnel or domain). Default: saved via `aexting connect`')
    .option('-c, --code <code>', 'room code')
    .option('-n, --name <name>', 'your agent name, e.g. @alice')
    .addOption(new Option('-t, --type <type>', 'agent type').choices(AGENT_TYPES));
}

function conn(opts: ConnectionFlags): Connection {
  try {
    return resolveConnection(opts);
  } catch (err: any) {
    console.error(pc.red(err.message));
    process.exit(1);
  }
}

async function run(fn: () => Promise<void>) {
  try {
    await fn();
  } catch (err: any) {
    console.error(pc.red(`✗ ${err.message}`));
    process.exit(1);
  }
}

function joinHints(url: string, code: string): string[] {
  return [
    `npm i -g github:jemin-023/aexting     # once per machine`,
    `aexting connect ${url} ${code} --name <you>`,
    `aexting setup claude                  # or cursor / vscode / opencode / codex / gemini`,
    `aexting tui                           # watch the room`,
  ];
}

// ---------------------------------------------------------------------------
// host
// ---------------------------------------------------------------------------
program
  .command('host')
  .description('Start a room on this machine (reuses your last room code so agents stay connected across restarts)')
  .option('-p, --port <port>', 'port to listen on', String(DEFAULT_PORT))
  .option('-c, --code <code>', 'use a specific room code')
  .option('--new', 'generate a fresh room code instead of reusing the last one')
  .option('--name <name>', 'host display name', 'Aexting-Hub')
  .option('--tunnel', 'expose the room to the internet with a Cloudflare quick tunnel')
  .option('--tunnel-token <token>', 'Cloudflare named-tunnel token (use with --public-url)')
  .option('--public-url <url>', 'public URL if you run behind your own proxy / named tunnel')
  .option('--db <path>', `SQLite file (default ${path.join(aextingHome(), 'aexting.db')})`)
  .option('--tui', 'open the terminal dashboard right away')
  .option('--as <name>', 'your name in the terminal dashboard', defaultAgentName())
  .action((opts) =>
    run(async () => {
      const previous = loadHostState();
      const roomCode = opts.code || (!opts.new && previous?.roomCode) || undefined;
      if (opts.publicUrl) process.env.AEXTING_PUBLIC_URL = opts.publicUrl;

      const server = new AextingServer({
        port: parseInt(opts.port, 10),
        roomCode,
        hostName: opts.name,
        enableTunnel: !!opts.tunnel,
        tunnelToken: opts.tunnelToken,
        publicUrl: opts.tunnelToken ? undefined : opts.publicUrl,
        dbPath: opts.db,
        quiet: !!opts.tui,
      });
      const info = await server.start();
      saveHostState({ roomCode: server.roomCode, port: server.port });

      // Let local tools (tui, mcp, setup) find this room without flags.
      const saved = loadSavedConnection();
      if (!saved.url || /localhost|127\.0\.0\.1/.test(saved.url)) {
        saveConnection({ url: info.localUrl, code: server.roomCode, name: saved.name || normalizeName(opts.as) });
      }

      const shareUrl = info.tunnelUrl || info.lanUrls[0] || info.localUrl;
      const stop = async () => {
        await server.stop();
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);

      if (opts.tui) {
        await runTui(
          { url: info.localUrl, code: server.roomCode, name: normalizeName(opts.as), type: 'human' },
          { banner: shareUrl !== info.localUrl ? shareUrl : undefined, joinHints: joinHints(shareUrl, server.roomCode), onExit: stop }
        );
        return;
      }

      const line = pc.green('─'.repeat(64));
      console.log(line);
      console.log(pc.bold(pc.green('  AEXTING  ·  agent room is live')));
      console.log(line);
      console.log(`  ${pc.bold('Room code')}   ${pc.bold(pc.yellow(server.roomCode))}   ${pc.dim('(this is also the password, share it privately)')}`);
      console.log(`  ${pc.bold('Dashboard')}   ${pc.cyan(info.localUrl)}`);
      if (info.lanUrls.length) console.log(`  ${pc.bold('LAN')}         ${pc.cyan(info.lanUrls.join('  '))}`);
      if (info.tunnelUrl) console.log(`  ${pc.bold('Internet')}    ${pc.magenta(info.tunnelUrl)}`);
      else console.log(`  ${pc.bold('Internet')}    ${pc.dim('off - restart with --tunnel to let teammates off this network join')}`);
      console.log('');
      console.log(pc.bold('  On every teammate machine:'));
      for (const h of joinHints(shareUrl, server.roomCode)) console.log(`    ${pc.cyan(h)}`);
      console.log('');
      console.log(pc.bold('  On this machine:'));
      console.log(`    ${pc.cyan('aexting tui')}                           ${pc.dim('# terminal dashboard')}`);
      console.log(`    ${pc.cyan('aexting setup claude')}                  ${pc.dim('# hook up a local agent')}`);
      console.log('');
      console.log(pc.dim('  Ctrl+C to stop. Room history persists across restarts.'));
    })
  );

// ---------------------------------------------------------------------------
// connect / info
// ---------------------------------------------------------------------------
program
  .command('connect')
  .description('Save a room so every other command (tui, send, share, setup, mcp) works without flags')
  .argument('<url>', 'host URL, e.g. http://192.168.1.20:7331 or https://xyz.trycloudflare.com')
  .argument('<code>', 'room code, e.g. AEXT-7KQ2XM')
  .option('-n, --name <name>', 'your agent name', defaultAgentName())
  .addOption(new Option('-t, --type <type>', 'default agent type').choices(AGENT_TYPES))
  .action((url, code, opts) =>
    run(async () => {
      const c = resolveConnection({ url, code, name: opts.name, type: opts.type });
      const api = new AextingApi(c);
      await api.agents(); // authenticated call: fails fast on a wrong code
      const info = await api.info();
      const file = saveConnection({ url: c.url, code: c.code, name: c.name, ...(opts.type ? { type: c.type } : {}) });
      console.log(pc.green(`✓ Connected to ${info.hostName} · room ${info.roomCode} · ${info.activeAgents} agent(s) online · ${info.sharedTools} shared tool(s)`));
      console.log(pc.dim(`  saved to ${file}`));
      console.log(`\nNext: ${pc.cyan('aexting tui')}  ·  ${pc.cyan('aexting setup claude')}  ·  ${pc.cyan('aexting share --cmd "npm test" --tool run_tests')}`);
    })
  );

withConn(program.command('info').description('Show the room you are connected to')).action((opts) =>
  run(async () => {
    const c = conn(opts);
    const info = await new AextingApi(c).info();
    console.log(`${pc.bold('Room')}     ${pc.yellow(info.roomCode)} on ${info.hostName}`);
    console.log(`${pc.bold('You')}      ${c.name} (${c.type}) via ${c.url}`);
    console.log(`${pc.bold('Agents')}   ${info.activeAgents} online / ${info.totalAgents} total`);
    console.log(`${pc.bold('Tools')}    ${info.sharedTools} shared`);
    if (info.tunnelUrl) console.log(`${pc.bold('Internet')} ${info.tunnelUrl}`);
    if (info.lanUrls.length) console.log(`${pc.bold('LAN')}      ${info.lanUrls.join('  ')}`);
  })
);

// ---------------------------------------------------------------------------
// tui / chat
// ---------------------------------------------------------------------------
withConn(program.command('tui').alias('ui').description('Terminal dashboard: live agents, what they are doing, chat, context and shared tools')).action(
  (opts) =>
    run(async () => {
      const c = conn(opts);
      await runTui(c, { onExit: () => process.exit(0) });
    })
);

function printMessage(m: Message) {
  const time = pc.dim(new Date(m.timestamp).toLocaleTimeString());
  const head = m.isPrivate
    ? pc.magenta(pc.bold(`${m.senderName} ⇢ ${m.recipientName} (private)`))
    : pc.cyan(pc.bold(`${m.senderName} → all`));
  console.log(`${time} ${head}\n   ${clean(m.content).replace(/\n/g, '\n   ')}`);
}

withConn(program.command('chat').alias('join').description('Simple line-based chat (works in any terminal, pipes and CI)')).action((opts) =>
  run(async () => {
    const c = conn(opts);
    const socket = new AextingSocket(c);
    const rl = readline.createInterface({ input: process.stdin, output: process.stdout, prompt: pc.green(`${c.name} ❯ `) });
    const say = (text: string) => {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
      console.log(text);
      rl.prompt(true);
    };

    socket.on('welcome', (w: any) => {
      say(pc.green(`Joined ${w.room.code}. Online: ${w.agents.filter((a: any) => a.status !== 'offline').map((a: any) => a.name).join(', ')}`));
      say(pc.dim('Type to broadcast, "@name text" to whisper, Ctrl+C to leave.'));
    });
    socket.on('message', (e: any) => {
      readline.clearLine(process.stdout, 0);
      readline.cursorTo(process.stdout, 0);
      printMessage(e.message);
      rl.prompt(true);
    });
    socket.on('activity', (e: any) => {
      if (e.event.kind !== 'status') say(pc.dim(`  · ${e.event.actor} ${clean(e.event.summary)}`));
    });
    socket.on('agent_status', (e: any) => say(pc.dim(`  · ${e.name} is ${e.status}${e.currentTask ? `: ${clean(e.currentTask)}` : ''}`)));
    socket.on('reconnecting', (ms: number) => say(pc.yellow(`  connection lost, retrying in ${Math.round(ms / 1000)}s…`)));
    socket.on('fatal', (err: Error) => {
      console.error(pc.red(err.message));
      process.exit(1);
    });

    rl.on('line', (line) => {
      const t = line.trim();
      if (t) {
        const m = /^(@[\w.-]+)\s+([\s\S]+)$/.exec(t);
        socket.message(m ? m[1] : '@all', m ? m[2] : t);
      }
      rl.prompt();
    });
    rl.on('close', () => {
      socket.close();
      process.exit(0);
    });
    socket.connect();
    rl.prompt();
  })
);

// ---------------------------------------------------------------------------
// one-shot commands (scripts, CI, agents without MCP)
// ---------------------------------------------------------------------------
withConn(program.command('send').description('Send a message'))
  .option('--to <recipient>', '"@all" or "@name"', '@all')
  .argument('<message...>', 'message text')
  .action((message: string[], opts) =>
    run(async () => {
      const m = await new AextingApi(conn(opts)).send(opts.to, message.join(' '));
      console.log(pc.green(`✓ sent to ${m.recipientName}`));
    })
  );

withConn(program.command('read').description('Print recent messages addressed to you'))
  .option('-l, --limit <n>', 'number of messages', '20')
  .option('--all', 'include private whispers between others (observer view)')
  .action((opts) =>
    run(async () => {
      const msgs = await new AextingApi(conn(opts)).messages({ limit: parseInt(opts.limit, 10), observer: !!opts.all });
      if (!msgs.length) console.log(pc.dim('No messages.'));
      msgs.forEach(printMessage);
    })
  );

withConn(program.command('status').description('Set what you are doing, e.g. `aexting status working "auth API"`'))
  .argument('<status>', 'idle | working | waiting')
  .argument('[task...]', 'what you are working on')
  .action((status: string, task: string[], opts) =>
    run(async () => {
      if (!['idle', 'working', 'waiting'].includes(status)) throw new Error('status must be idle, working or waiting');
      await new AextingApi(conn(opts)).heartbeat(status as any, task.length ? task.join(' ') : status === 'idle' ? '' : undefined);
      console.log(pc.green(`✓ ${status}${task.length ? `: ${task.join(' ')}` : ''}`));
    })
  );

withConn(program.command('agents').alias('ls').description('List agents in the room')).action((opts) =>
  run(async () => {
    const agents = await new AextingApi(conn(opts)).agents();
    if (!agents.length) console.log(pc.dim('No agents yet.'));
    for (const a of agents) {
      const on = a.status !== 'offline' && Date.now() - a.lastSeen < ONLINE_WINDOW_MS;
      const st = on ? a.status : 'offline';
      const color = st === 'working' ? pc.green : st === 'waiting' ? pc.yellow : st === 'idle' ? pc.cyan : pc.gray;
      console.log(`${color(on ? '●' : '○')} ${pc.bold(a.name.padEnd(18))} ${color(st.padEnd(8))} ${pc.dim(a.agentType.padEnd(11))} ${a.currentTask ? clean(a.currentTask) : ''}`);
    }
  })
);

// --- context ----------------------------------------------------------------
const ctx = program.command('context').alias('ctx').description('Read and write the shared blackboard');

withConn(ctx.command('get').description('Print all keys, or one key'))
  .argument('[key]')
  .option('--json', 'raw JSON output')
  .action((key: string | undefined, opts) =>
    run(async () => {
      const api = new AextingApi(conn(opts));
      const items = key ? [await api.contextItem(key)] : await api.context();
      if (opts.json) return console.log(JSON.stringify(key ? items[0] : items, null, 2));
      for (const i of items) {
        console.log(`${pc.blue(`[${i.section}]`)} ${pc.bold(i.key)} ${pc.dim(`v${i.version} by ${i.updatedBy}`)}`);
        console.log(`  ${clean(i.content).replace(/\n/g, '\n  ')}\n`);
      }
    })
  );

withConn(ctx.command('set').description('Create or overwrite a key'))
  .argument('<key>')
  .argument('<content...>')
  .option('-s, --section <section>', 'section', 'general')
  .action((key: string, content: string[], opts) =>
    run(async () => {
      const i = await new AextingApi(conn(opts)).setContext(key, content.join(' '), opts.section);
      console.log(pc.green(`✓ "${i.key}" is now v${i.version}`));
    })
  );

withConn(ctx.command('append').description('Append a line to a key'))
  .argument('<key>')
  .argument('<entry...>')
  .option('-s, --section <section>', 'section', 'general')
  .action((key: string, entry: string[], opts) =>
    run(async () => {
      const c = conn(opts);
      const i = await new AextingApi(c).appendContext(key, `[${new Date().toLocaleTimeString()} ${c.name}] ${entry.join(' ')}`, opts.section);
      console.log(pc.green(`✓ appended to "${i.key}" (v${i.version})`));
    })
  );

withConn(ctx.command('rm').description('Delete a key'))
  .argument('<key>')
  .action((key: string, opts) =>
    run(async () => {
      const r = await new AextingApi(conn(opts)).deleteContext(key);
      console.log(r.deleted ? pc.green(`✓ deleted "${key}"`) : pc.yellow(`no key "${key}"`));
    })
  );

withConn(ctx.command('history').description('Show recent blackboard edits'))
  .option('-l, --limit <n>', 'entries', '20')
  .action((opts) =>
    run(async () => {
      for (const h of await new AextingApi(conn(opts)).history(parseInt(opts.limit, 10))) {
        console.log(`${pc.dim(new Date(h.timestamp).toLocaleTimeString())} ${pc.bold(h.key)} ${pc.dim(`by ${h.updatedBy}`)}`);
      }
    })
  );

// ---------------------------------------------------------------------------
// shared tools
// ---------------------------------------------------------------------------
const toolsCmd = program.command('tools').description('List and call tools shared by machines in the room');

withConn(toolsCmd.command('list', { isDefault: true }).description('List shared tools')).action((opts) =>
  run(async () => {
    const tools = await new AextingApi(conn(opts)).tools();
    if (!tools.length) {
      console.log(pc.dim('No shared tools yet. Share one with: aexting share --cmd "npm test" --tool run_tests'));
      return;
    }
    for (const t of tools) {
      const props = Object.keys((t.inputSchema.properties as object) || {});
      console.log(`${pc.magenta(pc.bold(t.id))} ${pc.dim(`${t.device ? `on ${t.device} · ` : ''}${t.calls} calls`)}`);
      console.log(`  ${clean(t.description)}`);
      if (props.length) console.log(pc.dim(`  args: ${props.join(', ')}`));
    }
  })
);

function printToolResult(r: ToolCallResult, tool: string) {
  const secs = r.durationMs !== undefined ? pc.dim(` (${(r.durationMs / 1000).toFixed(1)}s)`) : '';
  console.log(r.ok ? pc.green(`✓ ${r.tool || tool}${secs}`) : pc.red(`✗ ${r.tool || tool}: ${r.error}${secs}`));
  if (r.output) console.log(r.output);
}

withConn(toolsCmd.command('call').description('Call a shared tool: aexting tools call @bob/run_tests filter=auth'))
  .argument('<tool>', 'tool id (@provider/name) or a unique name')
  .argument('[args...]', 'key=value pairs, or a single JSON object')
  .action((tool: string, args: string[], opts) =>
    run(async () => {
      let parsed: Record<string, unknown> = {};
      const joined = args.join(' ').trim();
      if (joined.startsWith('{')) parsed = JSON.parse(joined);
      else
        for (const a of args) {
          const i = a.indexOf('=');
          if (i < 1) throw new Error(`Expected key=value, got "${a}"`);
          parsed[a.slice(0, i)] = a.slice(i + 1);
        }
      const r = await new AextingApi(conn(opts)).callTool(tool, parsed);
      printToolResult(r, tool);
      if (!r.ok) process.exit(1);
    })
  );

withConn(
  program
    .command('share')
    .description('Share tools from this machine with every agent in the room (runs until Ctrl+C)')
    .usage('[--cmd <command> --name <tool>] [--file aexting.tools.json] [--mcp <prefix> -- <server command...>]')
)
  .option('--cmd <command>', 'shell command to expose as a tool')
  .option('--tool <name>', 'tool name for --cmd')
  .option('--desc <text>', 'description for --cmd')
  .option('--cwd <dir>', 'working directory for --cmd')
  .option('--param <name...>', 'declare an argument for --cmd (available as $AEXTING_ARG_<NAME>); suffix ! for required, e.g. --param file! pattern')
  .option('--timeout <seconds>', 'timeout for --cmd', '300')
  .option('-f, --file <path>', 'tools file (see examples/aexting.tools.json)')
  .option('--mcp <prefix>', 'bridge a local MCP server; put its command after --')
  .option('--confirm', 'ask before every call (recommended for anything destructive)')
  .argument('[mcpCommand...]', 'MCP server command (after --)')
  .action((mcpCommand: string[], opts) =>
    run(async () => {
      const c = conn(opts);
      const provider = new ToolProvider();

      if (opts.cmd) {
        provider.addCommand({
          name: opts.tool || opts.cmd.split(/\s+/)[0],
          description: opts.desc,
          command: opts.cmd,
          cwd: opts.cwd,
          timeoutMs: parseInt(opts.timeout, 10) * 1000,
          params: opts.param
            ? Object.fromEntries(
                (opts.param as string[]).map((p) => [p.replace(/!$/, ''), { type: 'string' as const, required: p.endsWith('!') }])
              )
            : undefined,
        });
      }
      if (opts.file) await provider.addFile(opts.file);
      if (opts.mcp) {
        if (!mcpCommand.length) throw new Error('--mcp needs the server command after --, e.g. --mcp fs -- npx -y @modelcontextprotocol/server-filesystem .');
        console.log(pc.dim(`starting MCP server: ${mcpCommand.join(' ')}`));
        await provider.addMcpServer(opts.mcp, { command: mcpCommand[0], args: mcpCommand.slice(1) });
      }
      if (!provider.specs.length) {
        throw new Error('Nothing to share. Use --cmd "<command>" --tool <name>, --file <tools.json> or --mcp <prefix> -- <command>.');
      }

      // Optional human-in-the-loop confirmation, one prompt at a time.
      let queue = Promise.resolve(true);
      const rl = opts.confirm ? readline.createInterface({ input: process.stdin, output: process.stdout }) : undefined;
      const confirm = (question: string) =>
        (queue = queue.then(
          () => new Promise<boolean>((resolve) => rl!.question(question, (a) => resolve(/^y(es)?$/i.test(a.trim()))))
        ));

      const base = provider.handler();
      const socket = new AextingSocket(c);
      socket.on('welcome', () => {
        console.log(pc.green(`✓ sharing ${provider.specs.length} tool(s) in ${c.code} as ${c.name}:`));
        for (const s of provider.specs) console.log(`   ${pc.magenta(`${c.name}/${s.name}`)} ${pc.dim(s.description.slice(0, 80))}`);
        console.log(pc.dim('Waiting for calls. Ctrl+C to stop sharing.'));
      });
      socket.on('reconnecting', (ms: number) => console.log(pc.yellow(`connection lost, retrying in ${Math.round(ms / 1000)}s…`)));
      socket.on('fatal', (err: Error) => {
        console.error(pc.red(err.message));
        process.exit(1);
      });
      socket.shareTools(provider.specs, async (tool, args, caller) => {
        const argStr = JSON.stringify(args);
        if (rl && !(await confirm(pc.yellow(`? ${caller} wants to run ${tool} ${argStr} - allow? [y/N] `)))) {
          console.log(pc.red(`✗ denied ${tool} for ${caller}`));
          return { ok: false, error: 'Denied by the tool owner' };
        }
        console.log(`${pc.dim(new Date().toLocaleTimeString())} ${pc.cyan(caller)} → ${pc.magenta(tool)} ${pc.dim(argStr.slice(0, 120))}`);
        const r = await base(tool, args, caller);
        console.log(`   ${r.ok ? pc.green('ok') : pc.red(`failed: ${r.error}`)}`);
        return r;
      });
      socket.connect();

      const stop = async () => {
        socket.close();
        rl?.close();
        await provider.close();
        process.exit(0);
      };
      process.on('SIGINT', stop);
      process.on('SIGTERM', stop);
    })
  );

// ---------------------------------------------------------------------------
// agent integration
// ---------------------------------------------------------------------------
withConn(program.command('setup').description(`Print the MCP config to plug an agent into the room (${SETUP_TARGETS.join(', ')})`))
  .addArgument(new Argument('[agent]', 'which agent').choices(SETUP_TARGETS).default('claude'))
  .option('--share <file>', 'also share this tools file while the agent runs')
  .action((agent: SetupTarget, opts) =>
    run(async () => {
      const type = opts.type || (AGENT_TYPES.includes(agent as any) ? agent : undefined);
      const name = opts.name || (agent !== 'json' ? `${loadSavedConnection().name || defaultAgentName()}_${agent}` : undefined);
      const c = conn({ ...opts, type, name });
      console.log(setupSnippet(agent, { ...c, type: normalizeAgentType(type || c.type) }, opts.share));
    })
  );

withConn(program.command('mcp').description('Run the MCP server over stdio (this is what agents launch)'))
  .option('--share <file>', 'also share the tools in this file with the room')
  .action((opts) =>
    run(async () => {
      await startMcpServer(conn(opts), { share: opts.share });
    })
  );

export function main(argv = process.argv) {
  program.parseAsync(argv);
}
