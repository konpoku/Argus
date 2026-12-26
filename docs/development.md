# 开发指南

Argus 使用 React Native、Expo UI 和 TypeScript。SSH 由 Rust 实现，通过本地 Expo 模块接入 Swift 和 Kotlin。

## 本地构建

在项目根目录运行 `npm ci`。安装时会打包 xterm.js，并下载 Markdown 原生公式渲染所需的 RaTeX 资源。需要联网完成这一步。Node.js 的版本范围见 [package.json](../package.json)。

| 目标 | 工具 | 运行 |
| --- | --- | --- |
| iOS | Apple 芯片的 Mac、Xcode、CocoaPods、rustup | `npm run ios` |
| Android | JDK 17、Android SDK、NDK、CMake、rustup | `npm run android` |

Android 构建会读取 `ANDROID_HOME` 或 `ANDROID_SDK_ROOT`。多版本 NDK 可用 `ANDROID_NDK_HOME` 指定。原生脚本需要 Bash。运行脚本会安装对应的 Rust 编译目标并生成原生库。修改 Rust 后，重新运行对应平台命令。

## 代码结构

| 目录 | 职责 |
| --- | --- |
| [src/core](../src/core) | 连接与会话生命周期、App Server 协议、数据解析 |
| [src/ui](../src/ui) | 对话、消息、侧栏、设置和工具界面 |
| [src/platform](../src/platform) | 本机凭据、加密图片缓存、文件导出 |
| [src/terminal](../src/terminal) | 交互终端及键盘控制 |
| [modules/argus-ssh](../modules/argus-ssh) | SSH、远端代理、PTY 和原生桥接 |
| [plugins](../plugins) · [scripts](../scripts) | Expo 工程配置、资源生成和构建脚本 |

`Sessions` 管理多个连接的焦点与生命周期。每个 `Workspace` 维护一台主机的传输、主会话、侧聊和草稿。打开历史记录使用只读查询。发送、跟随或回应远端交互时才按需订阅。

## 验证

- `npm run check` 运行类型检查和单元测试。
- `npm run test:notifications` 运行 Python 3 通知脚本测试。HTTP 请求由测试替身接收，不发送真实推送。
- `npm run test:pairing` 在临时目录验证配对失败、超时、强制退出、重启清理和并发修改。需要 macOS 或 Linux，Python 3.9+ 及 `cryptography>=42`。
- `npm run test:all` 另跑通知、配对、Rust 与 SSH 集成测试，需要能运行支持共享服务的 Codex CLI。可通过 `ARGUS_TEST_CODEX` 指定可执行文件。若 Python 缺少依赖，可用 `uv run --no-project --with 'cryptography>=42' npm run test:all`。
- `npm run test:host` 启动两台只监听回环地址的演示主机。使用终端打印的临时凭据登录，按 `Ctrl+C` 关闭。

测试使用独立的 `CODEX_HOME`、临时 SSH 密钥和固定的模型回复。演示终端仅回显输入。Android 模拟器可通过 `10.0.2.2` 访问开发机的回环地址。

## 真机检查

更新依赖后重新构建原生应用。网络监听和扫码分别用到 expo-network 和 expo-camera，SSH 模块新增通知和配对命令，只更新 JavaScript 无法使用。

- 在测试账号上按[扫码配对指南](pairing.md)操作。检查拒绝相机权限后手动登录可用，扫码时只申请相机权限。分别在确认前取消、等待过期、核对后确认。检查临时授权清理和原有公钥保留情况。成功后重启 Argus，用已保存的主机登录。
- 选一个 Wi-Fi 和蜂窝网络都能访问的地址。发送一条测试任务，保留下一条草稿，切换网络。核对历史中只有一次发送，草稿和原会话都保留。打开终端重复检查，断线后不要重放输入。
- 在桌面端运行包含多个子代理的任务，检查主会话中的卡片和「对话选项 → 子代理」。核对不同主机、侧聊不会混入，查看记录后桌面端仍能正常继续。正在运行的子代理详情会定时刷新，浏览较早记录时可手动回到最新。
- 按[通知指南](notifications.md)分别验证两种渠道。锁屏测试一次正常结束和一次需要人工审批的操作，再停用并核对其他钩子未受影响。

## 本地预览包

`npm run preview:ios -- simulator` 构建 Apple 芯片模拟器应用。把 `simulator` 换成 `device` 可生成未签名的设备包。`npm run preview:android` 构建 ARM64 APK，使用独立的本地预览签名。可用 `ARGUS_SIGNING_DIR` 指定项目外的签名目录。

预览产物位于 `dist/`。根目录的 `ios/`、`android/` 和编译生成的原生库由构建流程生成。提交前请检查暂存内容，排除密钥、签名资料、真实主机配置、会话内容和构建产物。
