import test from 'node:test';
import assert from 'node:assert/strict';
import { setImmediate as tick, setTimeout as delay } from 'node:timers/promises';
import { watchNetwork } from '../src/core/network';
import { Workspace } from '../src/core/workspace';
import { ConnectionError, type Wire, type TransportEvent } from '../src/core/transport';
import { RpcError } from '../src/core/rpc';

test('route events coalesce, stale startup checks and teardown cannot trigger a reconnect', async () => {
  let emit!: (state: { type: string; isConnected?: boolean }) => void,
    count = 0,
    removed = false;
  const stop = watchNetwork(
    (fn) => {
      emit = fn;
      return {
        remove() {
          removed = true;
        },
      };
    },
    async () => ({ type: 'CELLULAR' }),
    () => count++,
    5,
  );
  emit({ type: 'WIFI' });
  await tick();
  emit({ type: 'UNKNOWN' });
  emit({ type: 'WIFI' });
  await delay(15);
  assert.equal(count, 0);
  emit({ type: 'CELLULAR' });
  emit({ type: 'NONE' });
  emit({ type: 'WIFI' });
  emit({ type: 'WIFI' });
  await delay(15);
  assert.equal(count, 1);
  emit({ type: 'CELLULAR' });
  await delay(15);
  assert.equal(count, 2);
  emit({ type: 'WIFI' });
  stop();
  await delay(15);
  assert.equal(count, 2);
  assert(removed);
});

function setup() {
  const calls: string[] = [];
  let opens = 0;
  let drop!: (code: string) => void;
  function dial(): Wire {
    opens++;
    const inbox: TransportEvent[] = [{ kind: 'ready' }];
    let notify: (() => void) | undefined;
    let closed = false;
    drop = (code) => {
      inbox.push({ kind: 'failure', code });
      notify?.();
    };
    return {
      async read() {
        if (!closed && !inbox.length)
          await new Promise<void>((resolve) => {
            notify = resolve;
          });
        return closed ? null : inbox.splice(0);
      },
      close() {
        closed = true;
        notify?.();
      },
      push(command) {
        if (command.kind !== 'frame') return false;
        const { method, id } = JSON.parse(command.text);
        calls.push(method);
        if (id) inbox.push({ kind: 'frame', text: JSON.stringify({ id, result: { data: [] } }) });
        notify?.();
        return true;
      },
    };
  }
  const ws = new Workspace(
    { id: 'test', label: 'test', host: 'example', port: 22, user: 'test', auth: 'key' },
    dial,
    () => 'uuid',
  );
  return { ws, calls, opens: () => opens, drop: (code: string) => drop(code) };
}

test('a stalled route reconnects exactly once and leaves unsent text intact', async (t) => {
  const { ws, calls, opens } = setup();
  t.after(() => ws.dispose());
  await ws.open();
  ws.select();
  const chat = ws.snapshot().main!;
  chat.setDraft('未发送');
  await ws.networkRestored();
  assert.equal(opens(), 1);
  assert(calls.includes('thread/loaded/list'));
  ws.client!.call = async () => {
    throw new RpcError(-32601, 'unsupported');
  };
  await ws.networkRestored();
  assert.equal(opens(), 1);
  ws.client!.call = async () => {
    throw new ConnectionError('timeout');
  };
  await Promise.all([ws.networkRestored(), ws.networkRestored()]);
  assert.equal(opens(), 2);
  assert.equal(ws.snapshot().status, 'ready');
  assert.equal(ws.snapshot().main, chat);
  assert.equal(chat.snapshot().draft, '未发送');
  assert(!calls.some((method) => method.startsWith('turn/')));
});

test('a transient route outage bypasses backoff on return, a changed host key never retries', async (t) => {
  const { ws, drop, opens } = setup();
  t.after(() => ws.dispose());
  await ws.open();
  drop('disconnected');
  await tick();
  assert.equal(ws.snapshot().status, 'retrying');
  await ws.networkRestored();
  await tick();
  assert.equal(opens(), 2);
  drop('hostKeyChanged');
  await tick();
  await ws.networkRestored();
  assert.equal(opens(), 2);
  assert.equal(ws.snapshot().status, 'offline');
});
test('one slow probe does not tear down a terminal and a suspended workspace never redials', async (t) => {
  const { ws, opens } = setup();
  t.after(() => ws.dispose());
  await ws.open();
  ws.terminalOpen = true;
  let probes = 0;
  const call = ws.client!.call.bind(ws.client!);
  ws.client!.call = async (method, params) => {
    if (++probes === 1) throw new ConnectionError('timeout');
    return call(method, params);
  };
  await ws.networkRestored();
  assert.equal(probes, 2);
  assert.equal(opens(), 1);
  ws.suspend();
  await ws.networkRestored();
  assert.equal(probes, 2);
  assert(ws.terminalOpen);
});
