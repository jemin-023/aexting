import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { startHost, sleep, CODE } from './helpers.js';
import { AextingApi, AextingSocket, ToolProvider } from '../dist/index.js';
import { runCommandTool } from '../dist/tools/command.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

let host;
before(async () => (host = await startHost()));
after(async () => host.stop());

async function provider(name, tools, handler) {
  const s = new AextingSocket(host.conn(name), { reconnect: false });
  const welcomed = new Promise((r) => s.once('welcome', r));
  s.shareTools(tools, handler);
  s.connect();
  await welcomed;
  await sleep(50);
  return s;
}

test('a device shares a tool and another agent calls it through the host', async () => {
  const seen = [];
  const laptop = await provider('@laptop', [
    { name: 'add', description: 'adds numbers', inputSchema: { type: 'object', properties: { a: { type: 'number' }, b: { type: 'number' } }, required: ['a', 'b'] } },
  ], async (tool, args, caller) => {
    seen.push({ tool, args, caller });
    return { ok: true, output: String(args.a + args.b) };
  });

  const api = new AextingApi(host.conn('@claude', 'claude'));
  const tools = await api.tools();
  assert.equal(tools.length, 1);
  assert.equal(tools[0].id, '@laptop/add');

  const r = await api.callTool('add', { a: 2, b: 40 });
  assert.equal(r.ok, true);
  assert.equal(r.output, '42');
  assert.equal(r.tool, '@laptop/add');
  assert.deepEqual(seen, [{ tool: 'add', args: { a: 2, b: 40 }, caller: '@claude' }]);

  const missing = await api.callTool('@laptop/add', { a: 1 });
  assert.equal(missing.ok, false);
  assert.match(missing.error, /Missing required argument/);

  laptop.close();
  await sleep(100);
  assert.equal((await api.tools()).length, 0, 'tools disappear when the device leaves');
});

test('same tool name on two devices requires the qualified id', async () => {
  const a = await provider('@mac', [{ name: 'run_tests', description: 'mac tests' }], () => ({ ok: true, output: 'mac' }));
  const b = await provider('@linux', [{ name: 'run_tests', description: 'linux tests' }], () => ({ ok: true, output: 'linux' }));
  const api = new AextingApi(host.conn('@caller'));

  const ambiguous = await api.callTool('run_tests');
  assert.equal(ambiguous.ok, false);
  assert.match(ambiguous.error, /@linux\/run_tests/);
  assert.equal((await api.callTool('@linux/run_tests')).output, 'linux');
  assert.equal((await api.callTool('mac/run_tests')).output, 'mac');
  assert.equal((await api.callTool('nope')).ok, false);
  a.close();
  b.close();
});

test('calls fail fast when the provider disconnects mid-call, and time out', async () => {
  let release;
  const slow = await provider('@slow', [{ name: 'hang', description: 'never returns', timeoutMs: 1000 }], () => new Promise((r) => (release = r)));
  const api = new AextingApi(host.conn('@caller'));

  const started = Date.now();
  const timedOut = await api.callTool('hang');
  assert.equal(timedOut.ok, false);
  assert.match(timedOut.error, /timed out/);
  assert.ok(Date.now() - started < 3000);

  const pending = api.callTool('hang');
  await sleep(100);
  slow.close();
  const dropped = await pending;
  assert.equal(dropped.ok, false);
  assert.match(dropped.error, /disconnected/);
  release?.({ ok: true });
});

test('tool calls show up in the activity feed', async () => {
  const p = await provider('@feed', [{ name: 'ping', description: 'pong' }], () => ({ ok: true, output: 'pong' }));
  await new AextingApi(host.conn('@who')).callTool('@feed/ping');
  const { activity } = await (await host.api('/activity')).json();
  assert.ok(activity.some((e) => e.kind === 'tool_call' && e.actor === '@who' && e.summary.includes('@feed/ping') && e.ok));
  assert.ok(activity.some((e) => e.kind === 'tool_shared' && e.actor === '@feed'));
  p.close();
});

test('command tools: array form substitutes whole args only, no shell injection', async () => {
  const def = {
    name: 'echo',
    command: [process.execPath, '-e', 'console.log(JSON.stringify(process.argv.slice(1)))', '{{text}}'],
    params: { text: { required: true } },
  };
  const r = await runCommandTool(def, { text: 'a; rm -rf / $(whoami)' });
  assert.equal(r.ok, true);
  assert.deepEqual(JSON.parse(r.output), ['a; rm -rf / $(whoami)']);

  const missing = await runCommandTool(def, {});
  assert.equal(missing.ok, false);
});

test('command tools: string form exposes args as env vars, reports exit codes and timeouts', async () => {
  const ok = await runCommandTool({ name: 'greet', command: 'echo "hi $AEXTING_ARG_WHO"' }, { who: '$(echo pwned)' });
  assert.equal(ok.output, 'hi $(echo pwned)');

  const fail = await runCommandTool({ name: 'fail', command: 'exit 3' }, {});
  assert.equal(fail.ok, false);
  assert.equal(fail.data.exitCode, 3);

  const slow = await runCommandTool({ name: 'slow', command: 'sleep 5', timeoutMs: 300 }, {});
  assert.equal(slow.ok, false);
  assert.match(slow.error, /Timed out/);
});

test('MCP bridge: a local MCP server is re-shared to the room', async () => {
  // Bridge aexting's own MCP server as the "local MCP server" to stay offline-friendly.
  const tp = new ToolProvider();
  const specs = await tp.addMcpServer('inner', {
    command: process.execPath,
    args: [path.join(ROOT, 'bin/aexting-mcp.js'), '--url', host.url, '--code', CODE, '--name', '@inner'],
  });
  assert.ok(specs.some((s) => s.name === 'inner_aexting_list_agents'));

  const p = await provider('@gpu_box', tp.specs, tp.handler());
  const r = await new AextingApi(host.conn('@remote')).callTool('@gpu_box/inner_aexting_list_agents');
  assert.equal(r.ok, true);
  assert.match(r.output, /@inner/);
  p.close();
  await tp.close();
});
