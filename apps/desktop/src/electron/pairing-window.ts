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
  frame?: boolean;
  backgroundColor?: string;
  autoHideMenuBar?: boolean;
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
  const statusMap: Record<string, string> = {
    dormant: '在线',
    active: '操控中',
    paused_by_human: '已接管',
    disconnected: '重连中',
    revoked: '已吊销',
    unpaired: '未配对',
  };
  const label = statusMap[state.status] ?? state.status;
  const isOnline = state.status === 'dormant' || state.status === 'active';
  const statusLine = state.paired && state.maskedToken ? `${label} · ${state.maskedToken}` : label;
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<title>Along Desktop</title>
<style>
  :root {
    --bg: #121313;
    --surface: #1b1d1c;
    --control: #232625;
    --brand: #a4dfc5;
    --brand-deep: #1f6f4a;
    --brand-ink: #193529;
    --fg: #ededed;
    --muted: #8f9692;
    --border: #2c302e;
  }
  * { box-sizing: border-box; }
  html, body {
    margin: 0; padding: 0; width: 100%; height: 100%; overflow: hidden;
    font-family: "Segoe UI", system-ui, -apple-system, sans-serif;
    background: var(--bg); color: var(--fg); font-size: 13px;
    -webkit-font-smoothing: antialiased;
    border: 1px solid #262a28;
  }
  .shell { display: flex; flex-direction: column; height: 100%; }
  .titlebar {
    height: 46px; padding: 0 12px 0 18px;
    display: flex; align-items: center; justify-content: space-between;
    -webkit-app-region: drag;
    border-bottom: 1px solid rgba(255, 255, 255, 0.04);
  }
  .brand {
    display: inline-flex; align-items: center; gap: 9px;
    font-size: 15px; font-weight: 700; letter-spacing: -0.02em;
  }
  .brand-icon { width: 22px; height: 22px; border-radius: 6px; display: block; }
  .brand-dot { color: var(--brand); }
  .titlebar-right {
    display: inline-flex; align-items: center; gap: 8px;
    -webkit-app-region: no-drag;
  }
  .badge {
    display: inline-flex; align-items: center; gap: 6px;
    padding: 4px 10px; border-radius: 999px; font-size: 11px; font-weight: 600;
    background: ${isOnline ? 'rgba(164, 223, 197, 0.13)' : 'rgba(255, 255, 255, 0.05)'};
    color: ${isOnline ? 'var(--brand)' : 'var(--muted)'};
    border: 1px solid ${isOnline ? 'rgba(164, 223, 197, 0.25)' : 'var(--border)'};
    max-width: 190px; overflow: hidden; text-overflow: ellipsis; white-space: nowrap;
  }
  .badge-dot {
    width: 6px; height: 6px; border-radius: 50%; flex-shrink: 0;
    background: ${isOnline ? 'var(--brand)' : '#6b726e'};
    ${isOnline ? 'box-shadow: 0 0 8px rgba(164, 223, 197, 0.7);' : ''}
  }
  .close-btn {
    width: 28px; height: 28px; padding: 0; border-radius: 8px;
    border: 1px solid transparent; background: transparent; color: var(--muted);
    display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
    transition: background 120ms ease, color 120ms ease;
  }
  .close-btn:hover { background: rgba(255, 255, 255, 0.08); color: var(--fg); }
  .main {
    flex: 1; padding: 18px 20px 14px; display: flex; flex-direction: column; justify-content: space-between;
  }
  .card {
    background: var(--surface);
    border: 1px solid var(--border);
    border-radius: 16px;
    padding: 16px;
  }
  .field + .field { margin-top: 12px; }
  .input-wrap {
    position: relative; display: flex; align-items: center;
  }
  .input-icon {
    position: absolute; left: 11px; color: #757e79; pointer-events: none;
    display: inline-flex; align-items: center;
  }
  .input-icon svg { width: 15px; height: 15px; }
  input {
    width: 100%; height: 40px; padding: 0 36px 0 35px; border-radius: 11px;
    border: 1px solid var(--border); background: var(--control);
    color: var(--fg); font-size: 13px; outline: none;
    transition: border-color 120ms ease, box-shadow 120ms ease;
  }
  input::placeholder { color: #67706b; }
  input:focus {
    border-color: var(--brand);
    box-shadow: 0 0 0 3px rgba(164, 223, 197, 0.14);
  }
  .eye-btn {
    position: absolute; right: 6px; width: 28px; height: 28px; padding: 0;
    border: none; border-radius: 8px; background: transparent; color: var(--muted);
    display: inline-flex; align-items: center; justify-content: center; cursor: pointer;
  }
  .eye-btn:hover { color: var(--fg); background: rgba(255, 255, 255, 0.06); }
  .eye-btn svg { width: 14px; height: 14px; }
  .actions { display: flex; gap: 8px; margin-top: 14px; }
  button.primary {
    flex: 1; height: 38px; border: none; border-radius: 11px;
    background: var(--brand); color: var(--brand-ink);
    font-size: 13px; font-weight: 600; cursor: pointer;
    display: inline-flex; align-items: center; justify-content: center; gap: 6px;
    transition: background 120ms ease, transform 100ms ease;
  }
  button.primary:hover { background: #bcebd7; }
  button.primary:active { transform: scale(0.98); }
  button.primary svg, button.danger svg { width: 15px; height: 15px; }
  button.danger {
    width: 38px; height: 38px; padding: 0; border-radius: 11px; cursor: pointer;
    background: rgba(239, 68, 68, 0.12); color: #fca5a5;
    border: 1px solid rgba(239, 68, 68, 0.28);
    display: inline-flex; align-items: center; justify-content: center;
    transition: background 120ms ease;
  }
  button.danger:hover { background: rgba(239, 68, 68, 0.24); }
  button:disabled { opacity: 0.45; cursor: not-allowed; }
  .feedback { margin-top: 10px; min-height: 16px; font-size: 11.5px; text-align: center; }
  .feedback.err { color: #fca5a5; }
  .feedback.ok { color: var(--brand); }
  .footer-icons {
    display: flex; align-items: center; justify-content: center; gap: 14px;
    color: #6f7773; font-size: 11px;
  }
  .footer-item {
    display: inline-flex; align-items: center; gap: 4px;
  }
  .footer-item svg { width: 13px; height: 13px; color: var(--brand); opacity: 0.72; }
</style>
</head>
<body>
<div class="shell">
  <div class="titlebar">
    <div class="brand">
      <svg class="brand-icon" xmlns="http://www.w3.org/2000/svg" viewBox="0 0 96 96" aria-hidden="true"><rect width="96" height="96" rx="22" fill="#1F6F4A"/><g transform="translate(16.9 71.9) scale(0.0346)"><path d="M594 -109Q594 -52 560.5 -26.0Q527 0 473 0H184Q130 0 96.0 -25.5Q62 -51 62 -109Q62 -157 87.5 -180.5Q113 -204 144 -233Q172 -259 186.0 -291.0Q200 -323 212 -358L439 -1039Q445 -1056 450.5 -1073.5Q456 -1091 456 -1110Q456 -1133 440.5 -1146.0Q425 -1159 405.0 -1172.5Q385 -1186 369.5 -1209.0Q354 -1232 354 -1275Q354 -1332 387.5 -1358.0Q421 -1384 475 -1384H1195Q1249 -1384 1282.5 -1358.5Q1316 -1333 1316 -1275Q1316 -1234 1302.0 -1211.5Q1288 -1189 1270.0 -1176.0Q1252 -1163 1238.0 -1149.0Q1224 -1135 1224 -1111Q1224 -1094 1228.5 -1077.5Q1233 -1061 1238 -1045L1445 -440Q1461 -393 1470.5 -355.0Q1480 -317 1499.0 -284.5Q1518 -252 1561 -219Q1595 -194 1609.0 -173.5Q1623 -153 1623 -109Q1623 -51 1589.5 -25.5Q1556 0 1502 0H991Q937 0 903.0 -25.5Q869 -51 869 -109Q869 -150 886.5 -173.0Q904 -196 927.5 -209.5Q951 -223 968.5 -234.5Q986 -246 986 -263Q986 -277 982.5 -291.0Q979 -305 974 -318L942 -420H474L469 -406Q461 -382 448.0 -352.5Q435 -323 435 -298Q435 -270 459.0 -252.5Q483 -235 514.5 -218.5Q546 -202 570.0 -177.0Q594 -152 594 -109ZM547 -643H871L711 -1144Z" fill="#F6F1E8"/></g></svg>
      <span>Along<span class="brand-dot">.</span></span>
    </div>
    <div class="titlebar-right">
      <div class="badge" id="statusLine"><span class="badge-dot"></span><span>${statusLine}</span></div>
      <button type="button" class="close-btn" id="closeBtn" title="隐藏到托盘" aria-label="关闭">
        <svg width="14" height="14" viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><line x1="18" y1="6" x2="6" y2="18"/><line x1="6" y1="6" x2="18" y2="18"/></svg>
      </button>
    </div>
  </div>
  <div class="main">
    <div class="card">
      <form id="pairingForm">
        <div class="field">
          <div class="input-wrap">
            <span class="input-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><circle cx="12" cy="12" r="10"/><line x1="2" y1="12" x2="22" y2="12"/><path d="M12 2a15.3 15.3 0 0 1 4 10 15.3 15.3 0 0 1-4 10 15.3 15.3 0 0 1-4-10 15.3 15.3 0 0 1 4-10z"/></svg></span>
            <input id="apiBaseUrl" type="url" value="${safeUrl}" placeholder="服务端地址（如 http://localhost:3000）" aria-label="服务端地址" required />
          </div>
        </div>
        <div class="field">
          <div class="input-wrap">
            <span class="input-icon"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M2 18v3c0 .6.4 1 1 1h4v-3h3v-3h2l1.4-1.4a6.5 6.5 0 1 0-4-4Z"/><circle cx="16.5" cy="7.5" r=".5" fill="currentColor"/></svg></span>
            <input id="token" type="password" placeholder="配对令牌（along_dsk_…）" aria-label="配对令牌" required />
            <button type="button" class="eye-btn" id="toggleTokenBtn" title="显示 / 隐藏令牌" aria-label="切换令牌可见性">
              <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.85" stroke-linecap="round" stroke-linejoin="round"><path d="M2 12s3-7 10-7 10 7 10 7-3 7-10 7-10-7-10-7Z"/><circle cx="12" cy="12" r="3"/></svg>
            </button>
          </div>
        </div>
        <div class="actions">
          <button type="submit" class="primary" id="saveBtn">
            <svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="M9 17H7A5 5 0 0 1 7 7h2"/><path d="M15 7h2a5 5 0 1 1 0 10h-2"/><line x1="8" y1="12" x2="16" y2="12"/></svg>
            <span>连接设备</span>
          </button>
          ${state.paired ? '<button type="button" class="danger" id="unpairBtn" title="解绑并清除令牌" aria-label="解绑"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="2" stroke-linecap="round" stroke-linejoin="round"><path d="m18.84 12.25 1.72-1.71h-.02a5.004 5.004 0 0 0-.12-7.07 5.006 5.006 0 0 0-6.95 0l-1.72 1.71"/><path d="m5.17 11.75-1.71 1.71a5.004 5.004 0 0 0 .12 7.07 5.006 5.006 0 0 0 6.95 0l1.71-1.71"/><line x1="8" y1="2" x2="8" y2="5"/><line x1="2" y1="8" x2="5" y2="8"/><line x1="16" y1="19" x2="16" y2="22"/><line x1="19" y1="16" x2="22" y2="16"/></svg></button>' : ''}
        </div>
      </form>
      <div class="feedback" id="feedback" role="status"></div>
    </div>
    <div class="footer-icons">
      <span class="footer-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="M12 22s8-4 8-10V5l-8-3-8 3v7c0 6 8 10 8 10"/><path d="m9 12 2 2 4-4"/></svg>普通权限</span>
      <span class="footer-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><path d="m4 4 7.07 17 2.51-7.39L21 11.07z"/></svg>动鼠即停</span>
      <span class="footer-item"><svg viewBox="0 0 24 24" fill="none" stroke="currentColor" stroke-width="1.9" stroke-linecap="round" stroke-linejoin="round"><rect width="20" height="16" x="2" y="4" rx="2"/><path d="M6 8h.01M10 8h.01M14 8h.01M18 8h.01M7 16h10"/></svg>Ctrl+Alt+⌫</span>
    </div>
  </div>
</div>
<script>
const form = document.getElementById('pairingForm');
const urlInput = document.getElementById('apiBaseUrl');
const tokenInput = document.getElementById('token');
const saveBtn = document.getElementById('saveBtn');
const unpairBtn = document.getElementById('unpairBtn');
const feedback = document.getElementById('feedback');
const statusLine = document.getElementById('statusLine');
document.getElementById('closeBtn')?.addEventListener('click', () => window.close());
document.getElementById('toggleTokenBtn')?.addEventListener('click', () => {
  if (!tokenInput) return;
  tokenInput.type = tokenInput.type === 'password' ? 'text' : 'password';
});
function setMsg(text, isErr) {
  if (!feedback) return;
  feedback.textContent = text;
  feedback.className = 'feedback ' + (isErr ? 'err' : 'ok');
}
if (form) {
  form.addEventListener('submit', async (ev) => {
    ev.preventDefault();
    if (!window.alongPairing) { setMsg('IPC 未就绪，请重启应用。', true); return; }
    saveBtn.disabled = true;
    setMsg('正在连接…', false);
    try {
      const res = await window.alongPairing.save(urlInput.value, tokenInput.value);
      if (res && res.ok) {
        tokenInput.value = '';
        if (statusLine) statusLine.textContent = '已保存 · 连接中';
        setMsg('已连接，可关闭窗口（托盘常驻）。', false);
      } else {
        setMsg((res && res.error) || '连接失败，请检查地址与令牌。', true);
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
      if (statusLine) statusLine.textContent = '未配对';
      setMsg('已解绑并清除本地令牌。', false);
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
      width: 396,
      height: 296,
      title: 'Along Desktop',
      frame: false,
      backgroundColor: '#121313',
      autoHideMenuBar: true,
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
