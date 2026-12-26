import { useEffect, useMemo, useState } from 'react';
import { ActivityIndicator, Text, View } from 'react-native';
import { Bot } from 'lucide-react-native';
import {
  agentName,
  agentStatus,
  listAgents,
  mergeAgents,
  parentOf,
  type Agent,
} from '../../core/agents';
import { history, readThread, type Thread, type Continuation } from '../../core/history';
import type { Call } from '../../core/rpc';
import { Timeline, type Row } from '../../core/timeline';
import { message } from '../../core/transport';
import { Action, Caption, MenuRow, Rule, Sheet, common, useColors } from '../parts';
import { Tool } from '../messages/ToolEvents';

type Props = { parent: string; rpc?: Call; rows: Row[]; initial?: Agent; close: () => void };

export function AgentsSheet({ parent, rpc, rows, initial, close }: Props) {
  const [selected, select] = useState(initial);
  const [threads, setThreads] = useState<Thread[]>([]);
  const [cursor, setCursor] = useState<string>();
  const [more, setMore] = useState<string>();
  const [refresh, reload] = useState(0);
  const [loading, setLoading] = useState(false);
  const [error, fail] = useState('');
  const agents = useMemo(
    () =>
      mergeAgents(
        parent,
        rows.flatMap((row) => row.agents ?? []),
        threads,
      ),
    [parent, rows, threads],
  );
  const current = selected && (agents.find((a) => a.id === selected.id) || selected);
  useEffect(() => {
    if (!rpc || selected) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load(client: Call) {
      try {
        const page = await listAgents(client, parent, more);
        if (stopped) return;
        setThreads((prev) => (more ? prev.concat(page.data) : page.data));
        setCursor(page.nextCursor);
        fail('');
        if (!more) timer = setTimeout(() => void load(client), 6000);
      } catch (e) {
        if (!stopped) fail(message(e));
      } finally {
        if (!stopped) setLoading(false);
      }
    }
    setLoading(true);
    void load(rpc);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [rpc, parent, selected, refresh, more]);

  return (
    <Sheet
      title={current ? agentName(current) : '子代理'}
      page={current?.id}
      close={close}
      back={
        current
          ? () => {
              setMore(undefined);
              select(undefined);
            }
          : undefined
      }
    >
      {!rpc ? <Caption>连接恢复后会自动刷新。</Caption> : null}
      {current ? (
        <AgentHistory key={current.id} rpc={rpc} parent={parent} agent={current} />
      ) : (
        <>
          <Caption>只读查看当前会话派出的子代理</Caption>
          {agents.map((agent) => (
            <MenuRow
              key={agent.id}
              title={agentName(agent)}
              icon={Bot}
              subtitle={[
                agentStatus(agent),
                agent.role,
                agent.task?.replace(/\s+/g, ' ').slice(0, 80),
              ]
                .filter(Boolean)
                .join(' · ')}
              onPress={() => select(agent)}
            />
          ))}
          {loading ? <ActivityIndicator /> : null}
          {error ? <Caption>无法获取完整列表。{error}</Caption> : null}
          {!loading && !error && !agents.length && rpc ? (
            <Caption>当前没有可见的子代理。</Caption>
          ) : null}
          {cursor ? (
            <Action disabled={loading || !rpc} label="加载更多" onPress={() => setMore(cursor)} />
          ) : null}
          <Action
            label="刷新列表"
            plain
            disabled={loading || !rpc}
            onPress={() => {
              setMore(undefined);
              reload((n) => n + 1);
            }}
          />
        </>
      )}
    </Sheet>
  );
}

function AgentHistory({ rpc, parent, agent }: { rpc?: Call; parent: string; agent: Agent }) {
  const c = useColors();
  const [thread, setThread] = useState<Thread>();
  const [rows, setRows] = useState<Row[]>([]);
  const [older, setOlder] = useState<Continuation>();
  const [more, setMore] = useState<Continuation>();
  const [error, fail] = useState('');
  const [loading, setLoading] = useState(false);
  const [refresh, reload] = useState(0);
  const info = thread
    ? (mergeAgents(parent, [agent], [{ ...thread, parentThreadId: parent }])[0] ?? agent)
    : agent;
  useEffect(() => {
    if (!rpc) return;
    let stopped = false;
    let timer: ReturnType<typeof setTimeout>;
    async function load(client: Call) {
      try {
        const child = await readThread(client, agent.id);
        if (stopped) return;
        // Some older servers expose the relationship only in the parent event.
        if (
          child.id === parent ||
          child.attachedToThreadId ||
          (parentOf(child) && parentOf(child) !== parent)
        )
          throw new Error('返回的子代理与当前会话不匹配。');
        setThread(child);
        const page = await history(client, agent.id, more, 30);
        if (stopped) return;
        const timeline = new Timeline();
        timeline.load(page.entries, 'replace');
        setRows((prev) =>
          more
            ? [...timeline.rows.filter((r) => !prev.some((old) => old.key === r.key)), ...prev]
            : timeline.rows,
        );
        setOlder(page.older);
        fail('');
        if (!more && child.status?.type === 'active')
          timer = setTimeout(() => void load(client), 4500);
      } catch (e) {
        if (!stopped) fail(message(e));
      } finally {
        if (!stopped) setLoading(false);
      }
    }
    setLoading(true);
    void load(rpc);
    return () => {
      stopped = true;
      clearTimeout(timer);
    };
  }, [agent.id, parent, rpc, refresh, more]);
  return (
    <View style={{ gap: 10 }}>
      <Caption>
        {[info.name, agentStatus(info), info.role, info.model, info.path]
          .filter(Boolean)
          .join(' · ')}
      </Caption>
      {info.task ? (
        <Text selectable style={[common.body, { color: c.fg }]}>
          {info.task}
        </Text>
      ) : null}
      {info.result ? (
        <View style={{ backgroundColor: c.rail, padding: 12, borderRadius: 12, gap: 5 }}>
          <Caption>返回结果</Caption>
          <Text selectable style={[common.body, { color: c.fg }]}>
            {info.result}
          </Text>
        </View>
      ) : null}
      <Rule />
      <View style={[common.row, { justifyContent: 'space-between' }]}>
        <Caption>执行记录 · 只读</Caption>
        <Action
          plain
          label="刷新最新"
          disabled={!rpc || loading}
          onPress={() => {
            setMore(undefined);
            reload((n) => n + 1);
          }}
        />
      </View>
      {error ? <Caption>无法读取记录。{error}</Caption> : null}
      {loading ? <ActivityIndicator /> : null}
      {older ? (
        <Action label="较早的记录" disabled={loading || !rpc} onPress={() => setMore(older)} />
      ) : null}
      {rows.map((row) =>
        ['tool', 'command', 'changes', 'thought'].includes(row.kind) ? (
          <Tool key={row.key} row={row} />
        ) : (
          <Text
            key={row.key}
            selectable
            style={[
              common.body,
              { color: row.kind === 'error' ? c.red : row.kind === 'user' ? c.sub : c.fg },
            ]}
          >
            {row.text}
          </Text>
        ),
      )}
      {!rows.length && !loading && !error && rpc ? <Caption>暂无可读取的记录。</Caption> : null}
    </View>
  );
}
