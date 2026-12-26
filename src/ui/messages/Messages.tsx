import type { Agent } from '../../core/agents';
import { useCallback, useEffect, useMemo, useRef, useState } from 'react';
import { ActivityIndicator, Pressable, Text, View } from 'react-native';
import { FlashList, type FlashListRef } from '@shopify/flash-list';
import { ArrowDown, Check, ChevronDown, GitBranch } from 'lucide-react-native';
import type { Chat, ChatState } from '../../core/chat';
import { displayRows, toggleGroup, type DisplayRow, type ToolGroup } from '../../core/toolGroups';
import type { Workspace } from '../../core/workspace';
import { project } from '../../core/history';
import { Action, Caption, IconButton, common, useColors, usePreferences } from '../parts';
import { Message } from './Message';
import { ToolSummary } from './ToolEvents';

function Progress({ state }: { state: ChatState }) {
  const c = useColors();
  const [expanded, setExpanded] = useState(false);
  const steps = state.steps ?? [];
  const done = steps.filter((s) => s.status === 'completed').length;
  const current = steps.find((s) => s.status === 'inProgress');
  const last = state.rows.at(-1);
  const hasText =
    last?.live && ['assistant', 'command', 'tool', 'changes', 'commentary'].includes(last.kind);
  return (
    <View style={{ gap: 7, paddingVertical: 6 }}>
      {state.pending ? (
        <View
          style={{
            alignSelf: 'flex-end',
            backgroundColor: c.fill,
            borderRadius: 22,
            paddingHorizontal: 16,
            paddingVertical: 12,
            maxWidth: '89%',
          }}
        >
          <Text style={[common.body, { color: c.sub }]}>{state.pending}</Text>
        </View>
      ) : null}
      {steps.length ? (
        <View style={{ padding: 12, backgroundColor: c.rail, borderRadius: 14 }}>
          <Pressable onPress={() => setExpanded((v) => !v)} style={[common.row, { gap: 9 }]}>
            <Text style={{ color: c.accent, fontWeight: '600' }}>
              {done}/{steps.length}
            </Text>
            <Text style={[common.fill, common.small, { color: c.fg }]}>
              {current?.step || '计划进度'}
            </Text>
            <ChevronDown color={c.sub} size={16} />
          </Pressable>
          {expanded
            ? steps.map((s, i) => (
                <View key={i} style={[common.row, { gap: 6, marginTop: 8 }]}>
                  <Check size={14} color={s.status === 'completed' ? c.green : c.faint} />
                  <Text style={[common.small, common.fill, { color: c.sub }]}>{s.step}</Text>
                </View>
              ))
            : null}
        </View>
      ) : null}
      {(state.running || state.busy) && !hasText && !state.requests.length ? (
        <View style={[common.row, { gap: 9, paddingVertical: 7 }]}>
          <ActivityIndicator color={c.muted} size="small" />
          <Caption>
            {state.running ? (state.joined ? '正在处理' : '远端正在处理') : '正在连接会话'}
          </Caption>
        </View>
      ) : null}
    </View>
  );
}

export function Messages({
  showAgents,
  chat,
  ws,
  state,
  quote,
  compact,
}: {
  chat: Chat;
  ws: Workspace;
  state: ChatState;
  showAgents: (initial?: Agent) => void;
  quote?: (text: string) => void;
  compact?: boolean;
}) {
  const c = useColors();
  const ref = useRef<FlashListRef<DisplayRow>>(null);
  const { collapseTools } = usePreferences();
  const [expanded, setExpanded] = useState(() => new Set<string>());
  useEffect(() => setExpanded(new Set()), [collapseTools]);
  const data = useMemo(
    () => displayRows(state.rows, expanded, state.running, collapseTools),
    [state.rows, expanded, state.running, collapseTools],
  );
  const [away, setAway] = useState(false);
  const atEnd = useRef(true);
  const viewport = useRef(0),
    offset = useRef(0);
  const userScroll = useRef(false);
  const resetScroll = useRef<ReturnType<typeof setTimeout> | undefined>(undefined);
  useEffect(() => () => clearTimeout(resetScroll.current), []);
  const endDrag = () => {
    clearTimeout(resetScroll.current);
    resetScroll.current = setTimeout(() => {
      userScroll.current = false;
    }, 160);
  };
  const goEnd = useCallback((animate: boolean) => {
    if (animate) {
      atEnd.current = true;
      setAway(false);
      userScroll.current = false;
    }
    ref.current?.scrollToEnd({ animated: animate });
  }, []);
  const toggle = useCallback((group: ToolGroup) => {
    if (!group.expanded) {
      // Do not jump to the end of a long run just because it became taller.
      atEnd.current = false;
    }
    setExpanded((keys) => toggleGroup(keys, group));
  }, []);
  const renderItem = useCallback(
    ({ item }: { item: DisplayRow }) =>
      item.kind === 'toolGroup' ? (
        <ToolSummary group={item} toggle={toggle} />
      ) : (
        <Message showAgents={showAgents} row={item} quote={quote} chat={chat} ws={ws} />
      ),
    [quote, chat, ws, toggle, showAgents],
  );
  if (state.loading && !state.rows.length)
    return (
      <View style={[common.fill, common.center]}>
        <ActivityIndicator color={c.muted} />
      </View>
    );
  if (!state.rows.length && !state.pending && !state.running && !state.busy && !state.older) {
    return (
      <View
        style={[common.center, common.fill, { overflow: 'hidden', paddingHorizontal: 24, gap: 9 }]}
      >
        {state.sideOf ? <GitBranch size={29} color={c.muted} strokeWidth={1.55} /> : null}
        <Text
          style={{
            color: c.fg,
            fontSize: 23,
            fontWeight: '600',
            letterSpacing: -0.45,
            textAlign: 'center',
          }}
        >
          {state.sideOf
            ? '有什么想单独问的？'
            : state.thread
              ? '还没有消息'
              : '想在 ' + project(state.cwd) + ' 做什么？'}
        </Text>
        <Text style={{ textAlign: 'center', fontSize: 14, lineHeight: 22, color: c.muted }}>
          {state.sideOf
            ? chat.temporary
              ? '远端不支持保存此侧聊，关闭后将丢失。'
              : '沿用主会话上下文，发送后可随时回来。'
            : '输入 / 查看指令，输入 @ 引用资源'}
        </Text>
      </View>
    );
  }
  return (
    <View style={[common.fill, { overflow: 'hidden' }]}>
      <FlashList<DisplayRow>
        ref={ref}
        data={data}
        keyExtractor={(row) => row.key}
        getItemType={(row) => row.kind}
        renderItem={renderItem}
        contentContainerStyle={{ paddingHorizontal: 19, paddingTop: 10, paddingBottom: 10 }}
        ListHeaderComponent={
          state.older ? (
            <View style={common.center}>
              <Action
                label={state.paging ? '正在加载…' : '较早的消息'}
                onPress={() => void chat.older()}
                disabled={state.paging}
              />
            </View>
          ) : undefined
        }
        ListFooterComponent={<Progress state={state} />}
        keyboardShouldPersistTaps="handled"
        keyboardDismissMode="on-drag"
        scrollEventThrottle={64}
        onRefresh={
          !chat.temporary && !state.joined && !state.busy
            ? () => void chat.refresh(false, true)
            : undefined
        }
        refreshing={state.loading}
        maintainVisibleContentPosition={{
          autoscrollToBottomThreshold: expanded.size ? 0 : 0.12,
          animateAutoScrollToBottom: false,
        }}
        onLoad={() => goEnd(false)}
        onLayout={(e) => {
          viewport.current = e.nativeEvent.layout.height;
          if (atEnd.current) goEnd(false);
        }}
        onContentSizeChange={(_width, height) => {
          if (!atEnd.current && viewport.current > 0) {
            atEnd.current = height - viewport.current - offset.current < 85;
            setAway(!atEnd.current);
          } else if (atEnd.current && !state.paging) goEnd(false);
        }}
        onScrollBeginDrag={() => {
          clearTimeout(resetScroll.current);
          userScroll.current = true;
        }}
        onScrollEndDrag={endDrag}
        onMomentumScrollBegin={() => {
          if (userScroll.current) clearTimeout(resetScroll.current);
        }}
        onMomentumScrollEnd={endDrag}
        onScroll={({ nativeEvent: e }) => {
          offset.current = e.contentOffset.y;
          const near = e.contentSize.height - e.layoutMeasurement.height - e.contentOffset.y < 85;
          // Reflowing a split view or keyboard must not look like a user
          // scrolling away from the latest reply.
          if ((near || userScroll.current) && near !== atEnd.current) {
            atEnd.current = near;
            setAway(!near);
          }
        }}
      />
      {away && !compact ? (
        <IconButton
          label="回到最新消息"
          icon={ArrowDown}
          size={19}
          onPress={() => goEnd(true)}
          style={{
            position: 'absolute',
            bottom: 9,
            alignSelf: 'center',
            width: 38,
            height: 38,
            borderRadius: 19,
            backgroundColor: c.bg,
            borderColor: c.line,
            borderWidth: 1,
            boxShadow: '0 2px 9px #00000016',
          }}
        />
      ) : null}
    </View>
  );
}
