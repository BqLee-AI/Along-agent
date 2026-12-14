import './chrome-types.js';

export const DEFAULT_INSTANCE_ORIGIN = 'http://127.0.0.1:3100';
export const EXTENSION_TOKEN_PATTERN = /^along_ext_[A-Za-z0-9_-]{43}$/;

export interface ExtensionConfig {
  /** Along Web origin used for `/devices`, `/conversations`, `/tasks` links and default API proxy. */
  instanceOrigin: string;
  /** Optional direct API origin (e.g. `http://127.0.0.1:3000`); defaults to `instanceOrigin` when omitted. */
  apiOrigin?: string | null;
  token: string;
}

export interface ConfigStorage {
  load(): Promise<ExtensionConfig | null>;
  save(config: ExtensionConfig): Promise<void>;
  clearToken(): Promise<void>;
}

const STORAGE_KEYS = {
  instanceOrigin: 'along_extension_instance_origin',
  apiOrigin: 'along_extension_api_origin',
  token: 'along_extension_pairing_token',
} as const;

export function normalizeInstanceOrigin(raw: string, label = 'Along 实例地址'): string {
  const trimmed = raw.trim();
  if (!trimmed) throw new Error(`请填写${label}。`);
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    throw new Error(`${label}格式不正确，请输入完整的 http:// 或 https:// 地址。`);
  }
  if (parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    throw new Error(`仅支持 http:// 或 https:// 协议的${label}。`);
  }
  if (parsed.username || parsed.password) {
    throw new Error(`${label}不能包含内嵌账号密码。`);
  }
  const isLoopback =
    parsed.hostname === '127.0.0.1' ||
    parsed.hostname === 'localhost' ||
    parsed.hostname === '[::1]' ||
    parsed.hostname === '::1';
  if (parsed.protocol === 'http:' && !isLoopback) {
    throw new Error(`远程${label}必须使用 https://，仅本地开发实例允许 http://。`);
  }
  return parsed.origin;
}

export function normalizeOptionalApiOrigin(raw: string | null | undefined): string | null {
  const trimmed = (raw ?? '').trim();
  if (!trimmed) return null;
  return normalizeInstanceOrigin(trimmed, '独立 API 地址');
}

export function validatePairingToken(raw: string): string {
  const trimmed = raw.trim();
  if (!EXTENSION_TOKEN_PATTERN.test(trimmed)) {
    throw new Error('配对令牌格式不正确，请粘贴从 Along「设备」页面生成的完整令牌。');
  }
  return trimmed;
}

export function createChromeConfigStorage(): ConfigStorage {
  return {
    async load() {
      const storage = chrome?.storage?.local;
      if (!storage) return null;
      const data = await storage.get([
        STORAGE_KEYS.instanceOrigin,
        STORAGE_KEYS.apiOrigin,
        STORAGE_KEYS.token,
      ]);
      const storedOrigin = data[STORAGE_KEYS.instanceOrigin];
      const storedApiOrigin = data[STORAGE_KEYS.apiOrigin];
      const storedToken = data[STORAGE_KEYS.token];
      const rawOrigin = typeof storedOrigin === 'string' ? storedOrigin : DEFAULT_INSTANCE_ORIGIN;
      const rawApiOrigin = typeof storedApiOrigin === 'string' ? storedApiOrigin : null;
      const token = typeof storedToken === 'string' ? storedToken : '';
      if (!token) return null;
      try {
        return {
          instanceOrigin: normalizeInstanceOrigin(rawOrigin),
          apiOrigin: normalizeOptionalApiOrigin(rawApiOrigin),
          token: validatePairingToken(token),
        };
      } catch {
        return null;
      }
    },
    async save(config) {
      const storage = chrome?.storage?.local;
      if (!storage) return;
      const payload: Record<string, unknown> = {
        [STORAGE_KEYS.instanceOrigin]: config.instanceOrigin,
        [STORAGE_KEYS.token]: config.token,
      };
      if (config.apiOrigin) {
        payload[STORAGE_KEYS.apiOrigin] = config.apiOrigin;
        await storage.set(payload);
      } else {
        await storage.set(payload);
        await storage.remove([STORAGE_KEYS.apiOrigin]);
      }
    },
    async clearToken() {
      const storage = chrome?.storage?.local;
      if (!storage) return;
      await storage.remove([STORAGE_KEYS.token]);
    },
  };
}
