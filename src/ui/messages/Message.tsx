import { agentName, agentStatus, type Agent } from '../../core/agents';
import { memo, useEffect } from 'react';
import { Pressable, Text, View } from 'react-native';
import { useRecyclingState } from '@shopify/flash-list';
import { Markdown } from './Markdown';
import * as Clipboard from 'expo-clipboard';
import * as Haptics from 'expo-haptics';
import {
  Bot,
  ChevronDown,
  ChevronRight,
  ClipboardCheck,
  Copy,
  MessageCirclePlus,
  MessageCircleQuestion,
} from 'lucide-react-native';
import type { Chat } from '../../core/chat';
import type { Row } from '../../core/timeline';
import type { Workspace } from '../../core/workspace';
import { ImageTile } from './Media';
import { assistantText } from '../../core/media';
import { useTools } from '../tools/ToolProvider';
import { textScale } from '../../core/preferences';
import { IconButton, common, useColors, usePreferences } from '../parts';
import { Tool } from './ToolEvents';

type MessageProps = {
  showAgents: (initial?: Agent) => void;
  row: Row;
  chat: Chat;
  ws: Workspace;
  quote?: (text: string) => void;
};
function messageText(row: Row) {
  return row.kind === 'assistant' ? assistantText(row.text) : row.text;
}

function CopyAction({ row }: { row: Row }) {
  const { haptics } = usePreferences();
  const [copied, setCopied] = useRecyclingState(false, [row.key]);
  const c = useColors();
  useEffect(() => {
    if (!copied) return;
    const timer = setTimeout(() => setCopied(false), 1400);
    return () => clearTimeout(timer);
  }, [copied, setCopied]);
  return (
    <IconButton
      icon={copied ? ClipboardCheck : Copy}
      color={copied ? c.green : c.muted}
      size={16}
      style={{ width: 38, height: 36 }}
      label={copied ? '已复制' : '复制消息'}
      onPress={() => {
        void Clipboard.setStringAsync(messageText(row))
          .then(() => {
            setCopied(true);
            if (haptics) return Haptics.selectionAsync();
          })
          .catch(() => {});
      }}
    />
  );
}
function QuestionHistory({ row }: { row: Row }) {
  const c = useColors();
  const [open, setOpen] = useRecyclingState(false, [row.key]);
  const Chevron = open ? ChevronDown : ChevronRight;
  const questions = row.input!.questions;
  return (
    <View style={{ paddingVertical: 3 }}>
      <Pressable
        accessibilityRole="button"
        accessibilityState={{ expanded: open }}
        testID="asked-questions"
        style={[common.row, { minHeight: 42, gap: 8 }]}
        onPress={() => setOpen(!open)}
      >
        <MessageCircleQuestion color={c.muted} size={17} />
        <Text style={{ fontSize: 14, color: c.sub }}>已询问 {questions.length} 个问题</Text>
        <Chevron size={15} color={c.muted} />
      </Pressable>
      {open && (
        <Text
          selectable
          style={[
            common.body,
            { color: c.fg, padding: 12, backgroundColor: c.rail, borderRadius: 13 },
          ]}
        >
          {row.text || questions.map((q) => q.question).join('\n\n')}
        </Text>
      )}
    </View>
  );
}
export const Message = memo(function Message({ row, quote, ws, chat, showAgents }: MessageProps) {
  const c = useColors();
  const scale = textScale[usePreferences().textSize];
  const tools = useTools();
  const images = row.images?.map((image, i) => (
    <ImageTile
      key={row.key + '-' + i}
      {...image}
      threadId={chat.id}
      rpc={ws.client}
      thumbnail={row.kind === 'user'}
    />
  ));
  if (row.agents?.length && chat.id) {
    const first = row.agents[0]!;
    const single = row.agents.length === 1;
    const label = single ? agentName(first) : row.agents.length + ' 个子代理';
    const summary = single ? first.result || row.text : row.text;
    return (
      <Pressable
        accessibilityRole="button"
        testID="agent-event"
        onPress={() => showAgents(single ? first : undefined)}
        style={({ pressed }) => [
          common.row,
          {
            padding: 12,
            marginVertical: 5,
            gap: 10,
            borderRadius: 14,
            backgroundColor: pressed ? c.fill : c.rail,
          },
        ]}
      >
        <Bot size={19} color={c.sub} />
        <View style={[common.fill, { gap: 4 }]}>
          <Text numberOfLines={1} style={{ fontWeight: '500', color: c.fg }}>
            {row.label} · {label}
          </Text>
          {summary ? (
            <Text numberOfLines={2} style={[common.small, { color: c.sub }]}>
              {summary}
            </Text>
          ) : null}
        </View>
        {single && first.status ? (
          <Text style={{ fontSize: 12, color: first.status === 'errored' ? c.red : c.sub }}>
            {agentStatus(first)}
          </Text>
        ) : null}
        <ChevronRight size={15} color={c.muted} />
      </Pressable>
    );
  }
  if (row.kind === 'user')
    return (
      <View
        style={{
          marginTop: row.text ? 16 : 0,
          marginBottom: row.text ? 20 : 0,
          alignItems: 'flex-end',
        }}
      >
        {images}
        {row.text ? (
          <View
            style={{
              maxWidth: '89%',
              paddingVertical: 11,
              paddingHorizontal: 16,
              borderRadius: 21,
              backgroundColor: c.fill,
            }}
          >
            <Text
              selectable
              style={{ fontSize: 16.5 * scale, lineHeight: 24 * scale, color: c.fg }}
            >
              {row.text}
            </Text>
          </View>
        ) : null}
      </View>
    );
  if (row.kind === 'note' || row.kind === 'error')
    return (
      <Text
        selectable
        style={[
          common.small,
          { color: row.kind === 'error' ? c.red : c.muted, marginVertical: 12 },
        ]}
      >
        {row.text}
      </Text>
    );
  if (!['assistant', 'commentary', 'plan'].includes(row.kind))
    return (
      <>
        <Tool row={row} />
        {images}
      </>
    );
  if (row.input && !row.live) return <QuestionHistory row={row} />;
  if (!row.text) return null;
  const plan = row.kind === 'plan';
  return (
    <View
      style={[
        { marginTop: 6, marginBottom: 4 },
        plan ? { borderWidth: 1, borderColor: c.line, borderRadius: 18, padding: 16 } : null,
      ]}
    >
      {plan ? (
        <Text style={{ fontSize: 14, fontWeight: '600', color: c.accent, marginBottom: 9 }}>
          建议计划
        </Text>
      ) : null}
      <Markdown
        text={row.text}
        cwd={chat.snapshot().cwd}
        live={row.live}
        small={row.kind === 'commentary'}
        rpc={ws.client}
        threadId={chat.id}
        messageId={row.kind === 'assistant' ? row.key : undefined}
        codexHome={ws.snapshot().info?.codexHome}
        quote={quote}
        openFile={(path) => tools.files(chat, path)}
        openWeb={(link) => tools.browser(chat, link)}
      />
      {!row.live && row.kind !== 'commentary' ? (
        <View style={[common.row, { marginLeft: -10, gap: 2 }]}>
          <CopyAction row={row} />
          {quote ? (
            <IconButton
              label="引用到侧边会话"
              onPress={() => quote(messageText(row))}
              icon={MessageCirclePlus}
              size={17}
              color={c.muted}
              style={{ width: 38, height: 36 }}
            />
          ) : null}
        </View>
      ) : null}
    </View>
  );
});
