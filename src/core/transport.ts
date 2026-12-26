import type { NotifyRequest } from './notifications';
import type { Login } from './hosts';

export type TransportEvent =
  | { kind: 'pairCode'; code: string }
  | { kind: 'pairKey'; value: string }
  | { kind: 'paired' }
  | { kind: 'notifyResult'; id: number; code: string }
  | { kind: 'hostKey'; fingerprint: string; algorithm: string }
  | { kind: 'failure' | 'unavailable'; code: string }
  | { kind: 'connected' | 'ready' }
  | { kind: 'frame'; text: string }
  | { kind: 'downloadProgress'; id: number; bytes: number }
  | { kind: 'downloadClosed'; id: number; bytes: number; code: string }
  | { kind: 'previewReady'; id: number; port: number }
  | { kind: 'previewClosed'; id: number; code: string }
  | { kind: 'ptyReady'; id: number }
  | { kind: 'ptyData'; id: number; data: string }
  | { kind: 'ptyClosed'; id: number; code: string };

export type TerminalEvent = Extract<TransportEvent, { kind: 'ptyReady' | 'ptyData' | 'ptyClosed' }>;
export type Command =
  | { kind: 'pairSaved' }
  | { kind: 'notify'; id: number; request: NotifyRequest }
  | { kind: 'frame'; text: string }
  | { kind: 'proxyOpen' }
  | PtyCommand
  | { kind: 'downloadOpen'; id: number; path: string; local: string; size?: number; limit: number }
  | { kind: 'downloadCancel'; id: number }
  | { kind: 'previewOpen'; id: number; port: number }
  | { kind: 'previewClose'; id: number };
export type PtyCommand =
  | { kind: 'ptyOpen' | 'ptyResize'; id: number; cols: number; rows: number }
  | { kind: 'ptyWrite'; id: number; data: string }
  | { kind: 'ptyClose'; id: number };

export interface Wire {
  read(): Promise<TransportEvent[] | null>;
  push(command: Command): boolean;
  close(): void;
}
export type Dial = (login: Login) => Wire;

const issues: Record<string, string> = {
  pairInvalid: '这不是有效的 Argus 配对码，请在电脑上重新生成。',
  pairExpired: '配对码已过期或两端时钟不一致。请核对时间后重新生成。',
  pairClosed: '配对已取消或连接中断。请在电脑上重新生成二维码。',
  pairStorage: '无法安全保存设备密钥，已停止配对。请解锁设备重试。',
  pairUnknown: '设备密钥已保存，但未收到电脑的最终回复。请查看电脑提示，再从连接列表登录。',
  hostKeyChanged: 'SSH 主机指纹已变更。已停止登录，请在「连接」中重新核对。',
  connect: '无法建立 SSH 连接。请检查地址、网络和端口。',
  credential: '请输入登录凭据。',
  privateKey: '私钥或密钥口令不正确，请检查密钥格式。',
  authentication: 'SSH 登录失败，请检查用户名和登录凭据。',
  timeout: '连接超时，请检查网络或稍后重试。',
  serviceLost: 'Codex 共享服务已断开，SSH 终端仍然可用。',
  codexMissing:
    'SSH 已连接，找不到 Codex。可在终端运行 command -v codex，把绝对路径填入「连接 → 编辑 → 更多选项」。',
  codexPath:
    '指定的 Codex 文件不存在或不可执行。在「连接 → 编辑 → 更多选项」中修正路径，或留空自动查找。',
  proxy: 'SSH 已连接，未能接入 Codex 共享服务。请核对远端账号、服务运行状态和套接字路径。',
  channel: '主机拒绝了 Codex 转发请求，可尝试打开终端。',
  path: '请检查远端程序和套接字路径。',
  disconnected: '与主机的连接已断开。',
  closed: '已断开连接。',
  protocol: '共享服务返回了无法识别的数据。',
  oversized: '单次返回的数据过大，请重新连接并缩小历史范围。',
  overflow: '当前发送量过大，请稍后重试。',
  preview: '无法打开 SSH 预览，请检查连接和端口。',
  download: '下载未完成，请检查文件是否存在、是否有权限读取。',
  downloading: '请先完成或取消当前下载。',
  cancelled: '已取消下载。',
  localFile: '无法写入本机缓存，请检查可用空间。',
  space: '设备的可用空间不足。',
  fileChanged: '下载期间远端文件发生变化，请重新下载。',
  downloadChannel: '主机无法打开下载通道，请检查 SSH 连接。',
};
export class ConnectionError extends Error {
  constructor(readonly code: string) {
    super(issues[code] ?? 'SSH 连接出现错误，请重试。');
  }
}

export function message(error: unknown) {
  if (!(error instanceof Error)) return '操作失败，请稍后重试。';
  if (/already has an active writer|open in another|writer lock/i.test(error.message)) {
    return '其他服务正在写入这个会话。当前保留只读历史，请核对是否连接到了桌面使用的同一服务。';
  }
  return error.message.slice(0, 480);
}

export async function discover(dial: Dial, host: Login, signal: AbortSignal) {
  const wire = dial({ host: host.host, user: host.user, port: host.port });
  const stop = () => wire.close();
  signal.addEventListener('abort', stop);
  try {
    while (!signal.aborted) {
      const events = await wire.read();
      if (!events || signal.aborted) break;
      for (const event of events) {
        if (event.kind === 'hostKey') return event;
        if (event.kind === 'failure') throw new ConnectionError(event.code);
      }
    }
    throw new ConnectionError('closed');
  } finally {
    signal.removeEventListener('abort', stop);
    wire.close();
  }
}
