import test from 'node:test';
import assert from 'node:assert/strict';
import { barkKey, hooksReady } from '../src/core/notifications';
import type { Call } from '../src/core/rpc';

test('Bark accepts copied device URLs and raw keys, never a host override or URL payload', () => {
  assert.equal(barkKey(' https://api.day.app/abc12345/test?url=other '), 'abc12345');
  assert.equal(barkKey('raw-key_123'), 'raw-key_123');
  for (const bad of [
    'https://example.net/abc12345',
    'https://api.day.app.evil/abc12345',
    'x',
    'https://api.day.app/abc%2Fxyz',
    'http://api.day.app/abc12345',
  ])
    assert.equal(barkKey(bad), '');
});

test('delivery and Codex approval are independent, both user hooks must be trusted', async () => {
  const hooks = ['stop', 'permissionRequest'].map((eventName) => ({
    eventName,
    enabled: true,
    trustStatus: 'trusted',
    sourcePath: '/test/hooks.json',
    command: '/bin/python3 -I /test/argus-notify/notify.py',
  }));
  const call: Call = {
    async call<T>(method: string) {
      assert.equal(method, 'hooks/list');
      return { data: [{ hooks }] } as T;
    },
    reply: () => assert.fail(),
    unsupported: () => assert.fail(),
  };
  assert(await hooksReady(call, '/test'));
  assert(!(await hooksReady(call, '/other')));
  hooks[1]!.trustStatus = 'untrusted';
  assert(!(await hooksReady(call, '/test')));
  hooks[1]!.trustStatus = 'trusted';
  hooks[0]!.enabled = false;
  assert(!(await hooksReady(call, '/test')));
});
