# Argus 锁屏通知

收到通知后，打开 Argus 查看会话或处理审批。手机可以断开 SSH，主机上的 Codex 需要继续运行。通知由 ntfy 或 Bark 接收，无需给 Argus 申请推送证书，也无需在主机上另装常驻程序。

## 首次启用

先在手机安装一个接收应用并允许通知。用包含此功能的 Argus 连接主机，进入「设置 → 锁屏通知」，点主机名。

| 接收应用 | 在 Argus 中操作 |
| --- | --- |
| [Bark](https://github.com/Finb/Bark) · iPhone | 从 Bark 首页复制推送地址，粘贴到「Bark 推送地址或设备密钥」。可直接粘贴带示例内容的 https://api.day.app 地址。 |
| [ntfy](https://docs.ntfy.sh/subscribe/phone/) · Android | 点「打开 ntfy 订阅」，确认订阅后返回 Argus。若系统无法打开链接，手动在 ntfy 添加已复制的主题。 |
| ntfy · iPhone / iPad | 点「复制主题」，在 ntfy 添加该主题，使用默认服务器 ntfy.sh。返回 Argus。 |

1. 点「发送测试并安装」。先确认接收应用收到测试通知。如果推送服务拒绝请求，Argus 不会新增钩子。
2. 如果提示待授权，点「打开这台主机的终端」。在远端 Shell 运行 `codex`，然后在 Codex CLI 输入 `/hooks`。核对用户级的 `Stop` 和 `PermissionRequest` 两项都指向这台主机的 `argus-notify/notify.py`，再逐项信任。保留其他钩子的原始授权状态。
3. 回到通知设置，点「刷新状态」。用一条新对话验证实际提醒。收到测试通知只证明推送服务可用，两个钩子生效后才有自动提醒。

每个 Codex 用户目录支持一个接收目标，所有会话共用。希望另一台手机也接收 ntfy 通知时，点「复制当前主题」，在另一台设备订阅即可。要切换接收目标，在原主机选择「停用并移除配置」后重新设置。删除 Argus 本机的 SSH 连接不会关闭远端通知。

## 通知内容和边界

- `Stop` 表示本轮准备结束，不能证明任务执行成功。其他钩子可能要求继续执行。中断、崩溃或子代理单独结束不保证触发。
- `PermissionRequest` 表示 Codex 即将请求审批。其他规则可能先处理该请求。Argus 的通知钩子不作决定，通知中没有授权按钮。
- 两个事件使用[异步命令钩子](https://developers.openai.com/codex/hooks/)。会话过早关闭或网络故障时可能漏发，脚本没有重试队列。服务端可能在手机正打开 Argus 时也发出通知。
- 推送服务只会收到目标主题或设备密钥、固定文案及必要的网络元数据。脚本不转发会话内容、命令、文件路径、主机名和 SSH 凭据。默认 ntfy.sh 主题没有访问控制，知道名字的人可以读写。请保管主题和 Bark 地址，在 Argus 内核实请求。
- 仅支持官方 ntfy.sh 和 api.day.app 的 HTTPS 接口。主机需要能访问所选接口。推送服务不接收 SSH 连接。

## 排查与移除

主机需要 macOS 或 Linux，非交互 SSH 环境要能运行 `python3`，建议 Python 3.9 及以上。需要支持以上两个钩子及 `hooks/list` 的 Codex。SSH 和 App Server 的 `CODEX_HOME` 必须指向同一目录，默认为 `~/.codex`。若组织策略禁止用户钩子，请联系管理员。

Argus 通过单独的 SSH 通道更新用户级 `hooks.json` 并保留其他设置。推送参数由标准输入传输。接收配置保存在 `$CODEX_HOME/argus-notify/settings.json`，权限为 0600。脚本位于同目录的 `notify.py`。可在安装前审查[通知脚本](../modules/argus-ssh/rust/src/session/notify_hook.py)和[配置逻辑](../modules/argus-ssh/rust/src/session/notify_setup.py)。

若更改过脚本或钩子，自动停用只会移除匹配的条目。无法连接时，可在主机的 Codex CLI 用 `/hooks` 停用这两项，再手动检查上述文件。不要删除整个 hooks.json。
