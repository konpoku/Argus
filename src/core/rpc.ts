import type { NotifyRequest } from './notifications';
import { version } from '../../package.json';
import {
  ConnectionError,
  type Command,
  type PtyCommand,
  type TerminalEvent,
  type TransportEvent,
  type Wire,
} from './transport';

export type Params = Record<string, unknown>;
export type Notice = { method: string; params: Params };
export type Request = Notice & { id: number | string };
export type ServerInfo = {
  userAgent?: string;
  codexHome?: string;
  platformFamily?: string;
  platformOs?: string;
};
export type Ready = { status: 'ready'; info: ServerInfo } | { status: 'terminal'; reason: string };
export interface Call {
  call<T = unknown>(method: string, params: Params, timeoutMs?: number): Promise<T>;
  reply(id: Request['id'], result: unknown): void;
  unsupported(id: Request['id']): void;
}

export class RpcError extends Error {
  constructor(
    readonly code: number,
    message: string,
  ) {
    super(message);
  }
}

type Pending = {
  resolve: (value: unknown) => void;
  reject: (error: Error) => void;
  timer: ReturnType<typeof setTimeout>;
};

export class Client implements Call {
  private serial = 0;
  private pending = new Map<number, Pending>();
  private closed = false;
  private started = false;
  private notification?: { id: number; finish: (code: string) => void };
  private preview?: {
    id: number;
    ready: (port: number) => void;
    failed: (e: Error) => void;
    timer: ReturnType<typeof setTimeout>;
  };
  private transfer?: {
    id: number;
    progress: (bytes: number) => void;
    finish: (bytes: number, error?: Error) => void;
  };
  private ready = false;
  private proxyRevision = 0;
  private reopening = false;
  onProxyChanged: (result: Ready) => void = () => {};
  private opening?: { resolve: (value: Ready) => void; reject: (error: Error) => void };
  onNotice: (msg: Notice) => void = () => {};
  onRequest: (msg: Request) => void = (msg) => this.unsupported(msg.id);
  onTerminal: (msg: TerminalEvent) => void = () => {};
  onClosed: (error: Error) => void = () => {};
  constructor(private wire: Wire) {}

  open(): Promise<Ready> {
    if (this.started || this.closed) return Promise.reject(new ConnectionError('closed'));
    this.started = true;
    return new Promise((resolve, reject) => {
      this.opening = { resolve, reject };
      void this.readLoop();
    });
  }

  private emit(command: Command) {
    if (this.closed) throw new ConnectionError('closed');
    if (!this.wire.push(command)) throw new ConnectionError('overflow');
  }
  terminal(command: PtyCommand) {
    this.emit(command);
  }

  notify(request: NotifyRequest) {
    if (this.notification) return Promise.resolve('busy');
    if (this.closed) return Promise.reject(new ConnectionError('closed'));
    const id = ++this.serial;
    return new Promise<string>((resolve, reject) => {
      const timer = setTimeout(() => finish('timeout'), 16000);
      const finish = (code: string) => {
        if (this.notification?.id !== id) return;
        clearTimeout(timer);
        this.notification = undefined;
        if (code === 'closed') reject(new ConnectionError('closed'));
        else resolve(code);
      };
      this.notification = { id, finish };
      try {
        this.emit({ kind: 'notify', id, request });
      } catch (e) {
        this.notification = undefined;
        clearTimeout(timer);
        reject(e);
      }
    });
  }

  download(
    path: string,
    local: string,
    size: number | undefined,
    limit: number,
    signal: AbortSignal,
    progress: (bytes: number) => void,
  ) {
    if (signal.aborted) return Promise.reject<number>(new ConnectionError('cancelled'));
    if (this.transfer) return Promise.reject<number>(new ConnectionError('downloading'));
    return new Promise<number>((resolve, reject) => {
      const id = ++this.serial;
      const finish = (bytes: number, error?: Error) => {
        if (this.transfer?.id !== id) return;
        signal.removeEventListener('abort', cancel);
        this.transfer = undefined;
        if (error) reject(error);
        else resolve(bytes);
      };
      const cancel = () => {
        if (this.transfer?.id !== id) return;
        if (!this.closed) this.wire.push({ kind: 'downloadCancel', id });
        finish(0, new ConnectionError('cancelled'));
      };
      this.transfer = { id, progress, finish };
      signal.addEventListener('abort', cancel, { once: true });
      try {
        this.emit({ kind: 'downloadOpen', id, path, local, size, limit });
      } catch (e) {
        finish(0, e instanceof Error ? e : new ConnectionError('download'));
      }
    });
  }
  cancelDownload() {
    const current = this.transfer;
    if (!current) return;
    if (!this.closed) this.wire.push({ kind: 'downloadCancel', id: current.id });
    current.finish(0, new ConnectionError('cancelled'));
  }

  openPreview(port: number) {
    if (!Number.isInteger(port) || port < 1 || port > 65535)
      return Promise.reject<number>(new ConnectionError('preview'));
    this.closePreview();
    return new Promise<number>((ready, failed) => {
      const id = ++this.serial;
      const timer = setTimeout(() => {
        if (this.preview?.id === id) this.closePreview(new ConnectionError('timeout'));
      }, 15000);
      this.preview = { id, ready, failed, timer };
      try {
        this.emit({ kind: 'previewOpen', id, port });
      } catch (e) {
        clearTimeout(timer);
        this.preview = undefined;
        failed(e);
      }
    });
  }
  closePreview(error: Error = new ConnectionError('closed')) {
    const current = this.preview;
    if (!current) return;
    this.preview = undefined;
    clearTimeout(current.timer);
    current.failed(error);
    if (!this.closed && !this.wire.push({ kind: 'previewClose', id: current.id }))
      this.fail(new ConnectionError('overflow'));
  }
  retryProxy() {
    if (this.opening || this.reopening || this.ready || this.closed) return false;
    this.emit({ kind: 'proxyOpen' });
    this.reopening = true;
    return true;
  }

  private report(result: Ready) {
    this.reopening = false;
    if (this.opening) {
      this.opening.resolve(result);
      this.opening = undefined;
    } else this.onProxyChanged(result);
  }

  private unavailable(code: string) {
    const error = new ConnectionError(this.ready && code === 'disconnected' ? 'serviceLost' : code);
    this.proxyRevision++;
    this.ready = false;
    this.rejectPending(error);
    this.report({ status: 'terminal', reason: error.message });
  }

  private send(value: unknown) {
    this.emit({ kind: 'frame', text: JSON.stringify(value) });
  }
  call<T = unknown>(method: string, params: Params, timeoutMs = 25000): Promise<T> {
    if ((!this.ready && method !== 'initialize') || this.closed)
      return Promise.reject(new ConnectionError('closed'));
    const id = ++this.serial;
    return new Promise<T>((resolve, reject) => {
      const timer = setTimeout(() => {
        this.pending.delete(id);
        reject(new ConnectionError('timeout'));
      }, timeoutMs);
      this.pending.set(id, { resolve: (value) => resolve(value as T), reject, timer });
      try {
        this.send({ id, method, params });
      } catch (error) {
        clearTimeout(timer);
        this.pending.delete(id);
        reject(error);
      }
    });
  }
  reply(id: Request['id'], result: unknown) {
    this.send({ id, result });
  }
  unsupported(id: Request['id']) {
    this.send({ id, error: { code: -32601, message: 'Unsupported request' } });
  }

  private async initialize() {
    const revision = ++this.proxyRevision;
    try {
      const info = await this.call<ServerInfo>('initialize', {
        clientInfo: { name: 'argus_mobile', title: 'Argus', version },
        capabilities: { experimentalApi: true },
      });
      if (this.closed || this.proxyRevision !== revision) return;
      this.send({ method: 'initialized', params: {} });
      this.ready = true;
      this.report({ status: 'ready', info });
    } catch (error) {
      if (!this.closed && revision === this.proxyRevision)
        this.unavailable(error instanceof ConnectionError ? error.code : 'protocol');
    }
  }

  private receive(event: TransportEvent) {
    switch (event.kind) {
      case 'failure':
        throw new ConnectionError(event.code);
      case 'connected':
        break;
      case 'ready':
        void this.initialize();
        break;
      case 'unavailable':
        this.unavailable(event.code);
        break;
      case 'hostKey':
        throw new ConnectionError('hostKeyChanged');
      case 'notifyResult':
        if (this.notification?.id === event.id) this.notification.finish(event.code);
        break;
      case 'downloadProgress':
        if (event.id === this.transfer?.id) this.transfer.progress(event.bytes);
        break;
      case 'downloadClosed':
        if (event.id === this.transfer?.id)
          this.transfer.finish(
            event.bytes,
            event.code === 'ok'
              ? undefined
              : new ConnectionError(event.code === 'channel' ? 'downloadChannel' : event.code),
          );
        break;
      case 'previewReady':
        if (this.preview?.id === event.id) {
          clearTimeout(this.preview.timer);
          this.preview.ready(event.port);
        }
        break;
      case 'previewClosed':
        if (this.preview?.id === event.id) {
          clearTimeout(this.preview.timer);
          this.preview.failed(new ConnectionError('preview'));
          this.preview = undefined;
        }
        break;
      case 'ptyData':
      case 'ptyReady':
      case 'ptyClosed':
        this.onTerminal(event);
        break;
      case 'frame': {
        const msg = JSON.parse(event.text);
        if (!msg || typeof msg !== 'object') throw new ConnectionError('protocol');
        if (typeof msg.method === 'string') {
          const notice = { method: msg.method, params: msg.params ?? {} };
          if (typeof msg.id === 'number' || typeof msg.id === 'string')
            this.onRequest({ ...notice, id: msg.id });
          else this.onNotice(notice);
        } else {
          const entry = this.pending.get(msg.id);
          if (!entry) break;
          this.pending.delete(msg.id);
          clearTimeout(entry.timer);
          if (msg.error)
            entry.reject(new RpcError(msg.error.code, String(msg.error.message ?? '远端请求失败')));
          else entry.resolve(msg.result);
        }
        break;
      }
    }
  }
  private async readLoop() {
    try {
      while (!this.closed) {
        const batch = await this.wire.read();
        if (!batch) throw new ConnectionError('disconnected');
        for (const event of batch) {
          if (this.closed) return;
          this.receive(event);
          // Resume callers before delivering events from the next frame in this batch.
          await Promise.resolve();
        }
      }
    } catch (error) {
      this.fail(error instanceof ConnectionError ? error : new ConnectionError('protocol'));
    }
  }

  private fail(error: Error) {
    if (this.closed) return;
    const connected = !this.opening;
    this.close(error);
    if (connected) this.onClosed(error);
  }
  close(error: Error = new ConnectionError('closed')) {
    if (this.closed) return;
    this.closed = true;
    this.notification?.finish('closed');
    this.transfer?.finish(0, error);
    this.closePreview(error);
    this.opening?.reject(error);
    this.opening = undefined;
    this.rejectPending(error);
    this.wire.close();
  }
  private rejectPending(error: Error) {
    for (const p of this.pending.values()) {
      clearTimeout(p.timer);
      p.reject(error);
    }
    this.pending.clear();
  }
}
