import { createHash, randomUUID } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import {
  DesktopActionPayloadSchema,
  DesktopApprovalDecideBodySchema,
  type DesktopActionPayload,
  type DesktopApprovalDecideResponse,
  type DesktopOverlayColor,
  type DesktopOverlayPrimitive,
  type DesktopSessionList,
  type DesktopSessionMode,
  type DesktopSessionStatus,
  type DesktopSessionView,
  type DesktopSingleActionPayload,
} from '@along/contracts';
import {
  type DesktopApprovalDecision,
  type DesktopApprovalReason,
  type DesktopApprovalReference,
  type DesktopUseAction,
  type DesktopUseBatchStep,
} from '../../platform/desktop-tool-contracts';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { canonicalJson } from '../../platform/canonical-json.js';
import {
  ApplicationError,
  isUuid,
  notFound,
  notReady,
  stateConflict,
  unauthorized,
  validationError,
} from '../../platform/errors.js';
import { lockViewerAccess, readViewerAccess, type Actor } from '../identity/public.js';
import { appendDesktopActionEvent } from './audit.js';
import type { DesktopAgentHub } from './hub.js';

export const JPEG_BASE64_RE = /^\/9j\/[A-Za-z0-9+/]+={0,2}$/u;

export interface DesktopSessionDbRow {
  id: string;
  device_id: string;
  run_id: string | null;
  mode: DesktopSessionMode;
  control_generation: number;
  status: DesktopSessionStatus;
  started_at: Date;
  ended_at: Date | null;
}

export function toDesktopSessionView(row: DesktopSessionDbRow): DesktopSessionView {
  return {
    id: row.id,
    device_id: row.device_id,
    run_id: row.run_id,
    mode: row.mode,
    control_generation: row.control_generation,
    status: row.status,
    started_at: new Date(row.started_at).toISOString(),
    ended_at: row.ended_at ? new Date(row.ended_at).toISOString() : null,
  };
}

export function extractDesktopStepHints(
  steps: readonly DesktopUseBatchStep[],
): Array<{ targetLabel?: string; riskHint?: 'normal' | 'high' }> {
  return steps.map((step) => ({
    ...('target_label' in step && step.target_label ? { targetLabel: step.target_label } : {}),
    ...('risk_hint' in step && step.risk_hint ? { riskHint: step.risk_hint } : {}),
  }));
}

/** Scales action dispatch timeout for multi-step batches so healthy batches never hit false TOOL_EFFECT_UNKNOWN. */
export function computeDesktopActionTimeoutMs(action: DesktopActionPayload): number {
  if (action.kind === 'batch') {
    const waitMs = action.steps.reduce(
      (sum, step) => sum + (step.kind === 'wait' ? step.ms : 0),
      0,
    );
    return Math.min(45_000, 15_000 + waitMs + action.steps.length * 2_500);
  }
  if (action.kind === 'wait') return Math.max(15_000, action.ms + 5_000);
  return 20_000;
}

/**
 * Reaps orphaned active/paused desktop sessions left behind by crashed runs or server restarts:
 * - `turn_based` sessions whose `agent_runs.status` is already terminal (`done`/`failed`/`cancelled`);
 * - `skydive_*` sessions not present in the live in-process `liveRelaySessionIds` map (when supplied),
 *   capping `active_sec` by `max_duration_sec` so a crashed session never wipes out daily quota.
 */
export async function reapStaleDesktopSessions(
  client: PoolClient,
  input: {
    ownerId: string;
    deviceId: string;
    hub?: DesktopAgentHub;
    liveRelaySessionIds?: ReadonlySet<string>;
  },
): Promise<void> {
  const { rows } = await client.query<{
    id: string;
    mode: DesktopSessionMode;
    run_status: string | null;
  }>(
    `SELECT s.id, s.mode, r.status AS run_status
       FROM desktop_sessions s
       LEFT JOIN agent_runs r
         ON r.id = s.run_id AND r.owner_id = s.owner_id
      WHERE s.owner_id = $1
        AND s.device_id = $2
        AND s.status IN ('active', 'paused_by_human')
      FOR UPDATE OF s`,
    [input.ownerId, input.deviceId],
  );
  for (const stale of rows) {
    const isStaleTurn =
      stale.mode === 'turn_based' &&
      (stale.run_status === 'done' ||
        stale.run_status === 'failed' ||
        stale.run_status === 'cancelled');
    const isStaleSkydive =
      (stale.mode === 'skydive_guide' || stale.mode === 'skydive_act') &&
      input.liveRelaySessionIds !== undefined &&
      !input.liveRelaySessionIds.has(stale.id);
    if (!isStaleTurn && !isStaleSkydive) continue;
    await client.query(
      `UPDATE desktop_sessions
          SET status = 'ended',
              active_sec = LEAST(
                COALESCE(max_duration_sec, 1800),
                GREATEST(active_sec, FLOOR(EXTRACT(EPOCH FROM (clock_timestamp() - started_at)))::integer)
              ),
              ended_at = COALESCE(ended_at, clock_timestamp())
        WHERE id = $1 AND owner_id = $2`,
      [stale.id, input.ownerId],
    );
    input.hub?.releaseLease(input.deviceId, stale.id, 'stale_session_reaped');
  }
}

/**
 * Builds a short-TTL declarative preview highlight for spatial pointer/drag/scroll
 * actions so the user can visually see where an upcoming action will land.
 * Returns null for non-spatial actions (`type_text`, `press_key`, `wait`).
 */
export function buildDesktopActionPreviewOverlay(
  wireAction: DesktopActionPayload,
  color: DesktopOverlayColor = 'accent',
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
      color,
      ttl_ms: color === 'accent' ? 1400 : 4000,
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
      color,
      ttl_ms: color === 'accent' ? 1600 : 4000,
    };
  }
  return null;
}

function toSingleDesktopActionPayload(
  action: DesktopUseBatchStep | Extract<DesktopUseAction, { type: 'list_windows' }>,
): DesktopSingleActionPayload {
  switch (action.type) {
    case 'click':
    case 'double_click':
    case 'right_click':
    case 'move':
      return {
        kind: action.type,
        display_id: action.display_id,
        x_norm: action.x_norm,
        y_norm: action.y_norm,
        ...(action.capture_id ? { capture_id: action.capture_id } : {}),
      };
    case 'click_element':
    case 'double_click_element':
      return {
        kind: action.type,
        element_id: action.element_id,
        ...(action.capture_id ? { capture_id: action.capture_id } : {}),
      };
    case 'drag':
      return {
        kind: 'drag',
        display_id: action.display_id,
        from_x_norm: action.from_x_norm,
        from_y_norm: action.from_y_norm,
        to_x_norm: action.to_x_norm,
        to_y_norm: action.to_y_norm,
        ...(action.capture_id ? { capture_id: action.capture_id } : {}),
      };
    case 'scroll':
      return {
        kind: 'scroll',
        display_id: action.display_id,
        x_norm: action.x_norm,
        y_norm: action.y_norm,
        delta_x: action.delta_x,
        delta_y: action.delta_y,
      };
    case 'type_text':
      return { kind: 'type_text', text: action.text };
    case 'press_key':
      return { kind: 'press_key', key: action.key, modifiers: action.modifiers };
    case 'wait':
      return { kind: 'wait', ms: action.ms };
    case 'open_url':
      return { kind: 'open_url', url: action.url };
    case 'launch_app':
      return { kind: 'launch_app', app: action.app };
    case 'list_windows':
      return { kind: 'list_windows' };
    case 'focus_window':
      return {
        kind: 'focus_window',
        ...(action.process ? { process: action.process } : {}),
        ...(action.title ? { title: action.title } : {}),
      };
  }
}

/** Converts a `desktop_use` tool action into the wire `DesktopActionPayload` dispatched over WS. */
export function toDesktopActionPayload(action: DesktopUseAction): DesktopActionPayload | null {
  if (action.type === 'observe' || action.type === 'zoom' || action.type === 'release') {
    return null;
  }
  if (action.type === 'batch') {
    return {
      kind: 'batch',
      steps: action.steps.map((step) => toSingleDesktopActionPayload(step)),
    };
  }
  return toSingleDesktopActionPayload(action);
}

export type DesktopRiskAssessment =
  | { requiresApproval: false }
  | {
      requiresApproval: true;
      reason: DesktopApprovalReason;
      actionSummary: string;
    };

const HIGH_RISK_LABEL_RE =
  /(?:删除|移除|清空|格式化|注销|卸载|确认发送|发送邮件|发送消息|发送|转账|付款|支付|下单|购买|提交订单|提交|delete|remove|erase|format|uninstall|send|submit|pay|payment|purchase|transfer|checkout|confirm)/iu;

const TERMINAL_PROCESSES = new Set([
  'powershell.exe',
  'pwsh.exe',
  'cmd.exe',
  'windowsterminal.exe',
  'wt.exe',
  'bash.exe',
  'wsl.exe',
]);

const DESTRUCTIVE_SHELL_RE =
  /(?:\brm\s+-[a-z]*[rf]|\bdel\s+|\berase\s+|\brmdir\s+|\bremove-item\b|\bformat\s+[a-z]:|\bshutdown\b|\breg\s+delete\b|\bcurl\s+|\binvoke-webrequest\b|\biwr\s+)/iu;

function normalizeProcessName(name: string | null | undefined): string {
  if (!name) return '';
  const trimmed = name.trim().toLowerCase();
  const base = trimmed.split(/[\\/]/u).pop() ?? trimmed;
  return base;
}

function summarizeAction(action: DesktopActionPayload, targetLabel?: string): string {
  switch (action.kind) {
    case 'click':
    case 'double_click':
    case 'right_click':
    case 'move':
      return targetLabel
        ? `${action.kind} @ (${Math.round(action.x_norm)},${Math.round(action.y_norm)}) [${targetLabel}]`
        : `${action.kind} @ (${Math.round(action.x_norm)},${Math.round(action.y_norm)})`;
    case 'click_element':
    case 'double_click_element':
      return targetLabel
        ? `${action.kind} #${action.element_id} [${targetLabel}]`
        : `${action.kind} #${action.element_id}`;
    case 'drag':
      return targetLabel
        ? `drag (${Math.round(action.from_x_norm)},${Math.round(action.from_y_norm)})->(${Math.round(action.to_x_norm)},${Math.round(action.to_y_norm)}) [${targetLabel}]`
        : `drag (${Math.round(action.from_x_norm)},${Math.round(action.from_y_norm)})->(${Math.round(action.to_x_norm)},${Math.round(action.to_y_norm)})`;
    case 'scroll':
      return `scroll @ (${Math.round(action.x_norm)},${Math.round(action.y_norm)}) dy=${action.delta_y}`;
    case 'press_key': {
      const combo = action.modifiers.length
        ? `${action.modifiers.join('+')}+${action.key}`
        : action.key;
      return `press_key ${combo}`;
    }
    case 'type_text':
      // Never leak raw typed strings into public approval/audit summaries.
      return `type_text (${action.text.length} chars)`;
    case 'wait':
      return `wait ${action.ms}ms`;
    case 'open_url':
      return `open_url ${action.url.slice(0, 120)}`;
    case 'launch_app':
      return `launch_app ${action.app}`;
    case 'list_windows':
      return 'list_windows';
    case 'focus_window':
      return `focus_window ${action.process ?? action.title ?? ''}`.trim();
    case 'batch':
      return `batch (${action.steps.length} steps: ${action.steps.map((s) => s.kind).join(', ')})`;
  }
}

/**
 * Classifies whether a desktop action crosses the session app scope or hits a
 * high-risk desktop pattern (delete, send, payment/submit, destructive terminal
 * input, or dangerous OS shortcut). High-risk actions pause for frozen owner approval.
 */
export function evaluateDesktopActionRisk(input: {
  action: DesktopActionPayload;
  foregroundApp?: string | null;
  appScope?: readonly string[];
  targetLabel?: string;
  riskHint?: 'normal' | 'high';
  stepHints?: ReadonlyArray<{ targetLabel?: string; riskHint?: 'normal' | 'high' }>;
}): DesktopRiskAssessment {
  const { action, foregroundApp, appScope = [], targetLabel, riskHint, stepHints } = input;
  if (action.kind === 'batch') {
    for (let i = 0; i < action.steps.length; i++) {
      const hint = stepHints?.[i];
      const verdict = evaluateDesktopActionRisk({
        action: action.steps[i]!,
        foregroundApp,
        appScope,
        ...(hint?.targetLabel ? { targetLabel: hint.targetLabel } : {}),
        ...(hint?.riskHint ? { riskHint: hint.riskHint } : {}),
      });
      if (verdict.requiresApproval) return verdict;
    }
    return { requiresApproval: false };
  }
  if (
    action.kind === 'wait' ||
    action.kind === 'move' ||
    action.kind === 'scroll' ||
    action.kind === 'list_windows'
  ) {
    return { requiresApproval: false };
  }

  const normalizedFg = normalizeProcessName(foregroundApp);
  const isNavigationShortcut =
    action.kind === 'open_url' || action.kind === 'launch_app' || action.kind === 'focus_window';
  if (!isNavigationShortcut && appScope.length > 0 && normalizedFg) {
    const allowed = new Set(appScope.map((entry) => normalizeProcessName(entry)).filter(Boolean));
    if (allowed.size > 0 && !allowed.has(normalizedFg)) {
      return {
        requiresApproval: true,
        reason: 'out_of_scope_app',
        actionSummary: `跨应用操作 ${normalizedFg}: ${summarizeAction(action, targetLabel)}`.slice(
          0,
          256,
        ),
      };
    }
  }

  if (riskHint === 'high') {
    return {
      requiresApproval: true,
      reason: 'high_risk_action',
      actionSummary: `高风险操作: ${summarizeAction(action, targetLabel)}`.slice(0, 256),
    };
  }

  if (action.kind === 'press_key') {
    const key = action.key.trim().toLowerCase();
    const mods = new Set(action.modifiers.map((m) => m.toLowerCase()));
    const isDelete = key === 'delete' || key === 'del';
    const isSendShortcut =
      (mods.has('ctrl') && key === 'enter') || (mods.has('alt') && key === 's');
    const isCloseOrSystem = (mods.has('alt') && key === 'f4') || (mods.has('ctrl') && key === 'w');
    if (isDelete || isSendShortcut || isCloseOrSystem) {
      return {
        requiresApproval: true,
        reason: 'high_risk_action',
        actionSummary: `高风险快捷键: ${summarizeAction(action)}`.slice(0, 256),
      };
    }
  }

  if (
    (action.kind === 'click' ||
      action.kind === 'double_click' ||
      action.kind === 'click_element' ||
      action.kind === 'double_click_element' ||
      action.kind === 'drag') &&
    targetLabel &&
    HIGH_RISK_LABEL_RE.test(targetLabel)
  ) {
    return {
      requiresApproval: true,
      reason: 'high_risk_action',
      actionSummary: `点击高风险目标: ${summarizeAction(action, targetLabel)}`.slice(0, 256),
    };
  }

  if (
    action.kind === 'type_text' &&
    TERMINAL_PROCESSES.has(normalizedFg) &&
    DESTRUCTIVE_SHELL_RE.test(action.text)
  ) {
    return {
      requiresApproval: true,
      reason: 'high_risk_action',
      actionSummary: `终端高风险输入 (${normalizedFg}): ${summarizeAction(action)}`.slice(0, 256),
    };
  }

  return { requiresApproval: false };
}

/**
 * Deterministic SHA-256 presentation digest binding owner, run, session, device,
 * control_generation, reason, foreground app, and exact action payload.
 */
export function computeDesktopApprovalHash(input: {
  ownerId: string;
  runId: string;
  sessionId: string;
  deviceId: string;
  controlGeneration: number;
  reason: DesktopApprovalReason;
  foregroundApp: string | null;
  action: DesktopActionPayload;
}): string {
  const canonical = canonicalJson(
    {
      owner_id: input.ownerId,
      run_id: input.runId,
      session_id: input.sessionId,
      device_id: input.deviceId,
      control_generation: input.controlGeneration,
      reason: input.reason,
      foreground_app: input.foregroundApp ?? null,
      action: input.action,
    },
    'invalid desktop approval hash input',
  );
  return createHash('sha256').update(canonical, 'utf8').digest('hex');
}

export interface ActiveDesktopSession {
  sessionId: string;
  deviceId: string;
  controlGeneration: number;
  appScope: string[];
  status: 'active' | 'paused_by_human';
}

/**
 * Finds or creates the exclusive `turn_based` desktop session for a Run and acquires
 * the matching live WebSocket lease on `DesktopAgentHub`.
 */
export async function ensureDesktopTurnSession(
  client: PoolClient,
  input: {
    ownerId: string;
    deviceId: string;
    runId: string;
    modelBinding?: Record<string, unknown>;
    appScope?: readonly string[];
    hub: DesktopAgentHub;
  },
): Promise<
  | { ok: true; session: ActiveDesktopSession }
  | { ok: false; code: 'DESKTOP_DEVICE_OFFLINE' | 'DESKTOP_DEVICE_BUSY' | 'DESKTOP_DEVICE_REVOKED' }
> {
  const { rows: deviceRows } = await client.query<{ id: string; revoked_at: Date | null }>(
    `SELECT id, revoked_at FROM desktop_devices WHERE id = $1 AND owner_id = $2 FOR SHARE`,
    [input.deviceId, input.ownerId],
  );
  const device = deviceRows[0];
  if (!device || device.revoked_at !== null) {
    return { ok: false, code: 'DESKTOP_DEVICE_REVOKED' };
  }

  const { rows: existingRows } = await client.query<{
    id: string;
    device_id: string;
    control_generation: number;
    app_scope_json: unknown;
    status: 'active' | 'paused_by_human';
  }>(
    `SELECT id, device_id, control_generation, app_scope_json, status
       FROM desktop_sessions
      WHERE owner_id = $1 AND device_id = $2 AND run_id = $3
        AND status IN ('active', 'paused_by_human')
      FOR UPDATE`,
    [input.ownerId, input.deviceId, input.runId],
  );
  if (existingRows[0]) {
    const row = existingRows[0];
    const hubGen = input.hub.getControlGeneration(input.deviceId);
    const effectiveGen = Math.max(row.control_generation, hubGen || 1);
    if (!input.hub.isOnline(input.deviceId)) {
      return { ok: false, code: 'DESKTOP_DEVICE_OFFLINE' };
    }
    const lease = input.hub.acquireLease({
      deviceId: input.deviceId,
      ownerId: input.ownerId,
      sessionId: row.id,
      mode: 'turn_based',
      minGeneration: effectiveGen,
    });
    if (!lease.ok) return { ok: false, code: lease.code };
    const nextGen = Math.max(effectiveGen, lease.controlGeneration);
    if (nextGen !== row.control_generation) {
      await client.query(
        `UPDATE desktop_sessions SET control_generation = $3 WHERE id = $1 AND owner_id = $2`,
        [row.id, input.ownerId, nextGen],
      );
    }
    return {
      ok: true,
      session: {
        sessionId: row.id,
        deviceId: row.device_id,
        controlGeneration: nextGen,
        appScope: Array.isArray(row.app_scope_json)
          ? row.app_scope_json.filter((item): item is string => typeof item === 'string')
          : [],
        status: row.status,
      },
    };
  }

  if (!input.hub.isOnline(input.deviceId)) {
    return { ok: false, code: 'DESKTOP_DEVICE_OFFLINE' };
  }

  // Clear any orphaned turn_based sessions whose runs already terminated before inserting.
  await reapStaleDesktopSessions(client, {
    ownerId: input.ownerId,
    deviceId: input.deviceId,
    hub: input.hub,
  });

  const sessionId = randomUUID();
  const initialGen = Math.max(1, input.hub.getControlGeneration(input.deviceId));
  const appScope = [...(input.appScope ?? [])];
  // Use a savepoint so a unique-violation (23505) on the partial active-device index
  // does not abort the caller's outer PostgreSQL transaction.
  await client.query('SAVEPOINT desktop_session_insert');
  try {
    await client.query(
      `INSERT INTO desktop_sessions
         (id, owner_id, device_id, run_id, mode, model_binding_json, app_scope_json, control_generation, status)
       VALUES ($1, $2, $3, $4, 'turn_based', $5::jsonb, $6::jsonb, $7, 'active')`,
      [
        sessionId,
        input.ownerId,
        input.deviceId,
        input.runId,
        JSON.stringify(input.modelBinding ?? {}),
        JSON.stringify(appScope),
        initialGen,
      ],
    );
    await client.query('RELEASE SAVEPOINT desktop_session_insert');
  } catch (error: unknown) {
    await client.query('ROLLBACK TO SAVEPOINT desktop_session_insert');
    await client.query('RELEASE SAVEPOINT desktop_session_insert');
    if (typeof error === 'object' && error !== null && 'code' in error && error.code === '23505') {
      return { ok: false, code: 'DESKTOP_DEVICE_BUSY' };
    }
    throw error;
  }

  const lease = input.hub.acquireLease({
    deviceId: input.deviceId,
    ownerId: input.ownerId,
    sessionId,
    mode: 'turn_based',
  });
  if (!lease.ok) {
    await client.query(
      `UPDATE desktop_sessions SET status = 'ended', ended_at = clock_timestamp()
        WHERE id = $1 AND owner_id = $2`,
      [sessionId, input.ownerId],
    );
    return { ok: false, code: lease.code };
  }
  return {
    ok: true,
    session: {
      sessionId,
      deviceId: input.deviceId,
      controlGeneration: lease.controlGeneration,
      appScope,
      status: 'active',
    },
  };
}

export async function markDesktopSessionHumanTakeover(
  client: PoolClient,
  input: { ownerId: string; sessionId: string; controlGeneration: number; reason: string },
): Promise<void> {
  await client.query(
    `UPDATE desktop_sessions
        SET status = 'paused_by_human',
            control_generation = GREATEST(control_generation, $3)
      WHERE id = $1 AND owner_id = $2 AND status IN ('active', 'paused_by_human')`,
    [input.sessionId, input.ownerId, input.controlGeneration],
  );
  await appendDesktopActionEvent(client, {
    sessionId: input.sessionId,
    ownerId: input.ownerId,
    kind: 'human_takeover',
    summary: {
      control_generation: input.controlGeneration,
      reason: input.reason,
    },
    outcome: 'paused_by_human',
  });
}

export async function endDesktopRunSession(
  pool: Pool,
  input: { ownerId: string; runId: string; reason: string; hub?: DesktopAgentHub },
): Promise<void> {
  const ended = await withOwnerTransaction(pool, input.ownerId, async (client) => {
    const { rows } = await client.query<{ id: string; device_id: string }>(
      `UPDATE desktop_sessions
          SET status = 'ended', ended_at = COALESCE(ended_at, clock_timestamp())
        WHERE owner_id = $1 AND run_id = $2 AND status IN ('active', 'paused_by_human')
        RETURNING id, device_id`,
      [input.ownerId, input.runId],
    );
    for (const row of rows) {
      await appendDesktopActionEvent(client, {
        sessionId: row.id,
        ownerId: input.ownerId,
        kind: 'session_end',
        summary: { reason: input.reason },
        outcome: 'ended',
      });
    }
    return rows;
  });
  for (const row of ended) {
    input.hub?.releaseLease(row.device_id, row.id, input.reason);
  }
}

/**
 * Persists a frozen desktop approval inside the acceptance transaction by appending
 * an immutable `approval_wait` (`pending`) record under `desktop_sessions FOR UPDATE`.
 */
export async function saveDesktopApprovalInTx(
  client: PoolClient,
  input: {
    ownerId: string;
    runId: string;
    invocationId: string;
    approval: DesktopApprovalReference;
    actionKind: DesktopActionPayload['kind'];
  },
): Promise<void> {
  await appendDesktopActionEvent(client, {
    sessionId: input.approval.session_id,
    ownerId: input.ownerId,
    kind: 'approval_wait',
    foregroundApp: input.approval.foreground_app,
    summary: {
      approval_id: input.approval.approval_id,
      invocation_id: input.invocationId,
      run_id: input.runId,
      presentation_hash: input.approval.presentation_hash,
      control_generation: input.approval.control_generation,
      reason: input.approval.reason,
      action_kind: input.actionKind,
      action_summary: input.approval.action_summary,
    },
    outcome: 'pending',
  });
}

interface ApprovalEventRow {
  session_id: string;
  foreground_app: string | null;
  summary_json: Record<string, unknown>;
  outcome: string;
}

/**
 * Reads the current authoritative decision of a frozen desktop approval from the
 * append-only `desktop_action_events` ledger bound to this owner & Run.
 */
export async function readDesktopApprovalDecision(
  client: PoolClient,
  binding: { ownerId: string; conversationId: string; runId: string },
  approvalId: string,
): Promise<DesktopApprovalDecision> {
  const { rows: invRows } = await client.query<{ invocation_id: string }>(
    `SELECT invocation_id FROM tool_invocations
      WHERE approval_id = $1 AND run_id = $2 AND owner_id = $3 AND conversation_id = $4
        AND tool_id = 'desktop_use' AND state = 'completed' AND outcome_kind = 'approval_pending'`,
    [approvalId, binding.runId, binding.ownerId, binding.conversationId],
  );
  if (!invRows[0]) throw stateConflict('desktop approval not found for this Run');

  const { rows } = await client.query<ApprovalEventRow>(
    `SELECT e.session_id, e.foreground_app, e.summary_json, e.outcome
       FROM desktop_action_events e
       JOIN desktop_sessions s ON s.id = e.session_id AND s.owner_id = e.owner_id
      WHERE e.owner_id = $1
        AND s.run_id = $2
        AND e.kind = 'approval_wait'
        AND e.summary_json->>'approval_id' = $3
      ORDER BY e.seq ASC`,
    [binding.ownerId, binding.runId, approvalId],
  );
  const created = rows.find((row) => row.outcome === 'pending');
  if (!created) throw stateConflict('desktop approval record missing');

  const decided = rows.find((row) => row.outcome === 'approved' || row.outcome === 'rejected');
  const status: 'pending' | 'approved' | 'rejected' =
    decided?.outcome === 'approved'
      ? 'approved'
      : decided?.outcome === 'rejected'
        ? 'rejected'
        : 'pending';

  const summary = created.summary_json ?? {};
  const presentationHash = String(summary.presentation_hash ?? '');
  const controlGeneration = Number(summary.control_generation ?? 1);
  const reason: DesktopApprovalReason =
    summary.reason === 'out_of_scope_app' ? 'out_of_scope_app' : 'high_risk_action';
  const actionSummary = String(summary.action_summary ?? 'desktop action');

  return {
    kind: 'desktop',
    approval_id: approvalId,
    session_id: created.session_id,
    presentation_hash: presentationHash,
    control_generation: controlGeneration,
    reason,
    foreground_app: created.foreground_app,
    action_summary: actionSummary,
    status,
  };
}

/**
 * Signed Web owner endpoint handler to approve or reject a frozen desktop approval.
 * Serialized on `desktop_sessions FOR UPDATE` so concurrent decisions never race and
 * stale `control_generation` approvals cannot be approved after a human takeover.
 */
export async function decideDesktopApproval(
  pool: Pool | null,
  actor: Actor,
  sessionId: string,
  approvalId: string,
  body: unknown,
): Promise<DesktopApprovalDecideResponse> {
  if (!pool) throw notReady('desktop approvals unavailable');
  if (!isUuid(sessionId) || !isUuid(approvalId)) {
    throw validationError('无效的桌面会话或审批标识。');
  }
  const parsed = DesktopApprovalDecideBodySchema.safeParse(body);
  if (!parsed.success) throw validationError('无效的桌面审批决策请求。');
  if (!actor.sessionId) {
    throw new ApplicationError(403, 'FORBIDDEN', 'signed session required', {
      reason: 'SIGNED_SESSION_REQUIRED',
    });
  }

  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId))) throw unauthorized();
    const { rows: sessionRows } = await client.query<{
      id: string;
      run_id: string | null;
      control_generation: number;
      status: string;
    }>(
      `SELECT id, run_id, control_generation, status
         FROM desktop_sessions
        WHERE id = $1 AND owner_id = $2
        FOR UPDATE`,
      [sessionId, actor.ownerId],
    );
    const session = sessionRows[0];
    if (!session) throw notFound('未找到该桌面会话。');

    const { rows: events } = await client.query<ApprovalEventRow>(
      `SELECT session_id, foreground_app, summary_json, outcome
         FROM desktop_action_events
        WHERE owner_id = $1 AND session_id = $2
          AND kind = 'approval_wait'
          AND summary_json->>'approval_id' = $3
        ORDER BY seq ASC`,
      [actor.ownerId, sessionId, approvalId],
    );
    const created = events.find((row) => row.outcome === 'pending');
    if (!created) throw notFound('未找到待处理的桌面审批。');
    if (events.some((row) => row.outcome === 'approved' || row.outcome === 'rejected')) {
      throw stateConflict('该桌面审批已处理，不可重复提交。');
    }

    const expectedHash = String(created.summary_json?.presentation_hash ?? '');
    if (expectedHash !== parsed.data.presentation_hash) {
      throw new ApplicationError(
        409,
        'PRESENTATION_MISMATCH',
        '审批摘要与冻结内容不一致，已拒绝确认。',
      );
    }

    const frozenGen = Number(created.summary_json?.control_generation ?? 0);
    const nextStatus: 'approved' | 'rejected' =
      parsed.data.decision === 'approve' ? 'approved' : 'rejected';
    if (nextStatus === 'approved') {
      if (session.status !== 'active' || session.control_generation !== frozenGen) {
        throw new ApplicationError(
          409,
          'DESKTOP_CONTROL_TAKEN_OVER',
          '控制代次已变更或人工已接管，该审批已失效，请重新观察。',
        );
      }
    }

    let checkpointId: string | null = null;
    if (session.run_id) {
      const { rows: runRows } = await client.query<{
        waiting_checkpoint_id: string | null;
        waiting_approval_id: string | null;
      }>(
        `SELECT waiting_checkpoint_id, waiting_approval_id
           FROM agent_runs
          WHERE id = $1 AND owner_id = $2
          FOR NO KEY UPDATE`,
        [session.run_id, actor.ownerId],
      );
      if (runRows[0]?.waiting_approval_id !== approvalId) {
        throw stateConflict('当前任务不再等待此桌面审批。');
      }
      checkpointId = runRows[0].waiting_checkpoint_id;
    }

    await appendDesktopActionEvent(client, {
      sessionId,
      ownerId: actor.ownerId,
      kind: 'approval_wait',
      foregroundApp: created.foreground_app,
      summary: {
        approval_id: approvalId,
        presentation_hash: expectedHash,
        control_generation: frozenGen,
        ...(checkpointId ? { checkpoint_id: checkpointId } : {}),
        decided_by: 'owner',
      },
      outcome: nextStatus,
    });

    return {
      approval_id: approvalId,
      session_id: sessionId,
      status: nextStatus,
      control_generation: frozenGen,
    };
  });
}

export interface ClaimedDesktopRelease {
  sessionId: string;
  deviceId: string;
  controlGeneration: number;
  presentationHash: string;
  foregroundApp: string | null;
  action: DesktopActionPayload;
}

/**
 * Atomically claims a one-shot release permit for an approved desktop action.
 * Serialized on `desktop_sessions FOR UPDATE` and durably committed as an append-only
 * `claimed` event BEFORE any WebSocket dispatch, guaranteeing at-most-once execution.
 */
export async function claimDesktopApprovalRelease(
  client: PoolClient,
  binding: {
    ownerId: string;
    conversationId: string;
    runId: string;
    invocationId: string;
    attemptId: string;
  },
  approvalId: string,
): Promise<ClaimedDesktopRelease | null> {
  const { rows: sessionRows } = await client.query<{
    id: string;
    device_id: string;
    control_generation: number;
    status: string;
  }>(
    `SELECT s.id, s.device_id, s.control_generation, s.status
       FROM desktop_sessions s
      WHERE s.owner_id = $1 AND s.run_id = $2
        AND EXISTS (
          SELECT 1 FROM desktop_action_events e
           WHERE e.session_id = s.id AND e.owner_id = s.owner_id
             AND e.kind = 'approval_wait'
             AND e.summary_json->>'approval_id' = $3
        )
      FOR UPDATE OF s`,
    [binding.ownerId, binding.runId, approvalId],
  );
  const session = sessionRows[0];
  if (!session || session.status !== 'active') return null;

  const { rows: events } = await client.query<ApprovalEventRow>(
    `SELECT session_id, foreground_app, summary_json, outcome
       FROM desktop_action_events
      WHERE owner_id = $1 AND session_id = $2
        AND kind = 'approval_wait'
        AND summary_json->>'approval_id' = $3
      ORDER BY seq ASC`,
    [binding.ownerId, session.id, approvalId],
  );
  const created = events.find((row) => row.outcome === 'pending');
  const approved = events.find((row) => row.outcome === 'approved');
  const alreadyClaimed = events.some((row) => row.outcome === 'claimed');
  if (!created || !approved || alreadyClaimed) return null;

  const frozenGen = Number(created.summary_json?.control_generation ?? 0);
  if (frozenGen !== session.control_generation) return null;

  const checkpointId =
    typeof approved.summary_json?.checkpoint_id === 'string'
      ? approved.summary_json.checkpoint_id
      : null;
  if (checkpointId) {
    const { rowCount } = await client.query(
      `SELECT 1 FROM harness_resumes
        WHERE checkpoint_id = $1 AND attempt_id = $2 AND run_id = $3 AND owner_id = $4`,
      [checkpointId, binding.attemptId, binding.runId, binding.ownerId],
    );
    if (!rowCount) return null;
  }

  const originalInvocationId =
    typeof created.summary_json?.invocation_id === 'string'
      ? created.summary_json.invocation_id
      : null;
  if (!originalInvocationId) return null;

  const { rows: invRows } = await client.query<{ desktop_action: unknown }>(
    `SELECT frozen_context->'desktopAction' AS desktop_action
       FROM tool_invocations
      WHERE invocation_id = $1 AND owner_id = $2 AND conversation_id = $3
        AND run_id = $4 AND tool_id = 'desktop_use' AND approval_id = $5`,
    [originalInvocationId, binding.ownerId, binding.conversationId, binding.runId, approvalId],
  );
  const parsedAction = DesktopActionPayloadSchema.safeParse(invRows[0]?.desktop_action);
  if (!parsedAction.success) return null;

  const expectedHash = String(created.summary_json?.presentation_hash ?? '');
  const reason: DesktopApprovalReason =
    created.summary_json?.reason === 'out_of_scope_app' ? 'out_of_scope_app' : 'high_risk_action';
  const recomputedHash = computeDesktopApprovalHash({
    ownerId: binding.ownerId,
    runId: binding.runId,
    sessionId: session.id,
    deviceId: session.device_id,
    controlGeneration: frozenGen,
    reason,
    foregroundApp: created.foreground_app,
    action: parsedAction.data,
  });
  if (recomputedHash !== expectedHash) return null;

  await appendDesktopActionEvent(client, {
    sessionId: session.id,
    ownerId: binding.ownerId,
    kind: 'approval_wait',
    foregroundApp: created.foreground_app,
    summary: {
      approval_id: approvalId,
      presentation_hash: expectedHash,
      control_generation: frozenGen,
      release_invocation_id: binding.invocationId,
    },
    outcome: 'claimed',
  });

  return {
    sessionId: session.id,
    deviceId: session.device_id,
    controlGeneration: frozenGen,
    presentationHash: expectedHash,
    foregroundApp: created.foreground_app,
    action: parsedAction.data,
  };
}

/** Lists recent owner-scoped desktop sessions for the Web audit & approval panel. */
export async function listDesktopSessions(
  pool: Pool | null,
  actor: Actor,
): Promise<DesktopSessionList> {
  if (!pool) throw notReady('desktop sessions unavailable');
  if (!actor.sessionId) {
    throw new ApplicationError(403, 'FORBIDDEN', 'signed session required', {
      reason: 'SIGNED_SESSION_REQUIRED',
    });
  }
  return withOwnerRead(pool, actor.ownerId, async (client) => {
    if (!(await readViewerAccess(client, actor.ownerId, actor.sessionId))) throw unauthorized();
    const { rows } = await client.query<{
      id: string;
      device_id: string;
      run_id: string | null;
      mode: DesktopSessionMode;
      control_generation: number;
      status: DesktopSessionStatus;
      started_at: Date;
      ended_at: Date | null;
    }>(
      `SELECT id, device_id, run_id, mode, control_generation, status, started_at, ended_at
         FROM desktop_sessions
        WHERE owner_id = $1
        ORDER BY started_at DESC, id DESC
        LIMIT 50`,
      [actor.ownerId],
    );
    return {
      items: rows.map((row) => toDesktopSessionView(row)),
    };
  });
}
