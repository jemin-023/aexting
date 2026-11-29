import { test, before, after } from 'node:test';
import assert from 'node:assert/strict';
import { startHost, wsAgent, sleep } from './helpers.js';

const N = 30;
const PER = 3;
let host;
before(async () => (host = await startHost()));
after(async () => host.stop());

test(`${N} agents: burst join, message torrent without privacy leaks, atomic context appends`, async () => {
  const agents = Array.from({ length: N }, (_, i) => wsAgent(host.url, `@agent_${String(i).padStart(2, '0')}`));
  await Promise.all(agents.map((a) => a.ready));
  assert.equal((await (await host.api('/pool/agents')).json()).agents.length, N);

  agents.forEach((a, i) => {
    for (let m = 0; m < PER; m++) a.send({ type: 'message', to: '@all', content: `b${m} from ${a.name}` });
    for (let w = 0; w < PER; w++) a.send({ type: 'message', to: agents[(i + 1 + w) % N].name, content: `w${w}` });
  });

  const deadline = Date.now() + 5000;
  while (Date.now() < deadline && agents.some((a) => a.messages().filter((m) => !m.isPrivate).length < N * PER)) await sleep(50);

  for (const a of agents) {
    const msgs = a.messages();
    assert.equal(msgs.filter((m) => !m.isPrivate).length, N * PER, `${a.name} missed broadcasts`);
    const leaks = msgs.filter((m) => m.isPrivate && m.recipientName !== a.name && m.senderName !== a.name);
    assert.equal(leaks.length, 0, `${a.name} saw someone else's whisper`);
    assert.equal(msgs.filter((m) => m.isPrivate && m.recipientName === a.name).length, PER);
  }

  await host.api('/context', { method: 'POST', body: { key: 'log', content: 'start', updatedBy: '@system' } });
  await Promise.all(agents.map((a) => host.api('/context/append', { method: 'POST', body: { key: 'log', entry: `done ${a.name}`, updatedBy: a.name } })));
  const { item } = await (await host.api('/context?key=log')).json();
  assert.equal(item.version, N + 1);
  assert.equal(item.content.split('\n').length, N + 1);

  for (const a of agents.slice(0, N / 2)) a.ws.terminate();
  await sleep(200);
  assert.equal((await host.api('/health')).status, 200);
  for (const a of agents.slice(N / 2)) a.close();
});
