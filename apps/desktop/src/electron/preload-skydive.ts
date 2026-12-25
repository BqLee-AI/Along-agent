// Sandboxed Electron preload bridge for the floating Skydive voice & status bar.
// Compiled to CommonJS (.cjs) so `sandbox: true` + `contextIsolation: true` loads it natively.
import { contextBridge, ipcRenderer } from 'electron';

contextBridge.exposeInMainWorld('alongSkydive', {
  pushAudioIn(pcm16Bytes: Uint8Array, sampleRate: 16000 | 24000): void {
    ipcRenderer.send('along:skydive:audio-in', pcm16Bytes, sampleRate);
  },
  setMicEnabled(enabled: boolean): void {
    ipcRenderer.send('along:skydive:set-mic', enabled);
  },
  setMicMode(mode: 'free_mic' | 'push_to_talk'): void {
    ipcRenderer.send('along:skydive:set-mic-mode', mode);
  },
  setPttPressed(pressed: boolean): void {
    ipcRenderer.send('along:skydive:ptt-pressed', pressed);
  },
  setScreenEnabled(enabled: boolean): void {
    ipcRenderer.send('along:skydive:set-screen', enabled);
  },
  decideConfirm(approvalId: string, presentationHash: string, decision: 'approve' | 'deny'): void {
    ipcRenderer.send('along:skydive:confirm', { approvalId, presentationHash, decision });
  },
  resumeControl(): void {
    ipcRenderer.send('along:skydive:resume-control');
  },
  emergencyStop(): void {
    ipcRenderer.send('along:skydive:stop');
  },
  onAudioOut(listener: (pcm16Base64: string, sampleRate: 16000 | 24000) => void): void {
    ipcRenderer.on('along:skydive:audio-out', (_ev: unknown, rawPayload: unknown) => {
      const payload = rawPayload as { pcm16Base64?: string; sampleRate?: 16000 | 24000 } | null;
      if (payload?.pcm16Base64) listener(payload.pcm16Base64, payload.sampleRate ?? 24000);
    });
  },
  onClearPlayback(listener: () => void): void {
    ipcRenderer.on('along:skydive:clear-playback', () => listener());
  },
});
