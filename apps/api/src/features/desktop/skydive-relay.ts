import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  DesktopSessionEndBodySchema,
  DesktopSkydiveStartSchema,
  type DesktopActionPayload,
  type DesktopAgentMessage,
  type DesktopSessionEndResponse,
  type DesktopSkydiveSessionResponse,
} from '@along/contracts';
import { type DesktopApprovalReason } from '../../platform/desktop-tool-contracts';
import { withOwnerTransaction } from '../../db/transaction.js';
import {
  ApplicationError,
  isUuid,
  notFound,
  notReady,
  stateConflict,
  unauthorized,
  validationError,
} from '../../platform/errors.js';
import { lockViewerAccess, type Actor } from '../identity/public.js';
import {
  buildRealtimeUpstreamTarget,
  OutboundError,
  outboundWsConnect,
  resolveRealtimeProviderConfig,
  type OutboundWsClient,
  type RealtimeUpstreamTarget,
} from '../model-providers/public.js';
import { appendDesktopActionEvent } from './audit.js';
import type { DesktopAgentHub } from './hub.js';
import {
  createRealtimeUpstreamAdapter,
  isSkydiveActToolName,
  parseDrawOverlayArgs,
  parseSkydiveActToolCall,
  SKYDIVE_ACT_SYSTEM_INSTRUCTION,
  SKYDIVE_GUIDE_SYSTEM_INSTRUCTION,
  type RealtimeUpstreamAdapter,
  type SkydiveSessionMode,
} from './realtime-adapters.js';
import {
  buildDesktopActionPreviewOverlay,
  computeDesktopActionTimeoutMs,
  computeDesktopApprovalHash,
  evaluateDesktopActionRisk,
  markDesktopSessionHumanTakeover,
  reapStaleDesktopSessions,
  toDesktopSessionView,
  type DesktopSessionDbRow,
} from './sessions.js';

const DEFAULT_DAILY_SKYDIVE_LIMIT_SEC = 3600;
const MAX_UPSTREAM_RECONNECTS = 5;
const DEFAULT_DEVICE_RECONNECT_GRACE_MS = 15_000;
const MAX_TRANSCRIPT_HISTORY_ITEMS = 8;

export function getSkydiveDailyLimitSec(): number {
  const raw = process.env.DESKTOP_SKYDIVE_DAILY_LIMIT_SEC;
  if (!raw) return DEFAULT_DAILY_SKYDIVE_LIMIT_SEC;
  const parsed = Number.parseInt(raw, 10);
  return Number.isFinite(parsed) && parsed >= 30 ? parsed : DEFAULT_DAILY_SKYDIVE_LIMIT_SEC;
}

/**
 * Computes an owner's UTC-day cumulative realtime Skydive seconds from persisted
 * `desktop_sessions` (counting active_sec for ended sessions and live elapsed time
 * for any still-open realtime session).
 */
export async function readOwnerDailySkydiveSeconds(
  client: PoolClient,
  ownerId: string,
): Promise<number> {
  const { rows } = await client.query<{ used_sec: string | number }>(
    `SELECT COALESCE(SUM(
              CASE
                WHEN status IN ('ended', 'revoked') THEN active_sec
                ELSE GREATEST(active_sec, FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - started_at)))::integer)
              END
            ), 0) AS used_sec
       FROM desktop_sessions
      WHERE owner_id = $1
        AND mode IN ('skydive_guide', 'skydive_act')
        AND started_at >= date_trunc('day', clock_timestamp() AT TIME ZONE 'UTC') AT TIME ZONE 'UTC'`,
    [ownerId],
  );
  return Math.max(0, Number(rows[0]?.used_sec ?? 0));
}

export type RealtimeWsConnector = typeof outboundWsConnect;

interface PendingSkydiveConfirmation {
  approvalId: string;
  presentationHash: string;
  controlGeneration: number;
  reason: DesktopApprovalReason;
  foregroundApp: string | null;
  actionSummary: string;
  action: DesktopActionPayload;
  claimed: boolean;
}

interface ActiveRelay {
  sessionId: string;
  ownerId: string;
  deviceId: string;
  mode: SkydiveSessionMode;
  appScope: string[];
  controlGeneration: number;
  pausedByHuman: boolean;
  pendingConfirmation: PendingSkydiveConfirmation | null;
  target: RealtimeUpstreamTarget;
  adapter: RealtimeUpstreamAdapter;
  maxDurationSec: number;
  remainingDailyBaseSec: number;
  activeSec: number;
  reconnectCount: number;
  transcriptWindow: string[];
  ws: OutboundWsClient | null;
  tickTimer: ReturnType<typeof setInterval> | null;
  reconnectTimer: ReturnType<typeof setTimeout> | null;
  deviceReconnectTimer: ReturnType<typeof setTimeout> | null;
  deviceDisconnected: boolean;
  closed: boolean;
  lastForegroundApp: string | null;
  pool: Pool | null;
  connectWs: RealtimeWsConnector;
}

export interface DesktopSkydiveRelayManager {
  startGuideSession(input: {
    pool: Pool | null;
    actor: Actor;
    body: unknown;
    connectWs?: RealtimeWsConnector;
  }): Promise<DesktopSkydiveSessionResponse>;
  endSession(input: {
    pool: Pool | null;
    actor: Actor;
    sessionId: string;
    body: unknown;
  }): Promise<DesktopSessionEndResponse>;
  /**
   * Notifies an active `skydive_act` relay when the owner approves or denies a
   * pending high-risk confirmation via the signed Web console.
   */
  notifyWebApprovalDecision(input: {
    ownerId: string;
    sessionId: string;
    approvalId: string;
    presentationHash: string;
    decision: 'approve' | 'deny';
  }): Promise<void>;
  /** Exposed for focused unit tests verifying relay lifecycle without PG16. */
  attachRelayForTest(params: {
    sessionId: string;
    ownerId: string;
    deviceId: string;
    mode?: SkydiveSessionMode;
    appScope?: string[];
    controlGeneration?: number;
    target: RealtimeUpstreamTarget;
    maxDurationSec: number;
    remainingDailySec: number;
    connectWs: RealtimeWsConnector;
  }): Promise<void>;
  stopRelay(sessionId: string, reason: string): Promise<void>;
  getActiveSessionIds(): string[];
  disposeAll(): void;
}

/**
 * Coordinates active `skydive_guide` realtime WebSocket relays between paired Windows
 * desktop companions and upstream `openai_realtime_ws` / `gemini_live_ws` endpoints.
 * Enforces hard single-session + daily duration budget fuses, automatic summary-backed
 * upstream reconnects, and strict no-input-injection guardrails (`draw_overlay` only).
 */
export function createDesktopSkydiveRelayManager(
  hub: DesktopAgentHub,
  options: {
    tickIntervalMs?: number;
    reconnectBaseDelayMs?: number;
    deviceReconnectGraceMs?: number;
  } = {},
): DesktopSkydiveRelayManager {
  const tickIntervalMs = options.tickIntervalMs ?? 1000;
  const reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? 1500;
  const deviceReconnectGraceMs =
    options.deviceReconnectGraceMs ?? DEFAULT_DEVICE_RECONNECT_GRACE_MS;
  const relaysBySession = new Map<string, ActiveRelay>();
  const sessionByDevice = new Map<string, string>();

  function sendStatus(
    relay: ActiveRelay,
    state: 'connecting' | 'live' | 'reconnecting' | 'ended',
    message?: string,
  ) {
    const remaining = Math.max(0, relay.remainingDailyBaseSec - relay.activeSec);
    hub.sendServerMessage({
      deviceId: relay.deviceId,
      ownerId: relay.ownerId,
      sessionId: relay.sessionId,
      message: {
        type: 'skydive_status',
        session_id: relay.sessionId,
        state,
        active_sec: relay.activeSec,
        max_duration_sec: relay.maxDurationSec,
        remaining_daily_sec: remaining,
        ...(message ? { message } : {}),
      },
    });
  }

  function recordTranscript(relay: ActiveRelay, role: 'user' | 'assistant', text: string) {
    const entry = `${role === 'user' ? '用户' : '助手'}: ${text.trim()}`;
    if (!entry.trim()) return;
    relay.transcriptWindow.push(entry);
    while (relay.transcriptWindow.length > MAX_TRANSCRIPT_HISTORY_ITEMS) {
      relay.transcriptWindow.shift();
    }
  }

  async function finalizeSession(relay: ActiveRelay, reason: string): Promise<void> {
    if (relay.closed) return;
    relay.closed = true;
    if (relay.pendingConfirmation) {
      const stale = relay.pendingConfirmation;
      relay.pendingConfirmation = null;
      hub.sendServerMessage({
        deviceId: relay.deviceId,
        ownerId: relay.ownerId,
        sessionId: relay.sessionId,
        message: {
          type: 'skydive_confirm_cleared',
          session_id: relay.sessionId,
          approval_id: stale.approvalId,
          status: 'cancelled',
        },
      });
    }
    if (relay.tickTimer) {
      clearInterval(relay.tickTimer);
      relay.tickTimer = null;
    }
    if (relay.reconnectTimer) {
      clearTimeout(relay.reconnectTimer);
      relay.reconnectTimer = null;
    }
    if (relay.deviceReconnectTimer) {
      clearTimeout(relay.deviceReconnectTimer);
      relay.deviceReconnectTimer = null;
    }
    if (relay.ws) {
      try {
        relay.ws.close(1000, reason);
      } catch {
        // Ignore close errors.
      }
      relay.ws = null;
    }
    relaysBySession.delete(relay.sessionId);
    if (sessionByDevice.get(relay.deviceId) === relay.sessionId) {
      sessionByDevice.delete(relay.deviceId);
    }
    sendStatus(relay, 'ended', reason);
    hub.releaseLease(relay.deviceId, relay.sessionId, reason);

    if (relay.pool) {
      await withOwnerTransaction(relay.pool, relay.ownerId, async (client) => {
        await client.query(
          `UPDATE desktop_sessions
              SET status = 'ended',
                  active_sec = GREATEST(active_sec, $3),
                  ended_at = COALESCE(ended_at, clock_timestamp())
            WHERE id = $1 AND owner_id = $2`,
          [relay.sessionId, relay.ownerId, relay.activeSec],
        );
        await appendDesktopActionEvent(client, {
          ownerId: relay.ownerId,
          sessionId: relay.sessionId,
          kind: 'session_end',
          foregroundApp: relay.lastForegroundApp,
          summary: { mode: relay.mode, active_sec: relay.activeSec, reason },
          outcome: reason,
        });
      }).catch(() => undefined);
    }
  }

  function sendToolResultSafe(
    relay: ActiveRelay,
    callId: string,
    toolName: string,
    result: Record<string, unknown>,
  ) {
    if (!relay.ws?.isOpen()) return;
    try {
      relay.ws.sendText(relay.adapter.encodeToolResult(callId, toolName, result));
    } catch {
      // Ignore write error on closing socket.
    }
  }

  function sendUpstreamSystemNote(relay: ActiveRelay, text: string) {
    const frame = relay.adapter.encodeSystemNote(text);
    if (!frame || !relay.ws?.isOpen()) return;
    try {
      relay.ws.sendText(frame);
    } catch {
      // Best-effort hint to upstream live model.
    }
  }

  function pushObservationFrame(
    relay: ActiveRelay,
    obs: { screenshot_base64?: string; display_id: string; foreground_app: string } | undefined,
  ) {
    if (!obs?.screenshot_base64 || !relay.ws?.isOpen()) return;
    try {
      relay.ws.sendText(
        relay.adapter.encodeVideoFrame(obs.screenshot_base64, {
          displayId: obs.display_id,
          foregroundApp: obs.foreground_app,
        }),
      );
    } catch {
      // Best-effort post-action frame push so Live model sees updated screen immediately.
    }
  }

  function compactSkydiveElements(
    elements:
      | ReadonlyArray<{ id: number; role: string; name: string; x_norm: number; y_norm: number }>
      | undefined,
  ) {
    if (!elements || elements.length === 0) return undefined;
    return elements.slice(0, 40).map((el) => ({
      id: el.id,
      role: el.role,
      name: el.name,
      x: Math.round(el.x_norm),
      y: Math.round(el.y_norm),
    }));
  }

  function clearPendingConfirmation(
    relay: ActiveRelay,
    status: 'approved' | 'rejected' | 'cancelled',
  ): PendingSkydiveConfirmation | null {
    const pending = relay.pendingConfirmation;
    if (!pending) return null;
    relay.pendingConfirmation = null;
    hub.sendServerMessage({
      deviceId: relay.deviceId,
      ownerId: relay.ownerId,
      sessionId: relay.sessionId,
      message: {
        type: 'skydive_confirm_cleared',
        session_id: relay.sessionId,
        approval_id: pending.approvalId,
        status,
      },
    });
    return pending;
  }

  async function dispatchSkydiveAction(
    relay: ActiveRelay,
    action: DesktopActionPayload,
    source: 'direct' | 'confirmed',
  ): Promise<Record<string, unknown>> {
    if (relay.closed || relay.mode !== 'skydive_act') {
      return { ok: false, error: 'DESKTOP_MODE_ACTION_FORBIDDEN' };
    }
    if (relay.pausedByHuman) {
      return {
        ok: false,
        error: 'DESKTOP_CONTROL_TAKEN_OVER',
        control_generation: relay.controlGeneration,
      };
    }

    const preview = buildDesktopActionPreviewOverlay(action, 'accent');
    if (preview) {
      const previewSent = hub.sendOverlay({
        deviceId: relay.deviceId,
        ownerId: relay.ownerId,
        sessionId: relay.sessionId,
        primitives: [preview],
      });
      if (previewSent && relay.pool) {
        void withOwnerTransaction(relay.pool, relay.ownerId, (client) =>
          appendDesktopActionEvent(client, {
            ownerId: relay.ownerId,
            sessionId: relay.sessionId,
            kind: 'overlay',
            foregroundApp: relay.lastForegroundApp,
            summary: { mode: relay.mode, primitive_kinds: [preview.kind], preview: true },
            outcome: 'sent',
          }),
        ).catch(() => undefined);
      }
    }

    const dispatched = await hub.dispatchCommand({
      deviceId: relay.deviceId,
      ownerId: relay.ownerId,
      sessionId: relay.sessionId,
      expectedGeneration: relay.controlGeneration,
      command: {
        type: 'action_request',
        request_id: randomUUID(),
        control_generation: relay.controlGeneration,
        action,
      },
      timeoutMs: computeDesktopActionTimeoutMs(action),
    });

    if (!dispatched.ok) {
      const outcome = dispatched.code;
      if (relay.pool) {
        void withOwnerTransaction(relay.pool, relay.ownerId, (client) =>
          appendDesktopActionEvent(client, {
            ownerId: relay.ownerId,
            sessionId: relay.sessionId,
            kind: outcome === 'DESKTOP_CONTROL_TAKEN_OVER' ? 'human_takeover' : 'action',
            foregroundApp: relay.lastForegroundApp,
            summary: { mode: relay.mode, action: action.kind, source, error_code: outcome },
            outcome,
          }),
        ).catch(() => undefined);
      }
      return {
        ok: false,
        error: outcome,
        ...(outcome === 'TOOL_EFFECT_UNKNOWN'
          ? {
              retry_forbidden: true,
              message: '动作已派发但回执丢失，严禁自动重试点击，请先核实当前屏幕状态。',
            }
          : {}),
      };
    }

    const resp = dispatched.response;
    if (resp.type !== 'action_result') {
      return { ok: false, error: 'DESKTOP_ACTION_FAILED' };
    }
    if (resp.observation?.foreground_app) {
      relay.lastForegroundApp = resp.observation.foreground_app;
    } else if (resp.foreground_app) {
      relay.lastForegroundApp = resp.foreground_app;
    }
    if (resp.control_generation && resp.control_generation > relay.controlGeneration) {
      relay.controlGeneration = resp.control_generation;
    }

    if (resp.ok) {
      pushObservationFrame(relay, resp.observation);
    }

    if (relay.pool) {
      void withOwnerTransaction(relay.pool, relay.ownerId, (client) =>
        appendDesktopActionEvent(client, {
          ownerId: relay.ownerId,
          sessionId: relay.sessionId,
          kind:
            !resp.ok &&
            (resp.error_code === 'DESKTOP_APP_BLOCKED' ||
              resp.error_code === 'DESKTOP_ELEVATED_WINDOW_BLOCKED')
              ? 'blocked'
              : 'action',
          foregroundApp:
            resp.observation?.foreground_app ?? resp.foreground_app ?? relay.lastForegroundApp,
          summary: {
            mode: relay.mode,
            action: action.kind,
            source,
            ...(resp.completed_steps !== undefined
              ? { completed_steps: resp.completed_steps }
              : {}),
            ...(resp.error_code ? { error_code: resp.error_code } : {}),
          },
          outcome: resp.ok ? 'ok' : (resp.error_code ?? 'failed'),
        }),
      ).catch(() => undefined);
    }

    return resp.ok
      ? {
          ok: true,
          action: action.kind,
          foreground_app:
            resp.observation?.foreground_app ?? resp.foreground_app ?? relay.lastForegroundApp,
          ...(resp.observation?.foreground_title
            ? { foreground_title: resp.observation.foreground_title }
            : {}),
          ...(resp.observation?.capture_id ? { capture_id: resp.observation.capture_id } : {}),
          ...(compactSkydiveElements(resp.observation?.elements)
            ? { elements: compactSkydiveElements(resp.observation?.elements) }
            : {}),
          ...(resp.windows ? { windows: resp.windows } : {}),
          ...(resp.completed_steps !== undefined ? { completed_steps: resp.completed_steps } : {}),
          control_generation: relay.controlGeneration,
        }
      : {
          ok: false,
          error: resp.error_code ?? 'DESKTOP_ACTION_FAILED',
          ...(resp.message ? { message: resp.message } : {}),
          ...(resp.foreground_app ? { foreground_app: resp.foreground_app } : {}),
          ...(resp.completed_steps !== undefined ? { completed_steps: resp.completed_steps } : {}),
        };
  }

  async function handleSkydiveActToolCall(
    relay: ActiveRelay,
    callId: string,
    toolName: string,
    args: unknown,
  ): Promise<void> {
    const parsed = parseSkydiveActToolCall(toolName, args);
    if (!parsed) {
      console.error(
        '[skydive] rejected invalid tool args:',
        JSON.stringify({ sessionId: relay.sessionId, toolName, args }),
      );
      sendToolResultSafe(relay, callId, toolName, {
        ok: false,
        error: 'INVALID_DESKTOP_ACTION',
      });
      return;
    }

    if (parsed.kind === 'observe') {
      const dispatched = await hub.dispatchCommand({
        deviceId: relay.deviceId,
        ownerId: relay.ownerId,
        sessionId: relay.sessionId,
        expectedGeneration: relay.controlGeneration,
        command: {
          type: 'observe_request',
          request_id: randomUUID(),
          ...(parsed.displayId ? { display_id: parsed.displayId } : {}),
          ...(parsed.crop ? { annotate: false, crop: parsed.crop } : { annotate: true }),
        },
        timeoutMs: 12_000,
      });
      if (!dispatched.ok || dispatched.response.type !== 'observe_result') {
        const errorCode = !dispatched.ok
          ? dispatched.code
          : dispatched.response.type === 'action_result'
            ? (dispatched.response.error_code ?? 'DESKTOP_ACTION_FAILED')
            : 'DESKTOP_ACTION_FAILED';
        sendToolResultSafe(relay, callId, toolName, {
          ok: false,
          error: errorCode,
        });
        return;
      }
      const obs = dispatched.response;
      relay.lastForegroundApp = obs.foreground_app;
      pushObservationFrame(relay, obs);
      const compactElements = compactSkydiveElements(obs.elements);
      sendToolResultSafe(relay, callId, toolName, {
        ok: true,
        capture_id: obs.capture_id,
        display_id: obs.display_id,
        foreground_app: obs.foreground_app,
        foreground_title: obs.foreground_title,
        ...(compactElements ? { elements: compactElements } : {}),
      });
      return;
    }

    if (relay.pausedByHuman) {
      sendToolResultSafe(relay, callId, toolName, {
        ok: false,
        error: 'DESKTOP_CONTROL_TAKEN_OVER',
        control_generation: relay.controlGeneration,
      });
      return;
    }

    const risk = evaluateDesktopActionRisk({
      action: parsed.payload,
      foregroundApp: relay.lastForegroundApp,
      appScope: relay.appScope,
      targetLabel: parsed.targetLabel,
      riskHint: parsed.riskHint,
      ...(parsed.stepHints ? { stepHints: parsed.stepHints } : {}),
    });

    if (risk.requiresApproval) {
      // Cancel any superseded pending confirmation before creating the new frozen approval.
      clearPendingConfirmation(relay, 'cancelled');
      const approvalId = randomUUID();
      const presentationHash = computeDesktopApprovalHash({
        ownerId: relay.ownerId,
        runId: relay.sessionId,
        sessionId: relay.sessionId,
        deviceId: relay.deviceId,
        controlGeneration: relay.controlGeneration,
        reason: risk.reason,
        foregroundApp: relay.lastForegroundApp,
        action: parsed.payload,
      });
      const pending: PendingSkydiveConfirmation = {
        approvalId,
        presentationHash,
        controlGeneration: relay.controlGeneration,
        reason: risk.reason,
        foregroundApp: relay.lastForegroundApp,
        actionSummary: risk.actionSummary,
        action: parsed.payload,
        claimed: false,
      };
      relay.pendingConfirmation = pending;

      const warnPreview = buildDesktopActionPreviewOverlay(parsed.payload, 'warning');
      if (warnPreview) {
        hub.sendOverlay({
          deviceId: relay.deviceId,
          ownerId: relay.ownerId,
          sessionId: relay.sessionId,
          primitives: [warnPreview],
        });
      }

      if (relay.pool) {
        await withOwnerTransaction(relay.pool, relay.ownerId, (client) =>
          appendDesktopActionEvent(client, {
            ownerId: relay.ownerId,
            sessionId: relay.sessionId,
            kind: 'approval_wait',
            foregroundApp: pending.foregroundApp,
            summary: {
              mode: relay.mode,
              approval_id: pending.approvalId,
              presentation_hash: pending.presentationHash,
              control_generation: pending.controlGeneration,
              reason: pending.reason,
              action_summary: pending.actionSummary,
            },
            outcome: 'pending',
          }),
        ).catch(() => undefined);
      }

      hub.sendServerMessage({
        deviceId: relay.deviceId,
        ownerId: relay.ownerId,
        sessionId: relay.sessionId,
        message: {
          type: 'skydive_confirm_request',
          session_id: relay.sessionId,
          approval_id: pending.approvalId,
          presentation_hash: pending.presentationHash,
          control_generation: pending.controlGeneration,
          reason: pending.reason,
          foreground_app: pending.foregroundApp,
          action_summary: pending.actionSummary,
        },
      });

      sendToolResultSafe(relay, callId, toolName, {
        ok: false,
        status: 'awaiting_user_confirmation',
        approval_id: pending.approvalId,
        reason: pending.reason,
        action_summary: pending.actionSummary,
      });
      return;
    }

    const result = await dispatchSkydiveAction(relay, parsed.payload, 'direct');
    console.error(
      '[skydive] tool_call done:',
      JSON.stringify({
        sessionId: relay.sessionId,
        toolName,
        action: parsed.payload.kind,
        ok: result.ok,
        fg: result.foreground_app,
        error: result.error,
      }),
    );
    sendToolResultSafe(relay, callId, toolName, result);
  }

  async function settlePendingConfirmation(
    relay: ActiveRelay,
    input: {
      approvalId: string;
      presentationHash: string;
      decision: 'approve' | 'deny';
      source: 'web' | 'companion';
    },
  ): Promise<void> {
    const pending = relay.pendingConfirmation;
    if (
      !pending ||
      pending.claimed ||
      pending.approvalId !== input.approvalId ||
      pending.presentationHash !== input.presentationHash
    ) {
      return;
    }
    if (
      input.decision === 'approve' &&
      (relay.pausedByHuman || pending.controlGeneration !== relay.controlGeneration)
    ) {
      clearPendingConfirmation(relay, 'cancelled');
      return;
    }

    // Mark claimed and clear BEFORE any WS dispatch to enforce at-most-once execution.
    pending.claimed = true;
    clearPendingConfirmation(relay, input.decision === 'approve' ? 'approved' : 'rejected');

    if (relay.pool && input.source === 'companion') {
      await withOwnerTransaction(relay.pool, relay.ownerId, (client) =>
        appendDesktopActionEvent(client, {
          ownerId: relay.ownerId,
          sessionId: relay.sessionId,
          kind: 'approval_wait',
          foregroundApp: pending.foregroundApp,
          summary: {
            approval_id: pending.approvalId,
            presentation_hash: pending.presentationHash,
            control_generation: pending.controlGeneration,
            decided_by: 'companion',
          },
          outcome: input.decision === 'approve' ? 'approved' : 'rejected',
        }),
      ).catch(() => undefined);
    }

    if (input.decision === 'deny') {
      sendUpstreamSystemNote(
        relay,
        `[系统提示] 用户拒绝了高危操作（${pending.actionSummary}），请不要重复执行，听候用户下一步指示。`,
      );
      return;
    }

    if (relay.pool) {
      await withOwnerTransaction(relay.pool, relay.ownerId, (client) =>
        appendDesktopActionEvent(client, {
          ownerId: relay.ownerId,
          sessionId: relay.sessionId,
          kind: 'approval_wait',
          foregroundApp: pending.foregroundApp,
          summary: {
            approval_id: pending.approvalId,
            presentation_hash: pending.presentationHash,
            control_generation: pending.controlGeneration,
            source: input.source,
          },
          outcome: 'claimed',
        }),
      ).catch(() => undefined);
    }

    const result = await dispatchSkydiveAction(relay, pending.action, 'confirmed');
    sendUpstreamSystemNote(
      relay,
      result.ok
        ? `[系统提示] 用户已确认高危操作（${pending.actionSummary}），且已执行完成。`
        : `[系统提示] 用户已确认高危操作（${pending.actionSummary}），但执行失败：${String(result.error ?? 'unknown')}。`,
    );
  }

  function scheduleUpstreamReconnect(relay: ActiveRelay, reason?: string): void {
    if (relay.closed || relay.reconnectTimer) return;
    if (relay.reconnectCount >= MAX_UPSTREAM_RECONNECTS) {
      void finalizeSession(relay, reason ?? 'upstream_disconnected');
      return;
    }
    relay.reconnectCount += 1;
    sendStatus(
      relay,
      'reconnecting',
      `上游实时连接已断开，正在自动重连（第 ${relay.reconnectCount}/${MAX_UPSTREAM_RECONNECTS} 次）`,
    );
    const summary = relay.transcriptWindow.join('\n');
    const delayMs = Math.min(5000, reconnectBaseDelayMs * relay.reconnectCount);
    relay.reconnectTimer = setTimeout(() => {
      relay.reconnectTimer = null;
      if (relay.closed) return;
      void connectUpstream(relay, summary).catch(() => {
        if (!relay.closed) {
          scheduleUpstreamReconnect(relay, 'upstream_reconnect_failed');
        }
      });
    }, delayMs);
    if (
      typeof relay.reconnectTimer === 'object' &&
      'unref' in relay.reconnectTimer &&
      typeof relay.reconnectTimer.unref === 'function'
    ) {
      relay.reconnectTimer.unref();
    }
  }

  async function connectUpstream(relay: ActiveRelay, resumeSummary?: string): Promise<void> {
    if (relay.closed) return;
    const ws = await relay.connectWs(relay.target.wsUrl, {
      headers: relay.target.headers,
      timeoutMs: 12_000,
    });
    if (relay.closed) {
      ws.close(1000, 'session_closed');
      return;
    }
    relay.ws = ws;
    ws.onMessage((raw) => {
      if (relay.closed || relay.ws !== ws) return;
      const events = relay.adapter.parseServerFrame(raw);
      for (const ev of events) {
        if (ev.kind === 'ready') {
          relay.reconnectCount = 0;
          console.error(
            '[skydive] upstream ready:',
            JSON.stringify({ sessionId: relay.sessionId, mode: relay.mode }),
          );
          sendStatus(relay, 'live');
          continue;
        }
        if (ev.kind === 'audio_out') {
          hub.sendServerMessage({
            deviceId: relay.deviceId,
            ownerId: relay.ownerId,
            sessionId: relay.sessionId,
            message: {
              type: 'skydive_audio_out',
              session_id: relay.sessionId,
              pcm16_base64: ev.pcm16Base64,
              sample_rate: ev.sampleRate,
            },
          });
          continue;
        }
        if (ev.kind === 'transcript') {
          if (ev.final) recordTranscript(relay, ev.role, ev.text.trim());
          hub.sendServerMessage({
            deviceId: relay.deviceId,
            ownerId: relay.ownerId,
            sessionId: relay.sessionId,
            message: {
              type: 'skydive_transcript',
              session_id: relay.sessionId,
              role: ev.role,
              text: ev.text,
              final: ev.final,
            },
          });
          continue;
        }
        if (ev.kind === 'barge_in') {
          hub.sendServerMessage({
            deviceId: relay.deviceId,
            ownerId: relay.ownerId,
            sessionId: relay.sessionId,
            message: { type: 'skydive_barge_in_ack', session_id: relay.sessionId },
          });
          continue;
        }
        if (ev.kind === 'tool_call') {
          console.error(
            '[skydive] tool_call start:',
            JSON.stringify({ sessionId: relay.sessionId, toolName: ev.name }),
          );
          if (isSkydiveActToolName(ev.name) && relay.mode === 'skydive_act') {
            void handleSkydiveActToolCall(relay, ev.callId, ev.name, ev.args);
            continue;
          }
          if (ev.name !== 'draw_overlay') {
            // Hard guardrail: skydive_guide ONLY permits draw_overlay, never input injection.
            sendToolResultSafe(relay, ev.callId, ev.name, {
              ok: false,
              error: 'DESKTOP_MODE_ACTION_FORBIDDEN',
              message:
                relay.mode === 'skydive_guide'
                  ? 'skydive_guide mode strictly forbids input injection; use draw_overlay only.'
                  : `unsupported realtime tool: ${ev.name}`,
            });
            if (relay.pool) {
              void withOwnerTransaction(relay.pool, relay.ownerId, (client) =>
                appendDesktopActionEvent(client, {
                  ownerId: relay.ownerId,
                  sessionId: relay.sessionId,
                  kind: 'blocked',
                  foregroundApp: relay.lastForegroundApp,
                  summary: {
                    mode: relay.mode,
                    tool_name: ev.name,
                    error_code: 'DESKTOP_MODE_ACTION_FORBIDDEN',
                  },
                  outcome: 'DESKTOP_MODE_ACTION_FORBIDDEN',
                }),
              ).catch(() => undefined);
            }
            continue;
          }
          const primitives = parseDrawOverlayArgs(ev.args);
          if (!primitives) {
            sendToolResultSafe(relay, ev.callId, ev.name, {
              ok: false,
              error: 'INVALID_OVERLAY_PRIMITIVES',
            });
            continue;
          }
          const sent = hub.sendOverlay({
            deviceId: relay.deviceId,
            ownerId: relay.ownerId,
            sessionId: relay.sessionId,
            primitives,
          });
          sendToolResultSafe(relay, ev.callId, ev.name, {
            ok: sent,
            rendered_count: sent ? primitives.length : 0,
          });
          if (sent && relay.pool) {
            void withOwnerTransaction(relay.pool, relay.ownerId, (client) =>
              appendDesktopActionEvent(client, {
                ownerId: relay.ownerId,
                sessionId: relay.sessionId,
                kind: 'overlay',
                foregroundApp: relay.lastForegroundApp,
                summary: {
                  mode: relay.mode,
                  primitive_kinds: primitives.map((p) => p.kind),
                  count: primitives.length,
                },
                outcome: 'sent',
              }),
            ).catch(() => undefined);
          }
          continue;
        }
        if (ev.kind === 'error') {
          console.error(
            '[skydive] upstream error:',
            JSON.stringify({ sessionId: relay.sessionId, message: ev.message.slice(0, 200) }),
          );
          sendStatus(relay, 'reconnecting', ev.message.slice(0, 200));
        }
      }
    });

    ws.onClose((info) => {
      if (relay.closed || relay.ws !== ws) return;
      console.error(
        '[skydive] upstream closed:',
        JSON.stringify({ sessionId: relay.sessionId, code: info.code, reason: info.reason }),
      );
      relay.ws = null;
      scheduleUpstreamReconnect(relay, 'upstream_disconnected');
    });

    const initialFrames = relay.adapter.buildInitialFrames({
      model: relay.target.model,
      mode: relay.mode,
      systemInstruction:
        relay.mode === 'skydive_act'
          ? SKYDIVE_ACT_SYSTEM_INSTRUCTION
          : SKYDIVE_GUIDE_SYSTEM_INSTRUCTION,
      ...(resumeSummary ? { resumeSummary } : {}),
    });
    for (const frame of initialFrames) {
      ws.sendText(frame);
    }
  }

  function startBudgetTick(relay: ActiveRelay) {
    relay.tickTimer = setInterval(() => {
      if (relay.closed) return;
      relay.activeSec += 1;
      if (
        relay.activeSec >= relay.maxDurationSec ||
        relay.activeSec >= relay.remainingDailyBaseSec
      ) {
        void finalizeSession(relay, 'budget_exceeded');
        return;
      }
      if (relay.activeSec % 5 === 0) {
        sendStatus(relay, relay.ws?.isOpen() ? 'live' : 'reconnecting');
      }
    }, tickIntervalMs);
    if (
      typeof relay.tickTimer === 'object' &&
      'unref' in relay.tickTimer &&
      typeof relay.tickTimer.unref === 'function'
    ) {
      relay.tickTimer.unref();
    }
  }

  function handleDesktopMessage(deviceId: string, ownerId: string, msg: DesktopAgentMessage) {
    const sessionId = sessionByDevice.get(deviceId);
    if (!sessionId) return;
    const relay = relaysBySession.get(sessionId);
    if (!relay || relay.closed || relay.ownerId !== ownerId) return;

    if (msg.type === 'hotkey_kill') {
      void finalizeSession(relay, 'hotkey_kill');
      return;
    }
    if (msg.type === 'human_takeover') {
      relay.pausedByHuman = true;
      relay.controlGeneration = Math.max(relay.controlGeneration + 1, msg.control_generation);
      clearPendingConfirmation(relay, 'cancelled');
      if (relay.pool) {
        void withOwnerTransaction(relay.pool, relay.ownerId, (client) =>
          markDesktopSessionHumanTakeover(client, {
            ownerId: relay.ownerId,
            sessionId: relay.sessionId,
            controlGeneration: relay.controlGeneration,
            reason: msg.reason,
          }),
        ).catch(() => undefined);
      }
      return;
    }
    if (msg.type === 'skydive_resume_control' && msg.session_id === relay.sessionId) {
      const resumedGen = hub.resumeFromHumanTakeover(
        relay.deviceId,
        relay.sessionId,
        msg.control_generation,
      );
      if (resumedGen !== null) {
        relay.pausedByHuman = false;
        relay.controlGeneration = resumedGen;
        console.error(
          '[skydive] control resumed:',
          JSON.stringify({ sessionId: relay.sessionId, controlGeneration: resumedGen }),
        );
        if (relay.pool) {
          void withOwnerTransaction(relay.pool, relay.ownerId, (client) =>
            client.query(
              `UPDATE desktop_sessions
                  SET status = 'active', control_generation = GREATEST(control_generation, $3)
                WHERE id = $1 AND owner_id = $2 AND status = 'paused_by_human'`,
              [relay.sessionId, relay.ownerId, resumedGen],
            ),
          ).catch(() => undefined);
        }
        hub.sendServerMessage({
          deviceId: relay.deviceId,
          ownerId: relay.ownerId,
          sessionId: relay.sessionId,
          message: {
            type: 'skydive_control_resumed',
            session_id: relay.sessionId,
            control_generation: resumedGen,
          },
        });
        sendUpstreamSystemNote(relay, '[系统提示] 用户已交回桌面操控权，可以继续执行用户的指令。');
      }
      return;
    }
    if (msg.type === 'skydive_confirm_decision' && msg.session_id === relay.sessionId) {
      void settlePendingConfirmation(relay, {
        approvalId: msg.approval_id,
        presentationHash: msg.presentation_hash,
        decision: msg.decision,
        source: 'companion',
      });
      return;
    }
    if (msg.type === 'skydive_blocked' && msg.session_id === relay.sessionId) {
      relay.lastForegroundApp = msg.foreground_app;
      if (relay.pool) {
        void withOwnerTransaction(relay.pool, relay.ownerId, (client) =>
          appendDesktopActionEvent(client, {
            ownerId: relay.ownerId,
            sessionId: relay.sessionId,
            kind: 'blocked',
            foregroundApp: msg.foreground_app,
            summary: { mode: relay.mode, error_code: msg.error_code },
            outcome: msg.error_code,
          }),
        ).catch(() => undefined);
      }
      return;
    }
    if (msg.type === 'skydive_barge_in' && msg.session_id === relay.sessionId) {
      // Mid-utterance redirection cancels any unconfirmed queued action cleanly.
      clearPendingConfirmation(relay, 'cancelled');
      const cancelFrame = relay.adapter.encodeBargeIn();
      if (cancelFrame && relay.ws?.isOpen()) {
        try {
          relay.ws.sendText(cancelFrame);
        } catch {
          // Ignore send failure while reconnecting.
        }
      }
      hub.sendServerMessage({
        deviceId: relay.deviceId,
        ownerId: relay.ownerId,
        sessionId: relay.sessionId,
        message: { type: 'skydive_barge_in_ack', session_id: relay.sessionId },
      });
      return;
    }
    if (msg.type === 'skydive_audio_in' && msg.session_id === relay.sessionId) {
      if (relay.ws?.isOpen()) {
        try {
          relay.ws.sendText(relay.adapter.encodeAudioIn(msg.pcm16_base64, msg.sample_rate));
        } catch {
          // Reconnect handler will recover.
        }
      }
      return;
    }
    if (msg.type === 'skydive_audio_end' && msg.session_id === relay.sessionId) {
      const endFrame = relay.adapter.encodeAudioStreamEnd();
      if (endFrame && relay.ws?.isOpen()) {
        try {
          relay.ws.sendText(endFrame);
        } catch {
          // Reconnect handler will recover.
        }
      }
      return;
    }
    if (msg.type === 'skydive_video_frame' && msg.session_id === relay.sessionId) {
      relay.lastForegroundApp = msg.foreground_app;
      if (relay.ws?.isOpen()) {
        try {
          relay.ws.sendText(
            relay.adapter.encodeVideoFrame(msg.jpeg_base64, {
              displayId: msg.display_id,
              foregroundApp: msg.foreground_app,
            }),
          );
        } catch {
          // Reconnect handler will recover.
        }
      }
    }
  }

  hub.onIncomingMessage(handleDesktopMessage);
  hub.onDeviceDisconnect((deviceId) => {
    const sessionId = sessionByDevice.get(deviceId);
    if (!sessionId) return;
    const relay = relaysBySession.get(sessionId);
    if (!relay || relay.closed) return;
    relay.deviceDisconnected = true;
    if (deviceReconnectGraceMs <= 0) {
      void finalizeSession(relay, 'device_disconnected');
      return;
    }
    if (relay.deviceReconnectTimer) return;
    relay.deviceReconnectTimer = setTimeout(() => {
      relay.deviceReconnectTimer = null;
      if (!relay.closed && relay.deviceDisconnected) {
        void finalizeSession(relay, 'device_disconnected');
      }
    }, deviceReconnectGraceMs);
    if (
      typeof relay.deviceReconnectTimer === 'object' &&
      'unref' in relay.deviceReconnectTimer &&
      typeof relay.deviceReconnectTimer.unref === 'function'
    ) {
      relay.deviceReconnectTimer.unref();
    }
  });
  hub.onDeviceConnect((deviceId, ownerId) => {
    const sessionId = sessionByDevice.get(deviceId);
    if (!sessionId) return;
    const relay = relaysBySession.get(sessionId);
    if (!relay || relay.closed || relay.ownerId !== ownerId) return;
    relay.deviceDisconnected = false;
    if (relay.deviceReconnectTimer) {
      clearTimeout(relay.deviceReconnectTimer);
      relay.deviceReconnectTimer = null;
    }
    const reacquired = hub.acquireLease({
      deviceId,
      ownerId: relay.ownerId,
      sessionId: relay.sessionId,
      mode: relay.mode,
      minGeneration: relay.controlGeneration,
    });
    if (reacquired.ok) {
      relay.controlGeneration = Math.max(relay.controlGeneration, reacquired.controlGeneration);
      sendStatus(relay, relay.ws?.isOpen() ? 'live' : 'reconnecting');
    }
  });

  return {
    async startGuideSession({ pool, actor, body, connectWs = outboundWsConnect }) {
      if (!pool) throw notReady();
      if (!actor.sessionId) throw unauthorized('signed session required');
      const parsed = DesktopSkydiveStartSchema.safeParse(body);
      if (!parsed.success) throw validationError('无效的实时指导启动参数。');

      const {
        device_id: deviceId,
        provider_id: providerId,
        mode: requestedMode,
        app_scope: requestedAppScope,
        max_duration_sec: requestedMaxSec,
      } = parsed.data;
      const appScope = requestedAppScope ?? [];

      // Resolve realtime provider config first (decodes API key server-side only).
      const providerConfig = await resolveRealtimeProviderConfig(pool, actor.ownerId, providerId);
      const target = buildRealtimeUpstreamTarget({
        protocol: providerConfig.protocol,
        baseUrl: providerConfig.baseUrl,
        realtimeWsUrl: providerConfig.realtimeWsUrl,
        model: providerConfig.model,
        apiKey: providerConfig.apiKey,
      });

      if (!hub.isOnline(deviceId)) {
        throw new ApplicationError(
          503,
          'DESKTOP_DEVICE_OFFLINE',
          '目标桌面设备未在线，请先启动本机 Windows 托盘伴侣端。',
        );
      }

      const dailyLimitSec = getSkydiveDailyLimitSec();
      const sessionId = randomUUID();
      let dailyUsedSec = 0;
      let effectiveMaxSec = requestedMaxSec;
      let remainingDailySec = dailyLimitSec;

      const row = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
        if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId!))) {
          throw unauthorized();
        }
        const dev = await client.query<{ id: string; revoked_at: Date | null }>(
          `SELECT id, revoked_at FROM desktop_devices WHERE id = $1 AND owner_id = $2 FOR UPDATE`,
          [deviceId, actor.ownerId],
        );
        if (!dev.rows[0] || dev.rows[0].revoked_at) {
          throw notFound('desktop device not found or revoked');
        }
        // Reap stale/orphaned desktop sessions BEFORE checking daily Skydive quota
        // so crashed sessions never inflate used seconds or block new starts with 23505.
        await reapStaleDesktopSessions(client, {
          ownerId: actor.ownerId,
          deviceId,
          hub,
          liveRelaySessionIds: new Set(relaysBySession.keys()),
        });
        dailyUsedSec = await readOwnerDailySkydiveSeconds(client, actor.ownerId);
        remainingDailySec = Math.max(0, dailyLimitSec - dailyUsedSec);
        if (remainingDailySec <= 0) {
          throw new ApplicationError(
            429,
            'DESKTOP_BUDGET_EXCEEDED',
            '今日实时指导（Skydive）累计时长已达上限，请明日再试或使用回合制桌面控制。',
          );
        }
        effectiveMaxSec = Math.max(1, Math.min(requestedMaxSec, remainingDailySec));
        const modelBindingJson = {
          provider_id: providerConfig.providerId,
          provider_name: providerConfig.providerName,
          version_id: providerConfig.versionId,
          protocol: providerConfig.protocol,
          model: providerConfig.model,
        };
        try {
          const inserted = await client.query<DesktopSessionDbRow>(
            `INSERT INTO desktop_sessions (
               id, owner_id, device_id, run_id, mode, model_binding_json,
               app_scope_json, control_generation, max_duration_sec, active_sec, status
             )
             VALUES ($1, $2, $3, NULL, $4, $5::jsonb, $6::jsonb, 1, $7, 0, 'active')
             RETURNING id, device_id, run_id, mode, control_generation, status, started_at, ended_at`,
            [
              sessionId,
              actor.ownerId,
              deviceId,
              requestedMode,
              JSON.stringify(modelBindingJson),
              JSON.stringify(appScope),
              effectiveMaxSec,
            ],
          );
          return inserted.rows[0]!;
        } catch (err) {
          const pgCode =
            err && typeof err === 'object' && 'code' in err ? String(err.code) : undefined;
          if (pgCode === '23505') {
            throw stateConflict('该桌面设备当前已有活跃控制或指导会话，请先结束后再启动。');
          }
          throw err;
        }
      });

      const lease = hub.acquireLease({
        deviceId,
        ownerId: actor.ownerId,
        sessionId: row.id,
        mode: requestedMode,
      });
      if (!lease.ok) {
        await withOwnerTransaction(pool, actor.ownerId, async (client) => {
          await client.query(
            `UPDATE desktop_sessions SET status = 'ended', ended_at = clock_timestamp() WHERE id = $1 AND owner_id = $2`,
            [row.id, actor.ownerId],
          );
        }).catch(() => undefined);
        throw new ApplicationError(
          lease.code === 'DESKTOP_DEVICE_OFFLINE' ? 503 : 409,
          lease.code,
          lease.code === 'DESKTOP_DEVICE_OFFLINE'
            ? '目标桌面设备已离线。'
            : '目标桌面设备正被其他会话占用。',
        );
      }

      const relay: ActiveRelay = {
        sessionId: row.id,
        ownerId: actor.ownerId,
        deviceId,
        mode: requestedMode,
        appScope,
        controlGeneration: lease.controlGeneration,
        pausedByHuman: false,
        pendingConfirmation: null,
        target,
        adapter: createRealtimeUpstreamAdapter(target.protocol),
        maxDurationSec: effectiveMaxSec,
        remainingDailyBaseSec: remainingDailySec,
        activeSec: 0,
        reconnectCount: 0,
        transcriptWindow: [],
        ws: null,
        tickTimer: null,
        reconnectTimer: null,
        deviceReconnectTimer: null,
        deviceDisconnected: false,
        closed: false,
        lastForegroundApp: null,
        pool,
        connectWs,
      };
      relaysBySession.set(relay.sessionId, relay);
      sessionByDevice.set(deviceId, relay.sessionId);
      sendStatus(relay, 'connecting');

      try {
        await connectUpstream(relay);
      } catch (err) {
        await finalizeSession(relay, 'upstream_connect_failed');
        if (err instanceof OutboundError) {
          const status =
            err.category === 'blocked_address'
              ? 403
              : err.category === 'invalid_endpoint'
                ? 400
                : err.category === 'timeout'
                  ? 504
                  : 502;
          throw new ApplicationError(
            status,
            'REALTIME_PROVIDER_UNSUPPORTED',
            `无法连接实时模型端点（${err.category}）。`,
          );
        }
        throw new ApplicationError(502, 'REALTIME_PROVIDER_UNSUPPORTED', '实时模型握手失败。');
      }

      startBudgetTick(relay);

      return {
        session: toDesktopSessionView(row),
        budget: {
          max_duration_sec: effectiveMaxSec,
          daily_limit_sec: dailyLimitSec,
          daily_used_sec: dailyUsedSec,
          remaining_daily_sec: remainingDailySec,
        },
        protocol: target.protocol,
        model: target.model,
      };
    },

    async endSession({ pool, actor, sessionId, body }) {
      if (!pool) throw notReady();
      if (!actor.sessionId) throw unauthorized('signed session required');
      if (!isUuid(sessionId)) throw validationError('无效的桌面会话 ID。');
      const parsedBody = DesktopSessionEndBodySchema.safeParse(body ?? {});
      if (!parsedBody.success) throw validationError('无效的结束会话参数。');
      const reason = parsedBody.data.reason ?? 'owner_ended';

      const activeRelay = relaysBySession.get(sessionId);
      if (activeRelay && activeRelay.ownerId === actor.ownerId) {
        await finalizeSession(activeRelay, reason);
      }

      const row = await withOwnerTransaction(pool, actor.ownerId, async (client) => {
        if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId!))) {
          throw unauthorized();
        }
        const existing = await client.query<DesktopSessionDbRow>(
          `SELECT id, device_id, run_id, mode, control_generation, status, started_at, ended_at
             FROM desktop_sessions
            WHERE id = $1 AND owner_id = $2
            FOR UPDATE`,
          [sessionId, actor.ownerId],
        );
        const current = existing.rows[0];
        if (!current) throw notFound('desktop session not found');
        if (current.status === 'ended' || current.status === 'revoked') {
          return current;
        }
        const updated = await client.query<DesktopSessionDbRow>(
          `UPDATE desktop_sessions
              SET status = 'ended',
                  active_sec = GREATEST(active_sec, FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - started_at)))::integer),
                  ended_at = clock_timestamp()
            WHERE id = $1 AND owner_id = $2
            RETURNING id, device_id, run_id, mode, control_generation, status, started_at, ended_at`,
          [sessionId, actor.ownerId],
        );
        await appendDesktopActionEvent(client, {
          ownerId: actor.ownerId,
          sessionId,
          kind: 'session_end',
          summary: { mode: current.mode, reason },
          outcome: reason,
        });
        return updated.rows[0]!;
      });

      hub.releaseLease(row.device_id, row.id, reason);
      return { ended: true, session: toDesktopSessionView(row) };
    },

    async notifyWebApprovalDecision({
      ownerId,
      sessionId,
      approvalId,
      presentationHash,
      decision,
    }) {
      const relay = relaysBySession.get(sessionId);
      if (!relay || relay.closed || relay.ownerId !== ownerId) return;
      await settlePendingConfirmation(relay, {
        approvalId,
        presentationHash,
        decision,
        source: 'web',
      });
    },

    async attachRelayForTest({
      sessionId,
      ownerId,
      deviceId,
      mode = 'skydive_guide',
      appScope = [],
      controlGeneration = 1,
      target,
      maxDurationSec,
      remainingDailySec,
      connectWs,
    }) {
      const relay: ActiveRelay = {
        sessionId,
        ownerId,
        deviceId,
        mode,
        appScope,
        controlGeneration,
        pausedByHuman: false,
        pendingConfirmation: null,
        target,
        adapter: createRealtimeUpstreamAdapter(target.protocol),
        maxDurationSec,
        remainingDailyBaseSec: remainingDailySec,
        activeSec: 0,
        reconnectCount: 0,
        transcriptWindow: [],
        ws: null,
        tickTimer: null,
        reconnectTimer: null,
        deviceReconnectTimer: null,
        deviceDisconnected: false,
        closed: false,
        lastForegroundApp: null,
        pool: null,
        connectWs,
      };
      relaysBySession.set(sessionId, relay);
      sessionByDevice.set(deviceId, sessionId);
      sendStatus(relay, 'connecting');
      await connectUpstream(relay);
      startBudgetTick(relay);
    },

    async stopRelay(sessionId, reason) {
      const relay = relaysBySession.get(sessionId);
      if (relay) await finalizeSession(relay, reason);
    },

    getActiveSessionIds() {
      return Array.from(relaysBySession.keys());
    },

    disposeAll() {
      for (const relay of Array.from(relaysBySession.values())) {
        void finalizeSession(relay, 'server_shutdown');
      }
    },
  };
}
