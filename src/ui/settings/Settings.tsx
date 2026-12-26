import { useCallback, useEffect, useState } from 'react';
import { ActivityIndicator, BackHandler, Image, ScrollView, Text, View } from 'react-native';
import { useSafeAreaInsets } from 'react-native-safe-area-context';
import { ChevronLeft, Eraser, Info } from 'lucide-react-native';
import { license, version } from '../../../package.json';
import { endpoint, type Host } from '../../core/hosts';
import type { Preferences } from '../../core/preferences';
import type { Workspace } from '../../core/workspace';
import type { Sessions } from '../../core/sessions';
import { message } from '../../core/transport';
import { clearImages } from '../../platform/imageStore';
import { hosts, preferences } from '../../platform/native';
import {
  Caption,
  Choose,
  IconButton,
  MenuRow,
  NoticeBar,
  Rule,
  Toggle,
  common,
  useColors,
  usePreferences,
} from '../parts';
import { Notifications } from './Notifications';
import { Setting, SettingsGroup } from './Rows';
import { allowDisconnect } from './disconnect';

function About() {
  const c = useColors();
  return (
    <>
      <View style={[common.center, { paddingVertical: 20, gap: 9 }]}>
        <Image
          source={require('../../../assets/icon.png')}
          style={{ width: 84, height: 84, borderRadius: 21, marginBottom: 6 }}
        />
        <Text style={[common.h1, { color: c.fg }]}>Argus</Text>
        <Caption>
          版本 {version} · {license}
        </Caption>
      </View>
      <SettingsGroup>
        <View style={{ padding: 15, gap: 10 }}>
          <Text style={[common.body, { color: c.fg }]}>
            通过 SSH 继续远端的 Codex 对话，查看文件和打开终端。Argus 是独立的开源客户端。
          </Text>
          <Text style={[common.body, { color: c.sub }]}>
            主机和置顶顺序保存在本机。仅在你选择保存时，登录凭据才会写入系统安全存储。对话历史由远端管理。
          </Text>
        </View>
      </SettingsGroup>
      <Caption>© 2026 Argus contributors</Caption>
    </>
  );
}

export function Settings({
  sessions,
  close,
  openTerminal,
}: {
  sessions: Sessions;
  close: () => void;
  openTerminal: (target: Workspace) => void;
}) {
  const safe = useSafeAreaInsets(),
    c = useColors();
  const prefs = usePreferences();
  const [about, setAbout] = useState(false);
  const [profiles, setProfiles] = useState<Host[]>();
  const [busy, setBusy] = useState(false);
  const [cleared, setCleared] = useState(false);
  const [error, setError] = useState('');
  const back = useCallback(() => {
    if (about) setAbout(false);
    else if (!busy) close();
  }, [about, busy, close]);

  useEffect(() => {
    void hosts
      .list()
      .then(setProfiles)
      .catch(() => {
        setProfiles([]);
        setError('无法读取连接，请解锁设备后重试。');
      });
  }, []);
  useEffect(() => {
    const hook = BackHandler.addEventListener('hardwareBackPress', () => {
      back();
      return true;
    });
    return () => hook.remove();
  }, [back]);

  function update(patch: Partial<Preferences>) {
    setError('');
    void preferences.update(patch).catch(() => setError('设置仅在本次生效，无法保存到本机。'));
  }
  async function enable(host: Host, enabled: boolean) {
    if (busy) return;
    setBusy(true);
    setError('');
    try {
      if (!enabled && !(await allowDisconnect(sessions.find(host.id)))) return;
      const next = await hosts.setEnabled(host.id, enabled);
      sessions.sync(next);
      setProfiles(next);
    } catch (err) {
      setError(message(err));
    } finally {
      setBusy(false);
    }
  }
  async function clear() {
    setBusy(true);
    try {
      for (const ws of sessions.snapshot().connections) ws.media.clear();
      await Promise.all((profiles ?? []).map((h) => clearImages(h.id)));
      setCleared(true);
    } catch {
      setError('部分图片缓存无法清除，请稍后重试。');
    } finally {
      setBusy(false);
    }
  }
  return (
    <View
      accessibilityViewIsModal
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
      <View style={{ width: '100%', maxWidth: 680, flex: 1, alignSelf: 'center' }}>
        <View style={[common.row, { paddingHorizontal: 10, paddingVertical: 9 }]}>
          <IconButton
            testID="settings-back"
            label="返回"
            icon={ChevronLeft}
            disabled={busy}
            onPress={back}
          />
          <Text
            accessibilityRole="header"
            style={[
              common.title,
              common.fill,
              { color: c.fg, textAlign: 'center', marginRight: 44 },
            ]}
          >
            {about ? '关于' : '设置'}
          </Text>
        </View>
        {error ? (
          <View style={{ paddingHorizontal: 20 }}>
            <NoticeBar danger text={error} close={() => setError('')} />
          </View>
        ) : null}
        <ScrollView
          key={about ? 'about' : 'settings'}
          contentContainerStyle={{
            paddingHorizontal: 20,
            paddingTop: 5,
            paddingBottom: 32,
            gap: 22,
          }}
        >
          {about ? (
            <About />
          ) : (
            <>
              <View style={{ gap: 8 }}>
                <SettingsGroup title="SSH 主机">
                  {!profiles ? (
                    <ActivityIndicator color={c.muted} style={{ padding: 20 }} />
                  ) : profiles.length ? (
                    profiles.map((host, i) => (
                      <View key={host.id} style={{ paddingHorizontal: 11 }}>
                        {i ? <Rule /> : null}
                        <Toggle
                          label={host.label}
                          subtitle={endpoint(host)}
                          value={!host.disabled}
                          disabled={busy}
                          testID={'enable-' + host.id}
                          onChange={(value) => void enable(host, value)}
                        />
                      </View>
                    ))
                  ) : (
                    <View style={{ padding: 14 }}>
                      <Caption>在「连接」中添加 SSH 主机。</Caption>
                    </View>
                  )}
                </SettingsGroup>
                {profiles?.length ? (
                  <Caption>停用会断开并隐藏这台主机。重新启用后，可在「连接」中登录。</Caption>
                ) : null}
              </View>
              <Notifications sessions={sessions} openTerminal={openTerminal} />
              <SettingsGroup title="侧栏">
                <View style={{ paddingHorizontal: 11 }}>
                  <Choose
                    label="每组会话"
                    testID="group-limit"
                    value={String(prefs.groupLimit)}
                    options={[3, 5, 10].map((n) => ({ label: n + ' 条', value: String(n) }))}
                    onChange={(v) => update({ groupLimit: Number(v) as Preferences['groupLimit'] })}
                  />
                  <Rule />
                  <Toggle
                    label="显示完整工作区路径"
                    testID="show-paths"
                    value={prefs.showPaths}
                    onChange={(showPaths) => update({ showPaths })}
                  />
                </View>
              </SettingsGroup>
              <SettingsGroup title="外观与对话">
                <View style={{ paddingHorizontal: 11 }}>
                  <Choose
                    label="外观"
                    testID="appearance"
                    value={prefs.appearance}
                    options={[
                      { label: '系统', value: 'auto' },
                      { label: '浅色', value: 'light' },
                      { label: '深色', value: 'dark' },
                    ]}
                    onChange={(v) => update({ appearance: v as Preferences['appearance'] })}
                  />
                  <Rule />
                  <Choose
                    label="对话字号"
                    testID="text-size"
                    value={prefs.textSize}
                    options={[
                      { label: '小', value: 'small' },
                      { label: '标准', value: 'medium' },
                      { label: '大', value: 'large' },
                    ]}
                    onChange={(v) => update({ textSize: v as Preferences['textSize'] })}
                  />
                  <Rule />
                  <Toggle
                    label="折叠连续工具调用"
                    testID="collapse-tools"
                    value={prefs.collapseTools}
                    onChange={(collapseTools) => update({ collapseTools })}
                  />
                  <Rule />
                  <Toggle
                    label="复制消息时振动"
                    testID="haptics"
                    value={prefs.haptics}
                    onChange={(haptics) => update({ haptics })}
                  />
                </View>
              </SettingsGroup>
              <SettingsGroup>
                <MenuRow
                  icon={Eraser}
                  testID="clear-cache"
                  title={cleared ? '图片缓存已清除' : '清除图片缓存'}
                  subtitle="保留已下载的文件"
                  disabled={busy || cleared || !profiles}
                  onPress={() => void clear()}
                  tail={null}
                />
                <Rule />
                <Setting
                  title="关于 Argus"
                  value={version}
                  icon={Info}
                  open={() => setAbout(true)}
                  testID="about"
                />
              </SettingsGroup>
            </>
          )}
        </ScrollView>
      </View>
    </View>
  );
}
