import { join } from 'node:path';
import { DesktopWsClient } from '../agent-client.js';
import { Win32HelperDriver, type DesktopDriver } from '../driver.js';
import { DesktopOverlayController } from '../overlay.js';
import { ElectronOverlaySurface, type ElectronOverlayWindowCtor } from './overlay-window.js';
import {
  clearPairingConfig,
  ElectronPairingWindow,
  loadPairingConfig,
  maskDesktopToken,
  savePairingConfig,
  validatePairingConfig,
  type DesktopPairingConfig,
  type PairingWindowCtor,
} from './pairing-window.js';
import {
  ElectronSkydiveBar,
  type SkydiveBarStatusSnapshot,
  type SkydiveBarWindowCtor,
} from './skydive-bar.js';

export interface ElectronApp {
  getPath(name: string): string;
  whenReady(): Promise<void>;
  quit(): void;
  getLoginItemSettings?(): { openAtLogin: boolean };
  setLoginItemSettings?(settings: { openAtLogin: boolean }): void;
}
export interface ElectronTray {
  setToolTip(tip: string): void;
  setContextMenu(menu: unknown): void;
}
export interface ElectronModule {
  app: ElectronApp;
  Menu: { buildFromTemplate(items: unknown[]): unknown };
  Tray: new (iconPath: string) => ElectronTray;
  BrowserWindow?: ElectronOverlayWindowCtor & SkydiveBarWindowCtor & PairingWindowCtor;
}

export type CompanionTrayStatus =
  | 'unpaired'
  | 'disconnected'
  | 'dormant'
  | 'active'
  | 'paused_by_human'
  | 'revoked';

export interface CompanionRuntimeController {
  getStatus(): CompanionTrayStatus;
  getPairingConfig(): DesktopPairingConfig | null;
  isAutoStartEnabled(): boolean;
  setAutoStart(enabled: boolean): boolean;
  openPairingDialog(): void;
  applyPairing(input: DesktopPairingConfig): Promise<{ ok: true } | { ok: false; error: string }>;
  unpair(): Promise<void>;
  dispose(): Promise<void>;
}

export { loadPairingConfig, savePairingConfig, clearPairingConfig, validatePairingConfig };
export type { DesktopPairingConfig };

export interface StartCompanionOptions {
  appVersion?: string;
  createDriver?: (helperPath: string) => DesktopDriver;
  createClient?: (opts: {
    apiBaseUrl: string;
    token: string;
    appVersion: string;
    driver: DesktopDriver;
    overlay: DesktopOverlayController;
    onStatusChange: (status: Exclude<CompanionTrayStatus, 'unpaired'>) => void;
    onSkydiveStatus: (snapshot: SkydiveBarStatusSnapshot) => void;
  }) => { start(): void; stop(): Promise<void> };
}

export async function startElectronCompanion(
  electron: ElectronModule,
  options: StartCompanionOptions = {},
): Promise<CompanionRuntimeController> {
  await electron.app.whenReady();
  const userDataDir = electron.app.getPath('userData');
  const configPath = join(userDataDir, 'pairing.json');
  const electronProc = process as unknown as { resourcesPath?: unknown; defaultApp?: unknown };
  const resourcesBase =
    typeof electronProc.resourcesPath === 'string' && !electronProc.defaultApp
      ? electronProc.resourcesPath
      : join(import.meta.dirname, '..');
  const helperPath = join(resourcesBase, 'win32-helper.exe');
  const iconPath = join(resourcesBase, 'tray-icon.png');
  const appVersion = options.appVersion ?? '0.3.0';

  const overlaySurface = electron.BrowserWindow
    ? new ElectronOverlaySurface(electron.BrowserWindow)
    : undefined;
  const overlay = new DesktopOverlayController(overlaySurface);
  const skydiveBar = electron.BrowserWindow
    ? new ElectronSkydiveBar(electron.BrowserWindow)
    : undefined;
  const pairingWindow = electron.BrowserWindow
    ? new ElectronPairingWindow(electron.BrowserWindow)
    : undefined;

  const tray = new electron.Tray(iconPath);
  let client: { start(): void; stop(): Promise<void> } | null = null;
  let activeConfig: DesktopPairingConfig | null = loadPairingConfig(configPath);
  let status: CompanionTrayStatus = activeConfig ? 'disconnected' : 'unpaired';
  let autoStartEnabled = Boolean(electron.app.getLoginItemSettings?.().openAtLogin);

  const openPairingDialog = () => {
    pairingWindow?.open({
      paired: activeConfig !== null,
      apiBaseUrl: activeConfig?.apiBaseUrl ?? '',
      maskedToken: activeConfig ? maskDesktopToken(activeConfig.token) : null,
      status,
    });
  };

  const setAutoStart = (enabled: boolean): boolean => {
    autoStartEnabled = enabled;
    electron.app.setLoginItemSettings?.({ openAtLogin: enabled });
    refreshMenu();
    return autoStartEnabled;
  };

  const stopClientAndUi = async () => {
    overlay.clearAll();
    skydiveBar?.hide();
    const current = client;
    client = null;
    if (current) {
      await current.stop().catch(() => undefined);
    }
  };

  const unpair = async () => {
    await stopClientAndUi();
    clearPairingConfig(configPath);
    activeConfig = null;
    status = 'unpaired';
    refreshMenu();
  };

  const connectWithConfig = (cfg: DesktopPairingConfig) => {
    const driver = options.createDriver
      ? options.createDriver(helperPath)
      : new Win32HelperDriver(helperPath);
    let lastBarSnapshot: SkydiveBarStatusSnapshot | null = null;

    const handleStatus = (next: Exclude<CompanionTrayStatus, 'unpaired'>) => {
      status = next;
      if (next === 'revoked') {
        overlay.clearAll();
        skydiveBar?.hide();
        clearPairingConfig(configPath);
        activeConfig = null;
      } else if (next === 'dormant' || next === 'disconnected') {
        overlay.clearAll();
        skydiveBar?.hide();
      } else if (next === 'paused_by_human' && lastBarSnapshot) {
        lastBarSnapshot = { ...lastBarSnapshot, pausedByHuman: true, pendingConfirmation: null };
        skydiveBar?.update(lastBarSnapshot);
      }
      refreshMenu();
    };

    if (options.createClient) {
      client = options.createClient({
        apiBaseUrl: cfg.apiBaseUrl,
        token: cfg.token,
        appVersion,
        driver,
        overlay,
        onStatusChange: handleStatus,
        onSkydiveStatus: (snap) => {
          lastBarSnapshot = snap;
          skydiveBar?.update(snap);
        },
      });
    } else {
      client = new DesktopWsClient({
        apiBaseUrl: cfg.apiBaseUrl,
        token: cfg.token,
        appVersion,
        driver,
        overlay,
        skydiveHooks: {
          onStatus: (msg) => {
            lastBarSnapshot = {
              sessionId: msg.session_id,
              mode: lastBarSnapshot?.mode ?? 'skydive_guide',
              state: msg.state,
              activeSec: msg.active_sec,
              maxDurationSec: msg.max_duration_sec,
              remainingDailySec: msg.remaining_daily_sec,
              micEnabled: true,
              screenEnabled: true,
              pausedByHuman: status === 'paused_by_human',
              pendingConfirmation: lastBarSnapshot?.pendingConfirmation ?? null,
              ...(msg.message ? { lastTranscript: msg.message } : {}),
            };
            skydiveBar?.update(lastBarSnapshot);
          },
          onTranscript: (_role, text) => {
            if (!lastBarSnapshot) return;
            lastBarSnapshot = { ...lastBarSnapshot, lastTranscript: text };
            skydiveBar?.update(lastBarSnapshot);
          },
          onConfirmRequest: (req) => {
            if (!lastBarSnapshot) return;
            lastBarSnapshot = {
              ...lastBarSnapshot,
              mode: 'skydive_act',
              pendingConfirmation: {
                approvalId: req.approval_id,
                actionSummary: req.action_summary,
                reason: req.reason,
              },
            };
            skydiveBar?.update(lastBarSnapshot);
          },
          onConfirmCleared: () => {
            if (!lastBarSnapshot) return;
            lastBarSnapshot = { ...lastBarSnapshot, pendingConfirmation: null };
            skydiveBar?.update(lastBarSnapshot);
          },
          onControlResumed: () => {
            if (!lastBarSnapshot) return;
            lastBarSnapshot = { ...lastBarSnapshot, pausedByHuman: false };
            skydiveBar?.update(lastBarSnapshot);
          },
        },
        onStatusChange: handleStatus,
      });
    }
    client.start();
  };

  const applyPairing = async (
    input: DesktopPairingConfig,
  ): Promise<{ ok: true } | { ok: false; error: string }> => {
    const validated = validatePairingConfig(input);
    if (!validated.ok) return validated;
    await stopClientAndUi();
    savePairingConfig(configPath, validated.config);
    activeConfig = validated.config;
    status = 'disconnected';
    connectWithConfig(validated.config);
    refreshMenu();
    return { ok: true };
  };

  const dispose = async () => {
    await stopClientAndUi();
    overlaySurface?.dispose();
    skydiveBar?.dispose();
    pairingWindow?.close();
  };

  const refreshMenu = () => {
    tray.setToolTip(`Along Desktop Companion (${status})`);
    tray.setContextMenu(
      electron.Menu.buildFromTemplate([
        { label: `状态: ${status}`, enabled: false },
        { type: 'separator' },
        {
          label: '配对设置…',
          click: () => openPairingDialog(),
        },
        {
          label: '开机自动启动',
          type: 'checkbox',
          checked: autoStartEnabled,
          click: (item: { checked?: boolean }) => {
            setAutoStart(item?.checked ?? !autoStartEnabled);
          },
        },
        {
          label: '解绑设备并清除本地令牌',
          enabled: activeConfig !== null,
          click: () => {
            void unpair();
          },
        },
        { type: 'separator' },
        {
          label: '断开并退出',
          click: () => {
            void dispose().finally(() => electron.app.quit());
          },
        },
      ]),
    );
  };

  refreshMenu();
  if (activeConfig) {
    connectWithConfig(activeConfig);
  }

  return {
    getStatus: () => status,
    getPairingConfig: () => activeConfig,
    isAutoStartEnabled: () => autoStartEnabled,
    setAutoStart,
    openPairingDialog,
    applyPairing,
    unpair,
    dispose,
  };
}
