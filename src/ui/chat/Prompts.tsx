import { useEffect, useState } from 'react';
import { Pressable, Text, View } from 'react-native';
import {
  Archive,
  Bot,
  Globe,
  Shield,
  ChevronRight,
  Folder,
  GitBranch,
  ShieldQuestion,
  SquareTerminal,
} from 'lucide-react-native';
import { approvalDetails, decision, decisions } from '../../core/approvals';
import { type Chat, type ChatState } from '../../core/chat';
import { obj, str, title } from '../../core/history';
import { usageDisplay, permissionLabel } from '../../core/permissions';
import { type Request } from '../../core/rpc';
import { effortLabel } from '../../core/models';
export { ModelSheet } from '../settings/ModelPicker';
import { type Workspace } from '../../core/workspace';
import {
  Action,
  Caption,
  MenuRow,
  NoticeBar,
  Primary,
  Rule,
  Sheet,
  common,
  mono,
  useColors,
} from '../parts';

export function RequestBar({ chat, request }: { chat: Chat; request: Request }) {
  const c = useColors();
  const [open, setOpen] = useState(false);
  const details = approvalDetails(request);
  const params = request.params;
  const options = decisions(request);
  const close = () => setOpen(false);
  const reply = (answer: unknown) => {
    chat.respond(request, answer);
    close();
  };
  const changes = chat
    .snapshot()
    .rows.find((row) => row.key === String(params.turnId) + '/' + String(params.itemId))?.text;
  const preview =
    details.detail || (request.method === 'item/fileChange/requestApproval' ? changes : '');
  const valid = !!preview && !['{}', 'null'].includes(preview);
  return (
    <>
      <Pressable
        accessibilityRole="button"
        testID="request"
        onPress={() => setOpen(true)}
        style={[
          common.row,
          { gap: 10, backgroundColor: c.tint, borderRadius: 17, padding: 14, marginBottom: 9 },
        ]}
      >
        <ShieldQuestion color={c.accent} size={22} />
        <Text
          numberOfLines={2}
          style={[
            common.fill,
            { fontWeight: '500', fontSize: 15, lineHeight: 20, color: c.accent },
          ]}
        >
          {details.title}
        </Text>
        <ChevronRight color={c.accent} size={17} />
      </Pressable>
      {open ? (
        <Sheet
          title={details.title}
          close={close}
          footer={
            <View style={{ gap: 9 }}>
              {options.includes('accept') ? (
                <Primary
                  label="仅允许这一次"
                  disabled={!valid}
                  onPress={() => reply(decision(request, 'accept'))}
                />
              ) : null}
              {options.includes('decline') ? (
                <Primary
                  label="拒绝"
                  secondary
                  onPress={() => reply(decision(request, 'decline'))}
                />
              ) : null}
              {options.includes('cancel') &&
              request.method !== 'item/permissions/requestApproval' ? (
                <Action label="取消本轮" plain onPress={() => reply(decision(request, 'cancel'))} />
              ) : null}
            </View>
          }
        >
          <View style={{ gap: 15 }}>
            <Caption>{title(chat.snapshot().thread)}</Caption>
            {!!str(params.reason) && (
              <Text selectable style={[common.body, { color: c.fg }]}>
                {str(params.reason)}
              </Text>
            )}
            {!!str(params.cwd) && (
              <Text selectable style={[common.small, { fontFamily: mono, color: c.sub }]}>
                {str(params.cwd)}
              </Text>
            )}
            {preview ? (
              <View style={{ padding: 12, borderRadius: 12, backgroundColor: c.rail }}>
                <Text
                  selectable
                  style={{ fontFamily: mono, fontSize: 13, lineHeight: 19, color: c.fg }}
                >
                  {preview}
                </Text>
              </View>
            ) : null}
            {!valid || !options.length ? (
              <NoticeBar text="当前请求没有提供完整的授权信息，请在桌面端核对。" danger />
            ) : null}
          </View>
        </Sheet>
      ) : null}
    </>
  );
}

export function StatusSheet({ ws, s, close }: { ws: Workspace; s: ChatState; close: () => void }) {
  const c = useColors();
  const [limits, setLimits] = useState<string>();
  useEffect(() => {
    let active = true;
    ws.client
      ?.call<{ rateLimits: unknown }>('account/rateLimits/read', {}, 5000)
      .then((result) => {
        const data = obj(result.rateLimits);
        const rates = [data.primary, data.secondary]
          .map(obj)
          .filter((r) => typeof r.usedPercent === 'number');
        if (active)
          setLimits(
            rates
              .map((r) => {
                const m = Number(r.windowDurationMins);
                const name =
                  m >= 1440
                    ? Math.round(m / 1440) + ' 天'
                    : m >= 60
                      ? Math.round(m / 60) + ' 小时'
                      : m
                        ? m + ' 分钟'
                        : '当前窗口';
                return name + '剩余 ' + Math.max(0, 100 - Number(r.usedPercent)) + '%';
              })
              .join('  ·  '),
          );
      })
      .catch(() => {});
    return () => {
      active = false;
    };
  }, [ws]);
  const usage = usageDisplay(s);
  const fields = [
    ['上下文用量', (usage.ratio != null ? '已用 ' + usage.label + ' · ' : '') + usage.detail],
    [
      '权限',
      permissionLabel(s.permission || s.sandbox || (s.sideOf && !s.thread ? 'read' : undefined)) +
        (s.permission ? ' · 下一轮生效' : ''),
    ],
    ['主机', ws.host.label],
    ['会话', s.thread?.id],
    ['项目', s.cwd],
    ['分支', s.thread?.gitInfo?.branch],
    ['状态', s.running ? '进行中' : s.joined ? '实时连接' : '只读浏览'],
    ['模型', s.model || s.serverModel || '跟随远端'],
    ['提供方', s.provider],
    ['模型目录', s.catalogPath],
    ['推理强度', effortLabel(s.effort || s.serverEffort)],
    ['用量', limits],
    ['目标', s.goal],
    ['服务端', ws.snapshot().info?.userAgent],
  ];
  return (
    <Sheet title="会话状态" close={close}>
      {fields.map(([key, value]) =>
        value ? (
          <View key={key} style={{ gap: 4, paddingVertical: 9 }}>
            <Caption>{key}</Caption>
            <Text selectable style={{ fontSize: 15.5, lineHeight: 22, color: c.fg }}>
              {value}
            </Text>
          </View>
        ) : null,
      )}
    </Sheet>
  );
}

export function ThreadMenu({
  agents,
  chat,
  close,
  run,
  terminal,
}: {
  chat: Chat;
  close: () => void;
  run: (name: string) => void;
  agents: () => void;
  terminal: () => void;
}) {
  const state = chat.snapshot();
  return (
    <Sheet title="对话选项" close={close}>
      <MenuRow title="会话状态" icon={Folder} subtitle={state.cwd} onPress={() => run('status')} />
      {chat.id ? (
        <MenuRow icon={Bot} title="子代理" testID="thread-agents" onPress={agents} />
      ) : null}
      {!chat.isSide && chat.id ? (
        <>
          <MenuRow title="侧边会话" icon={GitBranch} onPress={() => run('side')} />
          <MenuRow title="创建分支" onPress={() => run('fork')} />
        </>
      ) : null}
      <MenuRow
        title="权限"
        subtitle={permissionLabel(
          state.permission || state.sandbox || (chat.isSide && !chat.id ? 'read' : undefined),
        )}
        icon={Shield}
        onPress={() => run('permissions')}
      />
      <MenuRow title="选择模型" onPress={() => run('model')} />
      {chat.id && !chat.temporary ? <MenuRow title="重命名" onPress={() => run('rename')} /> : null}
      <Rule />
      <MenuRow title="文件" icon={Folder} onPress={() => run('files')} />
      <MenuRow title="浏览器" icon={Globe} onPress={() => run('browser')} />
      <MenuRow title="打开终端" icon={SquareTerminal} onPress={terminal} />
      {chat.id && !chat.temporary ? (
        <>
          <Rule />
          <MenuRow
            testID="archive-chat"
            title={chat.isSide ? '归档侧聊' : '归档会话'}
            icon={Archive}
            onPress={() => run('archive')}
          />
        </>
      ) : null}
    </Sheet>
  );
}
