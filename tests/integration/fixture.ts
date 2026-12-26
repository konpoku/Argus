// Local-only fixture. Authentication is ephemeral. No command string from a
// client is ever executed. Only the known proxy and a deterministic PTY run.
import { spawn, type ChildProcessWithoutNullStreams } from 'node:child_process';
import { createHash, randomBytes } from 'node:crypto';
import {
  createReadStream,
  readFileSync,
  mkdtempSync,
  mkdirSync,
  realpathSync,
  rmSync,
  writeFileSync,
  existsSync,
} from 'node:fs';
import { createServer } from 'node:http';
import { createInterface } from 'node:readline';
import { once } from 'node:events';
import { resolve } from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { Server, utils, type Connection } from 'ssh2';
import type { Command, Dial, TransportEvent } from '../../src/core/transport';
import type { Host } from '../../src/core/hosts';

const resolver = readFileSync('modules/argus-ssh/rust/src/session/proxy.sh', 'utf8').trim();
const proxyCommand = "exec /bin/sh -c '" + resolver.replaceAll("'", "'\\''") + "' argus-proxy ''";

export const pipe: Dial = (login) => {
  const executable =
    process.env.ARGUS_PIPE ??
    resolve(process.env.CARGO_TARGET_DIR ?? 'modules/argus-ssh/rust/target', 'debug/examples/pipe');
  const child = spawn(executable, [], { stdio: 'pipe' });
  child.stdin.on('error', () => {});
  child.stdin.write(JSON.stringify(login) + '\n');
  const lines = createInterface({ input: child.stdout, crlfDelay: Infinity })[
    Symbol.asyncIterator
  ]();
  return {
    async read() {
      const line = await lines.next();
      return line.done ? null : (JSON.parse(line.value) as TransportEvent[]);
    },
    push(cmd: Command) {
      if (child.stdin.destroyed) return false;
      child.stdin.write(JSON.stringify(cmd) + '\n');
      return true;
    },
    close() {
      child.stdin.end();
    },
  };
};

export async function until(fn: () => boolean | Promise<boolean>, what: string, ms = 12000) {
  const end = Date.now() + ms;
  while (!(await fn())) {
    if (Date.now() > end) throw new Error('Timed out waiting for ' + what);
    await delay(20);
  }
}

// ssh2's fixture generator occasionally strips a leading zero byte from the
// Ed25519 public key. Check its SSH string length before starting any services.
// This only regenerates malformed test data, never a failed login.
export function fixtureKey(passphrase?: string) {
  for (let i = 0; i < 5; i++) {
    const key = utils.generateKeyPairSync(
      'ed25519',
      passphrase ? { cipher: 'aes256-ctr', rounds: 16, passphrase } : undefined,
    );
    const blob = Buffer.from(key.public.split(' ')[1]!, 'base64');
    const lengthOffset = 4 + Buffer.byteLength('ssh-ed25519');
    if (blob.length === lengthOffset + 4 + 32 && blob.readUInt32BE(lengthOffset) === 32) return key;
  }
  throw new Error('Could not generate a valid test key');
}

export async function fixture(
  options: {
    holdAfter?: number;
    text?: string[] | ((index: number) => string[]);
    delayMs?: number;
    askFirst?: boolean;
    askAt?: number;
    asyncAskAt?: number;
    toolBurstAt?: number;
    codeModeAt?: number;
    beforeReply?: (index: number) => Promise<void>;
    dynamicCall?: (index: number) => { tool: string; args: object; namespace?: string } | undefined;
    terminalOnly?: boolean;
    notifyFixture?: boolean;
    discoveryFailure?: 'MISSING' | 'PATH' | 'SERVICE';
    previewPort?: number;
    inputTokens?: number;
    providers?: string[];
    keyPassphrase?: string;
  } = {},
) {
  const key = fixtureKey();
  const userKey = fixtureKey(options.keyPassphrase);
  const home = realpathSync(mkdtempSync('/tmp/argus-test-'));
  const cwd = home + '/project';
  mkdirSync(cwd);
  const socket = home + '/control.sock';
  const cli = process.env.ARGUS_TEST_CODEX || 'codex';
  const env: NodeJS.ProcessEnv = {
    NODE_ENV: 'test',
    HOME: home,
    CODEX_HOME: home,
    PATH: process.env.PATH,
    TMPDIR: home,
    RUST_LOG: 'warn',
    HTTP_PROXY: 'http://127.0.0.1:1',
    HTTPS_PROXY: 'http://127.0.0.1:1',
    NO_PROXY: 'localhost,127.0.0.1',
  };
  const requests: unknown[] = [];
  const requestPaths: string[] = [];
  const model = createServer(async (req, res) => {
    requestPaths.push(req.url || '');
    if (!req.url?.endsWith('/responses')) {
      res.writeHead(404).end();
      return;
    }
    let body = '';
    for await (const chunk of req) body += chunk;
    requests.push(JSON.parse(body));
    const n = requests.length;
    res.writeHead(200, { 'content-type': 'text/event-stream', 'cache-control': 'no-cache' });
    const send = (type: string, fields: object) =>
      res.write('event: ' + type + '\ndata: ' + JSON.stringify({ type, ...fields }) + '\n\n');
    const id = 'r' + n;
    const item = {
      type: 'message',
      id: 'out' + n,
      role: 'assistant',
      content: [] as object[],
      phase: 'final_answer',
    };
    send('response.created', { response: { id, status: 'in_progress' } });
    await options.beforeReply?.(n);
    if (res.destroyed) return;
    const dynamic = options.dynamicCall?.(n);
    if (dynamic || options.codeModeAt === n) {
      const call = dynamic
        ? {
            type: 'function_call',
            id: 'dynamic' + n,
            namespace: dynamic.namespace ?? 'codex_app',
            name: dynamic.tool,
            call_id: 'call' + n,
            arguments: JSON.stringify(dynamic.args),
          }
        : {
            type: 'custom_tool_call',
            name: 'exec',
            id: 'code' + n,
            call_id: 'call' + n,
            input: 'text("argus-test-" + (6 * 7))',
            status: 'completed',
          };
      send('response.output_item.added', { item: call, output_index: 0 });
      send('response.output_item.done', { item: call, output_index: 0 });
      send('response.completed', {
        response: {
          id,
          status: 'completed',
          output: [call],
          usage: { input_tokens: 40, output_tokens: 14, total_tokens: 54 },
        },
      });
      res.end();
      return;
    }
    if (options.toolBurstAt === n) {
      // Emit only fixed, read-only calls inside this test's disposable project.
      const output = ['pwd', 'ls -1', 'wc -l README.md', 'cat app.json'].map((cmd, index) => {
        const call = {
          type: 'function_call',
          id: 'step' + index,
          name: 'exec_command',
          call_id: 'command' + index,
          arguments: JSON.stringify({ cmd, workdir: cwd }),
        };
        send('response.output_item.added', { item: call, output_index: index });
        send('response.output_item.done', { item: call, output_index: index });
        return call;
      });
      send('response.completed', {
        response: {
          id,
          status: 'completed',
          output,
          usage: { input_tokens: 40, output_tokens: 84, total_tokens: 124 },
        },
      });
      res.end();
      return;
    }
    if ((options.askFirst && n === 1) || n === options.askAt || n === options.asyncAskAt) {
      const asyncAsk = n === options.asyncAskAt;
      const args = {
        questions: [
          {
            header: '优先级',
            id: 'priority',
            question: '先做哪一项？',
            options: [
              { label: '会话', description: '先处理会话交接。' },
              { label: '终端', description: '先处理交互式终端。' },
            ],
          },
        ],
      };
      const prompt = asyncAsk
        ? {
            questions: [
              { title: '先检查哪个平台？', options: ['iPad', 'Android'] },
              { title: '还有什么要补充的？' },
            ],
          }
        : n === options.askAt
          ? {
              questions: [
                {
                  ...args.questions[0],
                  options: [
                    { label: '会话 (Recommended)', description: '优先检查接续对话和草稿。' },
                    { label: '终端', description: '先测试终端输入和快捷键。' },
                  ],
                },
                {
                  id: 'device',
                  header: '设备',
                  question: '希望先在哪台设备上验证？',
                  options: [
                    { label: 'iPad', description: '检查横屏布局和分屏。' },
                    { label: 'Android', description: '检查小屏设备上的操作。' },
                  ],
                },
              ],
            }
          : args;
      const call = {
        type: 'function_call',
        id: 'callitem' + n,
        name: asyncAsk ? 'request_user_input_async' : 'request_user_input',
        call_id: 'question' + n,
        arguments: JSON.stringify(prompt),
      };
      send('response.output_item.added', { item: call, output_index: 0 });
      send('response.output_item.done', { item: call, output_index: 0 });
      send('response.completed', {
        response: {
          id,
          status: 'completed',
          output: [call],
          usage: { input_tokens: 40, output_tokens: 14, total_tokens: 54 },
        },
      });
      res.end();
      return;
    }
    send('response.output_item.added', { item, output_index: 0 });
    const chunks =
      typeof options.text === 'function'
        ? options.text(n)
        : (options.text ?? ['你好，', '**Argus**', '。']);
    for (const delta of chunks) {
      if (res.destroyed) return;
      send('response.output_text.delta', {
        item_id: item.id,
        content_index: 0,
        output_index: 0,
        delta,
      });
      await delay(options.delayMs ?? 35);
    }
    if (options.holdAfter && n >= options.holdAfter) return;
    item.content = [{ type: 'output_text', text: chunks.join(''), annotations: [] }];
    send('response.output_item.done', { item, output_index: 0 });
    send('response.completed', {
      response: {
        id,
        status: 'completed',
        output: [item],
        usage: {
          input_tokens: options.inputTokens ?? 42,
          output_tokens: 7,
          total_tokens: (options.inputTokens ?? 42) + 7,
        },
      },
    });
    res.end();
  });
  model.listen(0, '127.0.0.1');
  await once(model, 'listening');
  const address = model.address();
  if (!address || typeof address === 'string') throw new Error('Missing model port');
  writeFileSync(
    home + '/config.toml',
    [
      'model = "gpt-5.4"',
      'model_provider = "fixture"',
      'approval_policy = "on-request"',
      'sandbox_mode = "read-only"',
      'check_for_update_on_startup = false',
      ...(options.asyncAskAt ? ['features.send_message_to_user_async = true'] : []),
      '[model_providers.fixture]',
      'name = "Loopback"',
      'base_url = "http://127.0.0.1:' + address.port + '/v1"',
      'wire_api = "responses"',
      'request_max_retries = 0',
      'stream_max_retries = 0',
      'supports_websockets = false',
      'requires_openai_auth = false',
      ...(options.providers ?? []).flatMap((id) => [
        '[model_providers.' + id + ']',
        'name = "Test ' + id + '"',
        'base_url = "http://127.0.0.1:' + address.port + '/' + id + '/v1"',
        'wire_api = "responses"',
        'supports_websockets = false',
        'requires_openai_auth = false',
        'request_max_retries = 0',
      ]),
      '[analytics]',
      'enabled = false',
    ].join('\n'),
    { mode: 0o600 },
  );
  const children = new Set<ChildProcessWithoutNullStreams>();
  const launch = (args: string[]) => {
    const child = spawn(cli, ['app-server', ...args], { cwd, env, stdio: 'pipe' });
    child.stdin.on('error', () => {});
    child.stderr.resume();
    children.add(child);
    child.on('exit', () => children.delete(child));
    return child;
  };
  const daemon = launch(['--listen', 'unix://' + socket]);
  const publicBytes = Buffer.from(key.public.split(' ')[1]!, 'base64');
  const fingerprint =
    'SHA256:' + createHash('sha256').update(publicBytes).digest('base64').replace(/=+$/, '');
  const password = randomBytes(18).toString('hex');
  const sessions = new Set<Connection>();
  const proxies = new Set<ChildProcessWithoutNullStreams>();
  // Only files explicitly registered by the fixture in its temporary project
  // are downloadable. Never evaluate a command provided by the SSH client.
  const downloads = new Map<string, 'file' | 'cut' | 'hold' | 'fail'>();
  const stats = {
    downloads: 0,
    downloadCloses: 0,
    auth: 0,
    proxies: 0,
    pty: 0,
    previews: 0,
    rows: 0,
    cols: 0,
    terminalInput: '',
    disallowed: 0,
  };
  const server = new Server({ hostKeys: [key.private] }, (connection) => {
    sessions.add(connection);
    connection.on('close', () => sessions.delete(connection));
    connection.on('error', () => {});
    connection
      .on('authentication', (ctx) => {
        stats.auth++;
        if (ctx.username === 'dev') {
          if (ctx.method === 'password' && ctx.password === password) return ctx.accept();
          if (
            ctx.method === 'publickey' &&
            ctx.key.data.equals(Buffer.from(userKey.public.split(' ')[1]!, 'base64'))
          ) {
            const parsed = utils.parseKey(userKey.public);
            if (
              !(parsed instanceof Error) &&
              (!ctx.signature || (ctx.blob && parsed.verify(ctx.blob, ctx.signature) === true))
            )
              return ctx.accept();
          }
        }
        ctx.reject(['publickey', 'password']);
      })
      .on('ready', () => {
        connection.on('tcpip', (accept, reject, info) => {
          if (info.destIP !== '127.0.0.1' || info.destPort !== options.previewPort) {
            reject();
            return;
          }
          stats.previews++;
          const stream = accept();
          stream.on('error', () => {});
          stream.once('data', () => {
            const html =
              '<html><head><meta name="viewport" content="width=device-width,initial-scale=1"><title>Argus Preview</title></head><body style="background:#f7f7f7;font:17px system-ui;padding:24px"><h1>Argus Preview</h1><p>Connected to the SSH development server.</p></body></html>';
            stream.end(
              'HTTP/1.1 200 OK\r\nContent-Type: text/html; charset=utf-8\r\nContent-Length: ' +
                Buffer.byteLength(html) +
                '\r\nConnection: close\r\n\r\n' +
                html,
            );
          });
        });
        connection.on('session', (accept) => {
          const session = accept();
          session.on('exec', (allow, reject, info) => {
            for (const [path, mode] of downloads) {
              if (!path.startsWith(cwd + '/') || resolve(path) !== path) continue;
              const quoted = "'" + path.replaceAll("'", "'\\''") + "'";
              if (info.command !== 'test -f ' + quoted + ' && exec cat < ' + quoted) continue;
              stats.downloads++;
              const ch = allow();
              ch.on('error', () => {});
              ch.resume(); // Consume stdin EOF so ssh2 can deliver its close event.
              const stream = createReadStream(path, mode === 'file' ? {} : { end: 1023 });
              ch.once('close', () => {
                stats.downloadCloses++;
                stream.destroy();
              });
              stream.on('error', () => {
                if (!ch.destroyed) {
                  ch.exit(1);
                  ch.end();
                }
              });
              stream.on('end', () => {
                if (ch.destroyed || mode === 'hold') return;
                ch.exit(mode === 'fail' ? 1 : 0);
                ch.end();
              });
              stream.pipe(ch, { end: false });
              return;
            }
            if (options.notifyFixture && info.command.startsWith('exec python3 -I -c ')) {
              // Only run the local fixture copy, never a command from an SSH client.
              // Replace delivery with a stub before calling the installer.
              const root = 'modules/argus-ssh/rust/src/session/';
              const hook = readFileSync(root + 'notify_hook.py', 'utf8');
              const installer = readFileSync(root + 'notify_setup.py', 'utf8');
              const functions = hook.split('\nif __name__')[0];
              const source =
                functions + '\nHOOK_SOURCE = ' + JSON.stringify(hook) + '\n' + installer;
              const expected = "exec python3 -I -c '" + source.replaceAll("'", "'\\''") + "'";
              if (info.command !== expected) {
                stats.disallowed++;
                reject();
                return;
              }
              const ch = allow();
              ch.on('error', () => {});
              const stub =
                installer.split('\nif __name__')[0] +
                '\ndef publish(data, kind): return kind == "Test"\nprint("ARGUS_NOTIFY " + main())';
              const test = spawn(
                'python3',
                ['-I', '-c', 'HOOK_SOURCE = ' + JSON.stringify(hook) + '\n' + stub],
                { cwd, env },
              );
              test.stdin.on('error', () => {});
              ch.pipe(test.stdin);
              test.stdout.pipe(ch, { end: false });
              test.stderr.resume();
              test.on('close', (status) => {
                if (!ch.destroyed) {
                  ch.exit(status ?? 1);
                  ch.end();
                }
              });
              return;
            }
            if (info.command !== proxyCommand) {
              stats.disallowed++;
              reject();
              return;
            }
            stats.proxies++;
            if (options.terminalOnly) {
              reject();
              return;
            }
            const channel = allow();
            channel.on('error', () => {});
            if (options.discoveryFailure) {
              // Startup banners and chunk boundaries must not hide the diagnostic.
              channel.write('Welcome\nARGUS_CODEX_');
              channel.end(
                (options.discoveryFailure === 'SERVICE' ? 'READY' : options.discoveryFailure) +
                  '\n',
              );
              return;
            }
            channel.write('ARGUS_CODEX_READY\n');
            const proxy = launch(['proxy', '--sock', socket]);
            proxies.add(proxy);
            proxy.once('exit', () => proxies.delete(proxy));
            channel.pipe(proxy.stdin);
            proxy.stdout.pipe(channel);
            channel.on('close', () => {
              proxy.stdin.end();
              if (proxy.exitCode === null) proxy.kill();
            });
          });
          session.on('pty', (accept, _, info) => {
            stats.pty++;
            stats.cols = info.cols;
            stats.rows = info.rows;
            accept?.();
          });
          session.on('window-change', (accept, _, info) => {
            stats.cols = info.cols;
            stats.rows = info.rows;
            accept?.();
          });
          session.on('shell', (allow) => {
            const ch = allow();
            ch.on('error', () => {});
            ch.write('\x1b[38;5;43mdev@atlas\x1b[0m ~ % ');
            ch.on('data', (bytes: Buffer) => {
              stats.terminalInput += bytes.toString();
              ch.write(bytes);
              if (bytes.includes(3)) ch.write('^C\r\n% ');
              if (bytes.includes(13)) ch.write('\r\n\x1b[38;5;43mdev@atlas\x1b[0m ~ % ');
            });
          });
        });
      });
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const addr = server.address();
  if (!addr || typeof addr === 'string') throw new Error('Missing SSH port');
  const host: Host = {
    id: 'test',
    label: 'Atlas',
    host: '127.0.0.1',
    port: addr.port,
    user: 'dev',
    auth: 'password',
    fingerprint,
    cwd,
  };
  const close = async () => {
    for (const connection of sessions) connection.end();
    server.close();
    const ended = [...children].map((child) => once(child, 'exit').catch(() => {}));
    for (const child of children) child.kill();
    model.closeAllConnections();
    model.close();
    await Promise.race([Promise.all(ended), delay(1000)]);
    for (const child of children) child.kill('SIGKILL');
    rmSync(home, { recursive: true, force: true });
  };
  try {
    await until(() => existsSync(socket) || daemon.exitCode !== null, 'isolated Codex socket');
    if (daemon.exitCode !== null) throw new Error('Codex test service exited');
  } catch (error) {
    await close();
    throw error;
  }
  return {
    host,
    stats,
    downloads,
    requests,
    requestPaths,
    password,
    userKey,
    sessions,
    close,
    home,
    launch,
    dropProxies: () => {
      for (const proxy of proxies) proxy.kill();
    },
  };
}
