import { existsSync, mkdirSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { dirname } from 'node:path';
import { DESKTOP_TOKEN_PATTERN } from '@along/contracts';

export interface DesktopPairingConfig {
  apiBaseUrl: string;
  token: string;
}

export type PairingValidationResult =
  | { ok: true; config: DesktopPairingConfig }
  | { ok: false; error: string };

/**
 * Validates a user-supplied server URL and `along_dsk_` pairing token before
 * persisting to `userData/pairing.json`. Rejects embedded URL userinfo and
 * malformed or non-desktop tokens.
 */
export function validatePairingConfig(input: {
  apiBaseUrl?: unknown;
  token?: unknown;
}): PairingValidationResult {
  const rawUrl = typeof input.apiBaseUrl === 'string' ? input.apiBaseUrl.trim() : '';
  const rawToken = typeof input.token === 'string' ? input.token.trim() : '';
  if (!rawUrl) {
    return { ok: false, error: '请输入 Along 服务端地址（如 https://along.example.com）。' };
  }
  let parsedUrl: URL;
  try {
    parsedUrl = new URL(rawUrl);
  } catch {
    return { ok: false, error: '服务端地址格式无效，须为合法的 https:// 或 http:// 地址。' };
  }
  if (parsedUrl.protocol !== 'https:' && parsedUrl.protocol !== 'http:') {
    return { ok: false, error: '服务端地址仅支持 https:// 或 http:// 协议。' };
  }
  if (parsedUrl.username || parsedUrl.password) {
    return { ok: false, error: '服务端地址不得包含用户名或密码凭据。' };
  }
  if (!DESKTOP_TOKEN_PATTERN.test(rawToken)) {
    return {
      ok: false,
      error: '配对令牌格式无效，须为 Web 端签发的 along_dsk_ 桌面设备令牌。',
    };
  }
  return {
    ok: true,
    config: {
      apiBaseUrl: parsedUrl.origin + parsedUrl.pathname.replace(/\/+$/, ''),
      token: rawToken,
    },
  };
}

export function loadPairingConfig(configPath: string): DesktopPairingConfig | null {
  if (!existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<DesktopPairingConfig>;
    const validated = validatePairingConfig(parsed);
    return validated.ok ? validated.config : null;
  } catch {
    return null;
  }
}

export function savePairingConfig(configPath: string, config: DesktopPairingConfig): void {
  const validated = validatePairingConfig(config);
  if (!validated.ok) throw new Error(validated.error);
  mkdirSync(dirname(configPath), { recursive: true });
  writeFileSync(configPath, `${JSON.stringify(validated.config, null, 2)}\n`, {
    encoding: 'utf8',
    mode: 0o600,
  });
}

export function clearPairingConfig(configPath: string): void {
  if (existsSync(configPath)) {
    rmSync(configPath, { force: true });
  }
}

export function maskDesktopToken(token: string): string {
  return token.length > 16 ? `${token.slice(0, 14)}…${token.slice(-4)}` : 'along_dsk_****';
}

export interface PairingWindowOptions {
  width: number;
  height: number;
  title: string;
  resizable: false;
  minimizable: false;
  maximizable: false;
  show: true;
  webPreferences: {
    contextIsolation: true;
    nodeIntegration: false;
    sandbox: true;
    preload?: string;
  };
}

export interface PairingWindowLike {
  loadURL(url: string): Promise<void> | void;
  focus(): void;
  close(): void;
  isDestroyed(): boolean;
  on?(event: 'closed', listener: () => void): void;
  webContents?: {
    executeJavaScript(code: string): Promise<unknown> | void;
  };
}

export type PairingWindowCtor = new (options: PairingWindowOptions) => PairingWindowLike;

export function buildPairingWindowHtml(state: {
  paired: boolean;
  apiBaseUrl: string;
  maskedToken: string | null;
  status: string;
}): string {
  const safeUrl = state.apiBaseUrl.replace(/"/g, '&quot;');
  const statusLine = state.paired
    ? `当前状态：${state.status}（令牌 ${state.maskedToken ?? '已保存'}）`
    : '当前状态：未配对（静默待命）';
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Along 桌面伴侣配对设置</title>
<style>
  body { margin: 0; padding: 20px; font-family: "Segoe UI", system-ui, sans-serif; background: #0f172a; color: #f8fafc; font-size: 13px; }
  h1 { margin: 0 0 6px; font-size: 16px; }
  p.desc { margin: 0 0 14px; color: #94a3b8; line-height: 1.5; }
  label { display: block; margin: 10px 0 4px; font-weight: 600; }
  input { width: 100%; box-sizing: border-box; padding: 8px 10px; border-radius: 8px; border: 1px solid #334155; background: #1e293b; color: #f8fafc; font-size: 13px; }
  .status { padding: 8px 10px; border-radius: 8px; background: rgba(37, 99, 235, 0.2); border: 1px solid rgba(59, 130, 246, 0.35); margin-bottom: 12px; }
  .actions { display: flex; gap: 8px; margin-top: 14px; }
  button { cursor: pointer; padding: 8px 14px; border-radius: 8px; border: none; font-size: 13px; font-weight: 600; }
  button.primary { background: #2563eb; color: #fff; flex: 1; }
  button.danger { background: rgba(220, 38, 38, 0.18); color: #fca5a5; border: 1px solid rgba(220, 38, 38, 0.4); }
  button:disabled { opacity: 0.5; cursor: not-allowed; }
  .feedback { margin-top: 10px; min-height: 18px; font-size: 12px; }
  .feedback.err { color: #fca5a5; }
  .feedback.ok { color: #86efac; }
  .hint { margin-top: 10px; color: #94a3b8; font-size: 12px; line-height: 1.45; }
</style>
</head>
<body>
  <h1>Along Windows 桌面伴侣</h1>
  <p class="desc">请在 Web 端「连接应用 → Windows 桌面伴侣」签发一次性配对令牌后粘贴至下方。伴侣端平时静默不录屏，仅在明确任务或 Skydive 会话期间按需唤醒。</p>
  <div class="status" id="statusLine">${statusLine}</div>
  <form id="pairingForm">
    <label for="apiBaseUrl">服务端地址</label>
    <input id="apiBaseUrl" type="url" value="${safeUrl}" placeholder="http://localhost:3000 或 https://along.example.com" required />
    <label for="token">桌面设备配对令牌（along_dsk_…）</label>
    <input id="token" type="password" placeholder="粘贴 Web 端签发的一次性令牌" required />
    <div class="actions">
      <button type="submit" class="primary" id="saveBtn">保存并连接</button>
      ${state.paired ? '<button type="button" class="danger" id="unpairBtn">解绑并清除令牌</button>' : ''}
    </div>
  </form>
  <div class="feedback" id="feedback" role="status"></div>
  <p class="hint">安全边界：普通用户权限运行，不提权绕过 UAC；遇密码管理器自动停帧与拒控；物理移动鼠标或按 Ctrl+Alt+Backspace 0ms 夺权。</p>
<script>
const form = document.getElementById('pairingForm');
const urlInput = document.getElementById('apiBaseUrl');
const tokenInput = document.getElementById('token');
const saveBtn = document.getElementById('saveBtn');
const unpairBtn = document.getElementById('unpairBtn');
const feedback = document.getElementById('feedback');
const statusLine = document.getElementById('statusLine');
function setMsg(text, isErr) {
  if (!feedback) return;
  feedback.textContent = text;
  feedback.className = 'feedback ' + (isErr ? 'err' : 'ok');
}
if (form) {
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!window.alongPairing) { setMsg('IPC 未就绪，请重启伴侣端。', true); return; }
    saveBtn.disabled = true;
    setMsg('正在校验并连接…', false);
    try {
      const res = await window.alongPairing.save(urlInput.value, tokenInput.value);
      if (res && res.ok) {
        tokenInput.value = '';
        if (statusLine) statusLine.textContent = '当前状态：已保存并正在建立出站连接…';
        setMsg('配对已保存，可关闭此窗口，托盘将保持常驻。', false);
      } else {
        setMsg((res && res.error) || '配对失败，请检查地址与令牌。', true);
      }
    } catch (e) {
      setMsg(String(e && e.message ? e.message : e), true);
    } finally {
      saveBtn.disabled = false;
    }
  });
}
if (unpairBtn) {
  unpairBtn.addEventListener('click', async () => {
    if (!window.alongPairing) return;
    unpairBtn.disabled = true;
    try {
      await window.alongPairing.unpair();
      if (statusLine) statusLine.textContent = '当前状态：未配对（静默待命）';
      setMsg('已解绑设备并清除本地令牌。', false);
    } finally {
      unpairBtn.disabled = false;
    }
  });
}
</script>
</body>
</html>`;
}

/**
 * Sandboxed Electron window controller for viewing pairing status and saving or
 * clearing desktop tokens via `preload-pairing.cjs` without leaking stored secrets.
 */
export class ElectronPairingWindow {
  private win: PairingWindowLike | null = null;

  constructor(
    private readonly WindowCtor: PairingWindowCtor,
    private readonly preloadPath?: string,
  ) {}

  open(state: {
    paired: boolean;
    apiBaseUrl: string;
    maskedToken: string | null;
    status: string;
  }): void {
    const html = buildPairingWindowHtml(state);
    const dataUrl = `data:text/html;charset=utf-8,${encodeURIComponent(html)}`;
    if (this.win && !this.win.isDestroyed()) {
      void Promise.resolve(this.win.loadURL(dataUrl)).catch(() => undefined);
      this.win.focus();
      return;
    }
    const win = new this.WindowCtor({
      width: 480,
      height: 410,
      title: 'Along 桌面伴侣配对设置',
      resizable: false,
      minimizable: false,
      maximizable: false,
      show: true,
      webPreferences: {
        contextIsolation: true,
        nodeIntegration: false,
        sandbox: true,
        ...(this.preloadPath ? { preload: this.preloadPath } : {}),
      },
    });
    win.on?.('closed', () => {
      if (this.win === win) this.win = null;
    });
    void Promise.resolve(win.loadURL(dataUrl)).catch(() => undefined);
    this.win = win;
  }

  close(): void {
    if (this.win && !this.win.isDestroyed()) {
      this.win.close();
    }
    this.win = null;
  }
}
