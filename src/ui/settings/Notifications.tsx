import { useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Alert, Linking, Text, View } from 'react-native';
import { Bell } from 'lucide-react-native';
import * as Clipboard from 'expo-clipboard';
import { randomUUID } from 'expo-crypto';
import type { Sessions } from '../../core/sessions';
import type { Workspace } from '../../core/workspace';
import {
  barkKey,
  hooksReady,
  notifyError,
  type NotifyRequest,
  type Service,
} from '../../core/notifications';
import { message } from '../../core/transport';
import {
  Action,
  Caption,
  Choose,
  Field,
  MenuRow,
  NoticeBar,
  Primary,
  Rule,
  Sheet,
  common,
  ios,
  useColors,
} from '../parts';
import { SettingsGroup } from './Rows';

export function Notifications({
  sessions,
  openTerminal,
}: {
  sessions: Sessions;
  openTerminal: (target: Workspace) => void;
}) {
  const { connections } = useSyncExternalStore(sessions.subscribe, sessions.snapshot);
  const [selected, select] = useState<Workspace>();
  return (
    <SettingsGroup title="锁屏通知">
      {!connections.length ? (
        <View style={{ padding: 14 }}>
          <Caption>连接主机后，可通过 ntfy 或 Bark 接收结束和审批提醒。</Caption>
        </View>
      ) : null}
      {connections.map((ws) => (
        <MenuRow
          key={ws.sessionKey}
          icon={Bell}
          title={ws.host.label}
          subtitle="本轮结束和审批请求 · ntfy / Bark"
          testID={'notifications-' + ws.sessionKey}
          onPress={() => select(ws)}
          disabled={ws.snapshot().status !== 'ready'}
        />
      ))}
      {selected && connections.includes(selected) ? (
        <NotificationSheet
          key={selected.sessionKey}
          ws={selected}
          terminal={() => openTerminal(selected)}
          close={() => select(undefined)}
        />
      ) : null}
    </SettingsGroup>
  );
}

const newTopic = () => 'argus-' + randomUUID().replaceAll('-', '');
type Current = Service | 'partial' | 'off';
function NotificationSheet({
  ws,
  close,
  terminal,
}: {
  ws: Workspace;
  close: () => void;
  terminal: () => void;
}) {
  const c = useColors();
  const state = useSyncExternalStore(ws.subscribe, ws.snapshot);
  const client = state.status === 'ready' ? ws.client : undefined;
  const home = state.info?.codexHome;
  const [service, choose] = useState<Service>(ios ? 'bark' : 'ntfy');
  const [topic, setTopic] = useState(newTopic);
  const [bark, edit] = useState('');
  const [current, setCurrent] = useState<Current>();
  const [busy, setBusy] = useState(false);
  const [error, fail] = useState('');
  const [notice, show] = useState('');
  const [trusted, setTrusted] = useState(false);
  const [refresh, reload] = useState(0);
  const serial = useRef(0);

  useEffect(() => {
    const id = ++serial.current;
    setBusy(false);
    setCurrent(undefined);
    setTrusted(false);
    if (!client || !home) return;
    fail('');
    setBusy(true);
    void client
      .notify({ action: 'status', home })
      .then(async (code) => {
        if (id !== serial.current) return;
        if (code !== 'ntfy' && code !== 'bark' && code !== 'off' && code !== 'partial')
          throw new Error(notifyError(code));
        setCurrent(code);
        if (code === 'bark' || code === 'ntfy') {
          const ready = await hooksReady(client, home).catch(() => false);
          if (id === serial.current) setTrusted(ready);
        }
      })
      .catch((e) => {
        if (id === serial.current) fail(message(e));
      })
      .finally(() => {
        if (id === serial.current) setBusy(false);
      });
    return () => {
      serial.current++;
    };
  }, [client, home, refresh]);

  async function perform(request: NotifyRequest) {
    if (!client || client !== ws.client || busy || !home) return;
    const id = ++serial.current;
    setBusy(true);
    fail('');
    show('');
    try {
      const code = await client.notify(request);
      if (id !== serial.current) return;
      if (code === 'installed' && request.action === 'enable') {
        edit('');
        setCurrent(request.service);
        show('推送服务已接受测试通知。请检查手机，再确认钩子授权。');
        const ready = await hooksReady(client, home).catch(() => false);
        if (id === serial.current) setTrusted(ready);
      } else if (request.action === 'topic' && /^topic:argus-[a-f0-9]{32}$/.test(code)) {
        await Clipboard.setStringAsync(code.slice('topic:'.length));
        if (id === serial.current) show('当前主题已复制，可在 ntfy 中订阅。请勿公开分享。');
      } else if (code === 'off') {
        setTopic(newTopic());
        setCurrent('off');
        setTrusted(false);
        show('已停用。');
      } else if (code === 'sent') show('推送服务已接受测试通知。');
      else throw new Error(notifyError(code));
    } catch (e) {
      if (id === serial.current) fail(message(e));
    } finally {
      if (id === serial.current) setBusy(false);
    }
  }
  async function copy() {
    try {
      await Clipboard.setStringAsync(topic);
      show('主题已复制，请在 ntfy 添加订阅后回到这里。');
    } catch {
      fail('无法复制，请长按主题手动复制。');
    }
  }
  if (state.status === 'paused') return null;
  const key = service === 'ntfy' ? topic : barkKey(bark);
  return (
    <Sheet title={'锁屏通知 · ' + ws.host.label} close={close} disabled={busy}>
      <View style={{ gap: 14, paddingVertical: 8 }}>
        {!client || !home ? <Caption>请先连接支持共享服务的 Codex 主机。</Caption> : null}
        {busy ? <ActivityIndicator color={c.muted} /> : null}
        {current === 'off' && home ? (
          <>
            <Choose
              label="接收方式"
              value={service}
              options={[
                { label: 'ntfy', value: 'ntfy' },
                { label: 'Bark', value: 'bark' },
              ]}
              disabled={busy}
              onChange={(value) => {
                choose(value as Service);
                show('');
                fail('');
              }}
            />
            {service === 'ntfy' ? (
              <>
                <Caption>
                  先在 ntfy 订阅下方随机主题。知道主题名的人都能读写消息，请妥善保管。
                </Caption>
                <Text selectable style={[common.body, { color: c.fg }]}>
                  {topic}
                </Text>
                {!ios ? (
                  <Primary
                    label="打开 ntfy 订阅"
                    disabled={busy}
                    onPress={() =>
                      void Linking.openURL('ntfy://ntfy.sh/' + topic + '?display=Argus').catch(
                        () => void copy(),
                      )
                    }
                  />
                ) : null}
                <Action label="复制主题" disabled={busy} onPress={() => void copy()} />
              </>
            ) : (
              <>
                <Field
                  label="Bark 推送地址或设备密钥"
                  value={bark}
                  placeholder="https://api.day.app/…"
                  secureTextEntry
                  maxLength={1024}
                  editable={!busy}
                  onChangeText={edit}
                />
                <Caption>
                  {bark && !key
                    ? '请使用 api.day.app 的完整推送地址或设备密钥。'
                    : '从 iPhone 的 Bark 复制推送地址，粘贴到这里。'}
                </Caption>
              </>
            )}
            <Rule />
            <Caption>首次安装后，在远端终端用 Codex 的 /hooks 审核两项通知权限。</Caption>
            <Caption>
              将通过 SSH 在这台主机的 Codex
              用户目录安装两个异步钩子并保存推送配置，适用于该账号的所有会话。仅发送固定提醒，不包含对话或命令。需要
              Python 3。
            </Caption>
            <Primary
              testID="enable-notifications"
              label="发送测试并安装"
              disabled={busy || !key}
              onPress={() => void perform({ action: 'enable', home, service, key })}
            />
          </>
        ) : null}
        {current && current !== 'off' && home ? (
          <>
            <Text style={[common.title, { color: c.fg }]}>
              {current === 'partial' ? '通知配置不完整' : current === 'ntfy' ? 'ntfy' : 'Bark'}
            </Text>
            {current === 'partial' ? (
              <Caption>请停用后重新配置。</Caption>
            ) : (
              <>
                <NoticeBar
                  text={
                    trusted
                      ? '两个钩子已启用。本轮结束或请求审批时会发送提醒。'
                      : '还未确认授权。打开终端，运行 codex，输入 /hooks。核对并信任指向 argus-notify/notify.py 的 Stop 和 PermissionRequest，然后回到这里刷新。'
                  }
                />
                {!trusted ? (
                  <Primary
                    label="打开这台主机的终端"
                    disabled={busy || !client}
                    onPress={terminal}
                  />
                ) : null}
                {current === 'ntfy' ? (
                  <Action
                    label="复制当前主题"
                    disabled={busy}
                    onPress={() => void perform({ action: 'topic', home })}
                  />
                ) : null}
                <Caption>提醒由远端发送，断开 SSH 后仍有效。请回到 Argus 核对和处理审批。</Caption>
                <Primary
                  label="发送测试通知"
                  secondary
                  disabled={busy}
                  onPress={() => void perform({ action: 'test', home })}
                />
              </>
            )}
            <Action
              label="停用并移除配置"
              disabled={busy}
              onPress={() =>
                Alert.alert(
                  '停用此主机的通知？',
                  '会删除该账号的 Argus 通知配置，其他设备也将停止接收。',
                  [
                    { text: '取消', style: 'cancel' },
                    {
                      text: '停用',
                      style: 'destructive',
                      onPress: () => void perform({ action: 'disable', home }),
                    },
                  ],
                )
              }
            />
          </>
        ) : null}
        {notice ? <NoticeBar text={notice} /> : null}
        {error ? <NoticeBar text={error} danger /> : null}
        {client && home ? (
          <Action
            plain
            label="刷新状态"
            disabled={busy}
            onPress={() => {
              show('');
              reload((n) => n + 1);
            }}
          />
        ) : null}
      </View>
    </Sheet>
  );
}
