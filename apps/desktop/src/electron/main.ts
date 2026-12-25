import { existsSync, readFileSync } from 'node:fs';
import { join } from 'node:path';
import { DESKTOP_TOKEN_PATTERN } from '@along/contracts';
import { DesktopWsClient } from '../agent-client.js';
import { Win32HelperDriver } from '../driver.js';
import { DesktopOverlayController } from '../overlay.js';
import { ElectronOverlaySurface, type ElectronOverlayWindowCtor } from './overlay-window.js';

interface ElectronApp {
  getPath(name: string): string;
  whenReady(): Promise<void>;
  quit(): void;
}
interface ElectronTray {
  setToolTip(tip: string): void;
  setContextMenu(menu: unknown): void;
}
interface ElectronModule {
  app: ElectronApp;
  Menu: { buildFromTemplate(items: unknown[]): unknown };
  Tray: new (iconPath: string) => ElectronTray;
  BrowserWindow?: ElectronOverlayWindowCtor;
}

export interface DesktopPairingConfig {
  apiBaseUrl: string;
  token: string;
}

export function loadPairingConfig(configPath: string): DesktopPairingConfig | null {
  if (!existsSync(configPath)) return null;
  try {
    const parsed = JSON.parse(readFileSync(configPath, 'utf8')) as Partial<DesktopPairingConfig>;
    if (
      typeof parsed.apiBaseUrl !== 'string' ||
      !/^https?:\/\//i.test(parsed.apiBaseUrl) ||
      typeof parsed.token !== 'string' ||
      !DESKTOP_TOKEN_PATTERN.test(parsed.token)
    ) {
      return null;
    }
    return { apiBaseUrl: parsed.apiBaseUrl, token: parsed.token };
  } catch {
    return null;
  }
}

export async function startElectronCompanion(electron: ElectronModule): Promise<void> {
  await electron.app.whenReady();
  const userDataDir = electron.app.getPath('userData');
  const configPath = join(userDataDir, 'pairing.json');
  const helperPath = join(import.meta.dirname, '..', 'win32-helper.exe');
  const iconPath = join(import.meta.dirname, '..', 'tray-icon.png');

  const overlaySurface = electron.BrowserWindow
    ? new ElectronOverlaySurface(electron.BrowserWindow)
    : undefined;
  const overlay = new DesktopOverlayController(overlaySurface);

  const tray = new electron.Tray(iconPath);
  let client: DesktopWsClient | null = null;
  let status = 'unpaired';

  const refreshMenu = () => {
    tray.setToolTip(`Along Desktop Companion (${status})`);
    tray.setContextMenu(
      electron.Menu.buildFromTemplate([
        { label: `状态: ${status}`, enabled: false },
        { type: 'separator' },
        {
          label: '断开并退出',
          click: () => {
            overlay.clearAll();
            overlaySurface?.dispose();
            void client?.stop().finally(() => electron.app.quit());
          },
        },
      ]),
    );
  };

  refreshMenu();
  const cfg = loadPairingConfig(configPath);
  if (cfg) {
    client = new DesktopWsClient({
      apiBaseUrl: cfg.apiBaseUrl,
      token: cfg.token,
      appVersion: '0.1.0',
      driver: new Win32HelperDriver(helperPath),
      overlay,
      onStatusChange: (next) => {
        status = next;
        refreshMenu();
      },
    });
    client.start();
  }
}
