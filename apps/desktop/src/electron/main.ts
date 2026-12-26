import { existsSync } from 'node:fs';
import { join } from 'node:path';
import { DesktopWsClient, type SkydiveMicMode } from '../agent-client.js';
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
  on?(event: string, listener: (...args: unknown[]) => void): void;
  commandLine?: { appendSwitch(key: string, value?: string): void };
  getLoginItemSettings?(): { openAtLogin: boolean };
  setLoginItemSettings?(settings: { openAtLogin: boolean }): void;
}
export interface ElectronSession {
  defaultSession?: {
    setPermissionRequestHandler?(
      handler: (
        webContents: unknown,
        permission: string,
        callback: (granted: boolean) => void,
      ) => void,
    ): void;
    setPermissionCheckHandler?(
      handler: (webContents: unknown, permission: string) => boolean,
    ): void;
  };
}
export interface ElectronTray {
  setToolTip(tip: string): void;
  setContextMenu(menu: unknown): void;
}
export interface ElectronIpcMain {
  handle(
    channel: string,
    listener: (event: unknown, ...args: unknown[]) => Promise<unknown> | unknown,
  ): void;
  on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
  removeHandler?(channel: string): void;
  removeAllListeners?(channel: string): void;
}
export interface ElectronModule {
  app: ElectronApp;
  Menu: { buildFromTemplate(items: unknown[]): unknown };
  Tray: new (iconPath: string) => ElectronTray;
  screen?: {
    getPrimaryDisplay(): { workArea: { x: number; y: number; width: number; height: number } };
  };
  BrowserWindow?: ElectronOverlayWindowCtor & SkydiveBarWindowCtor & PairingWindowCtor;
  ipcMain?: ElectronIpcMain;
  session?: ElectronSession;
}

export type CompanionTrayStatus =
  | 'unpaired'
  | 'disconnected'
  | 'dormant'
  | 'active'
  | 'paused_by_human'
  | 'revoked';

export interface CompanionClientHandle {
  start(): void;
  stop(): Promise<void>;
  reconnectNow?(): void;
  pushMicrophonePcm16?(pcm16Bytes: Uint8Array, sampleRate: 16000 | 24000): boolean;
  setMicEnabled?(enabled: boolean): void;
  setMicMode?(mode: SkydiveMicMode): void;
  setPushToTalkUiPressed?(pressed: boolean): void;
  setScreenShareEnabled?(enabled: boolean): void;
  submitSkydiveConfirmDecision?(
    approvalId: string,
    presentationHash: string,
    decision: 'approve' | 'deny',
  ): boolean;
  resumeControlAfterTakeover?(): Promise<boolean>;
  requestEmergencyStop?(): Promise<void>;
}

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
  openPairingOnUnpaired?: boolean;
  createDriver?: (helperPath: string) => DesktopDriver;
  createClient?: (opts: {
    apiBaseUrl: string;
    token: string;
    appVersion: string;
    driver: DesktopDriver;
    overlay: DesktopOverlayController;
    onStatusChange: (status: Exclude<CompanionTrayStatus, 'unpaired'>) => void;
    onSkydiveStatus: (snapshot: SkydiveBarStatusSnapshot) => void;
    onAudioOut: (pcm16Base64: string, sampleRate: 16000 | 24000) => void;
    onClearPlayback: () => void;
  }) => CompanionClientHandle;
}

function resolveResourceFile(candidates: readonly string[]): string {
  for (const candidate of candidates) {
    if (existsSync(candidate)) return candidate;
  }
  return candidates[0]!;
}

export async function startElectronCompanion(
  electron: ElectronModule,
  options: StartCompanionOptions = {},
): Promise<CompanionRuntimeController> {
  electron.app.commandLine?.appendSwitch('autoplay-policy', 'no-user-gesture-required');
  await electron.app.whenReady();
  // Explicitly grant microphone media permission to our local sandboxed Skydive bar.
  electron.session?.defaultSession?.setPermissionRequestHandler?.((_wc, permission, callback) => {
    callback(permission === 'media' || permission === 'audioCapture');
  });
  electron.session?.defaultSession?.setPermissionCheckHandler?.(
    (_wc, permission) => permission === 'media' || permission === 'audioCapture',
  );
  // Keep tray companion alive when the pairing window is closed.
  electron.app.on?.('window-all-closed', (ev: unknown) => {
    if (ev && typeof ev === 'object' && 'preventDefault' in ev) {
      (ev as { preventDefault: () => void }).preventDefault();
    }
  });

  const userDataDir = electron.app.getPath('userData');
  const configPath = join(userDataDir, 'pairing.json');
  const electronProc = process as unknown as { resourcesPath?: unknown; defaultApp?: unknown };
  const packagedResources =
    typeof electronProc.resourcesPath === 'string' && !electronProc.defaultApp
      ? electronProc.resourcesPath
      : null;

  const helperPath = resolveResourceFile([
    ...(packagedResources ? [join(packagedResources, 'win32-helper.exe')] : []),
    join(import.meta.dirname, '..', 'win32-helper.exe'),
  ]);
  const iconPath = resolveResourceFile([
    ...(packagedResources ? [join(packagedResources, 'tray-icon.png')] : []),
    join(import.meta.dirname, '..', '..', 'assets', 'tray-icon.png'),
    join(import.meta.dirname, '..', 'tray-icon.png'),
  ]);
  const pairingPreloadPath = join(import.meta.dirname, 'preload-pairing.cjs');
  const skydivePreloadPath = join(import.meta.dirname, 'preload-skydive.cjs');
  const appVersion = options.appVersion ?? '0.3.0';

  const uiDir = join(userDataDir, 'ui');
  const overlaySurface = electron.BrowserWindow
    ? new ElectronOverlaySurface(electron.BrowserWindow)
    : undefined;
  const overlay = new DesktopOverlayController(overlaySurface);
  const skydiveBar = electron.BrowserWindow
    ? new ElectronSkydiveBar(
        electron.BrowserWindow,
        existsSync(skydivePreloadPath) ? skydivePreloadPath : undefined,
        uiDir,
        () => electron.screen?.getPrimaryDisplay().workArea,
      )
    : undefined;
  const pairingWindow = electron.BrowserWindow
    ? new ElectronPairingWindow(
        electron.BrowserWindow,
        existsSync(pairingPreloadPath) ? pairingPreloadPath : undefined,
      )
    : undefined;

  const tray = new electron.Tray(iconPath);
  let client: CompanionClientHandle | null = null;
  let activeConfig: DesktopPairingConfig | null = loadPairingConfig(configPath);
  let status: CompanionTrayStatus = activeConfig ? 'disconnected' : 'unpaired';
  let autoStartEnabled = Boolean(electron.app.getLoginItemSettings?.().openAtLogin);
  let micEnabled = true;
  let micMode: SkydiveMicMode = 'free_mic';
  let pttActive = false;
  let screenEnabled = true;
  let activeSkydiveMode: 'skydive_guide' | 'skydive_act' = 'skydive_guide';
  let lastBarSnapshot: SkydiveBarStatusSnapshot | null = null;
  let activeTranscriptRole: 'user' | 'assistant' | null = null;
  let activeTranscriptText = '';
  let activeTranscriptAt = 0;

  const mergeTranscriptChunk = (
    role: 'user' | 'assistant',
    chunk: string,
    isFinal: boolean,
  ): { role: 'user' | 'assistant'; text: string } => {
    const now = Date.now();
    const cleaned = chunk.replace(/\s+/g, ' ');
    const sameTurn =
      activeTranscriptRole === role &&
      activeTranscriptText.length > 0 &&
      now - activeTranscriptAt < 4500;
    if (!sameTurn) {
      activeTranscriptRole = role;
      activeTranscriptText = cleaned.trimStart();
    } else if (cleaned.trim().startsWith(activeTranscriptText.trim())) {
      // Upstream sent cumulative transcript snapshot (e.g. OpenAI `.done`).
      activeTranscriptText = cleaned.trim();
    } else if (!isFinal || !activeTranscriptText.endsWith(cleaned.trim())) {
      // Append incremental delta chunk (Gemini Live streams word/syllable deltas).
      const prev = activeTranscriptText;
      const next = cleaned;
      const needsSpace =
        /[A-Za-z0-9]$/u.test(prev) && /^[A-Za-z0-9]/u.test(next) && !prev.endsWith(' ');
      activeTranscriptText = `${prev}${needsSpace ? ' ' : ''}${next}`;
    }
    if (activeTranscriptText.length > 220) {
      activeTranscriptText = activeTranscriptText.slice(-220);
    }
    activeTranscriptAt = now;
    return { role, text: activeTranscriptText.trim() };
  };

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
    skydiveBar?.clearPlayback();
    skydiveBar?.hide();
    lastBarSnapshot = null;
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

  const syncBar = (snapshot: SkydiveBarStatusSnapshot) => {
    lastBarSnapshot = snapshot;
    skydiveBar?.update(snapshot);
  };

  const applyMicMode = (nextMode: SkydiveMicMode) => {
    micMode = nextMode;
    pttActive = false;
    client?.setMicMode?.(micMode);
    if (lastBarSnapshot) {
      syncBar({ ...lastBarSnapshot, micMode, pttActive: false });
    }
    refreshMenu();
  };

  const connectWithConfig = (cfg: DesktopPairingConfig) => {
    const driver = options.createDriver
      ? options.createDriver(helperPath)
      : new Win32HelperDriver(helperPath);

    const handleStatus = (next: Exclude<CompanionTrayStatus, 'unpaired'>) => {
      status = next;
      if (next === 'revoked') {
        overlay.clearAll();
        skydiveBar?.clearPlayback();
        skydiveBar?.hide();
        lastBarSnapshot = null;
        clearPairingConfig(configPath);
        activeConfig = null;
      } else if (next === 'dormant' || next === 'disconnected') {
        overlay.clearAll();
        skydiveBar?.clearPlayback();
        skydiveBar?.hide();
        pttActive = false;
        lastBarSnapshot = null;
      } else if (next === 'paused_by_human' && lastBarSnapshot) {
        syncBar({ ...lastBarSnapshot, pausedByHuman: true, pendingConfirmation: null });
      } else if (next === 'active' && lastBarSnapshot?.pausedByHuman) {
        syncBar({ ...lastBarSnapshot, pausedByHuman: false });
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
        onSkydiveStatus: syncBar,
        onAudioOut: (b64, rate) => skydiveBar?.playAudioOut(b64, rate),
        onClearPlayback: () => skydiveBar?.clearPlayback(),
      });
    } else {
      client = new DesktopWsClient({
        apiBaseUrl: cfg.apiBaseUrl,
        token: cfg.token,
        appVersion,
        driver,
        overlay,
        skydiveHooks: {
          onSessionLease: (sessionId, mode) => {
            if (mode === 'skydive_guide' || mode === 'skydive_act') {
              activeSkydiveMode = mode;
              if (!lastBarSnapshot || lastBarSnapshot.sessionId !== sessionId) {
                lastBarSnapshot = {
                  sessionId,
                  mode,
                  state: 'connecting',
                  activeSec: 0,
                  maxDurationSec: 1800,
                  remainingDailySec: 3600,
                  micEnabled,
                  micMode,
                  pttActive: false,
                  screenEnabled,
                  pausedByHuman: false,
                  pendingConfirmation: null,
                };
              }
            }
            pttActive = false;
            activeTranscriptRole = null;
            activeTranscriptText = '';
            activeTranscriptAt = 0;
          },
          onPttActiveChange: (active) => {
            pttActive = active;
            if (lastBarSnapshot) {
              syncBar({ ...lastBarSnapshot, micMode, pttActive });
            }
          },
          onAudioOut: (pcm16Base64, sampleRate) => {
            skydiveBar?.playAudioOut(pcm16Base64, sampleRate);
          },
          onBargeInClearPlayback: () => {
            skydiveBar?.clearPlayback();
            if (activeTranscriptRole === 'assistant') {
              activeTranscriptAt = 0;
            }
          },
          onStatus: (msg) => {
            const carriedTranscript =
              msg.state === 'ended' ? undefined : (msg.message ?? lastBarSnapshot?.lastTranscript);
            const carriedRole =
              msg.state === 'ended' || msg.message ? undefined : lastBarSnapshot?.transcriptRole;
            if (msg.state === 'ended') {
              pttActive = false;
              activeTranscriptRole = null;
              activeTranscriptText = '';
            }
            syncBar({
              sessionId: msg.session_id,
              mode: activeSkydiveMode,
              state: msg.state,
              activeSec: msg.active_sec,
              maxDurationSec: msg.max_duration_sec,
              remainingDailySec: msg.remaining_daily_sec,
              micEnabled,
              micMode,
              pttActive,
              screenEnabled,
              pausedByHuman: status === 'paused_by_human',
              pendingConfirmation: lastBarSnapshot?.pendingConfirmation ?? null,
              ...(carriedTranscript ? { lastTranscript: carriedTranscript } : {}),
              ...(carriedRole ? { transcriptRole: carriedRole } : {}),
            });
          },
          onTranscript: (role, text, final) => {
            if (!lastBarSnapshot) return;
            const merged = mergeTranscriptChunk(role, text, final);
            if (!merged.text) return;
            syncBar({
              ...lastBarSnapshot,
              transcriptRole: merged.role,
              lastTranscript: merged.text,
            });
          },
          onConfirmRequest: (req) => {
            if (!lastBarSnapshot) return;
            syncBar({
              ...lastBarSnapshot,
              mode: 'skydive_act',
              pendingConfirmation: {
                approvalId: req.approval_id,
                presentationHash: req.presentation_hash,
                actionSummary: req.action_summary,
                reason: req.reason,
              },
            });
          },
          onConfirmCleared: () => {
            if (!lastBarSnapshot) return;
            syncBar({ ...lastBarSnapshot, pendingConfirmation: null });
          },
          onControlResumed: () => {
            if (!lastBarSnapshot) return;
            syncBar({ ...lastBarSnapshot, pausedByHuman: false });
          },
        },
        onStatusChange: handleStatus,
      });
    }
    client.setMicMode?.(micMode);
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

  // Register sandboxed preload IPC handlers when running inside Electron.
  const ipc = electron.ipcMain;
  if (ipc) {
    ipc.removeHandler?.('along:pairing:save');
    ipc.removeHandler?.('along:pairing:unpair');
    ipc.handle('along:pairing:save', async (_ev, payload) => {
      const data = (payload ?? {}) as { apiBaseUrl?: string; token?: string };
      return applyPairing({
        apiBaseUrl: String(data.apiBaseUrl ?? ''),
        token: String(data.token ?? ''),
      });
    });
    ipc.handle('along:pairing:unpair', async () => {
      await unpair();
      return { ok: true };
    });
    ipc.on('along:skydive:audio-in', (_ev, pcm16Raw, sampleRate) => {
      const rate = sampleRate === 24000 ? 24000 : 16000;
      const bytes =
        pcm16Raw instanceof Uint8Array
          ? pcm16Raw
          : ArrayBuffer.isView(pcm16Raw)
            ? new Uint8Array(pcm16Raw.buffer, pcm16Raw.byteOffset, pcm16Raw.byteLength)
            : null;
      if (bytes && bytes.length > 0) {
        client?.pushMicrophonePcm16?.(bytes, rate);
      }
    });
    ipc.on('along:skydive:set-mic', (_ev, enabled) => {
      micEnabled = Boolean(enabled);
      if (!micEnabled) pttActive = false;
      client?.setMicEnabled?.(micEnabled);
      if (lastBarSnapshot) syncBar({ ...lastBarSnapshot, micEnabled, pttActive });
    });
    ipc.on('along:skydive:set-mic-mode', (_ev, mode) => {
      applyMicMode(mode === 'push_to_talk' ? 'push_to_talk' : 'free_mic');
    });
    ipc.on('along:skydive:ptt-pressed', (_ev, pressed) => {
      client?.setPushToTalkUiPressed?.(Boolean(pressed));
    });
    ipc.on('along:skydive:set-screen', (_ev, enabled) => {
      screenEnabled = Boolean(enabled);
      client?.setScreenShareEnabled?.(screenEnabled);
      if (lastBarSnapshot) syncBar({ ...lastBarSnapshot, screenEnabled });
    });
    ipc.on('along:skydive:confirm', (_ev, payload) => {
      const data = (payload ?? {}) as {
        approvalId?: string;
        presentationHash?: string;
        decision?: 'approve' | 'deny';
      };
      if (
        data.approvalId &&
        data.presentationHash &&
        (data.decision === 'approve' || data.decision === 'deny')
      ) {
        client?.submitSkydiveConfirmDecision?.(
          data.approvalId,
          data.presentationHash,
          data.decision,
        );
      }
    });
    ipc.on('along:skydive:resume-control', () => {
      void client?.resumeControlAfterTakeover?.();
    });
    ipc.on('along:skydive:stop', () => {
      skydiveBar?.clearPlayback();
      void client?.requestEmergencyStop?.();
    });
    ipc.on('along:skydive:move-by', (_ev, payload) => {
      const data = (payload ?? {}) as { dx?: number; dy?: number };
      if (typeof data.dx === 'number' && typeof data.dy === 'number') {
        skydiveBar?.moveBy(data.dx, data.dy);
      }
    });
    ipc.on('along:skydive:resize-to', (_ev, payload) => {
      const data = (payload ?? {}) as { width?: number; height?: number };
      if (typeof data.width === 'number' && typeof data.height === 'number') {
        skydiveBar?.resizeTo(data.width, data.height);
      }
    });
    ipc.on('along:skydive:set-compact', (_ev, compact) => {
      skydiveBar?.setCompact(Boolean(compact));
    });
  }

  const dispose = async () => {
    ipc?.removeHandler?.('along:pairing:save');
    ipc?.removeHandler?.('along:pairing:unpair');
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
        ...(activeConfig && status === 'disconnected'
          ? [
              {
                label: '立即重连',
                click: () => {
                  client?.reconnectNow?.();
                },
              },
            ]
          : []),
        { type: 'separator' },
        {
          label: '配对设置…',
          click: () => openPairingDialog(),
        },
        {
          label: '语音模式：按住说话 (右Ctrl)',
          type: 'checkbox',
          checked: micMode === 'push_to_talk',
          click: (item: { checked?: boolean }) => {
            applyMicMode(
              (item?.checked ?? micMode !== 'push_to_talk') ? 'push_to_talk' : 'free_mic',
            );
          },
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
  } else if (options.openPairingOnUnpaired !== false) {
    openPairingDialog();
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

// Auto-bootstrap when launched directly by the Electron runtime or packaged Windows .exe.
if (
  typeof process !== 'undefined' &&
  typeof (process.versions as Record<string, unknown> | undefined)?.electron === 'string'
) {
  void import('electron')
    .then((mod) => {
      const electron = ('default' in mod ? mod.default : mod) as unknown as ElectronModule;
      return startElectronCompanion(electron);
    })
    .catch((err) => {
      console.error('[along-desktop] failed to bootstrap Electron companion:', err);
    });
}
