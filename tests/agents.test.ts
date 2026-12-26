import test from 'node:test';
import assert from 'node:assert/strict';
import { agentName, agentStatus, listAgents, mergeAgents } from '../src/core/agents';
import { Timeline } from '../src/core/timeline';
import { displayRows } from '../src/core/toolGroups';
import type { Call, Params } from '../src/core/rpc';

test('agent lifecycle keeps the task, child result and path separate from the tool status', () => {
  const timeline = new Timeline();
  const spawn = {
    id: 'spawn',
    type: 'collabAgentToolCall',
    tool: 'spawnAgent',
    prompt: '检查日志',
    senderThreadId: 'parent',
    receiverThreadIds: ['child'],
    agentsStates: { child: { status: 'running' } },
    status: 'completed',
  };
  timeline.load([{ turnId: 'turn', item: spawn }], 'replace');
  assert.equal(timeline.rows[0]?.agents?.[0]?.status, 'running');
  timeline.item(
    'turn',
    {
      type: 'subAgentActivity',
      kind: 'started',
      id: 'start',
      agentThreadId: 'child',
      agentPath: '/root/logs',
    },
    true,
  );
  timeline.item(
    'turn',
    {
      type: 'collabToolCall',
      tool: 'wait',
      id: 'wait',
      receiverThreadIds: ['child', 'second'],
      agentsStates: {
        child: { status: 'completed', message: '没有报错' },
        second: { status: 'errored', message: '未找到日志' },
      },
    },
    true,
  );
  timeline.item(
    'turn',
    { type: 'subAgentActivity', kind: 'completed', agentThreadId: 'child', id: 'end' },
    true,
  );
  assert.equal(displayRows(timeline.rows, new Set(), false).length, 4);
  const agents = mergeAgents(
    'parent',
    timeline.rows.flatMap((row) => row.agents || []),
    [
      {
        id: 'child',
        parentThreadId: 'parent',
        status: { type: 'notLoaded' },
        agentRole: 'reviewer',
      },
    ],
  );
  assert.equal(agents.length, 2);
  const child = agents[0]!;
  assert.equal(agentName(child), 'logs');
  assert.equal(child.task, '检查日志');
  assert.equal(child.role, 'reviewer');
  assert.equal(child.result, '没有报错');
  assert.equal(agentStatus(child), '已完成');
  assert.equal(agentStatus(agents[1]!), '出错');
});
test('only confirmed children are listed even when the host ignores parentThreadId', async () => {
  const rpc: Call = {
    async call<T>(method: string, params: Params) {
      assert.equal(method, 'thread/list');
      assert.equal(params.parentThreadId, 'root');
      assert.deepEqual(params.sourceKinds, ['subAgentThreadSpawn']);
      return {
        nextCursor: 'two',
        data: [
          { id: 'foreign', parentThreadId: 'other' },
          { id: 'main' },
          { id: 'root', parentThreadId: 'root' },
          { id: 'side', attachedToThreadId: 'root', parentThreadId: 'root' },
          {
            id: 'new',
            agentNickname: 'Beta',
            parentThreadId: 'root',
            status: { type: 'active', activeFlags: ['waitingOnApproval'] },
          },
          {
            id: 'old',
            source: {
              subAgent: { thread_spawn: { parent_thread_id: 'root', agent_nickname: 'Alpha' } },
            },
          },
        ],
      } as T;
    },
    reply: () => assert.fail(),
    unsupported: () => assert.fail(),
  };
  const page = await listAgents(rpc, 'root');
  const agents = mergeAgents('root', [], page.data);
  assert.equal(page.nextCursor, 'two');
  assert.deepEqual(agents.map(agentName), ['Beta', 'Alpha']);
  assert.equal(agentStatus(agents[0]!), '等待审批');
  assert.equal((await listAgents(rpc, 'root', 'two')).nextCursor, undefined);
});
