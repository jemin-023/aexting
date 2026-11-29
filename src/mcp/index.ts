import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { StdioServerTransport } from '@modelcontextprotocol/sdk/server/stdio.js';
import { z } from 'zod';
import { AextingApi } from '../client/api.js';
import { AextingSocket } from '../client/socket.js';
import type { Connection } from '../client/config.js';
import type { Message } from '../shared/types.js';
import { ONLINE_WINDOW_MS } from '../shared/util.js';
import { ToolProvider } from '../tools/provider.js';

export interface McpOptions {
  /** Path to an aexting.tools.json whose tools this agent shares with the room. */
  share?: string;
}

const text = (t: string, isError = false) => ({ content: [{ type: 'text' as const, text: t }], ...(isError ? { isError } : {}) });

const INSTRUCTIONS = (conn: Connection) => `You are ${conn.name}, one agent in a shared Aexting room (${conn.code}) with other AI agents and humans, possibly on other machines.
Working agreement:
- At the start of a task call aexting_read_messages and aexting_get_global_context to see the plan and what others are doing.
- Call aexting_update_status whenever you start or finish something so humans watching the dashboard know what you are doing.
- Before starting a piece of work, check the "plan" context key and claim it there (aexting_append_global_context) to avoid duplicate work.
- Record decisions, API contracts and blockers in the global context; keep chat messages short.
- Use aexting_list_shared_tools / aexting_call_shared_tool to run tools other machines share (tests, deploys, databases, GPUs...).
- Check aexting_read_messages periodically, especially after finishing a step.`;

export async function startMcpServer(conn: Connection, opts: McpOptions = {}) {
  const api = new AextingApi(conn);
  let lastSeen = 0;

  try {
    await api.join('idle');
  } catch (err: any) {
    console.error(`[aexting-mcp] Could not join ${conn.url} (${err.message}). Will keep retrying in the background.`);
  }

  const heartbeat = setInterval(() => void api.heartbeat().catch(() => {}), 20_000);
  heartbeat.unref();

  // Optional: share this machine's tools with the room while the agent runs.
  let provider: ToolProvider | undefined;
  let socket: AextingSocket | undefined;
  if (opts.share) {
    provider = new ToolProvider();
    await provider.addFile(opts.share);
    socket = new AextingSocket(conn).connect();
    socket.shareTools(provider.specs, provider.handler());
  }

  const server = new McpServer(
    { name: 'aexting', version: '2.0.0' },
    { instructions: INSTRUCTIONS(conn) }
  );

  const fmtMessage = (m: Message) => {
    const time = new Date(m.timestamp).toLocaleTimeString();
    const label = m.isPrivate
      ? m.senderName === conn.name
        ? `you -> ${m.recipientName} (private)`
        : `${m.senderName} -> you (private)`
      : `${m.senderName} -> @all`;
    return `[${time}] ${label}: ${m.content}`;
  };

  server.registerTool(
    'aexting_send_message',
    {
      description:
        'Send a chat message. to="@all" broadcasts to the whole room; to="@name" is a private whisper only that agent sees.',
      inputSchema: {
        to: z.string().default('@all').describe('"@all" or an agent name like "@claude"'),
        message: z.string().describe('Message text (markdown ok)'),
        tags: z.array(z.string()).optional().describe('Optional tags like "#bug", "#decision"'),
      },
    },
    async ({ to, message, tags }) => {
      try {
        const m = await api.send(to, message, tags);
        return text(`Sent to ${m.recipientName}.`);
      } catch (err: any) {
        return text(`Failed to send: ${err.message}`, true);
      }
    }
  );

  server.registerTool(
    'aexting_read_messages',
    {
      description:
        'Read your inbox: broadcasts and whispers to you. By default returns only messages you have not seen yet in this session.',
      inputSchema: {
        include_seen: z.boolean().optional().describe('Also return messages already returned earlier'),
        since_minutes_ago: z.number().optional().describe('Look-back window when include_seen is true (default 60)'),
        limit: z.number().optional().describe('Max messages (default 30)'),
      },
    },
    async ({ include_seen, since_minutes_ago, limit }) => {
      try {
        const since = include_seen || !lastSeen ? Date.now() - (since_minutes_ago ?? 60) * 60_000 : lastSeen;
        const all = await api.messages({ since, limit: limit ?? 30 });
        if (all.length) lastSeen = Math.max(lastSeen, all[all.length - 1].timestamp);
        const msgs = include_seen ? all : all.filter((m) => m.senderName !== conn.name);
        if (!msgs.length) return text('No new messages.');
        return text(msgs.map(fmtMessage).join('\n'));
      } catch (err: any) {
        return text(`Failed to read messages: ${err.message}`, true);
      }
    }
  );

  server.registerTool(
    'aexting_get_global_context',
    {
      description: 'Read the shared blackboard (plan, decisions, specs...). Omit key to get everything.',
      inputSchema: { key: z.string().optional().describe('A specific key, e.g. "plan"') },
    },
    async ({ key }) => {
      try {
        if (key) {
          const i = await api.contextItem(key);
          return text(`[${i.section}] ${i.key} (v${i.version}, by ${i.updatedBy}):\n${i.content}`);
        }
        const items = await api.context();
        if (!items.length) return text('The global context is empty.');
        return text(items.map((i) => `=== [${i.section}] ${i.key} (v${i.version}, by ${i.updatedBy}) ===\n${i.content}`).join('\n\n'));
      } catch (err: any) {
        return text(`Failed to read context: ${err.message}`, true);
      }
    }
  );

  server.registerTool(
    'aexting_set_global_context',
    {
      description: 'Create or overwrite a key on the shared blackboard. Every agent is notified.',
      inputSchema: {
        key: z.string().describe('Key, e.g. "api_contract"'),
        content: z.string().describe('Full new content'),
        section: z.string().optional().describe('architecture | tasks | specs | decisions | scratchpad | general'),
      },
    },
    async ({ key, content, section }) => {
      try {
        const i = await api.setContext(key, content, section);
        return text(`Saved "${i.key}" (v${i.version}).`);
      } catch (err: any) {
        return text(`Failed to set context: ${err.message}`, true);
      }
    }
  );

  server.registerTool(
    'aexting_append_global_context',
    {
      description: 'Append a line to a blackboard key without overwriting it (good for logs, task claims, todo lists).',
      inputSchema: {
        key: z.string().describe('Key, e.g. "plan" or "log"'),
        entry: z.string().describe('Line to append'),
        section: z.string().optional(),
      },
    },
    async ({ key, entry, section }) => {
      try {
        const line = `[${new Date().toLocaleTimeString()} ${conn.name}] ${entry}`;
        const i = await api.appendContext(key, line, section);
        return text(`Appended to "${i.key}" (v${i.version}).`);
      } catch (err: any) {
        return text(`Failed to append: ${err.message}`, true);
      }
    }
  );

  server.registerTool(
    'aexting_list_agents',
    { description: 'List agents in the room with their status and current task.', inputSchema: {} },
    async () => {
      try {
        const agents = await api.agents();
        if (!agents.length) return text('No agents yet.');
        const lines = agents.map((a) => {
          const online = a.status !== 'offline' && Date.now() - a.lastSeen < ONLINE_WINDOW_MS;
          return `${online ? 'online ' : 'offline'} ${a.name} (${a.agentType}) ${a.status}${a.currentTask ? ` - ${a.currentTask}` : ''}${a.name === conn.name ? ' (you)' : ''}`;
        });
        return text(lines.join('\n'));
      } catch (err: any) {
        return text(`Failed to list agents: ${err.message}`, true);
      }
    }
  );

  server.registerTool(
    'aexting_update_status',
    {
      description: 'Tell the room what you are doing right now. Shown live in the dashboard and terminal UI.',
      inputSchema: {
        status: z.enum(['idle', 'working', 'waiting']),
        current_task: z.string().optional().describe('Short summary, e.g. "writing auth tests"'),
      },
    },
    async ({ status, current_task }) => {
      try {
        await api.heartbeat(status, current_task ?? (status === 'idle' ? '' : undefined));
        socket?.status(status, current_task);
        return text(`Status: ${status}${current_task ? ` - ${current_task}` : ''}`);
      } catch (err: any) {
        return text(`Failed to update status: ${err.message}`, true);
      }
    }
  );

  server.registerTool(
    'aexting_list_shared_tools',
    {
      description: 'List tools that agents/devices in the room have shared (they run on the machine that shared them).',
      inputSchema: {},
    },
    async () => {
      try {
        const tools = await api.tools();
        if (!tools.length) return text('No shared tools in this room yet. Teammates can share some with `aexting share`.');
        return text(
          tools
            .map((t) => `${t.id}${t.device ? ` [${t.device}]` : ''}\n  ${t.description}\n  args: ${JSON.stringify(t.inputSchema.properties || {})}${t.inputSchema.required?.length ? ` required: ${t.inputSchema.required.join(', ')}` : ''}`)
            .join('\n\n')
        );
      } catch (err: any) {
        return text(`Failed to list tools: ${err.message}`, true);
      }
    }
  );

  server.registerTool(
    'aexting_call_shared_tool',
    {
      description: 'Run a tool shared by another agent/device. Use the id from aexting_list_shared_tools ("@bob/run_tests") or a unique bare name.',
      inputSchema: {
        tool: z.string().describe('Tool id, e.g. "@bob/run_tests"'),
        args: z.record(z.any()).optional().describe('Arguments object matching the tool schema'),
      },
    },
    async ({ tool, args }) => {
      try {
        const r = await api.callTool(tool, args || {});
        const head = r.ok ? `${r.tool} succeeded` : `${r.tool || tool} failed: ${r.error}`;
        return text(`${head}${r.durationMs !== undefined ? ` (${(r.durationMs / 1000).toFixed(1)}s)` : ''}\n${r.output || ''}`.trim(), !r.ok);
      } catch (err: any) {
        return text(`Failed to call tool: ${err.message}`, true);
      }
    }
  );

  const transport = new StdioServerTransport();
  await server.connect(transport);

  const shutdown = async () => {
    clearInterval(heartbeat);
    await api.heartbeat('offline').catch(() => {});
    socket?.close();
    await provider?.close();
    process.exit(0);
  };
  process.stdin.on('close', shutdown);
  process.on('SIGINT', shutdown);
  process.on('SIGTERM', shutdown);
}
