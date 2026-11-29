import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { StdioClientTransport } from '@modelcontextprotocol/sdk/client/stdio.js';
import { startHost, sleep, CODE } from './helpers.js';
import { AextingSocket } from '../dist/index.js';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
let host;
let client;

const call = async (name, args = {}) => {
  const r = await client.callTool({ name, arguments: args });
  return { text: r.content.map((c) => c.text).join('\n'), isError: !!r.isError };
};

before(async () => {
  host = await startHost();
  client = new Client({ name: 'test', version: '1.0.0' }, { capabilities: {} });
  await client.connect(
    new StdioClientTransport({
      command: process.execPath,
      args: [path.join(ROOT, 'bin/aexting.js'), 'mcp', '--url', host.url, '--code', CODE, '--name', 'claude', '--type', 'claude'],
      env: { ...process.env },
    })
  );
});

after(async () => {
  await client.close();
  await host.stop();
});

test('exposes the agent tools and instructions', async () => {
  const { tools } = await client.listTools();
  const names = tools.map((t) => t.name).sort();
  for (const n of [
    'aexting_append_global_context',
    'aexting_call_shared_tool',
    'aexting_get_global_context',
    'aexting_list_agents',
    'aexting_list_shared_tools',
    'aexting_read_messages',
    'aexting_send_message',
    'aexting_set_global_context',
    'aexting_update_status',
  ]) {
    assert.ok(names.includes(n), `missing ${n}`);
  }
  assert.match(client.getInstructions() || '', /@claude/);
});

test('messaging round trip with unread tracking', async () => {
  await host.api('/messages', { method: 'POST', body: { from: '@bob', to: '@claude', content: 'can you review my PR?' } });
  let r = await call('aexting_read_messages');
  assert.match(r.text, /@bob -> you \(private\): can you review my PR\?/);
  r = await call('aexting_read_messages');
  assert.equal(r.text, 'No new messages.');

  await call('aexting_send_message', { to: '@all', message: 'on it' });
  const { messages } = await (await host.api('/messages?forAgent=@bob')).json();
  assert.ok(messages.some((m) => m.senderName === '@claude' && m.content === 'on it'));
});

test('context, status and agent listing', async () => {
  await call('aexting_set_global_context', { key: 'plan', content: '1. auth', section: 'tasks' });
  await call('aexting_append_global_context', { key: 'plan', entry: 'claimed auth' });
  const r = await call('aexting_get_global_context', { key: 'plan' });
  assert.match(r.text, /1\. auth\n\[.*@claude\] claimed auth/);

  await call('aexting_update_status', { status: 'working', current_task: 'auth module' });
  const list = await call('aexting_list_agents');
  assert.match(list.text, /@claude \(claude\) working - auth module \(you\)/);
});

test('discovers and calls tools shared by other devices', async () => {
  const s = new AextingSocket(host.conn('@ci'), { reconnect: false });
  const welcomed = new Promise((r) => s.once('welcome', r));
  s.shareTools([{ name: 'deploy', description: 'deploys preview', inputSchema: { type: 'object', properties: { env: { type: 'string' } } } }], (tool, args) => ({
    ok: true,
    output: `deployed to ${args.env}`,
  }));
  s.connect();
  await welcomed;
  await sleep(50);

  const list = await call('aexting_list_shared_tools');
  assert.match(list.text, /@ci\/deploy/);
  const r = await call('aexting_call_shared_tool', { tool: '@ci/deploy', args: { env: 'staging' } });
  assert.equal(r.isError, false);
  assert.match(r.text, /deployed to staging/);
  s.close();
});
