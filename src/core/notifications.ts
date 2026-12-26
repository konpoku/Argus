import { arr, obj, str } from './history';
import type { Call } from './rpc';

export type Service = 'ntfy' | 'bark';
export type NotifyRequest = { home: string } & (
  | { action: 'status' | 'disable' | 'test' | 'topic' }
  | { action: 'enable'; service: Service; key: string }
);

export function barkKey(input: string) {
  const value = input.trim();
  const key =
    /^https:\/\/api\.day\.app\/([A-Za-z0-9_-]{8,64})(?:[/?#]|$)/.exec(value)?.[1] ??
    (/^[A-Za-z0-9_-]{8,64}$/.test(value) ? value : '');
  return key;
}

const errors: Record<string, string> = {
  home: 'SSH 登录环境与 Codex 的配置目录不同，请检查 CODEX_HOME。',
  conflict: '通知目录、脚本或钩子文件存在冲突。请检查远端配置和权限。',
  io: '操作失败。请检查远端文件权限和推送服务的网络连接。',
  delivery: '测试发送失败。请检查推送地址和远端网络。',
  occupied: '此主机已有通知设置，请先停用原配置。',
  channel: '主机拒绝了通知配置通道。',
  python: '未能运行通知工具，请在主机安装 Python 3 并检查 SSH 的 PATH。',
  invalid: '通知参数或远端 hooks.json 格式有误，请检查后重试。',
  timeout: '操作超时，请刷新状态后再试。',
  busy: '通知配置正在进行，请稍后再试。',
};
export function notifyError(code: string) {
  return Object.hasOwn(errors, code) ? errors[code]! : '远端未返回有效的通知状态。';
}

export async function hooksReady(client: Call, home: string) {
  const result = await client.call<{ data: unknown[] }>('hooks/list', {}, 6000);
  const hooks = result.data.flatMap((entry) => arr(obj(entry).hooks).map(obj));
  return ['permissionRequest', 'stop'].every((event) =>
    hooks.some(
      (h) =>
        h.eventName === event &&
        h.enabled === true &&
        h.trustStatus === 'trusted' &&
        h.sourcePath === home + '/hooks.json' &&
        str(h.command).includes(home + '/argus-notify/notify.py'),
    ),
  );
}
