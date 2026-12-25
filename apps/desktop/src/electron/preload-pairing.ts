// Sandboxed Electron preload bridge for the pairing settings window.
// Compiled to CommonJS (.cjs) so `sandbox: true` + `contextIsolation: true` loads it natively.
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('alongPairing', {
  save(apiBaseUrl: string, token: string): Promise<{ ok: true } | { ok: false; error: string }> {
    return ipcRenderer.invoke('along:pairing:save', { apiBaseUrl, token }) as Promise<
      { ok: true } | { ok: false; error: string }
    >;
  },
  unpair(): Promise<{ ok: true }> {
    return ipcRenderer.invoke('along:pairing:unpair') as Promise<{ ok: true }>;
  },
});
