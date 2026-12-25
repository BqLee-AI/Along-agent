# apps/desktop/AGENTS.md

Windows 优先的轻量 Electron 托盘伴侣端（`@along/desktop`），经系统自带 `.NET Framework` 编译的 `native/win32-helper.cs` 提供屏幕采集、多屏 DPI 归一化键鼠注入、物理鼠标夺权与全局急停热键（`Ctrl+Alt+Backspace`）。先遵守根 [AGENTS.md](../../AGENTS.md)。

## 范围与依赖

- 仅依赖 `@along/contracts`（workspace 源码）；零 `node-gyp` 原生依赖。
- Electron 主进程/脚本产物输出到 `dist/`（由 `bun run build` 编排），原生助手编译产物为 `dist/win32-helper.exe`。

## 常用命令

- 构建 TypeScript 产物：`bun run --bun --filter @along/desktop build`
- 编译 Windows 原生助手（需 Windows）：`bun run --bun --filter @along/desktop build:win32`
- 类型检查：`bun run --bun --filter @along/desktop typecheck`
- 测试：`bun run --bun --filter @along/desktop test`

## 安全边界

- 默认休眠待命；无服务端下发的独占 `session_lease` 时零录屏、零键鼠注入。
- 严格以普通用户权限运行，遇管理员提权窗口返回 `DESKTOP_ELEVATED_WINDOW_BLOCKED`。
- 内置不可绕过的本地黑名单（密码管理器、系统凭据/UAC 界面、Along 密钥与配对管理页），命中时拒绝注入与传图。
- 不得削弱物理鼠标 0ms 夺权或全局急停热键逻辑，也不得在测试/脚本中绕过租约与授权检查。
