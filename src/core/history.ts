import { RpcError, type Call, type Params } from './rpc';

export type Page<T> = { data: T[]; nextCursor?: string | null };
export type Thread = {
  id: string;
  name?: string | null;
  preview?: string;
  cwd?: string;
  modelProvider?: string;
  createdAt?: number;
  updatedAt?: number;
  status?: { type: string; activeFlags?: string[] };
  gitInfo?: { branch?: string };
  source?: unknown;
  parentThreadId?: string | null;
  agentNickname?: string | null;
  agentRole?: string | null;
  forkedFromId?: string | null;
  attachedToThreadId?: string | null;
  historyMode?: 'legacy' | 'paginated';
  model?: string | null;
  reasoningEffort?: string | null;
  ephemeral?: boolean;
  turns?: Turn[];
};
export type Turn = { id: string; status: string; items?: Params[]; error?: { message: string } };
export type Entry = { turnId: string; item: Params };
export type Continuation = { cursor: string; mode: 'items' | 'turns' };
export type History = { entries: Entry[]; older?: Continuation; latest?: Turn };

export const str = (value: unknown) => (typeof value === 'string' ? value : '');
export const obj = (value: unknown): Params =>
  typeof value === 'object' && value !== null ? (value as Params) : {};
export const arr = (value: unknown) => (Array.isArray(value) ? (value as unknown[]) : []);
export const project = (cwd?: string) =>
  cwd?.split('/').filter(Boolean).at(-1) || cwd || '默认目录';
export const title = (thread?: Thread) =>
  (thread?.name?.trim() || thread?.preview?.trim() || '新对话').replace(/\s+/g, ' ').slice(0, 130);
export const active = (thread?: Thread) => thread?.status?.type === 'active';

export async function listThreads(
  rpc: Call,
  search: string,
  cursor?: string,
  archived = false,
  limit = 40,
): Promise<Page<Thread>> {
  return rpc.call('thread/list', {
    sortKey: 'updated_at',
    sortDirection: 'desc',
    limit,
    modelProviders: [],
    useStateDbOnly: true,
    archived,
    searchTerm: search.trim() || undefined,
    cursor,
  });
}

// Older hosts ignore unknown filters. Only accept rows that explicitly
// identify the requested parent. Never mistake a main chat for a side chat.
export function supportsSavedSides(parent?: Thread) {
  return parent?.historyMode === 'paginated' && 'attachedToThreadId' in parent && !parent.ephemeral;
}
export async function listSides(
  rpc: Call,
  parent: Thread,
  archived = false,
  cursor?: string,
): Promise<Page<Thread>> {
  if (!supportsSavedSides(parent)) return { data: [] };
  const page = await rpc.call<Page<Thread>>('thread/list', {
    attachedToThreadId: parent.id,
    modelProviders: [],
    sortKey: 'updated_at',
    sortDirection: 'desc',
    archived,
    useStateDbOnly: true,
    cursor,
    limit: 50,
  });
  return {
    ...page,
    data: page.data.filter(
      (t) => t.attachedToThreadId === parent.id && t.id !== parent.id && !t.ephemeral,
    ),
  };
}

// Resolve pins beyond the first page without resuming a thread. Old servers
// can ignore includedThreadIds, so filter their response again on the client.
export async function pinnedThreads(rpc: Call, ids: string[]) {
  const rows: Thread[] = [];
  for (let start = 0; start < ids.length; start += 50) {
    const slice = ids.slice(start, start + 50);
    const page = await rpc.call<Page<Thread>>('thread/list', {
      includedThreadIds: slice,
      modelProviders: [],
      archived: false,
      useStateDbOnly: true,
      limit: 50,
    });
    rows.push(
      ...page.data.filter((t) => slice.includes(t.id) && !t.attachedToThreadId && !t.ephemeral),
    );
  }
  return rows;
}

export async function readThread(rpc: Call, threadId: string) {
  const { thread } = await rpc.call<{ thread: Thread }>('thread/read', {
    threadId,
    includeTurns: false,
  });
  if (thread.id !== threadId) throw new Error('返回的会话与所选会话不符。');
  return thread;
}

function unsupported(error: unknown) {
  return (
    error instanceof RpcError &&
    (error.code === -32601 ||
      error.code === -32602 ||
      /unsupported|not supported|not available|does not support|not implemented/i.test(
        error.message,
      ))
  );
}

async function fetchPage<T>(rpc: Call, method: string, params: Params) {
  try {
    return await rpc.call<Page<T>>(method, { ...params, deferImages: true });
  } catch (error) {
    if (error instanceof RpcError && error.code === -32602)
      return rpc.call<Page<T>>(method, params);
    throw error;
  }
}
export async function history(
  rpc: Call,
  threadId: string,
  more?: Continuation,
  limit = 48,
): Promise<History> {
  const params = { threadId, sortDirection: 'desc', cursor: more?.cursor };
  if (more?.mode !== 'turns') {
    try {
      const page = await fetchPage<Entry>(rpc, 'thread/items/list', { ...params, limit });
      return {
        entries: page.data.slice().reverse(),
        older: page.nextCursor ? { cursor: page.nextCursor, mode: 'items' } : undefined,
      };
    } catch (error) {
      if (more || !unsupported(error)) throw error;
    }
  }
  try {
    const page = await fetchPage<Turn>(rpc, 'thread/turns/list', {
      ...params,
      itemsView: 'full',
      limit: Math.min(limit, 5),
    });
    return {
      entries: page.data
        .slice()
        .reverse()
        .flatMap((turn) => entries(turn)),
      older: page.nextCursor ? { cursor: page.nextCursor, mode: 'turns' } : undefined,
      latest: page.data[0],
    };
  } catch (error) {
    if (more || !unsupported(error)) throw error;
    const { thread } = await rpc.call<{ thread: Thread }>('thread/read', {
      threadId,
      includeTurns: true,
    });
    if (thread.id !== threadId) throw new Error('返回了错误的会话。');
    return {
      entries: (thread.turns ?? []).flatMap((turn) => entries(turn)),
      latest: thread.turns?.at(-1),
    };
  }
}

export function entries(turn: Turn): Entry[] {
  return (turn.items ?? []).map((item) => ({ item, turnId: turn.id }));
}

export async function currentTurn(rpc: Call, threadId: string) {
  const page = await rpc.call<Page<Turn>>('thread/turns/list', {
    threadId,
    sortDirection: 'desc',
    limit: 1,
    itemsView: 'notLoaded',
  });
  return page.data[0];
}
