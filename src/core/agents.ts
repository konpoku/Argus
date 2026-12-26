import { arr, obj, str, type Page, type Thread } from './history';
import type { Call, Params } from './rpc';

export type Agent = {
  id: string;
  name?: string;
  role?: string;
  path?: string;
  task?: string;
  result?: string;
  status?: string;
  model?: string;
};

const labels: Record<string, string> = {
  spawnAgent: '创建子代理',
  sendInput: '发送任务',
  resumeAgent: '恢复子代理',
  wait: '等待子代理',
  closeAgent: '关闭子代理',
  sendMessage: '发送消息',
  followupTask: '追加任务',
  interruptAgent: '中断子代理',
  listAgents: '查看子代理',
  started: '启动子代理',
  interacted: '与子代理交互',
  interrupted: '中断子代理',
  completed: '子代理已完成',
};
const statuses: Record<string, string> = {
  pendingInit: '正在启动',
  running: '运行中',
  interrupted: '已中断',
  completed: '已完成',
  errored: '出错',
  shutdown: '已关闭',
  notFound: '未找到',
  idle: '空闲',
  waitingOnApproval: '等待审批',
  waitingOnUserInput: '等待回复',
  notLoaded: '未加载',
};
export function agentStatus(agent: Agent) {
  const key = agent.status || '';
  return Object.hasOwn(statuses, key) ? statuses[key] : '状态未知';
}

export function agentName(agent: Agent) {
  return (
    agent.name || agent.path?.split('/').filter(Boolean).at(-1) || '子代理 ' + agent.id.slice(-8)
  );
}

export function agentEvent(item: Params) {
  const activity = item.type === 'subAgentActivity';
  const key = str(activity ? item.kind : item.tool);
  const states = obj(item.agentsStates ?? item.agentStates);
  const ids = activity
    ? [str(item.agentThreadId)]
    : [...arr(item.receiverThreadIds).map(str), ...Object.keys(states)];
  const agents: Agent[] = [];
  for (const id of new Set(ids)) {
    if (!id || id === item.senderThreadId) continue;
    const state = obj(states[id]);
    const status =
      str(state.status) ||
      (activity
        ? key === 'started'
          ? 'running'
          : ['completed', 'interrupted'].includes(key)
            ? key
            : ''
        : '');
    agents.push({
      id,
      path: str(item.agentPath),
      status,
      result: str(state.message).slice(0, 48000),
      task: str(item.prompt).slice(0, 12000),
      model: str(item.model),
    });
  }
  const label = Object.hasOwn(labels, key) ? labels[key]! : '子代理';
  return { agents, label };
}

function spawn(thread: Thread) {
  const source = obj(obj(thread.source).subAgent);
  return obj(source.thread_spawn ?? source.threadSpawn);
}
export function parentOf(thread: Thread) {
  const info = spawn(thread);
  return thread.parentThreadId || str(info.parent_thread_id) || str(info.parentThreadId);
}

export function agentFromThread(thread: Thread): Agent {
  const info = spawn(thread);
  const status = thread.status;
  return {
    id: thread.id,
    name: thread.agentNickname || str(info.agent_nickname) || thread.name || '',
    path: str(info.agent_path),
    role: thread.agentRole || str(info.agent_role),
    task: thread.preview,
    model: thread.model || '',
    status:
      status?.type === 'active'
        ? status.activeFlags?.[0] || 'running'
        : status?.type === 'systemError'
          ? 'errored'
          : status?.type,
  };
}

// Tool completion and child completion are distinct. Only the child's state
// or an explicit activity event can mark a worker as finished.
export function mergeAgents(parent: string, events: Agent[], threads: Thread[]) {
  const byId = new Map<string, Agent>();
  function add(next: Agent) {
    if (!next.id || next.id === parent) return;
    const prev = byId.get(next.id);
    const preserve =
      (next.status === 'idle' || next.status === 'notLoaded') &&
      ['completed', 'interrupted', 'errored', 'shutdown'].includes(prev?.status ?? '');
    byId.set(next.id, {
      id: next.id,
      name: next.name || prev?.name,
      path: next.path || prev?.path,
      role: next.role || prev?.role,
      task: prev?.task || next.task,
      model: next.model || prev?.model,
      status: preserve ? prev?.status : next.status || prev?.status,
      result: next.result || prev?.result,
    });
  }
  for (const event of events) add(event);
  for (const thread of threads) {
    if (parentOf(thread) === parent && !thread.attachedToThreadId) add(agentFromThread(thread));
  }
  return [...byId.values()];
}

export async function listAgents(rpc: Call, parent: string, cursor?: string) {
  const page = await rpc.call<Page<Thread>>('thread/list', {
    parentThreadId: parent,
    sourceKinds: ['subAgentThreadSpawn'],
    modelProviders: [],
    useStateDbOnly: true,
    sortKey: 'updated_at',
    sortDirection: 'desc',
    limit: 50,
    cursor,
  });
  // Older versions can ignore parentThreadId and return unrelated threads.
  return {
    data: page.data.filter(
      (t) => t.id !== parent && parentOf(t) === parent && !t.attachedToThreadId,
    ),
    nextCursor: page.nextCursor && page.nextCursor !== cursor ? page.nextCursor : undefined,
  };
}
