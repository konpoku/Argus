import { Chat, type Runtime } from './chat';
import { runThreadTool, toolName, toolResult } from './threadTools';
import { MediaCache } from './mediaCache';
import { Client, type Notice, type Request, type ServerInfo, type Ready } from './rpc';
import { type Host } from './hosts';
import { HostModels, providerModels, type Launch, type Model, type ModelStorage } from './models';
import {
  active,
  currentTurn,
  listSides,
  listThreads,
  pinnedThreads,
  readThread,
  str,
  supportsSavedSides,
  type Thread,
} from './history';
import type { Attachment } from './resources';
import type { Permission, Usage } from './permissions';
import { ConnectionError, message, type TerminalEvent, type Wire } from './transport';

export type { Model } from './models';
export type WorkspaceState = {
  status: 'connecting' | 'ready' | 'terminal' | 'offline' | 'retrying' | 'paused';
  main?: Chat;
  side?: Chat;
  error?: string;
  info?: ServerInfo;
  threads: Thread[];
  cursor?: string;
  search: string;
  archived: boolean;
  sides: Thread[];
  archivedSides: Thread[];
  sideCursor?: string;
  archivedSideCursor?: string;
  sideError?: string;
  fetchingSides: boolean;
  fetching: boolean;
  listError?: string;
  attempts: number;
  models?: Model[];
};

const transient = new Set(['disconnected', 'timeout', 'connect', 'closed']);
const ignore = () => {};

let sessionSerial = 0;
export class Workspace {
  readonly sessionKey = ++sessionSerial;
  private rpc?: Client;
  private connecting?: Client;
  private disposed = false;
  private paused = false;
  private generation = 0;
  private listing = 0;
  private hasOlderPages = false;
  private recoverable = false;
  private probing?: Client;
  private retry?: ReturnType<typeof setTimeout>;
  private scheduledList?: ReturnType<typeof setTimeout>;
  private drafts = new Map<
    string,
    { draft: string; attachments: Attachment[]; permission?: Permission }
  >();
  // Display only. A cached sandbox is never sent back as an override.
  private reports = new Map<string, Usage & { sandbox?: string }>();
  private archiving = new Set<string>();
  private sideListing = 0;
  private scheduledSides?: ReturnType<typeof setTimeout>;
  private listeners = new Set<() => void>();
  private state: WorkspaceState = {
    status: 'connecting',
    threads: [],
    search: '',
    archived: false,
    sides: [],
    archivedSides: [],
    fetchingSides: false,
    fetching: false,
    attempts: 0,
  };
  onArchive: (id: string) => void = ignore;
  onTerminal: (msg: TerminalEvent) => void = ignore;
  onTransportClosed: () => void = ignore;
  terminalOpen = false;
  readonly media = new MediaCache();
  readonly catalogs: HostModels;

  constructor(
    readonly host: Host,
    private makeWire: () => Wire,
    private uuid: () => string,
    storage?: ModelStorage,
  ) {
    this.catalogs = new HostModels(host, storage);
  }
  subscribe = (fn: () => void) => {
    this.listeners.add(fn);
    return () => {
      this.listeners.delete(fn);
    };
  };
  snapshot = () => this.state;
  get client() {
    return this.rpc;
  }
  private change(patch: Partial<WorkspaceState>) {
    if (this.disposed) return;
    this.state = { ...this.state, ...patch };
    for (const fn of this.listeners) fn();
  }

  async open(recovering = false) {
    if (this.disposed || this.paused) return;
    const generation = ++this.generation;
    clearTimeout(this.retry);
    this.connecting?.close();
    if (this.rpc) {
      this.state.main?.suspend();
      this.state.side?.suspend();
      this.rpc.close();
      this.rpc = undefined;
      this.terminalOpen = false;
      this.onTransportClosed();
    }
    this.listing++;
    this.change({
      status: recovering ? 'retrying' : 'connecting',
      error: undefined,
      info: undefined,
      models: undefined,
      fetching: false,
    });
    let client: Client | undefined;
    try {
      client = new Client(this.makeWire());
      this.connecting = client;
      const result = await client.open();
      if (generation !== this.generation || this.disposed) {
        client.close();
        return;
      }
      this.connecting = undefined;
      this.rpc = client;
      this.recoverable = false;
      client.onClosed = (err) => {
        if (this.rpc === client) this.lost(err);
      };
      client.onNotice = (event) => this.notice(event);
      client.onRequest = (req) => this.request(req);
      client.onTerminal = (event) => this.onTerminal(event);
      const rpc = client;
      rpc.onProxyChanged = (result) => this.proxyChanged(rpc, result);
      this.proxyChanged(rpc, result);
      return result;
    } catch (error) {
      client?.close();
      if (generation !== this.generation || this.disposed) return;
      this.connecting = undefined;
      if (recovering) {
        this.lost(error);
        return;
      }
      this.recoverable = false;
      this.change({ status: 'offline', error: message(error) });
      throw error;
    }
  }
  private proxyChanged(client: Client, result: Ready) {
    if (this.disposed || this.rpc !== client) return;
    if (result.status === 'terminal') {
      this.listing++;
      clearTimeout(this.scheduledList);
      this.state.main?.suspend();
      this.state.side?.suspend();
      this.change({
        status: this.paused ? 'paused' : 'terminal',
        error: result.reason,
        attempts: 0,
        info: undefined,
        models: undefined,
        fetching: false,
      });
      return;
    }
    this.media.bind(client, result.info.codexHome);
    this.change({
      status: this.paused ? 'paused' : 'ready',
      info: result.info,
      error: undefined,
      attempts: 0,
    });
    if (this.paused) return;
    this.state.main?.resume(client);
    this.state.side?.resume(client);
    void this.list();
    void this.listSides();
  }
  // Route changes can leave TCP half-open for multiple keepalive intervals.
  // A protocol error still proves the peer is alive. Never replay a user write.
  async networkRestored() {
    if (this.disposed || this.paused || this.connecting) return;
    const client = this.rpc;
    if (!client) {
      if (this.recoverable) this.retryNow();
      return;
    }
    if (this.state.status !== 'ready' || this.probing === client) return;
    this.probing = client;
    const generation = this.generation;
    try {
      // Preserve a working PTY, even if one probe is slow.
      for (let attempt = 0; attempt < 2; attempt++) {
        try {
          await client.call('thread/loaded/list', { limit: 1 }, 3500);
          return;
        } catch (err) {
          if (!(err instanceof ConnectionError) || err.code !== 'timeout') return;
          if (
            this.disposed ||
            this.paused ||
            generation !== this.generation ||
            this.rpc !== client ||
            this.state.status !== 'ready'
          )
            return;
          if (!this.terminalOpen || attempt === 1) {
            await this.open(true);
            return;
          }
        }
      }
    } finally {
      if (this.probing === client) this.probing = undefined;
    }
  }

  retryNow() {
    if (this.disposed || this.paused || this.connecting) return;
    if (this.rpc && this.state.status === 'terminal') {
      try {
        if (this.rpc.retryProxy()) this.change({ error: '正在重新连接 Codex 共享服务…' });
      } catch (error) {
        this.change({ error: message(error) });
      }
      return;
    }
    if (this.terminalOpen && this.rpc) {
      return;
    }
    this.change({ attempts: 0 });
    void this.open(true);
  }
  private lost(error: unknown) {
    this.listing++;
    clearTimeout(this.retry);
    clearTimeout(this.scheduledList);
    this.rpc = undefined;
    this.state.main?.suspend();
    this.state.side?.suspend();
    this.onTransportClosed();
    this.terminalOpen = false;
    const attempts = this.state.attempts + 1;
    this.recoverable = error instanceof ConnectionError && transient.has(error.code);
    const retrying = !this.paused && attempts <= 4 && this.recoverable;
    this.change({
      status: this.paused ? 'paused' : retrying ? 'retrying' : 'offline',
      error: message(error),
      attempts,
      fetching: false,
      info: undefined,
    });
    if (retrying)
      this.retry = setTimeout(
        () => {
          void this.open(true);
        },
        1000 * 2 ** (attempts - 1),
      );
  }

  suspend() {
    if (this.disposed || this.paused) return;
    this.paused = true;
    this.rpc?.cancelDownload();
    this.rpc?.closePreview();
    this.generation++;
    this.listing++;
    clearTimeout(this.retry);
    clearTimeout(this.scheduledList);
    this.connecting?.close();
    this.connecting = undefined;
    this.state.main?.suspend();
    this.state.side?.suspend();
    this.change({ status: 'paused', fetching: false });
    // No background services. Retain a PTY while the OS allows it. The chat
    // subscriptions have already been explicitly removed in either case.
    if (!this.terminalOpen) {
      const old = this.rpc;
      this.rpc = undefined;
      if (old) setTimeout(() => old.close(), 220);
    }
  }
  foreground() {
    if (this.disposed || !this.paused) return;
    this.paused = false;
    const rpc = this.rpc;
    if (rpc && this.terminalOpen) {
      if (this.state.info) {
        this.change({ status: 'ready' });
        this.state.main?.resume(rpc);
        this.state.side?.resume(rpc);
        void this.list();
        void this.listSides();
        void this.networkRestored();
      } else this.change({ status: 'terminal' });
    } else this.retryNow();
  }
  private notice(event: Notice) {
    const { method, params: p } = event;
    this.state.main?.notice(event);
    this.state.side?.notice(event);
    if (method === 'thread/archived') this.onArchived(str(p.threadId));
    if (
      [
        'thread/archived',
        'thread/unarchived',
        'thread/started',
        'thread/name/updated',
        'turn/completed',
      ].includes(method) &&
      this.state.main?.id
    ) {
      this.refreshSidesSoon();
    }
    if (method === 'thread/status/changed' || method === 'thread/name/updated') {
      const id = str(p.threadId);
      const patch =
        method === 'thread/name/updated'
          ? { name: str(p.threadName) }
          : { status: p.status as Thread['status'] };
      if (this.state.sides.some((t) => t.id === id))
        this.change({ sides: this.state.sides.map((t) => (t.id === id ? { ...t, ...patch } : t)) });
      if (this.state.threads.some((t) => t.id === id))
        this.change({
          threads: this.state.threads.map((t) => (t.id === id ? { ...t, ...patch } : t)),
        });
    }
    if (
      ['thread/started', 'turn/completed', 'thread/archived', 'thread/unarchived'].includes(method)
    ) {
      clearTimeout(this.scheduledList);
      this.scheduledList = setTimeout(() => {
        if (!this.state.search && !this.state.fetching) void this.refreshList();
      }, 360);
    }
  }
  private request(req: Request) {
    const { main, side } = this.state,
      rpc = this.rpc,
      name = toolName(req);
    const chat = main?.accepts(req) ? main : side?.accepts(req) ? side : undefined;
    if (name && rpc && main && chat) {
      void runThreadTool(rpc, this.host, chat, main, name, req)
        .then(
          (data) => toolResult(data),
          (error) => toolResult(message(error), false),
        )
        .then((result) => {
          if (this.rpc === rpc && chat.accepts(req)) rpc.reply(req.id, result);
        })
        .catch((error) => chat.showError(error));
      return;
    }
    if (chat?.request(req)) return;
    // Shared requests may be pending on a different device. Never vote on an
    // unrelated permission prompt just because this connection observed it.
    if (!req.params.threadId && !req.method.includes('Approval')) this.rpc?.unsupported(req.id);
  }
  refreshList() {
    return this.list(this.state.search, this.state.archived, 'refresh');
  }
  async list(
    search = this.state.search,
    archived = this.state.archived,
    mode: 'replace' | 'more' | 'refresh' = 'replace',
  ) {
    const replace = archived !== this.state.archived || search !== this.state.search;
    const more = mode === 'more';
    if (more && (replace || this.state.fetching || !this.state.cursor)) return;
    if (replace) {
      this.hasOlderPages = false;
      this.change({ search, archived, threads: [], cursor: undefined, listError: undefined });
    }
    if (this.state.status !== 'ready' || !this.rpc) return;
    const request = ++this.listing;
    const rpc = this.rpc;
    const cursor = more ? this.state.cursor : undefined;
    this.change({ fetching: true, listError: undefined });
    try {
      const page = await listThreads(rpc, search, cursor, archived, 80);
      if (request !== this.listing) return;
      // A missing cursor can mean we reached the last page. Keep that page
      // when returning from a chat or refreshing after a background turn.
      const keep = mode === 'refresh' && this.hasOlderPages;
      this.hasOlderPages = more || keep;
      const unique = new Map((more || keep ? this.state.threads : []).map((t) => [t.id, t]));
      for (const row of page.data) unique.set(row.id, row);
      const next = page.nextCursor === cursor ? undefined : page.nextCursor || undefined;
      this.change({
        threads: [...unique.values()],
        cursor: keep ? this.state.cursor : next,
      });
      if (!more && !search && !archived && this.host.pins?.length) {
        const missing = this.host.pins.map((pin) => pin.id).filter((id) => !unique.has(id));
        if (!missing.length) return;
        const pins = await pinnedThreads(rpc, missing);
        if (request !== this.listing) return;
        const current = new Map(this.state.threads.map((t) => [t.id, t]));
        for (const row of pins) if (!current.has(row.id)) current.set(row.id, row);
        this.change({ threads: [...current.values()] });
      }
    } catch (error) {
      if (request === this.listing) this.change({ listError: message(error) });
    } finally {
      if (request === this.listing) this.change({ fetching: false });
    }
  }
  private refreshSidesSoon() {
    clearTimeout(this.scheduledSides);
    this.scheduledSides = setTimeout(() => void this.listSides(), 320);
  }
  async listSides(archived = false, more = false) {
    const parent = this.state.main?.snapshot().thread,
      rpc = this.rpc;
    if (!rpc || !parent || !supportsSavedSides(parent) || this.state.status !== 'ready') return;
    const cursor = more
      ? archived
        ? this.state.archivedSideCursor
        : this.state.sideCursor
      : undefined;
    if (more && (!cursor || this.state.fetchingSides)) return;
    const req = ++this.sideListing;
    this.change({ fetchingSides: true, sideError: undefined });
    try {
      const page = await listSides(rpc, parent, archived, cursor);
      if (req !== this.sideListing || rpc !== this.rpc || parent.id !== this.state.main?.id) return;
      const prior = more ? (archived ? this.state.archivedSides : this.state.sides) : [];
      const next = [...new Map([...prior, ...page.data].map((t) => [t.id, t])).values()];
      const after = page.nextCursor === cursor ? undefined : page.nextCursor || undefined;
      this.change(
        archived
          ? { archivedSides: next, archivedSideCursor: after }
          : { sides: next, sideCursor: after },
      );
    } catch (error) {
      if (req === this.sideListing) this.change({ sideError: message(error) });
    } finally {
      if (req === this.sideListing) this.change({ fetchingSides: false });
    }
  }
  private onArchived(id: string) {
    if (!id) return;
    if (this.host.pins?.some((p) => p.id === id)) this.onArchive(id);
    if (this.state.main?.id === id) this.leave();
    else if (this.state.side?.id === id) this.closeSide();
    if (!this.state.archived)
      this.change({ threads: this.state.threads.filter((t) => t.id !== id) });
    this.change({ sides: this.state.sides.filter((t) => t.id !== id) });
  }
  async archive(thread: Thread, restore = false) {
    const rpc = this.rpc,
      threadId = thread.id;
    if (!rpc || this.state.status !== 'ready') throw new ConnectionError('closed');
    if (thread.ephemeral) throw new Error('临时会话无法归档。');
    if (this.archiving.has(threadId)) throw new Error('正在处理此会话。');
    this.archiving.add(threadId);
    try {
      if (restore) {
        await rpc.call('thread/unarchive', { threadId });
        if (rpc !== this.rpc || this.disposed) return;
        if (this.state.archived)
          this.change({ threads: this.state.threads.filter((t) => t.id !== threadId) });
        this.change({ archivedSides: this.state.archivedSides.filter((t) => t.id !== threadId) });
      } else {
        const current = await readThread(rpc, threadId);
        const last =
          current.status?.type === 'notLoaded' ? undefined : await currentTurn(rpc, threadId);
        if (rpc !== this.rpc || this.state.status !== 'ready' || this.disposed)
          throw new ConnectionError('closed');
        const view = [this.state.main, this.state.side]
          .find((chat) => chat?.id === threadId)
          ?.snapshot();
        if (
          last?.status === 'inProgress' ||
          active(current) ||
          view?.busy ||
          view?.running ||
          view?.requests.length ||
          view?.queue.length
        )
          throw new Error('这条会话仍在运行或等待处理。请先等待结束，或手动停止再归档。');
        await rpc.call('thread/archive', { threadId });
        if (rpc !== this.rpc || this.disposed) return;
        this.onArchived(threadId);
      }
      await Promise.all([this.refreshList(), this.listSides()]);
    } finally {
      this.archiving.delete(threadId);
    }
  }
  async models(chat?: Chat) {
    if (!this.rpc) throw new ConnectionError('closed');
    const rpc = this.rpc;
    const state = chat?.snapshot();
    const provider =
      state?.thread?.modelProvider ?? state?.sideOf?.modelProvider ?? state?.provider;
    if (!provider && !this.catalogs.sources.length) {
      if (this.state.models) return this.state.models;
      const models = await providerModels(rpc);
      if (rpc !== this.rpc) throw new ConnectionError('closed');
      this.change({ models });
      return models;
    }
    const index = await this.catalogs.list(rpc, state?.cwd);
    if (rpc !== this.rpc) throw new ConnectionError('closed');
    const path =
      state?.catalogPath ?? (chat?.id ? (await this.catalogs.binding(chat.id))?.path : undefined);
    return index.groups
      .filter(
        (g) => g.provider === (provider ?? index.defaultProvider) && (!path || path === g.path),
      )
      .flatMap((g) => g.models);
  }
  async toggleFast(chat: Chat) {
    const state = chat.snapshot();
    if (state.fast) {
      chat.toggleFast();
      chat.hint('已切换到标准速度');
      return;
    }
    const name = state.model || state.serverModel;
    if (!name) {
      chat.hint('请先使用 /model 选择支持快速模式的模型。');
      return;
    }
    try {
      const list = await this.models(chat);
      const now = chat.snapshot();
      if (this.disposed || this.paused || (now.model || now.serverModel) !== name || now.fast)
        return;
      const model = list.find((m) => m.model === name || m.id === name);
      const available =
        model?.serviceTiers?.some((t) => t.id === 'priority') ||
        model?.additionalSpeedTiers?.includes('fast');
      if (!available) {
        chat.hint('远端没有为 ' + name + ' 提供快速模式，可用 /model 切换模型。');
        return;
      }
      chat.toggleFast();
      chat.hint('后续轮次将请求快速模式，可能增加用量。');
    } catch (error) {
      chat.showError(error);
    }
  }
  private remember(chat: Chat) {
    const { draft, cwd, attachments, permission, tokens, window, sideOf, sandbox } =
      chat.snapshot();
    const key = chat.id || (sideOf ? 'side:' + sideOf.id : 'new:' + (cwd || ''));
    // Keep an explicit next-turn choice on this thread even before typing.
    // Never transfer it from an empty new chat to an unrelated future chat.
    if (draft || attachments.length || (chat.id && permission))
      this.drafts.set(key, { draft, attachments, permission });
    else this.drafts.delete(key);
    if (chat.id && (tokens != null || sandbox))
      this.reports.set(chat.id, { tokens, window, sandbox });
    if (this.reports.size > 120) this.reports.delete(this.reports.keys().next().value!);
    let bytes = 0;
    for (const [id, d] of [...this.drafts].reverse()) {
      bytes += d.attachments.reduce((n, a) => n + (a.kind === 'image' ? a.uri.length : 0), 0);
      if (bytes > 24 * 1024 * 1024) this.drafts.delete(id);
    }
    if (this.drafts.size > 32) this.drafts.delete(this.drafts.keys().next().value!);
  }
  returnToList() {
    this.leave();
    if (!this.state.fetching) void this.refreshList();
  }
  leave() {
    this.closeSide();
    const chat = this.state.main;
    if (!chat) return;
    this.remember(chat);
    chat.dispose();
    clearTimeout(this.scheduledSides);
    this.sideListing++;
    this.change({
      main: undefined,
      sides: [],
      archivedSides: [],
      sideError: undefined,
      sideCursor: undefined,
      archivedSideCursor: undefined,
      fetchingSides: false,
    });
  }
  select(thread?: Thread, cwd?: string, launch: Launch = this.host.models ?? {}) {
    if (!this.rpc || this.state.status !== 'ready') return;
    if (thread && this.state.main?.id === thread.id) {
      this.closeSide();
      return;
    }
    this.leave();
    const directory = thread?.cwd || cwd || this.host.cwd;
    const draftKey = thread?.id || 'new:' + (directory || '');
    const draft = this.drafts.get(draftKey);
    this.drafts.delete(draftKey);
    const chat = new Chat(this.rpc, this.uuid, {
      thread,
      cwd: directory,
      ...draft,
      catalogs: this.catalogs,
      ...(!thread ? { choice: launch, permission: launch.permission } : {}),
      lastReport: thread ? this.reports.get(thread.id) : undefined,
    });
    this.change({ main: chat });
    if (thread) {
      void chat.refresh();
      void this.listSides();
    }
  }
  side(question = '', saved?: Thread, attachments?: Attachment[]) {
    const parent = this.state.main?.snapshot().thread;
    if (!this.rpc || !parent || this.state.status !== 'ready') return;
    if (
      saved &&
      (saved.attachedToThreadId !== parent.id || saved.ephemeral || saved.id === parent.id)
    )
      return;
    if (saved && this.state.side?.id === saved.id) return this.state.side;
    if (this.state.side?.temporary && this.state.side.id) {
      this.state.main?.hint('请先关闭临时侧聊。');
      return;
    }
    this.closeSide();
    const key = saved?.id || 'side:' + parent.id;
    const draft = question ? undefined : this.drafts.get(key);
    if (!question) this.drafts.delete(key);
    const side = new Chat(this.rpc, this.uuid, {
      sideOf: parent,
      thread: saved,
      draft: question,
      catalogs: this.catalogs,
      ...draft,
      ...(!saved ? { permission: draft?.permission ?? this.host.models?.sidePermission } : {}),
      ...(attachments ? { attachments } : {}),
      lastReport: saved ? this.reports.get(saved.id) : undefined,
    });
    this.change({ side });
    if (saved) void side.refresh();
    else if (question) void side.send(question).then(() => this.refreshSidesSoon());
    return side;
  }
  closeSide() {
    const side = this.state.side;
    if (!side) return;
    if (!side.temporary || !side.id) this.remember(side);
    side.dispose();
    this.change({ side: undefined });
    if (!side.temporary && side.id) this.refreshSidesSoon();
  }
  acceptFork(source: Chat, result: Runtime) {
    if (!this.rpc || this.state.main !== source || this.state.status !== 'ready') return;
    this.leave();
    const chat = new Chat(this.rpc, this.uuid, { started: result, catalogs: this.catalogs });
    this.change({ main: chat });
    // A persisted fork has inherited history. Read it through the same paged
    // path used by the conversation list, without retaining an idle writer.
    chat.suspend();
    chat.resume(this.rpc);
    void this.refreshList();
  }
  dispose() {
    if (this.disposed) return;
    this.disposed = true;
    this.onArchive = ignore;
    this.sideListing++;
    clearTimeout(this.scheduledSides);
    this.generation++;
    this.listing++;
    clearTimeout(this.retry);
    clearTimeout(this.scheduledList);
    this.state.main?.dispose();
    this.state.side?.dispose();
    this.connecting?.close();
    this.connecting = undefined;
    const old = this.rpc;
    this.rpc = undefined;
    if (old) setTimeout(() => old.close(), 200);
    this.makeWire = () => {
      throw new ConnectionError('closed');
    };
    this.drafts.clear();
    this.reports.clear();
    this.media.clear();
    this.listeners.clear();
  }
}
