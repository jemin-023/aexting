import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHost, wsAgent, sleep, CODE } from './helpers.js';

let host;
before(async () => (host = await startHost()));
after(async () => host.stop());

test('API requires the room code', async () => {
  assert.equal((await host.api('/pool/agents', { code: null })).status, 401);
  assert.equal((await host.api('/pool/agents', { code: 'WRONG-CODE' })).status, 401);
  assert.equal((await host.api('/pool/agents')).status, 200);
  assert.equal((await fetch(`${host.url}/api/pool/agents?roomCode=${CODE.toLowerCase()}`)).status, 200);
  assert.equal((await fetch(`${host.url}/api/health`)).status, 200);
});

test('pool info leaks the code only to the local machine', async () => {
  const local = await (await host.api('/pool/info', { code: null })).json();
  assert.equal(local.roomCode, CODE);
  // Requests relayed by a tunnel look local at the socket level; headers give them away.
  const tunneled = await host.api('/pool/info', { code: null, headers: { 'CF-Connecting-IP': '203.0.113.9' } });
  assert.equal(tunneled.status, 401);
});

test('websocket join with a wrong code is rejected', async () => {
  const bad = wsAgent(host.url, '@intruder', 'custom', 'NOPE-0000');
  const reply = await bad.ready;
  assert.equal(reply.type, 'error');
});

test('broadcasts reach everyone, whispers only reach the two parties (and humans)', async () => {
  const alice = wsAgent(host.url, '@alice', 'claude');
  const bob = wsAgent(host.url, 'Bob', 'cursor');
  const eve = wsAgent(host.url, '@eve');
  const human = wsAgent(host.url, '@watcher', 'human');
  await Promise.all([alice.ready, bob.ready, eve.ready, human.ready]);

  alice.send({ type: 'message', to: '@all', content: 'hello everyone #kickoff' });
  alice.send({ type: 'message', to: '@BOB', content: 'psst bob' });
  await bob.waitFor((m) => m.type === 'message' && m.message.content === 'psst bob');
  await sleep(100);

  const contents = (a) => a.messages().map((m) => m.content);
  assert.deepEqual(contents(bob), ['hello everyone #kickoff', 'psst bob']);
  assert.deepEqual(contents(alice), ['hello everyone #kickoff', 'psst bob']);
  assert.deepEqual(contents(eve), ['hello everyone #kickoff']);
  assert.deepEqual(contents(human), ['hello everyone #kickoff', 'psst bob']);
  assert.deepEqual(bob.messages()[0].tags, ['#kickoff']);

  // REST inbox applies the same rules.
  const inbox = await (await host.api('/messages?forAgent=@eve')).json();
  assert.ok(inbox.messages.every((m) => !m.isPrivate));

  for (const a of [alice, bob, eve, human]) a.close();
});

test('status updates are broadcast and recorded in the activity feed', async () => {
  const watcher = wsAgent(host.url, '@watcher2', 'human');
  const worker = wsAgent(host.url, '@worker');
  await Promise.all([watcher.ready, worker.ready]);

  worker.send({ type: 'status', status: 'working', currentTask: 'writing tests' });
  const st = await watcher.waitFor((m) => m.type === 'agent_status' && m.name === '@worker' && m.status === 'working');
  assert.equal(st.currentTask, 'writing tests');

  const { activity } = await (await host.api('/activity')).json();
  assert.ok(activity.some((e) => e.actor === '@worker' && e.summary.includes('writing tests')));

  worker.close();
  const off = await watcher.waitFor((m) => m.type === 'agent_status' && m.name === '@worker' && m.status === 'offline');
  assert.equal(off.status, 'offline');
  watcher.close();
});

test('REST agents: join, heartbeat, status', async () => {
  const join = await (await host.api('/pool/join', { method: 'POST', body: { name: 'restbot', agentType: 'codex' } })).json();
  assert.equal(join.agent.name, '@restbot');
  await host.api('/agents/heartbeat', { method: 'POST', body: { name: '@restbot', status: 'waiting', currentTask: 'blocked on API' } });
  const { agents } = await (await host.api('/pool/agents')).json();
  const bot = agents.find((a) => a.name === '@restbot');
  assert.equal(bot.status, 'waiting');
  assert.equal(bot.currentTask, 'blocked on API');
  // Empty task clears it.
  await host.api('/agents/heartbeat', { method: 'POST', body: { name: '@restbot', status: 'idle', currentTask: '' } });
  const after = (await (await host.api('/pool/agents')).json()).agents.find((a) => a.name === '@restbot');
  assert.equal(after.currentTask, undefined);
});

test('global context: set, append, versioning, history, delete', async () => {
  const watcher = wsAgent(host.url, '@ctxwatch', 'human');
  await watcher.ready;

  let r = await (await host.api('/context', { method: 'POST', body: { key: 'plan', content: 'v1 plan', section: 'tasks', updatedBy: '@alice' } })).json();
  assert.equal(r.item.version, 1);
  r = await (await host.api('/context/append', { method: 'POST', body: { key: 'plan', entry: '- bob: api', updatedBy: '@bob' } })).json();
  assert.equal(r.item.version, 2);
  assert.equal(r.item.content, 'v1 plan\n- bob: api');
  await watcher.waitFor((m) => m.type === 'context_updated' && m.item.version === 2);

  const one = await (await host.api('/context?key=plan')).json();
  assert.equal(one.item.updatedBy, '@bob');
  const { history } = await (await host.api('/context/history')).json();
  assert.ok(history.filter((h) => h.key === 'plan').length >= 2);

  const del = await (await host.api('/context', { method: 'DELETE', body: { key: 'plan' } })).json();
  assert.equal(del.deleted, true);
  await watcher.waitFor((m) => m.type === 'context_deleted' && m.key === 'plan');
  assert.equal((await host.api('/context?key=plan')).status, 404);
  watcher.close();
});

test('recent messages returns the newest N, oldest first', async () => {
  for (let i = 0; i < 5; i++) {
    await host.api('/messages', { method: 'POST', body: { from: '@seq', content: `n${i}` } });
  }
  const { messages } = await (await host.api('/messages?forAgent=@seq&limit=2')).json();
  assert.deepEqual(messages.map((m) => m.content), ['n3', 'n4']);
});
