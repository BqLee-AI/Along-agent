import { randomUUID } from 'node:crypto';
import {
  DesktopAgentMessageSchema,
  type DesktopAgentMessage,
  type DesktopOverlayPrimitive,
  type DesktopServerMessage,
  type DesktopSessionMode,
} from '@along/contracts';

export interface DesktopLiveTransport {
  deviceId: string;
  ownerId: string;
  send(payload: string): void;
  close(code?: number, reason?: string): void;
}

export interface DesktopLeaseInfo {
  sessionId: string;
  ownerId: string;
  mode: DesktopSessionMode;
  controlGeneration: number;
  pausedByHuman: boolean;
}

export type AcquireLeaseResult =
  | { ok: true; controlGeneration: number }
  | { ok: false; code: 'DESKTOP_DEVICE_OFFLINE' | 'DESKTOP_DEVICE_BUSY' };

export type DispatchCommandResult =
  | {
      ok: true;
      response: Extract<DesktopAgentMessage, { type: 'observe_result' | 'action_result' }>;
    }
  | {
      ok: false;
      code:
        | 'DESKTOP_DEVICE_OFFLINE'
        | 'DESKTOP_CONTROL_TAKEN_OVER'
        | 'DESKTOP_NO_ACTIVE_LEASE'
        | 'DESKTOP_MODE_ACTION_FORBIDDEN'
        | 'TOOL_EFFECT_UNKNOWN';
    };

interface PendingRequest {
  requestId: string;
  resolve: (result: DispatchCommandResult) => void;
  timer: ReturnType<typeof setTimeout>;
}

interface DeviceEntry {
  transport: DesktopLiveTransport;
  lease: DesktopLeaseInfo | null;
  controlGeneration: number;
  pending: Map<string, PendingRequest>;
  appVersion: string | null;
  capabilities: string[];
}

export interface DesktopAgentHub {
  registerConnection(transport: DesktopLiveTransport): void;
  unregisterConnection(deviceId: string, transport: DesktopLiveTransport): void;
  disconnectDevice(deviceId: string, reason?: string): void;
  isOnline(deviceId: string): boolean;
  getControlGeneration(deviceId: string): number;
  acquireLease(input: {
    deviceId: string;
    ownerId: string;
    sessionId: string;
    mode: DesktopSessionMode;
    minGeneration?: number;
  }): AcquireLeaseResult;
  releaseLease(deviceId: string, sessionId: string, reason?: string): void;
  recordHumanTakeover(deviceId: string, reason: string, reportedGeneration?: number): number | null;
  resumeFromHumanTakeover(
    deviceId: string,
    sessionId: string,
    reportedGeneration?: number,
  ): number | null;
  handleIncomingMessage(deviceId: string, rawText: string): DesktopAgentMessage | null;
  onIncomingMessage(
    listener: (deviceId: string, ownerId: string, msg: DesktopAgentMessage) => void,
  ): () => void;
  onDeviceConnect(listener: (deviceId: string, ownerId: string) => void): () => void;
  onDeviceDisconnect(listener: (deviceId: string) => void): () => void;
  sendServerMessage(input: {
    deviceId: string;
    ownerId: string;
    sessionId: string;
    message: DesktopServerMessage;
  }): boolean;
  sendOverlay(input: {
    deviceId: string;
    ownerId: string;
    sessionId: string;
    primitives: readonly DesktopOverlayPrimitive[];
  }): boolean;
  dispatchCommand(input: {
    deviceId: string;
    ownerId: string;
    sessionId: string;
    expectedGeneration: number;
    command: Extract<DesktopServerMessage, { type: 'observe_request' | 'action_request' }>;
    timeoutMs: number;
    signal?: AbortSignal;
  }): Promise<DispatchCommandResult>;
}

/**
 * In-process coordinator for live outbound desktop companion WebSocket connections.
 * Owns single-device exclusive leases, monotonic control_generation checks, and
 * fail-closed `TOOL_EFFECT_UNKNOWN` resolution when a device drops mid-dispatch.
 */
export function createDesktopAgentHub(): DesktopAgentHub {
  const devices = new Map<string, DeviceEntry>();
  const messageListeners = new Set<
    (deviceId: string, ownerId: string, msg: DesktopAgentMessage) => void
  >();
  const connectListeners = new Set<(deviceId: string, ownerId: string) => void>();
  const disconnectListeners = new Set<(deviceId: string) => void>();

  function notifyConnect(deviceId: string, ownerId: string) {
    for (const listener of connectListeners) {
      try {
        listener(deviceId, ownerId);
      } catch {
        // Isolate subscriber errors during connect.
      }
    }
  }

  function notifyDisconnect(deviceId: string) {
    for (const listener of disconnectListeners) {
      try {
        listener(deviceId);
      } catch {
        // Isolate subscriber errors during teardown.
      }
    }
  }

  function failAllPending(
    entry: DeviceEntry,
    code: 'TOOL_EFFECT_UNKNOWN' | 'DESKTOP_CONTROL_TAKEN_OVER',
  ) {
    for (const pending of entry.pending.values()) {
      clearTimeout(pending.timer);
      pending.resolve({ ok: false, code });
    }
    entry.pending.clear();
  }

  return {
    registerConnection(transport) {
      const existing = devices.get(transport.deviceId);
      if (existing && existing.transport !== transport) {
        failAllPending(existing, 'TOOL_EFFECT_UNKNOWN');
        try {
          existing.transport.close(1000, 'replaced');
        } catch {
          // Ignore close errors on stale sockets.
        }
      }
      devices.set(transport.deviceId, {
        transport,
        lease: existing?.lease ?? null,
        controlGeneration: existing?.controlGeneration ?? 1,
        pending: new Map(),
        appVersion: existing?.appVersion ?? null,
        capabilities: existing?.capabilities ?? [],
      });
      notifyConnect(transport.deviceId, transport.ownerId);
    },

    unregisterConnection(deviceId, transport) {
      const entry = devices.get(deviceId);
      if (!entry || entry.transport !== transport) return;
      failAllPending(entry, 'TOOL_EFFECT_UNKNOWN');
      devices.delete(deviceId);
      notifyDisconnect(deviceId);
    },

    disconnectDevice(deviceId, reason = 'disconnected') {
      const entry = devices.get(deviceId);
      if (!entry) return;
      failAllPending(entry, 'TOOL_EFFECT_UNKNOWN');
      devices.delete(deviceId);
      notifyDisconnect(deviceId);
      try {
        entry.transport.close(4001, reason);
      } catch {
        // Ignore transport close failures.
      }
    },

    isOnline(deviceId) {
      return devices.has(deviceId);
    },

    getControlGeneration(deviceId) {
      return devices.get(deviceId)?.controlGeneration ?? 0;
    },

    acquireLease({ deviceId, ownerId, sessionId, mode, minGeneration }) {
      const entry = devices.get(deviceId);
      if (!entry || entry.transport.ownerId !== ownerId) {
        return { ok: false, code: 'DESKTOP_DEVICE_OFFLINE' };
      }
      if (entry.lease && entry.lease.sessionId !== sessionId) {
        return { ok: false, code: 'DESKTOP_DEVICE_BUSY' };
      }
      if (minGeneration && minGeneration > entry.controlGeneration) {
        entry.controlGeneration = minGeneration;
      }
      // Idempotent re-acquire for the already-active session: do NOT re-send
      // `session_lease` (which resets companion capture state) or clobber pausedByHuman.
      if (entry.lease && entry.lease.sessionId === sessionId && entry.lease.mode === mode) {
        entry.lease.controlGeneration = entry.controlGeneration;
        return { ok: true, controlGeneration: entry.controlGeneration };
      }
      entry.lease = {
        sessionId,
        ownerId,
        mode,
        controlGeneration: entry.controlGeneration,
        pausedByHuman: false,
      };
      const msg: DesktopServerMessage = {
        type: 'session_lease',
        session_id: sessionId,
        mode,
        control_generation: entry.controlGeneration,
      };
      entry.transport.send(JSON.stringify(msg));
      return { ok: true, controlGeneration: entry.controlGeneration };
    },

    releaseLease(deviceId, sessionId, reason = 'ended') {
      const entry = devices.get(deviceId);
      if (!entry || entry.lease?.sessionId !== sessionId) return;
      entry.lease = null;
      const msg: DesktopServerMessage = {
        type: 'session_end',
        session_id: sessionId,
        reason,
      };
      try {
        entry.transport.send(JSON.stringify(msg));
      } catch {
        // Best-effort notify on lease end.
      }
    },

    recordHumanTakeover(deviceId, _reason, reportedGeneration) {
      const entry = devices.get(deviceId);
      if (!entry) return null;
      const nextGen =
        reportedGeneration && reportedGeneration > entry.controlGeneration
          ? reportedGeneration
          : entry.controlGeneration + 1;
      entry.controlGeneration = nextGen;
      if (entry.lease) {
        entry.lease.controlGeneration = nextGen;
        entry.lease.pausedByHuman = true;
      }
      // Pending actions issued under the superseded generation must not be retried.
      failAllPending(entry, 'DESKTOP_CONTROL_TAKEN_OVER');
      return nextGen;
    },

    resumeFromHumanTakeover(deviceId, sessionId, reportedGeneration) {
      const entry = devices.get(deviceId);
      if (!entry || !entry.lease || entry.lease.sessionId !== sessionId) return null;
      if (reportedGeneration && reportedGeneration > entry.controlGeneration) {
        entry.controlGeneration = reportedGeneration;
      }
      entry.lease.controlGeneration = entry.controlGeneration;
      entry.lease.pausedByHuman = false;
      return entry.controlGeneration;
    },

    handleIncomingMessage(deviceId, rawText) {
      const entry = devices.get(deviceId);
      if (!entry) return null;
      let parsedJson: unknown;
      try {
        parsedJson = JSON.parse(rawText);
      } catch {
        return null;
      }
      const parsed = DesktopAgentMessageSchema.safeParse(parsedJson);
      if (!parsed.success) return null;
      const msg = parsed.data;
      if (msg.type === 'hello') {
        entry.appVersion = msg.app_version;
        entry.capabilities = [...msg.capabilities];
      } else if (msg.type === 'human_takeover' || msg.type === 'hotkey_kill') {
        this.recordHumanTakeover(
          deviceId,
          msg.type === 'human_takeover' ? msg.reason : 'hotkey_kill',
          msg.control_generation,
        );
      } else if (msg.type === 'observe_result' || msg.type === 'action_result') {
        const pending = entry.pending.get(msg.request_id);
        if (pending) {
          entry.pending.delete(msg.request_id);
          clearTimeout(pending.timer);
          pending.resolve({ ok: true, response: msg });
        }
      }
      for (const listener of messageListeners) {
        try {
          listener(deviceId, entry.transport.ownerId, msg);
        } catch {
          // Isolate subscriber errors.
        }
      }
      return msg;
    },

    onIncomingMessage(listener) {
      messageListeners.add(listener);
      return () => {
        messageListeners.delete(listener);
      };
    },

    onDeviceConnect(listener) {
      connectListeners.add(listener);
      return () => {
        connectListeners.delete(listener);
      };
    },

    onDeviceDisconnect(listener) {
      disconnectListeners.add(listener);
      return () => {
        disconnectListeners.delete(listener);
      };
    },

    sendServerMessage({ deviceId, ownerId, sessionId, message }) {
      const entry = devices.get(deviceId);
      if (!entry || entry.transport.ownerId !== ownerId) return false;
      if (!entry.lease || entry.lease.sessionId !== sessionId) return false;
      try {
        entry.transport.send(JSON.stringify(message));
        return true;
      } catch {
        return false;
      }
    },

    sendOverlay({ deviceId, ownerId, sessionId, primitives }) {
      if (primitives.length === 0) return false;
      const entry = devices.get(deviceId);
      if (!entry || entry.transport.ownerId !== ownerId) return false;
      if (!entry.lease || entry.lease.sessionId !== sessionId) return false;
      if (entry.lease.pausedByHuman) return false;
      const msg: DesktopServerMessage = {
        type: 'overlay_command',
        request_id: randomUUID(),
        primitives: [...primitives],
      };
      try {
        entry.transport.send(JSON.stringify(msg));
        return true;
      } catch {
        return false;
      }
    },

    dispatchCommand({
      deviceId,
      ownerId,
      sessionId,
      expectedGeneration,
      command,
      timeoutMs,
      signal,
    }) {
      const entry = devices.get(deviceId);
      if (!entry || entry.transport.ownerId !== ownerId) {
        return Promise.resolve({ ok: false, code: 'DESKTOP_DEVICE_OFFLINE' });
      }
      if (!entry.lease || entry.lease.sessionId !== sessionId) {
        return Promise.resolve({ ok: false, code: 'DESKTOP_NO_ACTIVE_LEASE' });
      }
      // Hard server-side guardrail: `skydive_guide` mode strictly forbids any input injection.
      if (entry.lease.mode === 'skydive_guide' && command.type === 'action_request') {
        return Promise.resolve({ ok: false, code: 'DESKTOP_MODE_ACTION_FORBIDDEN' });
      }
      if (entry.controlGeneration !== expectedGeneration) {
        return Promise.resolve({ ok: false, code: 'DESKTOP_CONTROL_TAKEN_OVER' });
      }
      if (signal?.aborted) {
        return Promise.resolve({ ok: false, code: 'TOOL_EFFECT_UNKNOWN' });
      }
      return new Promise<DispatchCommandResult>((resolve) => {
        const onAbort = () => {
          if (!entry.pending.delete(command.request_id)) return;
          clearTimeout(timer);
          resolve({ ok: false, code: 'TOOL_EFFECT_UNKNOWN' });
        };
        const timer = setTimeout(() => {
          if (!entry.pending.delete(command.request_id)) return;
          signal?.removeEventListener('abort', onAbort);
          resolve({ ok: false, code: 'TOOL_EFFECT_UNKNOWN' });
        }, timeoutMs);
        signal?.addEventListener('abort', onAbort, { once: true });
        entry.pending.set(command.request_id, {
          requestId: command.request_id,
          timer,
          resolve: (res) => {
            signal?.removeEventListener('abort', onAbort);
            resolve(res);
          },
        });
        try {
          entry.transport.send(JSON.stringify(command));
        } catch {
          entry.pending.delete(command.request_id);
          clearTimeout(timer);
          signal?.removeEventListener('abort', onAbort);
          resolve({ ok: false, code: 'TOOL_EFFECT_UNKNOWN' });
        }
      });
    },
  };
}
