<p align="center">
  <img src="assets/icon.png" width="88" alt="Argus">
</p>

<h1 align="center">Argus</h1>

<p align="center">在 iPhone、iPad 和 Android 上，接着服务器的 Codex 会话工作。</p>

<p align="center">
  <a href="#连接远端">连接远端</a> ·
  <a href="#从源码运行">从源码运行</a> ·
  <a href="docs/development.md">开发指南</a> ·
  <a href="LICENSE">MIT</a>
</p>

<picture>
  <source media="(prefers-color-scheme: dark)" srcset="docs/images/workspace-dark.png">
  <img src="docs/images/workspace-light.png" width="100%" alt="Argus 的 iPad 界面，左侧是两台 SSH 主机的置顶会话与工作区，右侧是包含公式和代码的对话">
</picture>

Argus 通过 SSH 连接远端已有的 Codex App Server。打开运行中的会话即可跟随输出，空闲后自动释放。回到电脑上，可以继续原来的工作。

- **工作区**　同时连接多台主机，按项目路径分组。跨主机置顶、排序、搜索和归档会话。
- **对话**　流式显示 Markdown、LaTeX、图片和交互图表。支持侧聊、Plan 提问、斜杠命令和 `@` 引用。
- **子代理**　在对话选项中打开「子代理」，或点消息中的子代理卡片，查看任务、状态、执行记录和结果。只读查看不会接管子代理。
- **锁屏通知**　在「设置」中为已连接的主机选择 ntfy 或 Bark。详见[快速启用](docs/notifications.md)。
- **远端工具**　预览与下载文件，查看网页，打开可收起的交互式终端。
- **独立配置**　为每台主机选择模型目录、推理强度和主会话、侧聊的默认权限。

<p align="center">
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-sessions-dark.png">
    <img src="docs/images/phone-sessions-light.png" width="32%" alt="iPhone 上按工作区分组的会话列表，两台主机的会话置顶在一起">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-chat-dark.png">
    <img src="docs/images/phone-chat-light.png" width="32%" alt="iPhone 对话中的延迟曲线、交互滑块和指数移动平均公式">
  </picture>
  <picture>
    <source media="(prefers-color-scheme: dark)" srcset="docs/images/phone-plan-dark.png">
    <img src="docs/images/phone-plan-light.png" width="32%" alt="iPhone 上的离线阅读计划，可选择继续讨论或开始实施">
  </picture>
</p>

## 连接远端

1. 用与桌面端相同的账号登录 SSH 主机。若共享服务尚未运行，可在远端执行 `codex app-server daemon start`。
2. 在「连接」中选[扫码配对](docs/pairing.md)，或手动添加 `user@host` 或 `user@host:port`，选择密码或私钥，核对主机指纹。
3. 从侧栏选择会话，或点工作区旁的加号新建。长按会话可置顶或归档。

首次扫码时，在目标电脑的项目目录运行 `uv run scripts/argus_pair.py 192.168.1.20`，把示例地址换成手机能访问的 SSH 地址。两分钟内扫码，核对两端确认码，在电脑输入 `yes`。手机会自己生成登录密钥，无需输入 SSH 密码或开放额外端口。

在「设置」里停用主机会断开并隐藏它，保留本机配置。Side chat 调用客户端工具时，需要保持 Argus 在线。

Wi-Fi 和蜂窝网络切换后，Argus 会检查现有连接，必要时重新连接并刷新会话。新网络需要能访问原 SSH 地址。未确认的消息和终端输入不会自动重发。SSH 真正断开后，已有终端进程可能结束。

## 从源码运行

准备 Node.js 24.3+（24.x）、npm 和 Rust 工具链。iOS 需要 Xcode 与 CocoaPods，Android 需要 JDK 17、Android SDK 和 NDK。

```sh
npm ci
npm run ios
```

构建 Android 时使用 `npm run android`。原生 SSH 模块需要本地构建，Expo Go 无法加载。测试、打包和目录结构见[开发指南](docs/development.md)。

---

Argus 是独立的开源项目。采用 [MIT 许可](LICENSE)。
