import { useEffect, useRef, useState } from 'react';
import { AppState, Linking, Text, View } from 'react-native';
import { CameraView, useCameraPermissions } from 'expo-camera';
import { randomUUID } from 'expo-crypto';
import { endpoint, type Host } from '../../core/hosts';
import { pairDevice, parseTicket, type Ticket } from '../../core/pairing';
import { message } from '../../core/transport';
import { dial, hosts } from '../../platform/native';
import { Action, Caption, NoticeBar, Primary, Sheet, common, mono, useColors } from '../parts';

type Props = { known: Host[]; close: () => void; paired: (host: Host) => void };

export function PairDevice({ known, close, paired }: Props) {
  const c = useColors();
  const [permission, requestPermission] = useCameraPermissions();
  const [ticket, setTicket] = useState<Ticket>();
  const [error, fail] = useState('');
  const [phase, step] = useState<'scan' | 'review' | 'contact' | 'confirm' | 'saving'>('scan');
  const [code, setCode] = useState('');
  const [left, seconds] = useState(0);
  const active = useRef<AbortController | undefined>(undefined);
  const scanned = useRef(false);
  const onClose = useRef(close);
  onClose.current = close;
  useEffect(() => {
    const listener = AppState.addEventListener('change', (state) => {
      if (state === 'background') {
        active.current?.abort();
        onClose.current();
      }
    });
    return () => {
      listener.remove();
      active.current?.abort();
    };
  }, []);
  useEffect(() => {
    if (!ticket) return;
    const tick = () => {
      const remaining = Math.ceil((ticket.pairing.expires * 1000 - Date.now()) / 1000);
      seconds(Math.max(0, remaining));
      if (remaining <= 0) {
        active.current?.abort();
        setTicket(undefined);
        fail('配对码已过期，请在电脑上重新生成。');
      }
    };
    tick();
    const timer = setInterval(tick, 500);
    return () => clearInterval(timer);
  }, [ticket]);
  function scan(data: string) {
    if (scanned.current) return;
    scanned.current = true;
    try {
      setTicket(parseTicket(data, known, randomUUID()));
      step('review');
    } catch (e) {
      fail(message(e));
    }
  }
  async function submit() {
    if (!ticket || active.current) return;
    const run = new AbortController();
    active.current = run;
    step('contact');
    try {
      const host = await pairDevice(ticket, dial, hosts, run.signal, (name, display) => {
        if (run.signal.aborted) return;
        step(name);
        if (display) setCode(display);
      });
      if (!run.signal.aborted) paired(host);
    } catch (e) {
      if (!run.signal.aborted) {
        setTicket(undefined);
        fail(message(e));
      }
    } finally {
      active.current = undefined;
    }
  }
  const cancel = () => {
    active.current?.abort();
    close();
  };
  return (
    <Sheet title="扫码配对" close={cancel}>
      <View style={{ gap: 14, paddingVertical: 10 }}>
        {error ? (
          <>
            <NoticeBar text={error} danger />
            <Primary label="返回连接" onPress={cancel} />
          </>
        ) : ticket ? (
          <>
            <Text selectable style={[common.title, { color: c.fg }]}>
              {endpoint(ticket.host)}
            </Text>
            <Text selectable style={{ fontFamily: mono, color: c.sub, fontSize: 13 }}>
              {ticket.host.fingerprint}
            </Text>
            {phase === 'review' ? (
              <>
                <Caption>
                  请确认二维码来自你正在操作的电脑。配对后，手机会获得此账号的 SSH
                  登录权限，设备私钥将保存在本机安全存储。
                </Caption>
                <Primary testID="pair-accept" label="连接并核对" onPress={() => void submit()} />
              </>
            ) : phase === 'confirm' ? (
              <>
                <Text
                  selectable
                  style={{
                    fontSize: 24,
                    fontWeight: '600',
                    fontFamily: mono,
                    color: c.fg,
                    textAlign: 'center',
                    paddingVertical: 12,
                  }}
                >
                  {code}
                </Text>
                <Caption>
                  请对照电脑上的确认码。完全一致时，在电脑输入 yes 并回车。若不一致，请取消。
                </Caption>
              </>
            ) : (
              <Caption>
                {phase === 'contact' ? '正在核对 SSH 主机…' : '正在安全保存设备密钥…'}
              </Caption>
            )}
            <Caption>剩余 {left} 秒 · 请保持 Argus 在前台</Caption>
            <Action label="取消配对" onPress={cancel} />
          </>
        ) : (
          <>
            <Caption>
              在目标电脑的 Argus 源码目录运行下方命令，将 HOST
              替换成手机能访问的地址。仅扫描你自己生成的二维码。
            </Caption>
            <Text selectable style={{ color: c.fg, fontFamily: mono, fontSize: 14 }}>
              uv run scripts/argus_pair.py HOST
            </Text>
            {permission?.granted ? (
              <View
                style={{
                  borderRadius: 20,
                  overflow: 'hidden',
                  aspectRatio: 1,
                  width: '100%',
                  maxWidth: 360,
                  alignSelf: 'center',
                }}
              >
                <CameraView
                  style={common.fill}
                  facing="back"
                  barcodeScannerSettings={{ barcodeTypes: ['qr'] }}
                  onBarcodeScanned={(result) => scan(result.data)}
                  onMountError={() => fail('无法打开相机，请检查权限后重试。')}
                />
              </View>
            ) : (
              <Primary
                label={permission?.canAskAgain === false ? '打开系统设置' : '允许相机扫码'}
                disabled={!permission}
                onPress={() =>
                  void (
                    permission?.canAskAgain === false ? Linking.openSettings() : requestPermission()
                  ).catch(() => fail('相机权限不可用。'))
                }
              />
            )}
            <Caption>无需输入 SSH 密码。配对期间请勿分享、截屏或保存二维码。</Caption>
          </>
        )}
      </View>
    </Sheet>
  );
}
