import test from 'node:test';
import assert from 'node:assert/strict';
import { pairDevice, parseTicket } from '../src/core/pairing';
import type { TransportEvent, Command } from '../src/core/transport';
import { vault } from './vault';

const data = {
  v: 'argus-ssh-1',
  h: 'Example.org',
  p: 2222,
  u: 'dev',
  f: 'SHA256:' + 'A'.repeat(43),
  id: 'b'.repeat(32),
  k: 'A'.repeat(43) + '=',
  t: Math.floor(Date.now() / 1000) + 100,
};
const ticket = () => parseTicket(JSON.stringify(data), [], 'new');
test('ticket format, expiry and existing pins are checked before SSH authentication', () => {
  assert.equal(ticket().host.host, 'example.org');
  assert.equal(ticket().host.port, 2222);
  assert(!JSON.stringify(ticket().host).includes(data.k));
  for (const change of [
    { v: 'other' },
    { p: 0 },
    { p: '22' },
    { p: 65536 },
    { h: 'dev@host' },
    { u: 'bad\n' },
    { f: '' },
    { t: 0 },
    { t: data.t + 1000 },
    { id: '../path' },
    { k: 'bad' },
  ]) {
    assert.throws(() => parseTicket(JSON.stringify({ ...data, ...change }), [], 'n'));
  }
  assert.throws(
    () =>
      parseTicket(
        JSON.stringify(data),
        [{ ...ticket().host, user: 'other', fingerprint: 'SHA256:other' }],
        'n',
      ),
    /指纹/,
  );
});

test('refusing secure storage never sends the final persistence acknowledgement', async () => {
  const store = vault();
  store.blockWrites();
  const writes: Command[] = [];
  let closed = false;
  const events: TransportEvent[] = [
    { kind: 'pairCode', code: 'FA91-0000-0000' },
    { kind: 'pairKey', value: '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture' },
  ];
  await assert.rejects(
    pairDevice(
      ticket(),
      () => ({
        read: async () => events,
        push: (c) => !!writes.push(c),
        close: () => {
          closed = true;
        },
      }),
      store.hosts,
      new AbortController().signal,
      () => {},
    ),
    /安全保存/,
  );
  assert.deepEqual(writes, []);
  assert(closed);
  assert.deepEqual(await store.hosts.list(), []);
});

test('an early abort never starts a login and a dropped final ack retains the verified device key', async () => {
  const store = vault();
  const run = new AbortController();
  run.abort();
  await assert.rejects(
    pairDevice(
      ticket(),
      () => assert.fail(),
      store.hosts,
      run.signal,
      () => {},
    ),
    /取消/,
  );
  const events: TransportEvent[] = [
    { kind: 'pairCode', code: 'FA91-0000-0000' },
    { kind: 'pairKey', value: '-----BEGIN OPENSSH PRIVATE KEY-----\nfixture' },
  ];
  let saved = false;
  await assert.rejects(
    pairDevice(
      ticket(),
      () => ({
        read: async () => (saved ? null : events),
        push: (cmd) => (saved = cmd.kind === 'pairSaved'),
        close: () => {},
      }),
      store.hosts,
      new AbortController().signal,
      () => {},
    ),
    /最终回复/,
  );
  assert.equal((await store.hosts.list()).length, 1);
});
