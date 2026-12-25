import { afterEach, describe, expect, test } from 'bun:test';
import { existsSync, mkdtempSync, readFileSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import {
  clearPairingConfig,
  ElectronPairingWindow,
  loadPairingConfig,
  maskDesktopToken,
  savePairingConfig,
  validatePairingConfig,
  type PairingWindowLike,
  type PairingWindowOptions,
} from '../src/electron/pairing-window.js';
import { startElectronCompanion, type ElectronModule } from '../src/electron/main.js';
import type { DesktopDriver } from '../src/driver.js';

const VALID_TOKEN = `along_dsk_${'A'.repeat(43)}`;
const tempDirs: string[] = [];

afterEach(() => {
  while (tempDirs.length > 0) {
    rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

function makeTempDir(): string {
  const dir = mkdtempSync(join(tmpdir(), 'along-desktop-test-'));
  tempDirs.push(dir);
  return dir;
}

const noopDriver: DesktopDriver = {
  async start() {},
  async stop() {},
  async arm() {},
  async disarm() {},
  async getDisplays() {
    return [];
  },
  async getForegroundWindow() {
    return { process: 'explorer.exe', title: 'Desktop', privilege: 'standard' };
  },
  async captureDisplay() {
    return { width: 1280, height: 720, screenshotBase64: '' };
  },
  async click() {},
  async move() {},
  async drag() {},
  async scroll() {},
  async typeText() {},
  async pressKey() {},
  onEvent() {},
};

describe('Phase 3B Windows packaging config, tray pairing loop & auto-start', () => {
  test('validates, persists, masks and clears pairing config without accepting invalid tokens or URL userinfo', () => {
    expect(
      validatePairingConfig({ apiBaseUrl: 'https://user:pass@along.test', token: VALID_TOKEN }).ok,
    ).toBe(false);
    expect(
      validatePairingConfig({ apiBaseUrl: 'https://along.test', token: 'along_ext_wrong' }).ok,
    ).toBe(false);
    expect(validatePairingConfig({ apiBaseUrl: 'ftp://along.test', token: VALID_TOKEN }).ok).toBe(
      false,
    );

    const valid = validatePairingConfig({
      apiBaseUrl: 'https://along.example.com/',
      token: VALID_TOKEN,
    });
    expect(valid).toEqual({
      ok: true,
      config: { apiBaseUrl: 'https://along.example.com', token: VALID_TOKEN },
    });
    expect(maskDesktopToken(VALID_TOKEN)).not.toBe(VALID_TOKEN);

    const dir = makeTempDir();
    const cfgPath = join(dir, 'pairing.json');
    savePairingConfig(cfgPath, { apiBaseUrl: 'https://along.example.com', token: VALID_TOKEN });
    expect(loadPairingConfig(cfgPath)).toEqual({
      apiBaseUrl: 'https://along.example.com',
      token: VALID_TOKEN,
    });
    clearPairingConfig(cfgPath);
    expect(loadPairingConfig(cfgPath)).toBeNull();
  });

  test('tray companion handles pairing, login auto-start toggle, IPC controls, unpair cleanup and remote revocation', async () => {
    const userDataDir = makeTempDir();
    let loginOpenAtLogin = false;
    let clientStarted = 0;
    let clientStopped = 0;
    let windowAllClosedPrevented = false;
    const micChunks: number[] = [];
    const confirmDecisions: Array<{ id: string; hash: string; decision: string }> = [];
    let micToggleState = true;
    let screenToggleState = true;
    let resumedCount = 0;
    let emergencyStopCount = 0;
    const playedAudio: Array<{ pcm16Base64: string; sampleRate: number }> = [];
    let playbackClears = 0;
    const emitters: Array<(s: 'dormant' | 'active' | 'paused_by_human' | 'revoked') => void> = [];
    const audioOutTriggers: Array<(b64: string, rate: 16000 | 24000) => void> = [];
    const clearTriggers: Array<() => void> = [];
    const statusTriggers: Array<
      (snap: import('../src/electron/skydive-bar.js').SkydiveBarStatusSnapshot) => void
    > = [];
    const ipcHandlers = new Map<string, (ev: unknown, ...args: unknown[]) => unknown>();
    const ipcListeners = new Map<string, (ev: unknown, ...args: unknown[]) => void>();
    const openedPairingOptions: PairingWindowOptions[] = [];
    let lastPairingUrl = '';

    class FakeWindow implements PairingWindowLike {
      private destroyed = false;
      readonly webContents = {
        executeJavaScript: () => {},
        send: (channel: string, payload?: unknown) => {
          if (channel === 'along:skydive:audio-out' && payload && typeof payload === 'object') {
            playedAudio.push(payload as { pcm16Base64: string; sampleRate: number });
          } else if (channel === 'along:skydive:clear-playback') {
            playbackClears += 1;
          }
        },
      };
      constructor(opts: unknown) {
        const maybePairing = opts as Partial<PairingWindowOptions>;
        if (maybePairing.title === 'Along 桌面伴侣配对设置') {
          openedPairingOptions.push(opts as PairingWindowOptions);
        }
      }
      setAlwaysOnTop() {}
      setIgnoreMouseEvents() {}
      setBounds() {}
      showInactive() {}
      hide() {}
      focus() {}
      loadURL(url: string) {
        if (url.includes('Along')) lastPairingUrl = url;
      }
      close() {
        this.destroyed = true;
      }
      isDestroyed() {
        return this.destroyed;
      }
    }

    const appEvents = new Map<string, (...args: unknown[]) => void>();
    const electron: ElectronModule = {
      app: {
        getPath: () => userDataDir,
        whenReady: async () => {},
        quit: () => {},
        on: (event, listener) => {
          appEvents.set(event, listener);
        },
        getLoginItemSettings: () => ({ openAtLogin: loginOpenAtLogin }),
        setLoginItemSettings: ({ openAtLogin }) => {
          loginOpenAtLogin = openAtLogin;
        },
      },
      Menu: { buildFromTemplate: (items) => items },
      Tray: class {
        setToolTip() {}
        setContextMenu() {}
      },
      BrowserWindow: FakeWindow as unknown as NonNullable<ElectronModule['BrowserWindow']>,
      ipcMain: {
        handle: (ch, fn) => {
          ipcHandlers.set(ch, fn);
        },
        on: (ch, fn) => {
          ipcListeners.set(ch, fn);
        },
        removeHandler: (ch) => {
          ipcHandlers.delete(ch);
        },
      },
    };

    const ctrl = await startElectronCompanion(electron, {
      openPairingOnUnpaired: true,
      createDriver: () => noopDriver,
      createClient: ({ onStatusChange, onSkydiveStatus, onAudioOut, onClearPlayback }) => {
        emitters.push(onStatusChange);
        statusTriggers.push(onSkydiveStatus);
        audioOutTriggers.push(onAudioOut);
        clearTriggers.push(onClearPlayback);
        return {
          start() {
            clientStarted += 1;
          },
          async stop() {
            clientStopped += 1;
          },
          pushMicrophonePcm16(bytes) {
            micChunks.push(bytes.length);
            return true;
          },
          setMicEnabled(v) {
            micToggleState = v;
          },
          setScreenShareEnabled(v) {
            screenToggleState = v;
          },
          submitSkydiveConfirmDecision(id, hash, decision) {
            confirmDecisions.push({ id, hash, decision });
            return true;
          },
          async resumeControlAfterTakeover() {
            resumedCount += 1;
            return true;
          },
          async requestEmergencyStop() {
            emergencyStopCount += 1;
          },
        };
      },
    });

    // Unpaired startup opens pairing dialog and prevents quit when window closes.
    expect(openedPairingOptions.length).toBeGreaterThanOrEqual(1);
    appEvents.get('window-all-closed')?.({
      preventDefault() {
        windowAllClosedPrevented = true;
      },
    });
    expect(windowAllClosedPrevented).toBe(true);

    expect(ctrl.getStatus()).toBe('unpaired');
    expect(ctrl.isAutoStartEnabled()).toBe(false);

    // Invalid token via IPC rejected cleanly without writing config.
    expect(
      await ipcHandlers.get('along:pairing:save')?.(
        {},
        { apiBaseUrl: 'https://along.test', token: 'bad' },
      ),
    ).toMatchObject({ ok: false });
    expect(existsSync(join(userDataDir, 'pairing.json'))).toBe(false);

    // Valid pairing via IPC saves config, starts WS client, and opens sandboxed pairing window without plaintext token.
    expect(
      await ipcHandlers.get('along:pairing:save')?.(
        {},
        { apiBaseUrl: 'https://along.test', token: VALID_TOKEN },
      ),
    ).toEqual({ ok: true });
    expect(clientStarted).toBe(1);
    expect(existsSync(join(userDataDir, 'pairing.json'))).toBe(true);

    ctrl.openPairingDialog();
    expect(openedPairingOptions.at(-1)?.webPreferences).toMatchObject({
      contextIsolation: true,
      nodeIntegration: false,
      sandbox: true,
    });
    expect(decodeURIComponent(lastPairingUrl)).not.toContain(VALID_TOKEN);

    // Skydive IPC channels forward mic audio, speaker playback, toggles, confirm, resume & emergency stop.
    statusTriggers.at(-1)?.({
      sessionId: 'sky-ipc-1',
      mode: 'skydive_act',
      state: 'live',
      activeSec: 5,
      maxDurationSec: 600,
      remainingDailySec: 3595,
      micEnabled: true,
      screenEnabled: true,
    });
    audioOutTriggers.at(-1)?.('AAEC', 24000);
    clearTriggers.at(-1)?.();
    expect(playedAudio).toEqual([{ pcm16Base64: 'AAEC', sampleRate: 24000 }]);
    expect(playbackClears).toBeGreaterThanOrEqual(1);

    ipcListeners.get('along:skydive:audio-in')?.({}, new Uint8Array([1, 2, 3, 4]), 16000);
    ipcListeners.get('along:skydive:set-mic')?.({}, false);
    ipcListeners.get('along:skydive:set-screen')?.({}, false);
    ipcListeners.get('along:skydive:confirm')?.(
      {},
      { approvalId: 'app-1', presentationHash: 'a'.repeat(64), decision: 'approve' },
    );
    ipcListeners.get('along:skydive:resume-control')?.({});
    ipcListeners.get('along:skydive:stop')?.({});
    expect(micChunks).toEqual([4]);
    expect(micToggleState).toBe(false);
    expect(screenToggleState).toBe(false);
    expect(confirmDecisions).toEqual([{ id: 'app-1', hash: 'a'.repeat(64), decision: 'approve' }]);
    expect(resumedCount).toBe(1);
    expect(emergencyStopCount).toBe(1);

    // Toggle Windows auto-start login item.
    expect(ctrl.setAutoStart(true)).toBe(true);
    expect(loginOpenAtLogin).toBe(true);
    expect(ctrl.setAutoStart(false)).toBe(false);
    expect(loginOpenAtLogin).toBe(false);

    // Remote Web revocation clears local pairing file immediately.
    emitters.at(-1)?.('revoked');
    expect(ctrl.getStatus()).toBe('revoked');
    expect(existsSync(join(userDataDir, 'pairing.json'))).toBe(false);

    // Re-pair and unpair cleanly via IPC.
    await ctrl.applyPairing({ apiBaseUrl: 'https://along.test', token: VALID_TOKEN });
    expect(await ipcHandlers.get('along:pairing:unpair')?.({})).toEqual({ ok: true });
    expect(ctrl.getStatus()).toBe('unpaired');
    expect(clientStopped).toBeGreaterThanOrEqual(2);
    expect(existsSync(join(userDataDir, 'pairing.json'))).toBe(false);

    // Direct pairing window smoke check.
    const pw = new ElectronPairingWindow(FakeWindow as never);
    pw.open({ paired: false, apiBaseUrl: '', maskedToken: null, status: 'unpaired' });
    pw.close();
    await ctrl.dispose();
  });

  test('electron-builder.yml enforces asInvoker ordinary privilege, NSIS+Portable .exe targets, preload scripts, win32-helper bundling and zero node-gyp', () => {
    const root = join(import.meta.dirname, '..');
    const yaml = readFileSync(join(root, 'electron-builder.yml'), 'utf8');
    expect(yaml).toMatch(/requestedExecutionLevel:\s*asInvoker\b/u);
    expect(yaml).not.toContain('requireAdministrator');
    expect(yaml).toMatch(/npmRebuild:\s*false\b/u);
    expect(yaml).toMatch(/target:\s*nsis\b/u);
    expect(yaml).toMatch(/target:\s*portable\b/u);
    expect(yaml).toContain('dist/electron/preload-pairing.cjs');
    expect(yaml).toContain('dist/electron/preload-skydive.cjs');
    expect(yaml).toContain('dist/win32-helper.exe');
    expect(yaml).toContain('assets/tray-icon.png');
    expect(existsSync(join(root, 'assets', 'tray-icon.png'))).toBe(true);
  });
});
