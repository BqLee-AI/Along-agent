declare module 'electron' {
  export const contextBridge: {
    exposeInMainWorld(apiKey: string, api: Record<string, unknown>): void;
  };
  export const ipcRenderer: {
    invoke(channel: string, ...args: unknown[]): Promise<unknown>;
    send(channel: string, ...args: unknown[]): void;
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
  };
  export const ipcMain: {
    handle(
      channel: string,
      listener: (event: unknown, ...args: unknown[]) => Promise<unknown> | unknown,
    ): void;
    on(channel: string, listener: (event: unknown, ...args: unknown[]) => void): void;
    removeHandler?(channel: string): void;
    removeAllListeners?(channel: string): void;
  };
  export const app: {
    getPath(name: string): string;
    whenReady(): Promise<void>;
    quit(): void;
    on?(event: string, listener: (...args: unknown[]) => void): void;
    getLoginItemSettings?(): { openAtLogin: boolean };
    setLoginItemSettings?(settings: { openAtLogin: boolean }): void;
  };
  export const Menu: {
    buildFromTemplate(items: unknown[]): unknown;
  };
  export class Tray {
    constructor(iconPath: string);
    setToolTip(tip: string): void;
    setContextMenu(menu: unknown): void;
  }
  export class BrowserWindow {
    constructor(options: Record<string, unknown>);
    [key: string]: unknown;
  }
}
