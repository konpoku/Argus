import {
  useRef,
  useImperativeHandle,
  type Ref,
  useCallback,
  useEffect,
  useState,
  useSyncExternalStore,
} from 'react';
import {
  AppState,
  Appearance,
  BackHandler,
  Keyboard,
  KeyboardAvoidingView,
  StyleSheet,
  Text,
  View,
  useWindowDimensions,
} from 'react-native';
import { SafeAreaProvider, useSafeAreaInsets } from 'react-native-safe-area-context';
import { StatusBar } from 'expo-status-bar';
import { NavigationBar } from 'expo-navigation-bar';
import { MessageSquareText, Monitor, SquarePen } from 'lucide-react-native';
import { type Workspace } from './core/workspace';
import { ChatView } from './ui/chat/ChatView';
import { Sessions } from './core/sessions';
import { addNetworkStateListener, getNetworkStateAsync } from 'expo-network';
import { watchNetwork } from './core/network';
import { hosts, preferences } from './platform/native';
import { Connections } from './ui/settings/Connections';
import { Settings } from './ui/settings/Settings';
import { NewChat } from './ui/sidebar/NewChat';
import { Threads } from './ui/sidebar/Threads';
import { canChat, online } from './ui/HostPicker';
import {
  Action,
  Caption,
  NoticeBar,
  Primary,
  common,
  useColors,
  useKeyboardHeight,
  usePreferences,
} from './ui/parts';
import { clearAbandonedExports } from './platform/export';
import { pruneImages } from './platform/imageStore';
import { DownloadProvider, DownloadProgress } from './ui/tools/Download';
import { ToolProvider } from './ui/tools/ToolProvider';
import { Terminal } from './terminal/Terminal';

type RemoteProps = {
  terminalRef: Ref<(target: Workspace) => void>;
  sessions: Sessions;
  ws: Workspace;
  settings: () => void;
  manage: () => void;
  covered: boolean;
};
function Remote({ sessions, ws, manage, settings, covered, terminalRef }: RemoteProps) {
  const { width } = useWindowDimensions();
  const safe = useSafeAreaInsets();
  const keyboard = useKeyboardHeight();
  const c = useColors();
  const s = useSyncExternalStore(ws.subscribe, ws.snapshot);
  const { connections } = sessions.snapshot();
  const chatHosts = connections.filter(canChat);
  const preferred = canChat(ws) ? ws : chatHosts[0];
  const terminalHost = online(ws) ? ws : connections.find(online);
  const [newChat, setNew] = useState<{ ws: Workspace; cwd?: string }>();
  const [shells, setShells] = useState(() => new Set<number>());
  const [visible, setVisible] = useState<number>();
  const shellVisible = connections.some((item) => item.sessionKey === visible);
  const wide = width - safe.left - safe.right >= 780;
  const showList = !s.main || (wide && (!s.side || width >= 1150));
  const showMain = !!s.main && (!s.side || wide);
  const hasSide = !!s.side;
  const openTerminal = useCallback((target: Workspace) => {
    Keyboard.dismiss();
    setShells((old) => new Set(old).add(target.sessionKey));
    setVisible(target.sessionKey);
  }, []);
  useImperativeHandle(terminalRef, () => openTerminal, [openTerminal]);
  const create = useCallback((target: Workspace, cwd?: string) => {
    Keyboard.dismiss();
    setNew({ ws: target, cwd });
  }, []);
  const newDialog = useCallback(() => create(ws), [ws, create]);
  const quote = useCallback(
    (text: string) => {
      ws.side()?.setDraft('> ' + text.trim().split('\n').join('\n> ') + '\n\n');
    },
    [ws],
  );

  useEffect(() => {
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      if (covered) return false;
      if (shellVisible) setVisible(undefined);
      else if (s.side) ws.closeSide();
      else if (s.main) ws.returnToList();
      else manage();
      return true;
    });
    return () => listener.remove();
  }, [ws, covered, shellVisible, s.main, s.side, manage]);
  const props = { ws, newChat: newDialog, terminal: () => openTerminal(ws), wide, quote };
  return (
    <View style={[common.fill, { backgroundColor: shellVisible ? '#121417' : c.bg }]}>
      <StatusBar style={shellVisible ? 'light' : 'auto'} />
      <NavigationBar style={shellVisible ? 'light' : 'auto'} />
      <KeyboardAvoidingView
        style={[
          common.fill,
          { paddingTop: safe.top, paddingLeft: safe.left, paddingRight: safe.right },
        ]}
        behavior="padding"
      >
        <View style={[common.fill, { marginBottom: keyboard ? 0 : Math.max(safe.bottom, 5) }]}>
          <View
            style={common.fill}
            accessibilityElementsHidden={shellVisible}
            importantForAccessibility={shellVisible ? 'no-hide-descendants' : 'auto'}
          >
            {s.status === 'terminal' && !showList ? (
              <View style={{ marginHorizontal: 12, marginVertical: 5 }}>
                <NoticeBar
                  text={s.error || '当前仅 SSH 已连接。'}
                  action={<Action label="重试" onPress={() => ws.retryNow()} />}
                />
              </View>
            ) : null}
            {!showList && !online(ws) && s.status !== 'paused' ? (
              <View style={{ marginHorizontal: 12, marginVertical: 5 }}>
                <NoticeBar
                  danger={s.status === 'offline'}
                  text={s.status === 'offline' ? s.error || '已断开连接' : '正在重新连接…'}
                  action={
                    s.status === 'offline' ? (
                      <Action label="重连" onPress={() => ws.retryNow()} />
                    ) : (
                      <Action label="连接" onPress={manage} />
                    )
                  }
                />
              </View>
            ) : null}
            <View style={[common.row, common.fill, { alignItems: 'stretch' }]}>
              {/* Keep the list's measured viewport, scroll position and open groups on phones. */}
              <View
                pointerEvents={showList ? 'auto' : 'none'}
                accessibilityElementsHidden={!showList}
                importantForAccessibility={showList ? 'auto' : 'no-hide-descendants'}
                style={
                  !showList
                    ? [StyleSheet.absoluteFill, { opacity: 0 }]
                    : wide
                      ? {
                          width: Math.min(320, width * 0.34),
                          borderRightColor: c.line,
                          borderRightWidth: StyleSheet.hairlineWidth,
                        }
                      : common.fill
                }
              >
                <Threads
                  ws={ws}
                  connect={manage}
                  newChat={create}
                  preferred={preferred}
                  sessions={sessions}
                  settings={settings}
                  terminal={openTerminal}
                  wide={wide}
                />
              </View>
              {showMain && s.main ? (
                <ChatView
                  {...props}
                  key={ws.sessionKey + ':' + s.main.viewId}
                  chat={s.main}
                  back={() => ws.returnToList()}
                />
              ) : null}
              {hasSide && s.side ? (
                <View
                  style={[
                    common.fill,
                    wide ? { borderLeftWidth: 1, borderLeftColor: c.line } : null,
                  ]}
                >
                  <ChatView
                    {...props}
                    key={ws.sessionKey + ':' + s.side.viewId}
                    chat={s.side}
                    back={() => ws.closeSide()}
                  />
                </View>
              ) : null}
              {wide && !s.main ? (
                <View style={[common.center, common.fill, { gap: 15, padding: 26 }]}>
                  {preferred ? (
                    <>
                      <MessageSquareText size={34} color={c.muted} strokeWidth={1.6} />
                      <Text style={[common.title, { color: c.fg }]}>从左侧选择会话</Text>
                      <Primary icon={SquarePen} label="新对话" onPress={() => create(preferred)} />
                    </>
                  ) : (
                    <>
                      <Monitor size={34} color={c.muted} />
                      <Caption>{terminalHost ? '仅 SSH 已连接' : '暂时没有可用的连接'}</Caption>
                      {terminalHost ? (
                        <Primary
                          label={'打开终端 · ' + terminalHost.host.label}
                          onPress={() => openTerminal(terminalHost)}
                        />
                      ) : (
                        <Primary label="管理连接" onPress={manage} />
                      )}
                    </>
                  )}
                </View>
              ) : null}
            </View>
          </View>
          {connections.map((target) =>
            shells.has(target.sessionKey) ? (
              <Terminal
                key={target.sessionKey}
                ws={target}
                visible={visible === target.sessionKey}
                hide={() => setVisible(undefined)}
                close={() => {
                  setVisible(undefined);
                  setShells((prev) => {
                    const next = new Set(prev);
                    next.delete(target.sessionKey);
                    return next;
                  });
                }}
              />
            ) : null,
          )}
          {newChat ? (
            <NewChat
              key={newChat.ws.sessionKey}
              {...newChat}
              hosts={chatHosts}
              changeHost={create}
              onStart={() => sessions.focus(newChat.ws)}
              close={() => setNew(undefined)}
            />
          ) : null}
        </View>
      </KeyboardAvoidingView>
    </View>
  );
}

function Root() {
  const terminalRef = useRef<((target: Workspace) => void) | null>(null);
  const [sessions] = useState(() => new Sessions(hosts));
  const { current } = useSyncExternalStore(sessions.subscribe, sessions.snapshot);
  const [managing, setManaging] = useState(false);
  const [settings, setSettings] = useState(false);
  const [background, setBackground] = useState(false);
  const { appearance } = usePreferences();
  const c = useColors();
  useEffect(() => Appearance.setColorScheme(appearance), [appearance]);
  useEffect(() => {
    void preferences.load().catch(() => {});
    clearAbandonedExports();
    pruneImages();
    const stopWatching = watchNetwork(addNetworkStateListener, getNetworkStateAsync, () => {
      for (const ws of sessions.snapshot().connections) void ws.networkRestored();
    });
    const listener = AppState.addEventListener('change', (next) => {
      if (next === 'background') {
        setBackground(true);
        sessions.suspend();
      } else if (next === 'active') {
        setBackground(false);
        sessions.foreground();
      }
    });
    return () => {
      listener.remove();
      stopWatching();
      sessions.dispose();
    };
  }, [sessions]);
  useEffect(() => {
    if (!managing || settings || !current) return;
    const listener = BackHandler.addEventListener('hardwareBackPress', () => {
      setManaging(false);
      return true;
    });
    return () => listener.remove();
  }, [managing, settings, current]);
  const manage = useCallback(() => {
    Keyboard.dismiss();
    setManaging(true);
  }, []);
  const configure = useCallback(() => {
    Keyboard.dismiss();
    setSettings(true);
  }, []);
  const covered = managing || settings || background;
  return (
    <View style={[common.fill, { backgroundColor: c.bg }]}>
      <StatusBar style="auto" />
      <NavigationBar style="auto" />
      {current ? (
        <View
          style={common.fill}
          accessibilityElementsHidden={covered}
          importantForAccessibility={covered ? 'no-hide-descendants' : 'auto'}
        >
          <DownloadProvider ws={current}>
            <ToolProvider ws={current}>
              <Remote
                terminalRef={terminalRef}
                sessions={sessions}
                ws={current}
                manage={manage}
                settings={configure}
                covered={covered}
              />
            </ToolProvider>
            <DownloadProgress floating />
          </DownloadProvider>
        </View>
      ) : null}
      {settings ? (
        <View style={StyleSheet.absoluteFill} accessibilityViewIsModal>
          <Settings
            sessions={sessions}
            close={() => setSettings(false)}
            openTerminal={(target) => {
              if (!sessions.snapshot().connections.includes(target)) return;
              setManaging(false);
              setSettings(false);
              terminalRef.current?.(target);
            }}
          />
        </View>
      ) : !current || managing ? (
        <View style={StyleSheet.absoluteFill} accessibilityViewIsModal>
          <Connections sessions={sessions} settings={configure} setVisible={setManaging} />
        </View>
      ) : null}
      {background ? (
        <View style={[StyleSheet.absoluteFill, common.center, { backgroundColor: c.bg }]}>
          <Text style={[common.title, { color: c.fg }]}>Argus</Text>
        </View>
      ) : null}
    </View>
  );
}

export default function App() {
  return (
    <SafeAreaProvider>
      <Root />
    </SafeAreaProvider>
  );
}
