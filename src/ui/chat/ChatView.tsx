import React, { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import {
  Alert,
  Keyboard,
  Pressable,
  ScrollView,
  Text,
  TextInput,
  View,
  useWindowDimensions,
} from 'react-native';
import {
  ArrowUp,
  ArrowUpToLine,
  ChevronDown,
  ChevronLeft,
  Ellipsis,
  GitBranch,
  Plus,
  ListPlus,
  PanelLeft,
  Slash,
  Square,
  SquareTerminal,
  X,
  Zap,
} from 'lucide-react-native';
import { type Chat, summary } from '../../core/chat';
import {
  availableCommands,
  commands,
  matches,
  parse,
  type CommandName,
  type Slash as SlashCommand,
} from '../../core/commands';
import { project, title, supportsSavedSides } from '../../core/history';
import { effortLabel } from '../../core/models';
import { currentMention, withoutMention } from '../../core/resources';
import { AddSheet, AttachmentBar, MentionPicker, pickImage } from './Resources';
import {
  PermissionButton,
  PermissionSheet,
  SideSheet,
  SideSwitcher,
  UsageRing,
  confirmArchive,
} from './ConversationTools';
import { useTools } from '../tools/ToolProvider';
import { userText } from '../../core/timeline';
import type { Workspace } from '../../core/workspace';
import { AgentsSheet } from './Agents';
import type { Agent } from '../../core/agents';
import { Messages } from '../messages/Messages';
import { composerLayout } from './composerLayout';
import { InteractionDock } from './InteractionDock';
import { ModelSheet, StatusSheet, ThreadMenu } from './Prompts';
import {
  Caption,
  Field,
  IconButton,
  NoticeBar,
  Primary,
  Sheet,
  common,
  ios,
  mono,
  useColors,
  useKeyboardHeight,
} from '../parts';

type Props = {
  ws: Workspace;
  chat: Chat;
  back: () => void;
  newChat: () => void;
  terminal: () => void;
  wide: boolean;
  quote: (text: string) => void;
};
type Dialog =
  'agents' | 'menu' | 'model' | 'status' | 'rename' | 'actions' | 'permissions' | 'add' | 'sides';
const commandInfo = new Map<string, (typeof commands)[number]>(
  commands.map((cmd) => [cmd[0], cmd]),
);

function CommandLabel({ name, color }: { name: CommandName; color: string }) {
  return (
    <Text
      numberOfLines={1}
      adjustsFontSizeToFit
      minimumFontScale={0.75}
      style={{ width: 108, fontSize: 14, fontFamily: mono, fontWeight: '500', color }}
    >
      /{name}
    </Text>
  );
}

export function ChatView({ ws, chat, back, newChat, terminal, wide, quote }: Props) {
  const c = useColors(),
    { height } = useWindowDimensions();
  const s = useSyncExternalStore(chat.subscribe, chat.snapshot);
  const keyboard = useKeyboardHeight();
  // Measure the space left by the keyboard, safe area and connection banner.
  // Android's keyboard event may exclude the navigation bar.
  const [available, setAvailable] = useState(height);
  const connection = useSyncExternalStore(ws.subscribe, ws.snapshot);
  const [dialog, setDialog] = useState<Dialog>();
  const [agent, selectAgent] = useState<Agent>();
  const showAgents = React.useCallback((initial?: Agent) => {
    Keyboard.dismiss();
    selectAgent(initial);
    setDialog('agents');
  }, []);
  const tools = useTools();
  const [width, setWidth] = useState(370);
  const [caret, setCaret] = useState(s.draft.length);
  const [focused, setFocused] = useState(false);
  const [selection, select] = useState<{ start: number; end: number }>();
  const [rename, setRename] = useState('');
  const [queue, setQueue] = useState(false);
  const [pickerHidden, setPickerHidden] = useState(false);
  const [inputHeight, setInputHeight] = useState(28);
  const input = useRef<React.ComponentRef<typeof TextInput>>(null);
  const mention =
    focused && !pickerHidden && connection.status === 'ready'
      ? currentMention(s.draft, caret)
      : undefined;
  const { compact, inline, menuHeight, inputLimit } = composerLayout(
    available,
    keyboard > 0,
    !!mention,
  );
  const suggested =
    pickerHidden || mention
      ? []
      : matches(s.draft, chat.isSide, !!s.thread, s.running, chat.temporary);
  useEffect(() => {
    if (selection) {
      const timer = setTimeout(() => select(undefined), 80);
      return () => clearTimeout(timer);
    }
  }, [selection]);
  const runIsQueue = queue && s.running;
  useEffect(() => {
    if (!s.running) setQueue(false);
  }, [s.running]);
  const online = connection.status === 'ready';
  const closed = chat.closed;
  const canAct = online && !closed && !s.loading && !s.busy;
  const trimmed = s.draft.trim();
  const hasMessage = !!trimmed || !!s.attachments.length;
  const close = () => setDialog(undefined);
  const focus = () => requestAnimationFrame(() => input.current?.focus());
  const stop = () => {
    if (canAct) void chat.stop();
  };
  const consume = (text?: string) => {
    if (text !== undefined && chat.snapshot().draft === text) chat.setDraft('');
  };

  function changeAtCursor(value: string, pos: number) {
    chat.setDraft(value);
    setCaret(pos);
    select({ start: pos, end: pos });
    setPickerHidden(false);
    focus();
  }
  function run(command: SlashCommand, typed?: string) {
    if (!canAct) return;
    const { name, arg } = command;
    if (
      !availableCommands(chat.isSide, !!s.thread, s.running, chat.temporary).some(
        (cmd) => cmd[0] === name,
      )
    ) {
      chat.showError(new Error('当前会话暂时无法使用 /' + name + '。'));
      return;
    }
    if (name === 'side' && ws.snapshot().side?.temporary) {
      chat.hint('请先关闭临时侧聊。');
      return;
    }
    chat.clearNotice();
    setPickerHidden(false);
    if (!['compact', 'review', 'goal', 'fork', 'rename', 'stop', 'mention'].includes(name))
      consume(typed);
    switch (name) {
      case 'back':
        ws.closeSide();
        break;
      case 'new':
        Keyboard.dismiss();
        newChat();
        break;
      case 'resume':
        Keyboard.dismiss();
        ws.returnToList();
        break;
      case 'terminal':
        terminal();
        break;
      case 'side': {
        Keyboard.dismiss();
        if (!arg && supportsSavedSides(s.thread) && connection.sides.length) setDialog('sides');
        else {
          const opened = ws.side(arg, undefined, arg ? s.attachments : undefined);
          if (opened && arg)
            for (let i = s.attachments.length - 1; i >= 0; i--) chat.removeAttachment(i);
        }
        break;
      }
      case 'mention': {
        const value = typed !== undefined ? '' : s.draft;
        const position = caret < 0 ? value.length : Math.min(caret, value.length);
        const prefix = value.slice(0, position);
        const marker = prefix && !/\s$/.test(prefix) ? ' @' : '@';
        changeAtCursor(prefix + marker + value.slice(position), position + marker.length);
        break;
      }
      case 'image':
        Keyboard.dismiss();
        void pickImage(chat);
        break;
      case 'files':
        tools.files(chat);
        break;
      case 'browser':
        tools.browser(chat, arg);
        break;
      case 'archive':
        if (s.thread) confirmArchive(ws, s.thread);
        break;
      case 'permissions':
      case 'status':
      case 'model':
        Keyboard.dismiss();
        setDialog(name);
        break;
      case 'plan':
        if (s.running) {
          chat.setDraft(typed ?? s.draft);
          chat.showError(new Error('请等当前轮次结束再切换计划模式。'));
          break;
        }
        if (arg) {
          if (s.mode !== 'plan') chat.togglePlan();
          chat.setDraft(arg);
          void chat.send(arg);
        } else {
          chat.togglePlan();
          focus();
        }
        break;
      case 'fast':
        void ws.toggleFast(chat);
        break;
      case 'stop':
        void chat.stop().then((ok) => {
          if (ok) consume(typed);
        });
        break;
      case 'rename':
        if (!arg) {
          setRename(title(s.thread));
          Keyboard.dismiss();
          setDialog('rename');
          consume(typed);
        } else
          void chat.action(name, arg).then((ok) => {
            if (ok) {
              consume(typed);
              void ws.refreshList();
            }
          });
        break;
      case 'fork':
        Alert.alert('创建分支会话？', '将当前历史复制为一条独立的远端会话。', [
          { text: '取消', style: 'cancel' },
          {
            text: '创建分支',
            onPress: () =>
              void chat.fork().then((result) => {
                if (result) {
                  consume(typed);
                  ws.acceptFork(chat, result);
                }
              }),
          },
        ]);
        break;
      case 'compact':
      case 'review':
      case 'goal': {
        const proceed = () =>
          void chat.action(name, arg).then((ok) => {
            if (ok) consume(typed);
          });
        if (name === 'compact' || (name === 'goal' && arg))
          Alert.alert(
            name === 'compact' ? '压缩上下文？' : '更新会话目标？',
            name === 'compact' ? '会压缩远端当前会话的上下文。' : arg,
            [
              { text: '取消', style: 'cancel' },
              { text: '确认', onPress: proceed },
            ],
          );
        else proceed();
        break;
      }
    }
  }

  function submit() {
    if (!canAct || !hasMessage) return;
    if (trimmed === '/') {
      setPickerHidden(false);
      focus();
      return;
    }
    try {
      const value = parse(s.draft);
      if (typeof value === 'string') void chat.send(value, runIsQueue ? 'queue' : 'steer');
      else run(value, s.draft);
    } catch (error) {
      chat.showError(error);
    }
  }

  function choose(name: CommandName) {
    const cmd = commandInfo.get(name)!;
    if (name === 'goal' || name === 'rename') {
      chat.setDraft('/' + name + ' ');
      focus();
      return;
    }
    if (
      ['permissions', 'archive', 'files', 'browser', 'image', 'mention'].includes(cmd[0]) ||
      cmd[0] === 'side' ||
      cmd[0] === 'back' ||
      cmd[0] === 'terminal' ||
      cmd[0] === 'model' ||
      cmd[0] === 'status' ||
      cmd[0] === 'new' ||
      cmd[0] === 'resume' ||
      cmd[0] === 'plan' ||
      cmd[0] === 'fast'
    ) {
      run({ name, arg: '' }, s.draft);
    } else {
      chat.setDraft('/' + name + ' ');
      focus();
    }
  }
  function closeMenu(name: string) {
    close();
    setTimeout(
      () => {
        if (name === 'paste') void pickImage(chat, true);
        else run({ name: name as CommandName, arg: '' });
      },
      ios ? 285 : 0,
    );
  }
  const mode = s.mode === 'plan';
  const selectedModel = s.model || s.serverModel || '跟随远端';
  const selectedEffort = s.effort ?? (!s.model ? s.serverEffort : undefined);
  return (
    <View
      onLayout={({ nativeEvent: e }) => {
        setWidth(e.layout.width);
        setAvailable(e.layout.height);
      }}
      style={[common.fill, { backgroundColor: c.bg }]}
    >
      {!inline ? (
        <View
          style={[
            common.row,
            {
              paddingHorizontal: 8,
              minHeight: compact ? 42 : 55,
              paddingTop: compact ? 0 : 3,
              gap: 5,
            },
          ]}
        >
          {!wide || chat.isSide ? (
            <IconButton
              icon={chat.isSide ? ChevronLeft : PanelLeft}
              testID={chat.isSide ? 'side-back' : 'back'}
              label={chat.isSide ? '返回主会话' : '会话列表'}
              onPress={back}
            />
          ) : null}
          {wide && !chat.isSide ? <View style={{ width: 12 }} /> : null}
          <Pressable
            onPress={() => setDialog('status')}
            accessibilityRole="button"
            style={[common.fill, { gap: 1, alignItems: wide ? 'flex-start' : 'center' }]}
          >
            <Text
              numberOfLines={1}
              style={{
                fontSize: 16.5,
                lineHeight: 22,
                fontWeight: '600',
                letterSpacing: -0.15,
                color: c.fg,
              }}
            >
              {summary(chat)}
            </Text>
            <Text numberOfLines={1} style={{ fontSize: 12, lineHeight: 17, color: c.muted }}>
              {s.sideOf ? title(s.sideOf) : ws.host.label + ' · ' + project(s.cwd)}
            </Text>
          </Pressable>
          {!chat.isSide && s.thread && supportsSavedSides(s.thread) && !connection.sides.length ? (
            <IconButton
              icon={GitBranch}
              size={19}
              label="侧边会话"
              testID="side-list"
              onPress={() => {
                Keyboard.dismiss();
                setDialog('sides');
              }}
            />
          ) : null}
          {chat.isSide && !chat.temporary ? (
            <IconButton
              icon={GitBranch}
              label="切换侧边会话"
              size={18}
              testID="switch-sides"
              onPress={() => {
                Keyboard.dismiss();
                setDialog('sides');
              }}
            />
          ) : null}
          <IconButton
            icon={Ellipsis}
            label="对话选项"
            testID="chat-options"
            onPress={() => {
              Keyboard.dismiss();
              setDialog('menu');
            }}
          />
        </View>
      ) : null}
      <View style={[common.fill, { width: '100%', maxWidth: 840, alignSelf: 'center' }]}>
        {!chat.isSide && connection.sides.length > 0 && !compact ? (
          <SideSwitcher
            ws={ws}
            open={() => {
              Keyboard.dismiss();
              setDialog('sides');
            }}
          />
        ) : null}
        {chat.temporary && s.rows.length > 0 && !compact ? (
          <View
            style={[common.row, { gap: 7, marginHorizontal: 19, paddingTop: 6, paddingBottom: 7 }]}
          >
            <GitBranch size={14} color={c.sub} />
            <Caption>临时侧聊，断开后不保存</Caption>
          </View>
        ) : null}
        <Messages
          showAgents={showAgents}
          ws={ws}
          state={s}
          chat={chat}
          compact={inline}
          quote={!chat.isSide && s.thread ? quote : undefined}
        />
        <View
          style={{ flexShrink: 1, paddingHorizontal: 13, paddingBottom: 7, paddingTop: 4, gap: 7 }}
        >
          {s.error || s.hint ? (
            <NoticeBar
              text={s.error || s.hint!}
              danger={!!s.error}
              close={() => chat.clearNotice()}
            />
          ) : null}
          {online && !closed ? (
            <InteractionDock chat={chat} state={s} compact={inline || available < 545 || focused} />
          ) : null}
          {s.queue.length && !inline ? (
            <ScrollView style={{ maxHeight: 98 }} keyboardShouldPersistTaps="handled">
              {s.queue.map((item) => (
                <View key={item.id} style={[common.row, { gap: 8, paddingLeft: 12 }]}>
                  <ListPlus size={16} color={c.muted} />
                  <Text numberOfLines={1} style={[common.small, common.fill, { color: c.sub }]}>
                    {userText(item.input)}
                  </Text>
                  <IconButton
                    label="从队列移除"
                    size={16}
                    icon={X}
                    onPress={() => void chat.removeQueued(item.id)}
                  />
                </View>
              ))}
            </ScrollView>
          ) : null}
          {mention ? (
            <MentionPicker
              key={mention.start}
              ws={ws}
              chat={chat}
              maxHeight={menuHeight}
              query={mention.query}
              close={() => setPickerHidden(true)}
              select={(item) => {
                try {
                  chat.attach(item);
                  changeAtCursor(withoutMention(s.draft, mention), mention.start);
                } catch (e) {
                  chat.showError(e);
                }
              }}
            />
          ) : null}
          {suggested.length > 0 ? (
            <View
              style={{
                maxHeight: menuHeight,
                flexShrink: 1,
                borderRadius: 20,
                backgroundColor: c.bg,
                borderColor: c.line,
                borderWidth: 1,
                boxShadow: '0px 3px 14px #0000000b',
                overflow: 'hidden',
              }}
            >
              <ScrollView
                keyboardShouldPersistTaps="always"
                nestedScrollEnabled
                contentContainerStyle={{ padding: 6 }}
              >
                {suggested.map(([name, label, description]) => (
                  <Pressable
                    key={name}
                    accessibilityRole="button"
                    accessibilityLabel={'/' + name + ' ' + label}
                    testID={'cmd-' + name}
                    onPress={() => choose(name)}
                    style={({ pressed }) => [
                      common.row,
                      {
                        gap: 9,
                        paddingHorizontal: 11,
                        paddingVertical: 8,
                        minHeight: 53,
                        borderRadius: 14,
                        backgroundColor: pressed ? c.fill : 'transparent',
                      },
                    ]}
                  >
                    <CommandLabel name={name} color={c.fg} />
                    <View style={common.fill}>
                      <Text
                        style={{ fontSize: 15, lineHeight: 20, fontWeight: '500', color: c.fg }}
                      >
                        {label}
                      </Text>
                      <Text
                        numberOfLines={2}
                        style={{ fontSize: 12, lineHeight: 18, color: c.muted }}
                      >
                        {description}
                      </Text>
                    </View>
                    <ArrowUpToLine size={14} color={c.faint} strokeWidth={1.7} />
                  </Pressable>
                ))}
              </ScrollView>
            </View>
          ) : null}
          {closed ? (
            <Primary label="返回主会话" onPress={back} secondary />
          ) : (
            <View
              style={{
                flexDirection: inline ? 'row' : 'column',
                alignItems: inline ? 'center' : 'stretch',
                borderRadius: 25,
                backgroundColor: c.bg,
                borderWidth: 1,
                borderColor: c.line,
                boxShadow: c.dark ? '0px 2px 12px #0000003b' : '0px 3px 14px #1319230b',
                paddingHorizontal: 7,
                paddingBottom: inline ? 1 : 5,
              }}
            >
              {s.attachments.length > 0 ? (
                <View style={inline ? { maxWidth: Math.min(183, width * 0.3) } : undefined}>
                  <AttachmentBar
                    inline={inline}
                    items={s.attachments}
                    remove={(i) => chat.removeAttachment(i)}
                  />
                </View>
              ) : null}
              {!inline && (mode || s.fast || (s.running && hasMessage)) ? (
                <View style={[common.row, { paddingLeft: 6, paddingTop: 8, gap: 6 }]}>
                  {mode ? (
                    <Pressable
                      onPress={() => chat.togglePlan()}
                      style={[
                        common.row,
                        {
                          borderRadius: 14,
                          gap: 5,
                          paddingHorizontal: 9,
                          paddingVertical: 5,
                          backgroundColor: c.tint,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 13, color: c.accent }}>计划</Text>
                      <X size={13} color={c.accent} />
                    </Pressable>
                  ) : null}
                  {s.fast ? (
                    <Pressable
                      onPress={() => chat.toggleFast()}
                      style={[
                        common.row,
                        {
                          borderRadius: 14,
                          gap: 4,
                          paddingHorizontal: 9,
                          paddingVertical: 5,
                          backgroundColor: c.fill,
                        },
                      ]}
                    >
                      <Zap size={12} color={c.sub} />
                      <Text style={{ fontSize: 13, color: c.sub }}>快速</Text>
                      <X size={13} color={c.sub} />
                    </Pressable>
                  ) : null}
                  {s.running && hasMessage ? (
                    <Pressable
                      onPress={() => setQueue(!queue)}
                      style={[
                        common.row,
                        {
                          gap: 5,
                          backgroundColor: c.fill,
                          borderRadius: 13,
                          paddingVertical: 5,
                          paddingHorizontal: 9,
                        },
                      ]}
                    >
                      <Text style={{ fontSize: 13, color: c.sub }}>
                        {runIsQueue ? '排到下一轮' : '追加到当前轮'}
                      </Text>
                      <ChevronDown size={12} color={c.muted} />
                    </Pressable>
                  ) : null}
                </View>
              ) : null}
              <TextInput
                ref={input}
                testID={chat.isSide ? 'side-input' : 'composer'}
                accessibilityLabel="输入消息"
                value={s.draft}
                selection={selection}
                onFocus={() => setFocused(true)}
                onBlur={() => setFocused(false)}
                onSelectionChange={({ nativeEvent: e }) =>
                  setCaret(e.selection.start === e.selection.end ? e.selection.end : -1)
                }
                disableFullscreenUI
                multiline
                autoCapitalize="sentences"
                autoCorrect={false}
                autoFocus={!s.thread && (!chat.isSide || !s.busy)}
                editable={!s.busy || !online}
                placeholder={
                  chat.isSide
                    ? '向侧边会话提问'
                    : s.running
                      ? '补充指令…'
                      : mode
                        ? '描述你想规划的任务…'
                        : '给 Codex 发消息…'
                }
                placeholderTextColor={c.muted}
                onChangeText={(value) => {
                  select(undefined);
                  chat.setDraft(value);
                  setCaret(value.length);
                  setPickerHidden(false);
                }}
                onContentSizeChange={(event) =>
                  setInputHeight(Math.round(event.nativeEvent.contentSize.height))
                }
                style={{
                  flex: inline ? 1 : undefined,
                  color: c.fg,
                  fontSize: 16.5,
                  lineHeight: 23,
                  minHeight: 30,
                  height: Math.max(30, Math.min(inputHeight, inputLimit)),
                  marginTop: compact ? 4 : 11,
                  marginBottom: compact ? 0 : 4,
                  padding: 0,
                  paddingTop: 2,
                  paddingBottom: 3,
                  marginHorizontal: 10,
                  textAlignVertical: 'top',
                }}
                keyboardAppearance={c.dark ? 'dark' : 'light'}
                selectionColor={c.accent}
              />
              <View style={[common.row, { gap: 0 }]}>
                {!inline ? (
                  <IconButton
                    icon={Plus}
                    label="添加与工具"
                    testID={chat.isSide ? 'side-add' : 'add'}
                    color={c.sub}
                    size={21}
                    style={{ width: 36, height: 42 }}
                    onPress={() => {
                      Keyboard.dismiss();
                      setDialog('add');
                    }}
                  />
                ) : null}
                <IconButton
                  label={suggested.length ? '收起指令' : '斜杠指令'}
                  testID="slash"
                  size={17}
                  icon={suggested.length ? X : Slash}
                  color={c.sub}
                  style={{ width: 35, height: 42 }}
                  onPress={() => {
                    if (suggested.length) {
                      if (trimmed === '/') chat.setDraft('');
                      else setPickerHidden(true);
                    } else if (
                      trimmed &&
                      matches(s.draft, chat.isSide, !!s.thread, s.running, chat.temporary).length
                    ) {
                      setPickerHidden(false);
                    } else if (trimmed) {
                      Keyboard.dismiss();
                      setDialog('actions');
                      return;
                    } else {
                      chat.setDraft('/');
                      setPickerHidden(false);
                    }
                    focus();
                  }}
                />
                {!inline && width >= 400 ? (
                  <IconButton
                    label="交互式终端"
                    icon={SquareTerminal}
                    size={19}
                    color={c.sub}
                    style={{ width: 38, height: 42 }}
                    onPress={terminal}
                    disabled={!online && connection.status !== 'terminal'}
                  />
                ) : null}
                {!inline ? (
                  <>
                    <PermissionButton
                      chat={chat}
                      state={s}
                      open={() => {
                        Keyboard.dismiss();
                        setDialog('permissions');
                      }}
                      showLabel={width >= 500}
                    />
                    <View style={{ flex: 1 }} />
                    <UsageRing
                      state={s}
                      open={() => {
                        Keyboard.dismiss();
                        setDialog('status');
                      }}
                    />
                    <Pressable
                      disabled={!online}
                      accessibilityRole="button"
                      testID="select-model"
                      accessibilityLabel={
                        '选择模型，' + selectedModel + '，' + effortLabel(selectedEffort)
                      }
                      onPress={() => {
                        Keyboard.dismiss();
                        setDialog('model');
                      }}
                      style={[
                        common.row,
                        {
                          maxWidth: '44%',
                          flexShrink: 1,
                          minWidth: 28,
                          paddingHorizontal: 7,
                          minHeight: 42,
                          gap: 4,
                          marginRight: 4,
                        },
                      ]}
                    >
                      <Text
                        style={{ fontSize: 13.5, color: c.sub, fontWeight: '500', flexShrink: 1 }}
                        numberOfLines={1}
                      >
                        {selectedModel}
                        {selectedEffort ? ' · ' + effortLabel(selectedEffort) : ''}
                      </Text>
                      <ChevronDown size={14} color={c.sub} />
                    </Pressable>
                  </>
                ) : null}
                {s.running ? (
                  <IconButton
                    icon={Square}
                    label="停止"
                    testID="stop"
                    filled={!hasMessage}
                    size={15}
                    disabled={!canAct || !s.turnId}
                    onPress={stop}
                    style={{ width: 37, height: 37, marginRight: 3 }}
                  />
                ) : null}
                {!s.running || hasMessage ? (
                  <IconButton
                    icon={runIsQueue ? ListPlus : ArrowUp}
                    label={runIsQueue ? '排入队列' : s.running ? '追加指令' : '发送'}
                    testID={chat.isSide ? 'side-send' : 'send'}
                    filled
                    size={22}
                    disabled={!canAct || !hasMessage}
                    onPress={submit}
                    style={{ width: 37, height: 37, marginRight: 1 }}
                  />
                ) : null}
              </View>
            </View>
          )}
        </View>
      </View>
      {dialog === 'permissions' ? <PermissionSheet chat={chat} close={close} /> : null}
      {dialog === 'add' ? <AddSheet close={close} run={closeMenu} /> : null}
      {dialog === 'agents' && chat.id ? (
        <AgentsSheet
          key={chat.id}
          parent={chat.id}
          rows={s.rows}
          rpc={online ? ws.client : undefined}
          initial={agent}
          close={close}
        />
      ) : null}
      {dialog === 'sides' ? <SideSheet ws={ws} close={close} /> : null}
      {dialog === 'status' ? <StatusSheet ws={ws} s={s} close={close} /> : null}
      {dialog === 'model' ? <ModelSheet ws={ws} chat={chat} close={close} /> : null}
      {dialog === 'rename' ? (
        <Sheet
          title="重命名会话"
          close={close}
          footer={
            <Primary
              label="保存"
              disabled={!rename.trim()}
              onPress={() => {
                close();
                run({ name: 'rename', arg: rename.trim() });
              }}
            />
          }
        >
          <Field label="会话标题" autoFocus value={rename} onChangeText={setRename} />
        </Sheet>
      ) : null}
      {dialog === 'menu' ? (
        <ThreadMenu
          agents={() => showAgents()}
          chat={chat}
          close={close}
          run={closeMenu}
          terminal={() => closeMenu('terminal')}
        />
      ) : null}
      {dialog === 'actions' ? (
        <Sheet title="指令" close={close}>
          {availableCommands(chat.isSide, !!chat.id, s.running, chat.temporary).map(
            ([name, label]) => (
              <Pressable
                key={name}
                accessibilityRole="button"
                style={[common.row, { gap: 12, minHeight: 46 }]}
                onPress={() => closeMenu(name)}
              >
                <CommandLabel name={name} color={c.sub} />
                <Text style={{ fontSize: 16, color: c.fg }}>{label}</Text>
              </Pressable>
            ),
          )}
        </Sheet>
      ) : null}
    </View>
  );
}
