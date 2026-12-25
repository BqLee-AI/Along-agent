import { randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  DesktopApprovalPayloadSchema,
  DesktopUsePayloadSchema,
  type DesktopActionPayload,
  type DesktopApprovalReference,
  type DesktopOverlayPrimitive,
} from '@along/contracts';
import {
  appendDesktopActionEvent,
  claimDesktopApprovalRelease,
  computeDesktopApprovalHash,
  ensureDesktopTurnSession,
  evaluateDesktopActionRisk,
  markDesktopSessionHumanTakeover,
  saveDesktopApprovalInTx,
  toDesktopActionPayload,
  type ActiveDesktopSession,
  type ClaimedDesktopRelease,
} from '../../features/desktop/public.js';
import { lockToolRunBinding } from '../../features/conversations/public.js';
import { isActiveOwner } from '../../features/identity/public.js';
import type { InMemoryDesktopImagePart } from '../../features/model-providers/public.js';
import { stateConflict } from '../../platform/errors.js';
import { withRunTransaction } from '../execution/driver/ownership.js';
import type { InvocationInput, ToolContext, ToolOutcome, ToolResult } from './contracts.js';
import { executeReadOnlyInvocation } from './invocations/invocations.js';
import { permitsNewInvocation } from './run-policy.js';
import { TOOL_INPUT_SCHEMAS } from './schemas.js';
import { currentSkillAllows } from './skill-scope.js';

const toolId = 'desktop_use';
const MAX_EPHEMERAL_DESKTOP_IMAGE_BYTES = 800 * 1024;
const JPEG_BASE64_RE = /^\/9j\/[A-Za-z0-9+/]+={0,2}$/u;

export interface RawDesktopObservePayload {
  capture_id: string;
  display_id: string;
  width: number;
  height: number;
  scale_factor: number;
  foreground_app: string;
  foreground_title: string;
  screenshot_base64: string;
}

export interface SanitizedDesktopObservation {
  kind: 'observation';
  capture_id: string;
  display_id: string;
  width: number;
  height: number;
  scale_factor: number;
  foreground_app: string;
  foreground_title: string;
  screenshot_captured: boolean;
}

/**
 * Strips raw JPEG bytes from a desktop companion observe reply BEFORE any PG or
 * snapshot v4 persistence, validating size/magic bytes and returning the ephemeral
 * in-memory image handle for the 2-frame vision sliding window.
 */
export function stripDesktopObservationImage(
  raw: RawDesktopObservePayload,
  invocationId: string,
): {
  sanitizedResult: SanitizedDesktopObservation;
  ephemeralImage: InMemoryDesktopImagePart | null;
} {
  const validJpeg =
    typeof raw.screenshot_base64 === 'string' &&
    raw.screenshot_base64.length > 0 &&
    JPEG_BASE64_RE.test(raw.screenshot_base64) &&
    Buffer.byteLength(raw.screenshot_base64, 'base64') <= MAX_EPHEMERAL_DESKTOP_IMAGE_BYTES;

  const sanitizedResult: SanitizedDesktopObservation = {
    kind: 'observation',
    capture_id: raw.capture_id,
    display_id: raw.display_id,
    width: raw.width,
    height: raw.height,
    scale_factor: raw.scale_factor,
    foreground_app: raw.foreground_app,
    foreground_title: raw.foreground_title,
    screenshot_captured: validJpeg,
  };

  if (!validJpeg) {
    return { sanitizedResult, ephemeralImage: null };
  }

  return {
    sanitizedResult,
    ephemeralImage: {
      invocationId,
      captureId: raw.capture_id,
      displayId: raw.display_id,
      foregroundApp: raw.foreground_app,
      foregroundTitle: raw.foreground_title,
      mediaType: 'image/jpeg',
      data: raw.screenshot_base64,
    },
  };
}

const denied: ToolResult = {
  status: 'denied',
  error: { code: 'TOOL_FORBIDDEN', message: '本轮没有独占桌面操作权限。' },
};
const unsupportedModality: ToolResult = {
  status: 'failed',
  error: {
    code: 'UNSUPPORTED_MODALITY',
    message: '当前绑定模型不支持图片输入（image_input != true），无法执行桌面操控。',
  },
};
const effectUnknown: ToolResult = {
  status: 'unknown',
  error: { code: 'TOOL_EFFECT_UNKNOWN', message: '桌面动作已派发但无法核实回执，已停止且未重试。' },
};

async function readLatestObservedForegroundApp(
  client: PoolClient,
  ctx: ToolContext,
): Promise<string | null> {
  const { rows } = await client.query<{ fg: string | null }>(
    `SELECT accepted_result->'result'->'result'->>'foreground_app' AS fg
       FROM tool_invocations
      WHERE owner_id = $1 AND conversation_id = $2 AND run_id = $3
        AND tool_id = 'desktop_use' AND state = 'completed' AND outcome_kind = 'success'
        AND accepted_result->'result'->'result'->>'kind' = 'observation'
      ORDER BY accepted_at DESC NULLS LAST, invocation_id DESC
      LIMIT 1`,
    [ctx.ownerId, ctx.conversationId, ctx.runId],
  );
  return rows[0]?.fg ?? null;
}

/**
 * Builds a short-TTL declarative preview highlight for pointer/drag/scroll actions
 * so the user can visually see where a turn-based action is about to land.
 * Returns null for non-spatial actions (`type_text`, `press_key`, `wait`).
 */
export function buildActionPreviewOverlay(
  wireAction: DesktopActionPayload,
): DesktopOverlayPrimitive | null {
  if (
    wireAction.kind === 'click' ||
    wireAction.kind === 'double_click' ||
    wireAction.kind === 'right_click' ||
    wireAction.kind === 'move' ||
    wireAction.kind === 'scroll'
  ) {
    return {
      kind: 'pulse_ring',
      display_id: wireAction.display_id,
      x_norm: wireAction.x_norm,
      y_norm: wireAction.y_norm,
      radius_norm: 22,
      label: wireAction.kind,
      color: 'accent',
      ttl_ms: 1400,
    };
  }
  if (wireAction.kind === 'drag') {
    return {
      kind: 'arrow',
      display_id: wireAction.display_id,
      from_x_norm: wireAction.from_x_norm,
      from_y_norm: wireAction.from_y_norm,
      to_x_norm: wireAction.to_x_norm,
      to_y_norm: wireAction.to_y_norm,
      label: 'drag',
      color: 'accent',
      ttl_ms: 1600,
    };
  }
  return null;
}

export async function invokeDesktopUse(
  pool: Pool,
  ctx: ToolContext,
  input: InvocationInput,
): Promise<ToolOutcome> {
  const parsed = TOOL_INPUT_SCHEMAS.desktop_use.safeParse(input.args);
  const binding = { ...ctx, invocationId: input.invocationId };

  let activeSession: ActiveDesktopSession | null = null;
  let sessionFailureCode:
    | 'DESKTOP_DEVICE_OFFLINE'
    | 'DESKTOP_DEVICE_BUSY'
    | 'DESKTOP_DEVICE_REVOKED'
    | null = null;
  let lastForegroundApp: string | null = null;
  let claimedRelease: ClaimedDesktopRelease | null = null;
  let pendingApproval: {
    approval: DesktopApprovalReference;
    actionKind: DesktopActionPayload['kind'];
  } | null = null;
  let auditToRecord: {
    sessionId: string;
    kind: 'action' | 'blocked';
    foregroundApp?: string | null;
    summary: Record<string, unknown>;
    outcome: string;
  } | null = null;
  let overlayAuditToRecord: {
    sessionId: string;
    foregroundApp: string | null;
    summary: Record<string, unknown>;
  } | null = null;
  let takeoverToRecord: { sessionId: string; controlGeneration: number; reason: string } | null =
    null;
  let dispatchedToDevice = false;
  let capturedImage: InMemoryDesktopImagePart | null = null;

  async function authorized(client: PoolClient): Promise<boolean> {
    return (
      !!ctx.desktopHub &&
      !!ctx.desktopUse?.device_id &&
      !!ctx.ownership &&
      !ctx.ownership.signal.aborted &&
      !ctx.signal?.aborted &&
      ctx.authorizationRevision === 'delegation/1' &&
      ctx.allowlist.length === 1 &&
      ctx.allowlist.includes(toolId) &&
      (await lockToolRunBinding(client, ctx)).canExecute &&
      (await isActiveOwner(client, ctx.ownerId, { lock: 'share' })) &&
      (await permitsNewInvocation(client, ctx, toolId, input.invocationId)) &&
      (await currentSkillAllows(client, ctx, toolId))
    );
  }

  const outcome = await executeReadOnlyInvocation(
    pool,
    ctx,
    input,
    async () => {
      if (!parsed.success) {
        return {
          status: 'denied',
          error: { code: 'TOOL_INPUT_INVALID', message: '无效的桌面动作参数。' },
        };
      }
      if (ctx.modelImageInput !== true) {
        return unsupportedModality;
      }
      if (sessionFailureCode) {
        const message =
          sessionFailureCode === 'DESKTOP_DEVICE_BUSY'
            ? '目标桌面设备当前被另一个会话占用。'
            : sessionFailureCode === 'DESKTOP_DEVICE_REVOKED'
              ? '目标桌面设备已被吊销或不存在。'
              : '目标桌面设备未在线，请启动本机托盘伴侣端。';
        return { status: 'failed', error: { code: sessionFailureCode, message } };
      }

      const action = parsed.data;
      const hub = ctx.desktopHub;
      if (!hub || !ctx.desktopUse) return denied;

      const signal = AbortSignal.any([
        AbortSignal.timeout(25_000),
        ctx.ownership!.signal,
        ...(ctx.signal ? [ctx.signal] : []),
      ]);

      /**
       * Dispatches a single mutating desktop action (either an approved one-shot release
       * or an ordinary action) under live authority checks and normalizes all takeover,
       * UIPI/blacklist, stale-capture, and unknown-effect outcomes in one place.
       */
      async function dispatchMutatingAction(params: {
        deviceId: string;
        sessionId: string;
        controlGeneration: number;
        wireAction: DesktopActionPayload;
        fallbackForegroundApp: string | null;
        approvalId?: string;
      }): Promise<ToolResult> {
        const previewPrimitive = buildActionPreviewOverlay(params.wireAction);
        const dispatched = await withRunTransaction(pool, ctx.ownership, async (client) => {
          if (!(await authorized(client)) || signal.aborted) return null;
          if (previewPrimitive) {
            const sentPreview = hub!.sendOverlay({
              deviceId: params.deviceId,
              ownerId: ctx.ownerId,
              sessionId: params.sessionId,
              primitives: [previewPrimitive],
            });
            if (sentPreview) {
              overlayAuditToRecord = {
                sessionId: params.sessionId,
                foregroundApp: params.fallbackForegroundApp,
                summary: {
                  action: params.wireAction.kind,
                  primitive_kind: previewPrimitive.kind,
                  display_id: 'display_id' in previewPrimitive ? previewPrimitive.display_id : null,
                },
              };
            }
          }
          dispatchedToDevice = true;
          return {
            response: hub!.dispatchCommand({
              deviceId: params.deviceId,
              ownerId: ctx.ownerId,
              sessionId: params.sessionId,
              expectedGeneration: params.controlGeneration,
              command: {
                type: 'action_request',
                request_id: randomUUID(),
                control_generation: params.controlGeneration,
                action: params.wireAction,
              },
              timeoutMs: 20_000,
              signal,
            }),
          };
        });
        if (!dispatched) return denied;
        const reply = await dispatched.response;
        if (!reply.ok) {
          if (reply.code === 'TOOL_EFFECT_UNKNOWN') return effectUnknown;
          if (reply.code === 'DESKTOP_CONTROL_TAKEN_OVER') {
            const gen = Math.max(
              params.controlGeneration + 1,
              hub!.getControlGeneration(params.deviceId),
            );
            takeoverToRecord = {
              sessionId: params.sessionId,
              controlGeneration: gen,
              reason: 'control_generation_mismatch',
            };
            return {
              status: 'ok',
              result: DesktopUsePayloadSchema.parse({
                kind: toolId,
                session_id: params.sessionId,
                control_generation: gen,
                result: { kind: 'human_takeover', control_generation: gen },
              }),
            };
          }
          return {
            status: 'failed',
            error: {
              code: reply.code,
              message: params.approvalId
                ? `桌面设备不可用：${reply.code}`
                : `桌面动作失败：${reply.code}`,
            },
          };
        }
        if (reply.response.type !== 'action_result') return effectUnknown;
        const res = reply.response;
        if (!res.ok) {
          if (!params.approvalId && res.error_code === 'DESKTOP_STALE_CAPTURE') {
            return {
              status: 'ok',
              result: DesktopUsePayloadSchema.parse({
                kind: toolId,
                session_id: params.sessionId,
                control_generation: params.controlGeneration,
                result: { kind: 'stale', reason: 'stale_capture' },
              }),
            };
          }
          if (res.error_code === 'DESKTOP_CONTROL_TAKEN_OVER') {
            const gen = res.control_generation ?? params.controlGeneration + 1;
            takeoverToRecord = {
              sessionId: params.sessionId,
              controlGeneration: gen,
              reason: 'agent_takeover',
            };
            return {
              status: 'ok',
              result: DesktopUsePayloadSchema.parse({
                kind: toolId,
                session_id: params.sessionId,
                control_generation: gen,
                result: { kind: 'human_takeover', control_generation: gen },
              }),
            };
          }
          if (
            res.error_code === 'DESKTOP_ELEVATED_WINDOW_BLOCKED' ||
            res.error_code === 'DESKTOP_APP_BLOCKED'
          ) {
            auditToRecord = {
              sessionId: params.sessionId,
              kind: 'blocked',
              foregroundApp: res.foreground_app ?? params.fallbackForegroundApp,
              summary: {
                action: params.wireAction.kind,
                ...(params.approvalId ? { approval_id: params.approvalId } : {}),
                error_code: res.error_code,
              },
              outcome: res.error_code,
            };
            return {
              status: 'ok',
              result: DesktopUsePayloadSchema.parse({
                kind: toolId,
                session_id: params.sessionId,
                control_generation: res.control_generation ?? params.controlGeneration,
                result: {
                  kind: 'blocked',
                  code: res.error_code,
                  ...(res.foreground_app ? { foreground_app: res.foreground_app } : {}),
                  ...(res.message ? { message: res.message } : {}),
                },
              }),
            };
          }
          return {
            status: 'failed',
            error: {
              code: res.error_code ?? 'DESKTOP_ACTION_FAILED',
              message:
                res.message ??
                (params.approvalId ? '已批准的桌面动作执行失败。' : '桌面动作执行失败。'),
            },
          };
        }

        auditToRecord = {
          sessionId: params.sessionId,
          kind: 'action',
          foregroundApp: res.foreground_app ?? params.fallbackForegroundApp,
          summary: {
            action: params.wireAction.kind,
            control_generation: params.controlGeneration,
            ...(params.approvalId ? { approval_id: params.approvalId, released: true } : {}),
          },
          outcome: params.approvalId ? 'released' : 'ok',
        };
        return {
          status: 'ok',
          result: DesktopUsePayloadSchema.parse({
            kind: toolId,
            session_id: params.sessionId,
            control_generation: params.controlGeneration,
            result: {
              kind: params.approvalId ? 'released' : 'action',
              action: params.wireAction.kind,
              ...(res.foreground_app ? { foreground_app: res.foreground_app } : {}),
            },
            ...(params.approvalId ? { released_approval_id: params.approvalId } : {}),
          }),
        };
      }

      // One-shot release path (runtime-invoked after owner approved a frozen high-risk action).
      if (action.type === 'release') {
        if (!claimedRelease || !ctx.desktopApproval) return denied;
        return dispatchMutatingAction({
          deviceId: claimedRelease.deviceId,
          sessionId: claimedRelease.sessionId,
          controlGeneration: claimedRelease.controlGeneration,
          wireAction: claimedRelease.action,
          fallbackForegroundApp: claimedRelease.foregroundApp,
          approvalId: ctx.desktopApproval.approval_id,
        });
      }

      if (!activeSession) return denied;
      if (activeSession.status === 'paused_by_human') {
        return {
          status: 'ok',
          result: DesktopUsePayloadSchema.parse({
            kind: toolId,
            session_id: activeSession.sessionId,
            control_generation: activeSession.controlGeneration,
            result: {
              kind: 'human_takeover',
              control_generation: activeSession.controlGeneration,
            },
          }),
        };
      }

      // Observe path: captures fresh screenshot, strips base64 into ephemeral memory channel.
      if (action.type === 'observe') {
        const dispatched = await withRunTransaction(pool, ctx.ownership, async (client) => {
          if (!(await authorized(client)) || signal.aborted) return null;
          return {
            response: hub.dispatchCommand({
              deviceId: activeSession!.deviceId,
              ownerId: ctx.ownerId,
              sessionId: activeSession!.sessionId,
              expectedGeneration: activeSession!.controlGeneration,
              command: {
                type: 'observe_request',
                request_id: randomUUID(),
                ...(action.display_id ? { display_id: action.display_id } : {}),
              },
              timeoutMs: 20_000,
              signal,
            }),
          };
        });
        if (!dispatched) return denied;
        const reply = await dispatched.response;
        if (!reply.ok) {
          if (reply.code === 'DESKTOP_CONTROL_TAKEN_OVER') {
            const gen = Math.max(
              activeSession.controlGeneration + 1,
              hub.getControlGeneration(activeSession.deviceId),
            );
            takeoverToRecord = {
              sessionId: activeSession.sessionId,
              controlGeneration: gen,
              reason: 'control_generation_mismatch',
            };
            return {
              status: 'ok',
              result: DesktopUsePayloadSchema.parse({
                kind: toolId,
                session_id: activeSession.sessionId,
                control_generation: gen,
                result: { kind: 'human_takeover', control_generation: gen },
              }),
            };
          }
          return {
            status: 'failed',
            error: {
              code: reply.code,
              message:
                reply.code === 'DESKTOP_DEVICE_OFFLINE'
                  ? '目标桌面设备已离线，请确认托盘伴侣端已连接。'
                  : `桌面观察失败：${reply.code}`,
            },
          };
        }
        if (reply.response.type === 'action_result') {
          if (
            reply.response.error_code === 'DESKTOP_APP_BLOCKED' ||
            reply.response.error_code === 'DESKTOP_ELEVATED_WINDOW_BLOCKED'
          ) {
            auditToRecord = {
              sessionId: activeSession.sessionId,
              kind: 'blocked',
              foregroundApp: reply.response.foreground_app ?? lastForegroundApp,
              summary: { action: 'observe', error_code: reply.response.error_code },
              outcome: reply.response.error_code,
            };
            return {
              status: 'ok',
              result: DesktopUsePayloadSchema.parse({
                kind: toolId,
                session_id: activeSession.sessionId,
                control_generation: activeSession.controlGeneration,
                result: {
                  kind: 'blocked',
                  code: reply.response.error_code,
                  ...(reply.response.foreground_app
                    ? { foreground_app: reply.response.foreground_app }
                    : {}),
                  ...(reply.response.message ? { message: reply.response.message } : {}),
                },
              }),
            };
          }
          return {
            status: 'failed',
            error: {
              code: reply.response.error_code ?? 'DESKTOP_ACTION_FAILED',
              message: reply.response.message ?? '桌面观察未返回有效截图。',
            },
          };
        }
        const { sanitizedResult, ephemeralImage } = stripDesktopObservationImage(
          reply.response,
          input.invocationId,
        );
        capturedImage = ephemeralImage;
        auditToRecord = {
          sessionId: activeSession.sessionId,
          kind: 'action',
          foregroundApp: sanitizedResult.foreground_app,
          summary: {
            action: 'observe',
            capture_id: sanitizedResult.capture_id,
            display_id: sanitizedResult.display_id,
            screenshot_captured: sanitizedResult.screenshot_captured,
          },
          outcome: 'ok',
        };
        return {
          status: 'ok',
          result: DesktopUsePayloadSchema.parse({
            kind: toolId,
            session_id: activeSession.sessionId,
            control_generation: activeSession.controlGeneration,
            result: sanitizedResult,
          }),
        };
      }

      // Mutating action path: evaluate risk & app scope BEFORE any dispatch to device!
      const wireAction = toDesktopActionPayload(action);
      if (!wireAction) {
        return {
          status: 'denied',
          error: { code: 'TOOL_INPUT_INVALID', message: '不支持的桌面动作类型。' },
        };
      }
      const risk = evaluateDesktopActionRisk({
        action: wireAction,
        foregroundApp: lastForegroundApp,
        appScope: activeSession.appScope,
        ...('target_label' in action && action.target_label
          ? { targetLabel: action.target_label }
          : {}),
        ...('risk_hint' in action && action.risk_hint ? { riskHint: action.risk_hint } : {}),
      });
      if (risk.requiresApproval) {
        const approvalId = randomUUID();
        const presentationHash = computeDesktopApprovalHash({
          ownerId: ctx.ownerId,
          runId: ctx.runId,
          sessionId: activeSession.sessionId,
          deviceId: activeSession.deviceId,
          controlGeneration: activeSession.controlGeneration,
          reason: risk.reason,
          foregroundApp: lastForegroundApp,
          action: wireAction,
        });
        const approval: DesktopApprovalReference = {
          approval_id: approvalId,
          session_id: activeSession.sessionId,
          presentation_hash: presentationHash,
          control_generation: activeSession.controlGeneration,
          reason: risk.reason,
          foreground_app: lastForegroundApp,
          action_summary: risk.actionSummary,
        };
        pendingApproval = { approval, actionKind: wireAction.kind };
        return {
          status: 'ok',
          result: DesktopApprovalPayloadSchema.parse({
            kind: 'desktop_approval',
            approval,
          }),
        };
      }

      // Dispatch ordinary action under live authority check; wait outside PG locks.
      return dispatchMutatingAction({
        deviceId: activeSession.deviceId,
        sessionId: activeSession.sessionId,
        controlGeneration: activeSession.controlGeneration,
        wireAction,
        fallbackForegroundApp: lastForegroundApp,
      });
    },
    async (client, observed) => {
      if (!(await authorized(client))) return denied;
      if (observed.status === 'unknown') {
        // Bubble up unknown so the outer catch returns TOOL_EFFECT_UNKNOWN without accepting as completed.
        throw stateConflict('desktop action effect unknown');
      }
      if (observed.status !== 'ok') return;
      if (observed.result.kind === 'desktop_approval') {
        if (!pendingApproval) throw stateConflict('desktop approval payload missing');
        await saveDesktopApprovalInTx(client, {
          ownerId: ctx.ownerId,
          runId: ctx.runId,
          invocationId: input.invocationId,
          approval: pendingApproval.approval,
          actionKind: pendingApproval.actionKind,
        });
        return;
      }
      if (overlayAuditToRecord) {
        await appendDesktopActionEvent(client, {
          ownerId: ctx.ownerId,
          sessionId: overlayAuditToRecord.sessionId,
          kind: 'overlay',
          foregroundApp: overlayAuditToRecord.foregroundApp,
          summary: overlayAuditToRecord.summary,
          outcome: 'sent',
        });
      }
      if (takeoverToRecord) {
        await markDesktopSessionHumanTakeover(client, {
          ownerId: ctx.ownerId,
          ...takeoverToRecord,
        });
      } else if (auditToRecord) {
        await appendDesktopActionEvent(client, {
          ownerId: ctx.ownerId,
          ...auditToRecord,
        });
      }
    },
    authorized,
    async (client) => {
      if (!parsed.success || !(await authorized(client))) return;
      if (ctx.modelImageInput !== true) return;
      const action = parsed.data;
      if (action.type === 'release') {
        if (ctx.desktopApproval?.status !== 'approved') return;
        // Durably claim the one-shot permit inside prepareRead BEFORE any WS dispatch.
        claimedRelease = await claimDesktopApprovalRelease(
          client,
          binding,
          ctx.desktopApproval.approval_id,
        );
        return;
      }
      lastForegroundApp = await readLatestObservedForegroundApp(client, ctx);
      const ensured = await ensureDesktopTurnSession(client, {
        ownerId: ctx.ownerId,
        deviceId: ctx.desktopUse!.device_id,
        runId: ctx.runId,
        appScope: ctx.desktopUse!.app_scope ?? [],
        hub: ctx.desktopHub!,
      });
      if (!ensured.ok) {
        sessionFailureCode = ensured.code;
        return;
      }
      activeSession = ensured.session;
    },
  ).catch((error: unknown) => {
    // Once a device command was dispatched or a one-shot release permit committed,
    // never replay or mask uncertainty — always report TOOL_EFFECT_UNKNOWN.
    if (dispatchedToDevice || claimedRelease) {
      return { ...effectUnknown, invocationId: input.invocationId, replayed: false };
    }
    throw error;
  });

  if (
    capturedImage &&
    outcome.status === 'ok' &&
    !outcome.replayed &&
    outcome.result.kind === toolId &&
    outcome.result.result.kind === 'observation' &&
    outcome.result.result.screenshot_captured === true
  ) {
    ctx.onEphemeralDesktopImage?.(capturedImage);
  }
  return outcome;
}
