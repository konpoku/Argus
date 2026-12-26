import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync, existsSync } from 'node:fs';
import { fixture } from './fixture';
import { connected } from './client';
import { listAgents } from '../../src/core/agents';
import { hooksReady } from '../../src/core/notifications';

test('a fixed SSH helper installs both hooks, Codex lists them pending trust, and disable removes them without network delivery', async (t) => {
  const world = await fixture({ notifyFixture: true });
  t.after(world.close);
  const ws = await connected(t, world);
  const rpc = ws.client!;
  const home = ws.snapshot().info!.codexHome!;
  assert.equal(home, world.home);
  assert.equal(await rpc.notify({ home, action: 'status' }), 'off');
  assert.equal(await rpc.notify({ home: home + '/other', action: 'status' }), 'home');
  const key = 'argus-' + '1234abcd'.repeat(4);
  assert.equal(await rpc.notify({ home, action: 'enable', service: 'ntfy', key }), 'installed');
  assert.equal(await rpc.notify({ home, action: 'status' }), 'ntfy');
  assert.equal(await rpc.notify({ home, action: 'topic' }), 'topic:' + key);
  assert(!readFileSync(home + '/hooks.json', 'utf8').includes(key));
  const info = await rpc.call<{ data: { hooks: { eventName: string; trustStatus: string }[] }[] }>(
    'hooks/list',
    {},
  );
  const hooks = info.data.flatMap((d) => d.hooks);
  assert.deepEqual(hooks.map((h) => h.eventName).sort(), ['permissionRequest', 'stop']);
  assert(hooks.every((h) => h.trustStatus === 'untrusted'));
  assert(!(await hooksReady(rpc, home)));
  assert.equal(await rpc.notify({ home, action: 'test' }), 'sent');
  assert.equal(await rpc.notify({ home, action: 'disable' }), 'off');
  assert(!existsSync(home + '/argus-notify/settings.json'));
  assert.equal(world.stats.auth, 1);
  assert.equal(world.stats.disallowed, 0);
});

test('healthy network changes do not reopen SSH, and agent listing uses a read-only filter', async (t) => {
  const world = await fixture();
  t.after(world.close);
  const ws = await connected(t, world);
  const rpc = ws.client!;
  await ws.networkRestored();
  assert.equal(ws.client, rpc);
  const page = await listAgents(rpc, '01912f0f-6d17-76a1-b4e5-c1364e187d41');
  assert.deepEqual(page.data, []);
  assert.equal(world.stats.auth, 1);
  assert.equal(world.requests.length, 0);
});
