import { Fragment, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { ActivityIndicator, Alert, Image, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft, Plus, ScanLine, Settings2 } from 'lucide-react-native';
import * as Crypto from 'expo-crypto';
import { Workspace } from '../../core/workspace';
import type { Sessions } from '../../core/sessions';
import { login, sameService, type Credential, type Host } from '../../core/hosts';
import { message } from '../../core/transport';
import { dial, hosts } from '../../platform/native';
import { clearImages, imageStore } from '../../platform/imageStore';
import { Action, IconButton, NoticeBar, Primary, Rule, common, useColors } from '../parts';
import { online } from '../HostPicker';
import { ConnectionRow } from './ConnectionRow';
import { SettingsGroup } from './Rows';
import { PairDevice } from './PairDevice';
import { HostForm, type FormData } from './HostForm';
import { allowDisconnect } from './disconnect';

type Props = { sessions: Sessions; settings: () => void; setVisible: (visible: boolean) => void };

export function Connections({ sessions, settings, setVisible }: Props) {
  const { current, connections } = useSyncExternalStore(sessions.subscribe, sessions.snapshot);
  const c = useColors(),
    safe = useSafeAreaInsets();
  const [items, setItems] = useState<Host[]>(),
    [form, setForm] = useState<FormData & { inline?: boolean }>();
  const [error, setError] = useState(''),
    [busy, setBusy] = useState('');
  const [pairing, setPairing] = useState(false);
  const [temporary, setTemporary] = useState(false);
  const controller = useRef<AbortController | undefined>(undefined);

  async function reload() {
    setError('');
    try {
      setItems(await hosts.list());
      setTemporary(false);
    } catch (err) {
      setItems([]);
      setTemporary(true);
      const code = (err as { code?: string })?.code;
      setError(
        '无法读取本机凭据' + (code ? '（' + code + '）' : '') + '。可解锁后重试，或仅连接这一次。',
      );
    }
  }
  useEffect(() => {
    void reload();
    return () => controller.current?.abort();
  }, []);
  const cancel = () => {
    controller.current?.abort();
    controller.current = undefined;
    setBusy('');
  };
  async function disconnect(ws: Workspace) {
    if (await allowDisconnect(ws)) sessions.disconnect(ws);
  }
  async function clearMedia(host: Host) {
    sessions.find(host.id)?.media.clear();
    await clearImages(host.id);
  }
  function discardChangedHost(next: Host) {
    const before = items?.find((h) => h.id === next.id);
    if (before && !sameService(before, next)) void clearMedia(before).catch(() => {});
  }
  async function connect(
    host: Host,
    secret: Credential,
    remember: boolean,
    signal: AbortSignal,
    { alreadySaved = false, inline = false } = {},
  ) {
    if (
      host.disabled ||
      signal.aborted ||
      !(await allowDisconnect(sessions.find(host.id))) ||
      signal.aborted
    )
      return;
    const previous = items?.find((h) => sameService(h, host));
    const profile = { ...host, pins: previous?.pins };
    const ws = new Workspace(profile, () => dial(login(profile, secret)), Crypto.randomUUID);
    const abort = () => ws.dispose();
    signal.addEventListener('abort', abort);
    try {
      const result = await ws.open();
      if (!result || signal.aborted) return;
      let persisted = !temporary && !!alreadySaved;
      if (!temporary && !alreadySaved) {
        try {
          const saved = await hosts.save(host, remember, secret);
          if (signal.aborted) return;
          Object.assign(
            profile,
            saved.find((h) => h.id === host.id),
          );
          discardChangedHost(profile);
          persisted = true;
          setItems(saved);
        } catch {
          if (signal.aborted) return;
          Alert.alert(
            '仅本次连接',
            'SSH 已连接。本机凭据库暂时无法保存这次修改，原有连接设置会保留。',
          );
        }
      }
      if (persisted) {
        ws.media.store = imageStore(profile);
        ws.catalogs.bind(hosts);
      }
      signal.removeEventListener('abort', abort);
      controller.current = undefined;
      setForm(undefined);
      sessions.add(ws);
      // The trailing button manages connections in place. Tapping the row
      // opens its conversations and makes that host the composer target.
      if (inline && current) sessions.focus(current);
      setVisible(inline);
    } catch (err) {
      ws.dispose();
      throw err;
    } finally {
      signal.removeEventListener('abort', abort);
    }
  }

  async function open(host: Host, inline = false) {
    if (busy || host.disabled) return;
    const existing = sessions.find(host.id);
    if (existing) {
      if (existing.snapshot().status === 'offline') existing.retryNow();
      sessions.focus(existing);
      setVisible(false);
      return;
    }
    setError('');
    const run = new AbortController();
    controller.current = run;
    setBusy(host.id);
    try {
      const saved = await hosts.getCredential(host);
      if (run.signal.aborted) return;
      if (!saved) {
        setForm({ host, loginOnly: true, inline });
        return;
      }
      await connect(host, saved, true, run.signal, { alreadySaved: true, inline });
    } catch (err) {
      if (!run.signal.aborted) setError(message(err));
    } finally {
      if (!run.signal.aborted) setBusy('');
    }
  }
  function remove(host: Host) {
    Alert.alert(
      '移除「' + host.label + '」？',
      '将删除本机保存的连接、凭据和媒体缓存。远端会话会保留。' +
        (sessions.find(host.id)?.terminalOpen ? '当前终端也会被关闭。' : ''),
      [
        { text: '取消', style: 'cancel' },
        {
          text: '移除',
          style: 'destructive',
          onPress: () => {
            void hosts
              .remove(host.id)
              .then((next) => {
                void clearMedia(host).catch(() => setError('未能完全清除本机图片缓存。'));
                setItems(next);
                setForm(undefined);
                const target = sessions.find(host.id);
                if (target) sessions.disconnect(target);
              })
              .catch((err) => setError(message(err)));
          },
        },
      ],
    );
  }

  const count = connections.filter(online).length;
  const enabled = items?.filter((h) => !h.disabled);
  const visible = [
    ...(enabled ?? []),
    ...connections.filter((ws) => !items?.some((h) => h.id === ws.host.id)).map((ws) => ws.host),
  ];
  return (
    <View
      style={[
        common.fill,
        {
          backgroundColor: c.bg,
          paddingTop: safe.top,
          paddingBottom: safe.bottom,
          paddingHorizontal: Math.max(safe.left, safe.right),
        },
      ]}
    >
      <View style={{ flex: 1, alignSelf: 'center', width: '100%', maxWidth: 680 }}>
        <View
          style={[common.row, { paddingHorizontal: 16, paddingTop: 12, paddingBottom: 10, gap: 6 }]}
        >
          {current ? (
            <IconButton
              icon={ChevronLeft}
              label="返回会话"
              testID="close-connections"
              onPress={() => setVisible(false)}
              style={{ marginLeft: -8 }}
            />
          ) : null}
          <Text
            accessibilityRole="header"
            style={[
              current ? common.title : common.h1,
              common.fill,
              { color: c.fg, marginLeft: current ? -4 : 8 },
            ]}
          >
            连接
          </Text>
          <IconButton
            icon={Settings2}
            label="设置"
            testID="settings"
            onPress={settings}
            disabled={!!busy}
          />
          {items && !temporary && (visible.length || items.length) ? (
            <IconButton
              icon={ScanLine}
              label="扫码配对"
              testID="pair-host"
              onPress={() => setPairing(true)}
              disabled={!!busy}
            />
          ) : null}
          {visible.length || items?.length ? (
            <IconButton
              icon={Plus}
              label="添加 SSH 主机"
              testID="add-host"
              onPress={() => setForm({})}
              disabled={!!busy}
            />
          ) : null}
        </View>
        {error ? (
          <View style={{ marginHorizontal: 22 }}>
            <NoticeBar
              text={error}
              danger
              close={!temporary ? () => setError('') : undefined}
              action={temporary ? <Action label="重试" onPress={() => void reload()} /> : undefined}
            />
          </View>
        ) : null}
        {!items ? (
          <View style={[common.fill, common.center]}>
            {!error ? <ActivityIndicator color={c.sub} /> : null}
          </View>
        ) : !visible.length ? (
          <ScrollView
            contentContainerStyle={[common.center, { flexGrow: 1, padding: 24, paddingBottom: 90 }]}
          >
            <View style={{ alignItems: 'center', width: '100%', maxWidth: 330 }}>
              <Image
                source={require('../../../assets/icon.png')}
                style={{ width: 76, height: 76, borderRadius: 20, marginBottom: 22 }}
              />
              <Text
                style={{
                  fontSize: 24,
                  letterSpacing: -0.6,
                  fontWeight: '600',
                  color: c.fg,
                  marginBottom: 10,
                }}
              >
                {items.length ? '所有主机已停用' : '连接你的电脑'}
              </Text>
              <Text style={{ textAlign: 'center', fontSize: 16, lineHeight: 25, color: c.sub }}>
                {items.length
                  ? '在设置里重新启用主机，即可恢复连接。'
                  : '通过 SSH 继续桌面上的 Codex 对话，或打开交互式终端。'}
              </Text>
              <View style={{ width: '100%', marginTop: 29, gap: 12 }}>
                {!temporary && !items.length ? (
                  <Primary
                    secondary
                    icon={ScanLine}
                    testID="pair-host"
                    label="扫码配对"
                    onPress={() => setPairing(true)}
                  />
                ) : null}
                <Primary
                  testID={items.length ? 'enable-hosts' : 'add-host'}
                  label={items.length ? '前往设置' : temporary ? '仅本次连接' : '添加 SSH 主机'}
                  icon={items.length ? Settings2 : Plus}
                  onPress={items.length ? settings : () => setForm({})}
                />
              </View>
            </View>
          </ScrollView>
        ) : (
          <ScrollView
            contentContainerStyle={{ paddingHorizontal: 16, paddingTop: 16, paddingBottom: 30 }}
          >
            <SettingsGroup
              title="SSH 主机"
              action={
                count > 0 ? (
                  <Text style={[common.small, { color: c.sub }]}>{count} 台在线</Text>
                ) : undefined
              }
            >
              {visible.map((item, index) => {
                const ws = sessions.find(item.id);
                const saved = items.find((profile) => profile.id === item.id);
                return (
                  <Fragment key={item.id}>
                    {index > 0 ? (
                      <View style={{ marginLeft: 57, marginRight: 10 }}>
                        <Rule />
                      </View>
                    ) : null}
                    <ConnectionRow
                      host={ws?.host ?? item}
                      ws={ws}
                      busy={busy === item.id}
                      disabled={!!busy && busy !== item.id}
                      open={(inline) => void open(item, inline && visible.length > 1)}
                      cancel={cancel}
                      disconnect={disconnect}
                      edit={saved ? () => setForm({ host: saved }) : undefined}
                    />
                  </Fragment>
                );
              })}
            </SettingsGroup>
          </ScrollView>
        )}
        {pairing && items ? (
          <PairDevice
            known={[...items, ...connections.map((ws) => ws.host)]}
            close={() => {
              setPairing(false);
              void reload();
            }}
            paired={(host) => {
              setPairing(false);
              void reload();
              void open(host);
            }}
          />
        ) : null}
        {form ? (
          <HostForm
            {...form}
            current={sessions.find(form.host?.id)}
            temporary={temporary}
            onConnect={(...args) => connect(...args, { inline: form.inline })}
            onSave={async (host, remember, index) => {
              const ws = sessions.find(host.id);
              const keep = ws && sameService(ws.host, host) && ws.host.auth === host.auth;
              if (!keep && !(await allowDisconnect(ws))) return;
              const next = await hosts.save(host, remember);
              discardChangedHost(host);
              sessions.sync(next);
              if (keep && index) await ws.catalogs.cache(index);
              setItems(next);
              setForm(undefined);
            }}
            close={() => setForm(undefined)}
            remove={remove}
            clearMedia={clearMedia}
          />
        ) : null}
      </View>
    </View>
  );
}
