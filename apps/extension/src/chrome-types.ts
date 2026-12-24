/**
 * Minimal Chrome / Edge Manifest V3 type declarations for the Along Side Panel
 * extension. Keeps `@along/extension` dependency-free and strictly scoped to the
 * declared minimal permissions (sidePanel, activeTab, scripting, storage) plus
 * on-demand optional `debugger` permission for explicit single-tab takeover.
 */
export interface ChromeTab {
  id?: number;
  url?: string;
  title?: string;
  incognito?: boolean;
}

export interface ChromeDebuggee {
  tabId?: number;
}

export interface ChromeTabRemoveInfo {
  windowId: number;
  isWindowClosing: boolean;
}

export interface ChromeEvent<Listener extends (...args: never[]) => void> {
  addListener(callback: Listener): void;
  removeListener(callback: Listener): void;
}

export interface ChromeScriptingResult<T = unknown> {
  frameId: number;
  result?: T;
}

export interface ChromeApi {
  sidePanel?: {
    setPanelBehavior(options: { openPanelOnActionClick: boolean }): Promise<void>;
  };
  tabs?: {
    query(queryInfo: { active: boolean; currentWindow: boolean }): Promise<ChromeTab[]>;
    create(createProperties: { url: string }): Promise<ChromeTab>;
    get?(tabId: number): Promise<ChromeTab>;
    onRemoved?: ChromeEvent<(tabId: number, removeInfo: ChromeTabRemoveInfo) => void>;
  };
  scripting?: {
    executeScript<Args extends unknown[], Result>(injection: {
      target: { tabId: number };
      func: (...args: Args) => Result;
      args?: Args;
    }): Promise<ChromeScriptingResult<Result>[]>;
  };
  permissions?: {
    contains(permissions: { origins?: string[]; permissions?: string[] }): Promise<boolean>;
    request(permissions: { origins?: string[]; permissions?: string[] }): Promise<boolean>;
  };
  debugger?: {
    attach(target: ChromeDebuggee, requiredVersion: string): Promise<void>;
    detach(target: ChromeDebuggee): Promise<void>;
    sendCommand<Result = Record<string, unknown>>(
      target: ChromeDebuggee,
      method: string,
      commandParams?: Record<string, unknown>,
    ): Promise<Result>;
    onDetach?: ChromeEvent<(source: ChromeDebuggee, reason: string) => void>;
    onEvent?: ChromeEvent<
      (source: ChromeDebuggee, method: string, params?: Record<string, unknown>) => void
    >;
  };
  storage?: {
    local: {
      get(keys: string[]): Promise<Record<string, unknown>>;
      set(items: Record<string, unknown>): Promise<void>;
      remove(keys: string[]): Promise<void>;
    };
  };
}

declare global {
  const chrome: ChromeApi | undefined;
}
