/**
 * Minimal Chrome / Edge Manifest V3 type declarations for the Along Side Panel
 * extension. Keeps `@along/extension` dependency-free and strictly scoped to the
 * declared minimal permissions: sidePanel, activeTab, scripting, storage.
 */
export interface ChromeTab {
  id?: number;
  url?: string;
  title?: string;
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
