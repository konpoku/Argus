import assert from 'node:assert/strict';
import test from 'node:test';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { once } from 'node:events';
import { createInterface } from 'node:readline';
import { existsSync, mkdtempSync, readFileSync, realpathSync, rmSync } from 'node:fs';
import { Server, utils, type Connection } from 'ssh2';
import { pairDevice, parseTicket } from '../../src/core/pairing';
import { login } from '../../src/core/hosts';
import { vault } from '../vault';
import { fixtureKey, pipe, until } from './fixture';

test(
  'scan, compare, prove with a second SSH key, persist and log in without the QR credential',
  { timeout: 20000 },
  async (t) => {
    const home = realpathSync(mkdtempSync('/tmp/argus-pair-test-'));
    const auth = home + '/.ssh/authorized_keys';
    const hostKey = fixtureKey();
    const fingerprint =
      'SHA256:' +
      createHash('sha256')
        .update(Buffer.from(hostKey.public.split(' ')[1]!, 'base64'))
        .digest('base64')
        .replace(/=+$/, '');
    const connected = new Set<Connection>();
    const roles: string[] = [];
    const server = new Server({ hostKeys: [hostKey.private] }, (conn) => {
      connected.add(conn);
      conn.on('close', () => connected.delete(conn));
      conn.on('error', () => {});
      let role = '',
        id = '';
      conn
        .on('authentication', (ctx) => {
          if (ctx.method !== 'publickey' || ctx.username !== 'dev' || !existsSync(auth))
            return ctx.reject();
          const line = readFileSync(auth, 'utf8').trim();
          const key = 'ssh-ed25519 ' + ctx.key.data.toString('base64');
          const device = line.startsWith(key + ' argus-device-');
          const temp =
            /relay\.py (claim|verify)" ssh-ed25519 [\w+/=]+ argus-pair-temp-([0-9a-f]{32})$/.exec(
              line,
            );
          if (
            !device &&
            (!temp || !line.startsWith('restrict,expiry-time="') || !line.includes(' ' + key + ' '))
          )
            return ctx.reject();
          const parsed = utils.parseKey(key);
          if (
            parsed instanceof Error ||
            (ctx.signature && (!ctx.blob || parsed.verify(ctx.blob, ctx.signature) !== true))
          )
            return ctx.reject();
          if (ctx.signature) {
            role = device ? 'device' : temp![1]!;
            id = temp?.[2] ?? '';
            roles.push(role);
          }
          ctx.accept();
        })
        .on('ready', () => {
          conn.on('session', (accept) => {
            accept().on('exec', (open, reject, info) => {
              if (!role || role === 'device' || info.command !== 'argus-pair-v1') return reject();
              // Execute only the known, locally generated test relay. No shell.
              const channel = open();
              const proc = spawn(
                'python3',
                ['-I', home + '/.ssh/argus-pair-' + id + '/relay.py', role],
                {
                  env: {
                    NODE_ENV: 'test',
                    PATH: process.env.PATH,
                    HOME: home,
                    SSH_ORIGINAL_COMMAND: 'argus-pair-v1',
                  },
                },
              );
              channel.on('error', () => {});
              proc.stdin.on('error', () => {});
              proc.stderr.resume();
              channel.pipe(proc.stdin);
              proc.stdout.pipe(channel);
              channel.once('close', () => proc.stdin.end());
            });
          });
        });
    });
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const addr = server.address();
    assert(addr && typeof addr !== 'string');
    const helper = spawn('python3', [
      'tests/pair_host.py',
      home,
      String(addr.port),
      fingerprint,
      '18',
    ]);
    helper.stderr.resume();
    const finished = once(helper, 'exit');
    const control = new AbortController();
    t.after(async () => {
      control.abort();
      if (helper.exitCode === null) helper.kill();
      await finished;
      for (const c of connected) c.end();
      server.close();
      rmSync(home, { recursive: true, force: true });
    });
    const stdout = createInterface({ input: helper.stdout })[Symbol.asyncIterator]();
    const raw = await stdout.next();
    if (raw.done) throw Error('Could not initialize pairing fixture');
    const ticket = parseTicket(raw.value, [], 'phone');
    let code: string | undefined;
    const store = vault();
    const result = pairDevice(ticket, pipe, store.hosts, control.signal, (_, display) => {
      if (display) code = display;
    });
    const outcome = result.then(
      (host) => ({ host }),
      (error) => ({ error }),
    );
    const confirm = async () => {
      for (;;) {
        const next = await stdout.next();
        if (next.done) throw new Error('host terminated before confirmation');
        if (next.value.includes('手机和电脑')) return next.value;
      }
    };
    const first = await Promise.race([outcome, confirm()]);
    if (typeof first !== 'string')
      throw new Error('error' in first ? String(first.error) : 'unexpected success');
    await until(() => !!code, 'device confirmation code');
    assert(first.endsWith(code!));
    assert.equal(readFileSync(auth, 'utf8'), '');
    assert.deepEqual(await store.hosts.list(), []);
    helper.stdin.write('yes\n');
    const host = await result;
    assert.equal((await finished)[0], 0);
    assert.deepEqual(roles, ['claim', 'verify']);
    const contents = readFileSync(auth, 'utf8');
    assert(!contents.includes('argus-pair-temp-'));
    assert(contents.endsWith(' argus-device-' + ticket.pairing.id + '\n'));
    for (const value of store.values.values()) assert(!value.includes(ticket.pairing.seed));
    const saved = await store.hosts.getCredential(host);
    assert(saved);
    const client = pipe(login(host, saved));
    try {
      const batch = await client.read();
      assert(batch?.some((event) => event.kind === 'connected'));
      assert.deepEqual(roles, ['claim', 'verify', 'device']);
    } finally {
      client.close();
    }
  },
);
