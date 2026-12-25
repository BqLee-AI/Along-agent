# Along Desktop Companion (`@along/desktop`)

Windows 优先的轻量 Electron 托盘伴侣端，通过系统自带 `.NET Framework` 编译的极薄 Win32 原生助手（`native/win32-helper.cs`）提供屏幕采集、多屏 DPI 归一化键鼠注入、物理鼠标 0ms 夺权（`LLMHF_INJECTED`）与全局急停热键（`Ctrl+Alt+Backspace`）。

## 开发、构建与 Windows 打包

- 构建 TypeScript 产物与沙箱 Preload：`bun run --filter @along/desktop build`
- 编译 Windows 原生助手（需 Windows）：`bun run --filter @along/desktop build:win32`（产出 `dist/win32-helper.exe`，零 `node-gyp` 依赖）
- 直接在 Windows 启动真实 Electron 托盘伴侣端：`bun run --filter @along/desktop dev:electron`（首次自动在本地忽略目录 `.electron-runtime/` 拉取 Electron 运行时，不影响根 `bun.lock`）
- 校验打包安全与资源配置：`bun run --filter @along/desktop package:check`
- 打包 Windows 安装版（NSIS）与便携版 `.exe`（需 Windows）：`bun run --filter @along/desktop package:win`（遵循 `electron-builder.yml`，以 `asInvoker` 普通用户权限运行并随包携带 `win32-helper.exe`、沙箱 preload 与托盘图标，产物输出至 `apps/desktop/release/`）
- 单元测试：`bun run --filter @along/desktop test`
- 默认支持通过 `ELECTRON_MIRROR`（缺省自动回落至国内镜像）加速 Electron 二进制下载。

## 安全边界

- 默认休眠待命，无服务端下发的独占 `session_lease` 时零录屏、零键鼠注入。
- 严格以普通用户权限运行，遇管理员提权窗口返回 `DESKTOP_ELEVATED_WINDOW_BLOCKED`。
- 内置不可绕过的本地黑名单（密码管理器、系统凭据/UAC 界面、Along 密钥与配对管理页），命中时拒绝注入与传图。
