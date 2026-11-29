import { AextingApi } from '../client/api.js';
import { AextingSocket } from '../client/socket.js';
import type { Connection } from '../client/config.js';
import type {
  ActivityEvent,
  Agent,
  AgentStatus,
  ContextItem,
  Message,
  SharedTool,
  WSServerMessage,
} from '../shared/types.js';
import { ONLINE_WINDOW_MS } from '../shared/util.js';
import { type Key, type Line, ago, clean, clock, ellipsis, parseKeys, renderLine, style as S, width, wrap } from './term.js';

type View = 'feed' | 'agent' | 'context' | 'tools';
const VIEWS: View[] = ['feed', 'agent', 'context', 'tools'];
const VIEW_LABEL: Record<View, string> = { feed: 'Feed', agent: 'Agent', context: 'Context', tools: 'Tools' };

type FeedItem =
  | { kind: 'message'; ts: number; message: Message }
  | { kind: 'activity'; ts: number; event: ActivityEvent }
  | { kind: 'system'; ts: number; text: string; tone?: 'ok' | 'error' | 'info' };

export interface TuiOptions {
  /** Extra header text, e.g. the public URL when hosting. */
  banner?: string;
  /** Join links shown in the Help view. */
  joinHints?: string[];
  onExit?: () => Promise<void> | void;
}

const HELP = [
  'Type and press Enter to broadcast. Start with @name to whisper privately.',
  '',
  'KEYS',
  '  Tab / Shift-Tab   switch view (Feed, Agent, Context, Tools)',
  '  Up / Down         select an agent (Agent view shows what it is doing)',
  '  PgUp / PgDn       scroll        Esc  back to feed        Ctrl-C  quit',
  '',
  'COMMANDS',
  '  /status working <task>   set your status (idle | working | waiting)',
  '  /call <tool> k=v ...     run a shared tool (or pass a JSON object)',
  '  /set <key> <text>        write a shared context key',
  '  /append <key> <text>     append a line to a key',
  '  /del <key>               delete a key',
  '  /feed /agent /context /tools /clear /quit',
];

const statusColor = (s: AgentStatus) =>
  s === 'working' ? S.green : s === 'waiting' ? S.yellow : s === 'idle' ? S.cyan : S.gray;

export async function runTui(conn: Connection, opts: TuiOptions = {}) {
  if (!process.stdin.isTTY || !process.stdout.isTTY) {
    throw new Error('The terminal UI needs an interactive terminal (TTY).');
  }

  const api = new AextingApi(conn);
  const socket = new AextingSocket({ ...conn, type: 'human' });

  // ---------------------------------------------------------------- state
  const agents = new Map<string, Agent>();
  const lastAction = new Map<string, { text: string; ts: number }>();
  const context = new Map<string, ContextItem>();
  let tools: SharedTool[] = [];
  let feed: FeedItem[] = [];
  let connected = false;
  let connError = '';
  let view: View = 'feed';
  let showHelp = false;
  let selected = 0;
  let scroll = 0; // lines scrolled up from the bottom (feed) or down from the top (others)
  let input = '';
  let cursor = 0;
  let notice = 'Tab: switch view  ·  /help  ·  Ctrl-C quit';
  let unread = 0;
  const history: string[] = [];
  let historyIdx = -1;

  const pushFeed = (item: FeedItem) => {
    feed.push(item);
    if (feed.length > 2000) feed = feed.slice(-1500);
    if (view !== 'feed' || scroll > 0) unread++;
  };

  const note = (who: string, text: string, ts = Date.now()) => lastAction.set(who, { text, ts });

  const sortedAgents = (): Agent[] =>
    [...agents.values()]
      .filter((a) => a.agentType !== 'human' || a.name === conn.name || isOnline(a))
      .sort((a, b) => Number(isOnline(b)) - Number(isOnline(a)) || a.name.localeCompare(b.name));

  const isOnline = (a: Agent) => a.status !== 'offline' && Date.now() - a.lastSeen < ONLINE_WINDOW_MS * 2;

  // ------------------------------------------------------------- network
  socket.on('event', (msg: WSServerMessage) => {
    switch (msg.type) {
      case 'welcome':
        agents.clear();
        for (const a of msg.agents) agents.set(a.name, a);
        context.clear();
        for (const c of msg.context) context.set(c.key, c);
        tools = msg.tools;
        feed = [
          ...msg.recentMessages.map((m): FeedItem => ({ kind: 'message', ts: m.timestamp, message: m })),
          ...msg.activity.filter((e) => e.kind !== 'status').map((e): FeedItem => ({ kind: 'activity', ts: e.timestamp, event: e })),
        ].sort((a, b) => a.ts - b.ts);
        for (const e of msg.activity) note(e.actor, e.summary, e.timestamp);
        for (const m of msg.recentMessages) note(m.senderName, `said: ${m.content}`, m.timestamp);
        connected = true;
        connError = '';
        break;
      case 'message':
        pushFeed({ kind: 'message', ts: msg.message.timestamp, message: msg.message });
        note(msg.message.senderName, `said: ${msg.message.content}`, msg.message.timestamp);
        touch(msg.message.senderName);
        break;
      case 'agent_joined':
        agents.set(msg.agent.name, msg.agent);
        break;
      case 'agent_status': {
        const a = agents.get(msg.name);
        if (a) {
          a.status = msg.status;
          a.currentTask = msg.currentTask;
          if (msg.status !== 'offline') a.lastSeen = Date.now();
        }
        break;
      }
      case 'context_updated':
        context.set(msg.item.key, msg.item);
        break;
      case 'context_deleted':
        context.delete(msg.key);
        break;
      case 'tools_updated':
        tools = msg.tools;
        break;
      case 'activity':
        if (msg.event.kind !== 'status') pushFeed({ kind: 'activity', ts: msg.event.timestamp, event: msg.event });
        note(msg.event.actor, msg.event.summary, msg.event.timestamp);
        touch(msg.event.actor);
        break;
      case 'error':
        pushFeed({ kind: 'system', ts: Date.now(), text: msg.error, tone: 'error' });
        break;
    }
    schedule();
  });
  socket.on('close', () => {
    connected = false;
    schedule();
  });
  socket.on('connect_error', (err: Error) => {
    connError = err.message;
    schedule();
  });
  socket.on('fatal', (err: Error) => {
    connError = `${err.message} - check the code and restart`;
    schedule();
  });

  const touch = (name: string) => {
    const a = agents.get(name);
    if (a) a.lastSeen = Date.now();
  };

  // ------------------------------------------------------------- render
  let pending = false;
  const schedule = () => {
    if (pending) return;
    pending = true;
    setTimeout(() => {
      pending = false;
      render();
    }, 30);
  };

  const out = process.stdout;

  function header(cols: number): string {
    const list = sortedAgents();
    const online = list.filter(isOnline).length;
    const total = list.length;
    const tabs = VIEWS.map((v, i) => (v === view ? `[${i + 1} ${VIEW_LABEL[v]}]` : ` ${i + 1} ${VIEW_LABEL[v]} `)).join('');
    const segs: Line = [
      [' AEXTING ', S.bold],
      [` ${conn.code} `, S.yellow + S.bold],
      connected ? [' ● live ', S.green] : [` ● ${connError ? 'offline' : 'connecting'} `, S.red],
      [' ' + tabs],
    ];
    if (opts.banner) segs.push(['  ' + opts.banner, S.cyan]);
    const right = ` agents ${online}/${total}  tools ${tools.length}  ${conn.name} `;
    const used = segs.reduce((n, [t]) => n + width(t), 0);
    if (cols - used > width(right)) segs.push([' '.repeat(cols - used - width(right))], [right]);
    return renderLine(segs, cols, S.bgHeader);
  }

  function leftPane(cols: number, rows: number): string[] {
    const lines: string[] = [];
    const list = sortedAgents();
    if (selected >= list.length) selected = Math.max(0, list.length - 1);
    const toolRows = Math.min(tools.length + 2, Math.max(4, Math.floor(rows * 0.35)));
    const agentRows = rows - toolRows;

    lines.push(renderLine([[' AGENTS', S.bold], [`  ${list.filter(isOnline).length} online`, S.gray]], cols));
    const agentLines: { line: string; idx: number }[] = [];
    list.forEach((a, idx) => {
      const sel = idx === selected;
      const base = sel ? S.bgSelect : '';
      const on = isOnline(a);
      const dot = on ? '●' : '○';
      const st = on ? a.status : 'offline';
      const nameCols = cols - 4 - width(st);
      const you = a.name === conn.name ? ' (you)' : '';
      agentLines.push({
        idx,
        line: renderLine(
          [
            [sel ? '▌' : ' ', S.cyan],
            [dot + ' ', statusColor(st as AgentStatus)],
            [ellipsis(a.name + you, nameCols).padEnd(nameCols), on ? S.bold : S.gray],
            [' ' + st, statusColor(st as AgentStatus)],
          ],
          cols,
          base
        ),
      });
      const detail = a.currentTask || lastAction.get(a.name)?.text || a.agentType;
      agentLines.push({
        idx,
        line: renderLine([[sel ? '▌' : ' ', S.cyan], ['  ' + ellipsis(clean(detail).replace(/\n/g, ' '), cols - 3), a.currentTask ? S.white : S.gray]], cols, base),
      });
    });
    if (!list.length) agentLines.push({ idx: -1, line: renderLine([['  waiting for agents…', S.gray]], cols) });

    // keep selection visible
    const visible = agentRows - 1;
    const selLine = agentLines.findIndex((l) => l.idx === selected);
    const start = Math.max(0, Math.min(selLine - Math.floor(visible / 2), agentLines.length - visible));
    for (const l of agentLines.slice(start, start + visible)) lines.push(l.line);
    while (lines.length < agentRows) lines.push(' '.repeat(cols));

    lines.push(renderLine([[' SHARED TOOLS', S.bold], [`  ${tools.length}`, S.gray]], cols));
    if (!tools.length) lines.push(renderLine([['  none · `aexting share`', S.gray]], cols));
    for (const t of tools.slice(0, toolRows - 1)) {
      lines.push(renderLine([['  ' + ellipsis(t.id, cols - 2), S.magenta]], cols));
    }
    while (lines.length < rows) lines.push(' '.repeat(cols));
    return lines.slice(0, rows);
  }

  function feedLines(cols: number): string[] {
    const lines: string[] = [];
    for (const item of feed) {
      const t = clock(item.ts);
      if (item.kind === 'message') {
        const m = item.message;
        const priv = m.isPrivate;
        const head: Line = [
          [t + ' ', S.gray],
          [m.senderName, priv ? S.magenta + S.bold : S.cyan + S.bold],
          [priv ? ` ⇢ ${m.recipientName} (private)` : ' → all', priv ? S.magenta : S.gray],
        ];
        lines.push(renderLine(head, cols));
        for (const l of wrap(m.content, cols - 6)) lines.push(renderLine([['      ' + l]], cols));
      } else if (item.kind === 'activity') {
        const e = item.event;
        const color = e.kind === 'tool_call' ? (e.ok ? S.green : S.red) : e.kind === 'context' ? S.blue : e.kind.startsWith('tool') ? S.magenta : S.yellow;
        const icon = e.kind === 'tool_call' ? '⚙' : e.kind === 'context' ? '✎' : e.kind === 'join' ? '+' : e.kind === 'leave' ? '−' : '•';
        for (const [i, l] of wrap(`${e.actor} ${e.summary}`, cols - 8).entries()) {
          lines.push(renderLine([[i ? '      ' : t + ' ', S.gray], [i ? '  ' : `${icon} `, color], [l, S.dim]], cols));
        }
      } else {
        const color = item.tone === 'error' ? S.red : item.tone === 'ok' ? S.green : S.yellow;
        for (const [i, l] of wrap(item.text, cols - 8).entries()) {
          lines.push(renderLine([[i ? '      ' : t + ' ', S.gray], [i ? '  ' : '» ', color], [l, color]], cols));
        }
      }
    }
    if (!lines.length) lines.push(renderLine([['  No messages yet. Say hi below, or /help.', S.gray]], cols));
    return lines;
  }

  function agentLines(cols: number): string[] {
    const a = sortedAgents()[selected];
    if (!a) return [renderLine([['  No agent selected.', S.gray]], cols)];
    const on = isOnline(a);
    const lines: string[] = [];
    const kv = (k: string, v: string, sty = '') => lines.push(renderLine([[`  ${k.padEnd(12)}`, S.gray], [v, sty]], cols));
    lines.push(renderLine([[` ${a.name}`, S.bold + S.cyan], [`  ${a.agentType}`, S.gray]], cols));
    lines.push('');
    kv('status', on ? a.status : 'offline', statusColor(on ? a.status : 'offline'));
    kv('working on', a.currentTask || '—', a.currentTask ? S.white : S.gray);
    kv('last seen', `${ago(a.lastSeen)} ago`);
    kv('joined', `${ago(a.joinedAt)} ago`);
    const theirTools = tools.filter((t) => t.provider === a.name);
    kv('tools', theirTools.length ? theirTools.map((t) => t.name).join(', ') : '—', theirTools.length ? S.magenta : S.gray);
    lines.push('');
    lines.push(renderLine([['  RECENT ACTIVITY', S.bold]], cols));
    const recent = feed
      .filter((f) => (f.kind === 'message' && f.message.senderName === a.name) || (f.kind === 'activity' && f.event.actor === a.name))
      .slice(-30);
    if (!recent.length) lines.push(renderLine([['  nothing yet', S.gray]], cols));
    for (const f of recent) {
      const text = f.kind === 'message' ? `${f.message.isPrivate ? `⇢ ${f.message.recipientName}: ` : '→ all: '}${f.message.content}` : f.kind === 'activity' ? f.event.summary : '';
      for (const [i, l] of wrap(text, cols - 10).entries()) {
        lines.push(renderLine([[i ? '        ' : `  ${clock(f.ts)} `, S.gray], [l]], cols));
      }
    }
    return lines;
  }

  function contextLines(cols: number): string[] {
    const items = [...context.values()].sort((a, b) => a.section.localeCompare(b.section) || a.key.localeCompare(b.key));
    if (!items.length) return [renderLine([['  The shared context is empty. Try /set plan <text>', S.gray]], cols)];
    const lines: string[] = [];
    for (const c of items) {
      lines.push(
        renderLine(
          [
            [` [${c.section}] `, S.blue],
            [c.key, S.bold],
            [`  v${c.version} · ${c.updatedBy} · ${ago(c.updatedAt)} ago`, S.gray],
          ],
          cols
        )
      );
      for (const l of wrap(c.content, cols - 4)) lines.push(renderLine([['   ' + l]], cols));
      lines.push('');
    }
    return lines;
  }

  function toolLines(cols: number): string[] {
    if (!tools.length) {
      return [
        renderLine([['  No shared tools yet. On any machine in the room run:', S.gray]], cols),
        '',
        renderLine([['    aexting share --cmd "npm test" --tool run_tests', S.cyan]], cols),
        renderLine([['    aexting share --file aexting.tools.json', S.cyan]], cols),
        renderLine([['    aexting share --mcp fs -- npx -y @modelcontextprotocol/server-filesystem .', S.cyan]], cols),
      ];
    }
    const lines: string[] = [];
    for (const t of tools) {
      lines.push(renderLine([[` ${t.id}`, S.magenta + S.bold], [`  ${t.device ? `on ${t.device} · ` : ''}${t.calls} calls`, S.gray]], cols));
      for (const l of wrap(t.description, cols - 4)) lines.push(renderLine([['   ' + l]], cols));
      const props = Object.entries((t.inputSchema.properties || {}) as Record<string, any>);
      if (props.length) {
        const req = new Set(t.inputSchema.required || []);
        lines.push(renderLine([['   args: ', S.gray], [props.map(([k, v]) => `${k}${req.has(k) ? '*' : ''}:${v?.type || 'any'}`).join('  '), S.cyan]], cols));
      }
      lines.push(renderLine([[`   /call ${t.id}${props.length ? ' {…}' : ''}`, S.gray]], cols));
      lines.push('');
    }
    return lines;
  }

  function rightPane(cols: number, rows: number): string[] {
    let body: string[];
    if (showHelp) {
      body = HELP.flatMap((h) => {
        // Hanging indent: continuation lines align with the description column.
        const hang = /^(\s+\S.*?\s{2,})\S/.exec(h)?.[1].length ?? 0;
        const [first, ...rest] = wrap(h, cols - 2);
        const cont = rest.length ? wrap(h.slice(width(first)).trim(), cols - 2 - hang) : [];
        return [first, ...cont.map((l) => ' '.repeat(hang) + l)].map((l) => renderLine([[' ' + l]], cols));
      });
      if (opts.joinHints?.length) {
        body.push('', renderLine([[' How others join:', S.bold]], cols));
        for (const h of opts.joinHints) for (const l of wrap(h, cols - 4)) body.push(renderLine([['   ' + l, S.cyan]], cols));
      }
    } else if (view === 'feed') body = feedLines(cols);
    else if (view === 'agent') body = agentLines(cols);
    else if (view === 'context') body = contextLines(cols);
    else body = toolLines(cols);

    let visible: string[];
    if (view === 'feed' && !showHelp) {
      const maxScroll = Math.max(0, body.length - rows);
      scroll = Math.min(scroll, maxScroll);
      const end = body.length - scroll;
      visible = body.slice(Math.max(0, end - rows), end);
      if (scroll === 0) unread = 0;
    } else {
      scroll = Math.min(scroll, Math.max(0, body.length - rows));
      visible = body.slice(scroll, scroll + rows);
    }
    while (visible.length < rows) visible.push('');
    return visible.map((l) => l || ' '.repeat(cols));
  }

  function render() {
    const cols = Math.max(out.columns || 80, 40);
    const rows = Math.max(out.rows || 24, 10);
    const leftCols = Math.min(36, Math.max(22, Math.floor(cols * 0.3)));
    const rightCols = cols - leftCols - 1;
    const bodyRows = rows - 3;

    const left = leftPane(leftCols, bodyRows);
    const right = rightPane(rightCols, bodyRows);

    let frame = `${S.reset}\x1b[?25l\x1b[H`;
    frame += header(cols) + '\x1b[K';
    for (let r = 0; r < bodyRows; r++) {
      frame += `\x1b[${r + 2};1H` + left[r] + `${S.gray}│${S.reset}` + right[r];
    }

    // status line
    const scrolled = scroll > 0 && view === 'feed' ? `  ↓ ${unread || ''} newer below (End)` : unread && view !== 'feed' ? `  ${unread} new in feed` : '';
    const statusLine = renderLine([[' ' + clean(notice), S.gray], [scrolled, S.yellow]], cols);
    frame += `\x1b[${rows - 1};1H` + statusLine;

    // input line
    const prompt = '❯ ';
    const target = /^@[\w.-]+\s/.test(input) ? input.split(/\s/)[0] : input.startsWith('/') ? 'cmd' : 'all';
    const label = `${target} `;
    const avail = cols - width(prompt) - width(label) - 1;
    let shown = input;
    let cur = cursor;
    if (width(input) > avail) {
      const startIdx = Math.max(0, cursor - avail + 1);
      shown = input.slice(startIdx, startIdx + avail);
      cur = cursor - startIdx;
    }
    frame += `\x1b[${rows};1H` + renderLine([[label, S.gray], [prompt, S.green + S.bold], [shown]], cols);
    const curCol = width(label) + width(prompt) + width(shown.slice(0, cur)) + 1;
    frame += `\x1b[${rows};${curCol}H\x1b[?25h`;
    out.write(frame);
  }

  // ------------------------------------------------------------- actions
  async function runCommand(line: string) {
    const [cmd, ...rest] = line.slice(1).split(/\s+/);
    const arg = line.slice(1 + cmd.length).trim();
    try {
      switch (cmd) {
        case 'help':
        case '?':
          showHelp = !showHelp;
          return;
        case 'quit':
        case 'exit':
        case 'q':
          return quit();
        case 'clear':
          feed = [];
          return;
        case 'feed':
        case 'agent':
        case 'context':
        case 'tools':
          setView(cmd);
          return;
        case 'agents':
          setView('agent');
          return;
        case 'status': {
          const [status, ...task] = rest;
          if (!['idle', 'working', 'waiting'].includes(status)) throw new Error('usage: /status idle|working|waiting [task]');
          socket.status(status as AgentStatus, task.join(' ') || (status === 'idle' ? '' : undefined));
          notice = `status set to ${status}`;
          return;
        }
        case 'set': {
          const [key, ...content] = rest;
          if (!key || !content.length) throw new Error('usage: /set <key> <text>');
          const item = await api.setContext(key, arg.slice(key.length).trim());
          notice = `saved "${item.key}" v${item.version}`;
          return;
        }
        case 'append': {
          const [key] = rest;
          const entry = arg.slice((key || '').length).trim();
          if (!key || !entry) throw new Error('usage: /append <key> <text>');
          const item = await api.appendContext(key, `[${clock(Date.now())} ${conn.name}] ${entry}`);
          notice = `appended to "${item.key}" v${item.version}`;
          return;
        }
        case 'del':
        case 'delete': {
          if (!rest[0]) throw new Error('usage: /del <key>');
          const r = await api.deleteContext(rest[0]);
          notice = r.deleted ? `deleted "${rest[0]}"` : `no key "${rest[0]}"`;
          return;
        }
        case 'call': {
          const [tool] = rest;
          if (!tool) throw new Error('usage: /call <tool> [json | key=value ...]');
          const argText = arg.slice(tool.length).trim();
          let args: Record<string, unknown> = {};
          if (argText.startsWith('{')) args = JSON.parse(argText);
          else if (argText) {
            for (const pair of argText.match(/(\w+)=("[^"]*"|\S+)/g) || []) {
              const i = pair.indexOf('=');
              args[pair.slice(0, i)] = pair.slice(i + 1).replace(/^"|"$/g, '');
            }
          }
          notice = `calling ${tool}…`;
          render();
          const r = await api.callTool(tool, args);
          const outText = (r.output || '').split('\n').slice(0, 40).join('\n');
          pushFeed({
            kind: 'system',
            ts: Date.now(),
            tone: r.ok ? 'ok' : 'error',
            text: `${r.tool || tool} ${r.ok ? 'ok' : `failed: ${r.error}`}${r.durationMs !== undefined ? ` (${(r.durationMs / 1000).toFixed(1)}s)` : ''}${outText ? `\n${outText}` : ''}`,
          });
          notice = r.ok ? `${r.tool} finished` : `${r.tool || tool} failed`;
          if (view !== 'feed') setView('feed');
          return;
        }
        default:
          throw new Error(`unknown command /${cmd} — try /help`);
      }
    } catch (err: any) {
      notice = `error: ${err.message}`;
    }
  }

  function submit() {
    const line = input.trim();
    input = '';
    cursor = 0;
    historyIdx = -1;
    if (!line) {
      if (view === 'feed') setView('agent');
      return;
    }
    history.unshift(line);
    if (history.length > 100) history.pop();
    if (line.startsWith('/')) {
      void runCommand(line).then(schedule);
      return;
    }
    let to = '@all';
    let content = line;
    const m = /^(@[\w.-]+)\s+([\s\S]+)$/.exec(line);
    if (m) {
      to = m[1];
      content = m[2];
    }
    if (!socket.message(to, content)) {
      void api.send(to, content).catch((err) => {
        notice = `send failed: ${err.message}`;
        schedule();
      });
    }
    scroll = 0;
    if (view !== 'feed') setView('feed');
  }

  function setView(v: View) {
    view = v;
    scroll = 0;
    showHelp = false;
  }

  function handleKey(k: Key) {
    if (k.name === 'char') {
      input = input.slice(0, cursor) + k.ch + input.slice(cursor);
      cursor += k.ch.length;
      return;
    }
    switch (k.name) {
      case 'ctrl-c':
        return void quit();
      case 'ctrl-d':
        if (!input) return void quit();
        return;
      case 'enter':
        return submit();
      case 'backspace':
        if (cursor > 0) {
          const prev = [...input.slice(0, cursor)].pop()!;
          input = input.slice(0, cursor - prev.length) + input.slice(cursor);
          cursor -= prev.length;
        }
        return;
      case 'delete':
        if (cursor < input.length) {
          const next = [...input.slice(cursor)][0];
          input = input.slice(0, cursor) + input.slice(cursor + next.length);
        }
        return;
      case 'left':
        if (cursor > 0) cursor -= [...input.slice(0, cursor)].pop()!.length;
        return;
      case 'right':
        if (cursor < input.length) cursor += [...input.slice(cursor)][0].length;
        return;
      case 'ctrl-a':
        cursor = 0;
        return;
      case 'ctrl-e':
        cursor = input.length;
        return;
      case 'ctrl-u':
        input = input.slice(cursor);
        cursor = 0;
        return;
      case 'ctrl-w': {
        const before = input.slice(0, cursor).replace(/\S+\s*$/, '');
        input = before + input.slice(cursor);
        cursor = before.length;
        return;
      }
      case 'ctrl-l':
        out.write('\x1b[2J');
        return;
      case 'tab':
      case 'shift-tab': {
        const i = VIEWS.indexOf(view);
        setView(VIEWS[(i + (k.name === 'tab' ? 1 : VIEWS.length - 1)) % VIEWS.length]);
        return;
      }
      case 'escape':
        if (showHelp) showHelp = false;
        else setView('feed');
        notice = 'Tab: switch view  ·  /help  ·  Ctrl-C quit';
        return;
      case 'up':
        if (input && history.length) {
          historyIdx = Math.min(historyIdx + 1, history.length - 1);
          input = history[historyIdx];
          cursor = input.length;
          return;
        }
        selected = Math.max(0, selected - 1);
        if (view === 'agent') scroll = 0;
        return;
      case 'down':
        if (input && historyIdx >= 0) {
          historyIdx--;
          input = historyIdx >= 0 ? history[historyIdx] : '';
          cursor = input.length;
          return;
        }
        selected = Math.min(sortedAgents().length - 1, selected + 1);
        if (view === 'agent') scroll = 0;
        return;
      case 'pageup': {
        const page = Math.max(1, (out.rows || 24) - 6);
        scroll = view === 'feed' ? scroll + page : Math.max(0, scroll - page);
        return;
      }
      case 'pagedown': {
        const page = Math.max(1, (out.rows || 24) - 6);
        scroll = view === 'feed' ? Math.max(0, scroll - page) : scroll + page;
        return;
      }
      case 'home':
        if (!input) scroll = view === 'feed' ? Number.MAX_SAFE_INTEGER : 0;
        else cursor = 0;
        return;
      case 'end':
        if (!input) scroll = view === 'feed' ? 0 : Number.MAX_SAFE_INTEGER;
        else cursor = input.length;
        return;
    }
  }

  // ------------------------------------------------------------- lifecycle
  let quitting = false;
  let resolveDone!: () => void;
  const done = new Promise<void>((r) => (resolveDone = r));

  function restoreTerminal() {
    try {
      process.stdin.setRawMode(false);
    } catch {
      // ignore
    }
    out.write(`${S.reset}\x1b[?25h\x1b[?1049l`);
  }

  async function quit() {
    if (quitting) return;
    quitting = true;
    clearInterval(ticker);
    socket.close();
    restoreTerminal();
    process.stdin.pause();
    process.stdin.off('data', onData);
    out.off('resize', schedule);
    await opts.onExit?.();
    resolveDone();
  }

  const onData = (buf: Buffer) => {
    for (const k of parseKeys(buf.toString('utf8'))) handleKey(k);
    schedule();
  };

  out.write('\x1b[?1049h\x1b[2J');
  process.stdin.setRawMode(true);
  process.stdin.resume();
  process.stdin.on('data', onData);
  out.on('resize', () => {
    out.write('\x1b[2J');
    schedule();
  });
  process.once('exit', restoreTerminal);

  const ticker = setInterval(schedule, 1000);
  socket.connect();
  render();
  return done;
}
