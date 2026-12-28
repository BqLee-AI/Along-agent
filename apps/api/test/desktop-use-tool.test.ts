import { describe, expect, test } from 'bun:test';
import { DesktopApprovalDecideBodySchema } from '@along/contracts';
import {
  HarnessApprovalDecisionSchema,
  HarnessToolPayloadSchema,
} from '../src/platform/harness-contracts';
import {
  DesktopApprovalPayloadSchema,
  DesktopUseActionSchema,
  DesktopUsePayloadSchema,
  DesktopUseRunInputSchema,
} from '../src/platform/desktop-tool-contracts';
import { DELEGATION_TOOL_IDS } from '../src/agent/tools/contracts.js';
import { isToolId, toolDefinition } from '../src/agent/tools/definitions.js';
import { DELEGATION_TOOL_DEFINITIONS } from '../src/agent/tools/catalog.js';
import { TOOL_INPUT_SCHEMAS } from '../src/agent/tools/schemas.js';
import { stripDesktopObservationImage } from '../src/agent/tools/desktop-use.js';
import {
  computeDesktopApprovalHash,
  evaluateDesktopActionRisk,
} from '../src/features/desktop/public.js';
import { SendMessageBodySchema } from '../src/features/conversations/schemas.js';
import { resolveBrowserAndSearchAllowlist } from '../src/agent/run/admission/allowlist.js';
import {
  hasDesktopControlIntent,
  shouldContinueDesktopConversation,
} from '../src/agent/run/admission/desktop-trigger.js';
import { detectMissingBotPermissions } from '../src/agent/run/admission/missing-permissions.js';
import { executeRuntimeLoop } from '../src/agent/runtime/runtime-loop.js';
import { RuntimeState } from '../src/agent/runtime/runtime-state.js';
import type { HarnessSessionOperations } from '../src/agent/runtime/session.js';
import { createApp } from '../src/http/app.js';
import {
  HARNESS_CONTEXT_PROTOCOL_VERSION,
  type HarnessR3ContextStart,
} from '../src/platform/harness-contracts';

const VALID_UUID = '11111111-1111-4111-8111-111111111111';
const VALID_CONV = '22222222-2222-4222-8222-222222222222';
const VALID_JPEG_BASE64 = '/9j/4AAQSkZJRgABAQEASABIAAD/2wBDAP/////////////////////////////////////';

describe('desktop_use contracts, exclusive registration and risk guardrails', () => {
  test('registers desktop_use as L3 exclusive tool without bloating ordinary DELEGATION_TOOL_IDS', () => {
    expect(isToolId('desktop_use')).toBe(true);
    expect((DELEGATION_TOOL_IDS as readonly string[]).includes('desktop_use')).toBe(false);
    const def = toolDefinition('desktop_use');
    expect(def.policyClass).toBe('L3');
    expect(def.freeFormEgress).toBe(true);
    expect(def.createsPersistentCopy).toBe(true);
    expect(def.parallelSafe).toBe(false);
    expect(DELEGATION_TOOL_DEFINITIONS.some((t) => t.name === 'desktop_use')).toBe(true);
    expect(TOOL_INPUT_SCHEMAS.desktop_use).toBe(DesktopUseActionSchema);
  });

  test('validates desktop_use actions, payloads, approvals, and standalone message schema', () => {
    expect(DesktopUseActionSchema.safeParse({ type: 'observe' }).success).toBe(true);
    expect(
      DesktopUseActionSchema.safeParse({
        type: 'click',
        display_id: 'DISPLAY1',
        x_norm: 500,
        y_norm: 400,
        capture_id: 'cap-1',
      }).success,
    ).toBe(true);
    expect(
      DesktopUseActionSchema.safeParse({
        type: 'click',
        display_id: 'DISPLAY1',
        x_norm: 1200,
        y_norm: 400,
      }).success,
    ).toBe(false);
    expect(DesktopUseActionSchema.safeParse({ type: 'release' }).success).toBe(true);

    const payload = DesktopUsePayloadSchema.parse({
      kind: 'desktop_use',
      session_id: VALID_UUID,
      control_generation: 1,
      result: {
        kind: 'observation',
        capture_id: 'cap-1',
        display_id: 'DISPLAY1',
        width: 1280,
        height: 720,
        scale_factor: 1.5,
        foreground_app: 'notepad.exe',
        foreground_title: 'Untitled - Notepad',
        screenshot_captured: true,
      },
    });
    expect(HarnessToolPayloadSchema.safeParse(payload).success).toBe(true);

    const digest = 'a'.repeat(64);
    const approvalPayload = DesktopApprovalPayloadSchema.parse({
      kind: 'desktop_approval',
      approval: {
        approval_id: VALID_UUID,
        session_id: VALID_CONV,
        presentation_hash: digest,
        control_generation: 2,
        reason: 'high_risk_action',
        foreground_app: 'wechat.exe',
        action_summary: '点击高风险目标：确认发送',
      },
    });
    expect(HarnessToolPayloadSchema.safeParse(approvalPayload).success).toBe(true);
    expect(
      HarnessApprovalDecisionSchema.safeParse({
        kind: 'desktop',
        ...approvalPayload.approval,
        status: 'approved',
      }).success,
    ).toBe(true);
    expect(
      DesktopApprovalDecideBodySchema.safeParse({
        presentation_hash: digest,
        decision: 'approve',
      }).success,
    ).toBe(true);
    expect(DesktopUseRunInputSchema.safeParse({ device_id: VALID_UUID }).success).toBe(true);

    // Standalone desktop_use message allowed; mixing with browser_use or workspace_ids rejected
    expect(
      SendMessageBodySchema.safeParse({
        conversation_id: VALID_CONV,
        raw_text: '帮我操作记事本',
        desktop_use: { device_id: VALID_UUID, app_scope: ['notepad.exe'] },
      }).success,
    ).toBe(true);
    expect(
      SendMessageBodySchema.safeParse({
        conversation_id: VALID_CONV,
        raw_text: '混用被拒',
        desktop_use: { device_id: VALID_UUID },
        browser_use: { url: 'https://example.com' },
      }).success,
    ).toBe(false);
    expect(
      SendMessageBodySchema.safeParse({
        conversation_id: VALID_CONV,
        raw_text: '混用工作区被拒',
        desktop_use: { device_id: VALID_UUID },
        workspace_ids: ['ws-1'],
      }).success,
    ).toBe(false);
  });

  test('narrowing allowlist makes desktop_use strictly exclusive', () => {
    const input = SendMessageBodySchema.parse({
      conversation_id: VALID_CONV,
      raw_text: '打开微信并查看消息',
      desktop_use: { device_id: VALID_UUID },
    });
    const resolved = resolveBrowserAndSearchAllowlist(
      ['get_user_prefs', 'workspace_replace', 'create_reminder'],
      {
        text: input.raw_text,
        input,
        desktopUse: { device_id: VALID_UUID },
        serverOwned: true,
        suppliedFeishuUrl: null,
        hasFeishuDocx: false,
        hasTargetContinuation: false,
        reminderSourceKind: 'new',
        hasSkill: false,
        hasWechatTask: false,
        allowedTools: new Set(['desktop_use', 'workspace_replace', 'create_reminder']),
        botConfig: { tool_ids: ['desktop_use', 'workspace_replace'], workspace_ids: [] },
      },
    );
    expect(resolved.allowlist).toEqual(['desktop_use']);
  });

  test('stripDesktopObservationImage removes raw JPEG bytes before persistence', () => {
    const { sanitizedResult, ephemeralImage } = stripDesktopObservationImage(
      {
        capture_id: 'cap-42',
        display_id: 'DISPLAY1',
        width: 1280,
        height: 720,
        scale_factor: 1.5,
        foreground_app: 'notepad.exe',
        foreground_title: 'Notes',
        screenshot_base64: VALID_JPEG_BASE64,
      },
      VALID_UUID,
    );
    expect(sanitizedResult.kind).toBe('observation');
    expect(sanitizedResult.screenshot_captured).toBe(true);
    expect(JSON.stringify(sanitizedResult)).not.toContain('/9j/');
    expect(ephemeralImage).toEqual({
      invocationId: VALID_UUID,
      captureId: 'cap-42',
      displayId: 'DISPLAY1',
      foregroundApp: 'notepad.exe',
      foregroundTitle: 'Notes',
      mediaType: 'image/jpeg',
      data: VALID_JPEG_BASE64,
    });

    // Rejects non-JPEG bytes cleanly without persisting raw data
    const invalid = stripDesktopObservationImage(
      {
        capture_id: 'cap-43',
        display_id: 'DISPLAY1',
        width: 1280,
        height: 720,
        scale_factor: 1,
        foreground_app: 'notepad.exe',
        foreground_title: 'Notes',
        screenshot_base64: 'not-a-valid-jpeg',
      },
      VALID_UUID,
    );
    expect(invalid.sanitizedResult.screenshot_captured).toBe(false);
    expect(invalid.ephemeralImage).toBeNull();
  });

  test('evaluateDesktopActionRisk intercepts high-risk actions and out-of-scope app switches', () => {
    // Out-of-scope app switch
    const outOfScope = evaluateDesktopActionRisk({
      action: { kind: 'click', display_id: 'DISPLAY1', x_norm: 100, y_norm: 200 },
      foregroundApp: 'wechat.exe',
      appScope: ['notepad.exe'],
    });
    expect(outOfScope.requiresApproval).toBe(true);
    if (outOfScope.requiresApproval) {
      expect(outOfScope.reason).toBe('out_of_scope_app');
    }

    // High-risk destructive shortcut
    const delKey = evaluateDesktopActionRisk({
      action: { kind: 'press_key', key: 'Delete', modifiers: ['shift'] },
      foregroundApp: 'explorer.exe',
      appScope: [],
    });
    expect(delKey.requiresApproval).toBe(true);
    if (delKey.requiresApproval) {
      expect(delKey.reason).toBe('high_risk_action');
    }

    // High-risk send/pay click label
    const payClick = evaluateDesktopActionRisk({
      action: { kind: 'click', display_id: 'DISPLAY1', x_norm: 800, y_norm: 900 },
      foregroundApp: 'wechat.exe',
      appScope: ['wechat.exe'],
      targetLabel: '确认支付',
    });
    expect(payClick.requiresApproval).toBe(true);

    // High-risk destructive command in terminal
    const shellRm = evaluateDesktopActionRisk({
      action: { kind: 'type_text', text: 'rm -rf ./data' },
      foregroundApp: 'powershell.exe',
      appScope: [],
    });
    expect(shellRm.requiresApproval).toBe(true);

    // Benign click inside authorized app scope requires no approval
    const safe = evaluateDesktopActionRisk({
      action: { kind: 'click', display_id: 'DISPLAY1', x_norm: 200, y_norm: 300 },
      foregroundApp: 'notepad.exe',
      appScope: ['notepad.exe'],
      targetLabel: '文件菜单',
    });
    expect(safe.requiresApproval).toBe(false);
  });

  test('computeDesktopApprovalHash binds owner, run, session, device, and control_generation', () => {
    const base = {
      ownerId: VALID_UUID,
      runId: VALID_CONV,
      sessionId: '33333333-3333-4333-8333-333333333333',
      deviceId: '44444444-4444-4444-8444-444444444444',
      controlGeneration: 1,
      reason: 'high_risk_action' as const,
      foregroundApp: 'wechat.exe',
      action: { kind: 'press_key' as const, key: 'Enter', modifiers: ['ctrl' as const] },
    };
    const h1 = computeDesktopApprovalHash(base);
    const h2 = computeDesktopApprovalHash({ ...base });
    const hDiffGen = computeDesktopApprovalHash({ ...base, controlGeneration: 2 });
    const hDiffOwner = computeDesktopApprovalHash({
      ...base,
      ownerId: '55555555-5555-4555-8555-555555555555',
    });
    expect(h1).toMatch(/^[a-f0-9]{64}$/u);
    expect(h1).toBe(h2);
    expect(h1).not.toBe(hDiffGen);
    expect(h1).not.toBe(hDiffOwner);
  });

  test('runtime loop dispatches one-shot desktop release after approval and stops on TOOL_EFFECT_UNKNOWN without retry', async () => {
    const approvalId = '66666666-6666-4666-8666-666666666666';
    const waitingInvId = '77777777-7777-4777-8777-777777777777';
    const releaseInvId = '88888888-8888-4888-8888-888888888888';
    const digest = 'b'.repeat(64);
    const waitingObs = {
      view: 'full' as const,
      invocation_id: waitingInvId,
      tool_id: 'desktop_use',
      result: {
        status: 'ok' as const,
        result: {
          kind: 'desktop_approval' as const,
          approval: {
            approval_id: approvalId,
            session_id: VALID_UUID,
            presentation_hash: digest,
            control_generation: 1,
            reason: 'high_risk_action' as const,
            foreground_app: 'wechat.exe',
            action_summary: '点击高风险目标: 确认发送',
          },
        },
      },
    };
    const start: HarnessR3ContextStart = {
      protocol: HARNESS_CONTEXT_PROTOCOL_VERSION,
      type: 'start',
      trusted_context: {
        version: 1,
        authorization_revision: 'delegation/1',
        execution_lifecycle: 'server-owned',
        input_message_id: VALID_CONV,
        received_at_utc: '2026-12-24T12:00:00Z',
        request_anchor_utc: '2026-12-24T12:00:00Z',
        continuation: null,
        timezone: null,
        time_capabilities: { elapsed_revision: null, wall_rules: null },
        workspaces: [],
      },
      r3_context: null,
      tools: [
        {
          name: 'desktop_use',
          description: 'desktop',
          risk: 'high',
          parameters: { type: 'object', properties: {} },
        },
      ],
      context_policy: {
        revision: 'r2a/1',
        completion_cap: 1024,
        model_window_tokens: 128_000,
        input_meter: 'estimated',
        meter_revision: 'openai-json-utf8-estimate/1',
        reserve_tokens: 1024,
        model_binding: { model: 'gpt-6.1-terra', adapter_revision: 'sdk/1' },
      },
      budget: { max_iterations: 10, max_tokens: 50_000 },
      snapshot: {
        version: 4,
        original_manifest: { message_ids: [] },
        original_summary: null,
        context: {
          manifest: { message_ids: [] },
          summary: null,
          messages: [],
          input: { type: 'user', message_id: VALID_CONV, content: '发送消息' },
        },
        tool_refs: [waitingInvId],
        next_call_no: 2,
        usage: { iterations: 1, tokens: 100 },
        waiting: { invocation_id: waitingInvId, approval_id: approvalId },
        native_state: {
          protected_messages: [],
          history_index: 0,
          units: [
            {
              entries: [{ role: 'user', content: JSON.stringify(waitingObs) }],
              observation: waitingObs,
              seen: true,
              projected: false,
            },
          ],
          hard_denied: '',
          closing_goal: false,
          pending_model: null,
        },
      },
      observations: [waitingObs],
      approval: {
        kind: 'desktop',
        ...waitingObs.result.result.approval,
        status: 'approved',
      },
      workspace: null,
    };

    const reservedCalls: Array<{ tool_id: string; args: Record<string, unknown> }> = [];
    const finishCalls: Array<{ outcome: string; error?: { code: string; message: string } }> = [];
    const ops: HarnessSessionOperations = {
      permitsTool: async (name) => name === 'desktop_use',
      permitsBatch: async () => false,
      measureContext: async () => ({
        wire_bytes: 100,
        http_bytes: 100,
        input_meter: {
          quality: 'estimated',
          input_tokens: 50,
          meter_revision: 'openai-json-utf8-estimate/1',
        },
        output_ceiling: 1024,
        limit_reason: null,
      }),
      startModel: async () => {
        throw new Error('model should not run after TOOL_EFFECT_UNKNOWN');
      },
      nextModel: async () => {
        throw new Error('model should not run');
      },
      emitDelta: async () => ({ accepted: true }),
      reserveTool: async (input) => {
        reservedCalls.push({ tool_id: input.tool_id, args: input.args });
        return { invocation_id: releaseInvId };
      },
      reserveToolBatch: async () => {
        throw new Error('batch not expected');
      },
      invokeTool: async (_input, accept) => {
        accept({
          invocationId: releaseInvId,
          replayed: false,
          status: 'unknown',
          error: { code: 'TOOL_EFFECT_UNKNOWN', message: 'device disconnected mid-dispatch' },
        });
      },
      readContextSource: async () => {
        throw new Error('not expected');
      },
      pauseProbe: async () => ({ pending: false }),
      pausePoint: async () => ({ paused: false }),
      writeSnapshot: async () => ({ checkpoint_ref: VALID_UUID }),
      suspend: async () => ({ suspended: true }),
      finishGoal: async () => ({ accepted: true }),
      finish: async (input) => {
        finishCalls.push({ outcome: input.outcome, error: input.error });
        return { accepted: true };
      },
    };

    await executeRuntimeLoop(new RuntimeState(start), start, ops);
    expect(reservedCalls).toEqual([{ tool_id: 'desktop_use', args: { type: 'release' } }]);
    expect(finishCalls).toEqual([
      {
        outcome: 'failed',
        error: { code: 'TOOL_EFFECT_UNKNOWN', message: 'Harness stopped: TOOL_EFFECT_UNKNOWN' },
      },
    ]);
  });

  test('desktop approval decision route rejects unauthenticated and extension-token requests', async () => {
    const url = `http://localhost/api/v1/desktop/sessions/${VALID_UUID}/approvals/${VALID_CONV}/actions/decide`;
    const body = JSON.stringify({ presentation_hash: 'a'.repeat(64), decision: 'approve' });

    const unauthApp = createApp({
      pool: null,
      resolveActor: async () => null,
      apiRateLimitEnabled: false,
    });
    const unauth = await unauthApp.handle(
      new Request(url, {
        method: 'POST',
        headers: { 'content-type': 'application/json' },
        body,
      }),
    );
    expect(unauth.status).toBe(401);

    const sessionlessApp = createApp({
      pool: null,
      resolveActor: async () => ({
        ownerId: VALID_UUID,
        sessionId: null,
        displayName: 'User',
        timezoneId: null,
      }),
      apiRateLimitEnabled: false,
    });
    const sessionless = await sessionlessApp.handle(
      new Request(url, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
        },
        body,
      }),
    );
    expect(sessionless.status).toBe(403);
  });

  test('hasDesktopControlIntent detects desktop requests & capability checks while skipping URLs, reminders, and negations', () => {
    expect(hasDesktopControlIntent('你能帮我操作我的电脑吗')).toBe(true);
    expect(hasDesktopControlIntent('帮我打开 Edge 浏览器')).toBe(true);
    expect(hasDesktopControlIntent('看看我电脑屏幕上现在打开了什么')).toBe(true);
    expect(hasDesktopControlIntent('看看电脑屏幕为什么不能点了')).toBe(true);
    expect(hasDesktopControlIntent('打开微信取消静音')).toBe(true);
    expect(hasDesktopControlIntent('帮我启动记事本')).toBe(true);
    expect(hasDesktopControlIntent('打开飞书给江涵发条消息')).toBe(true);
    expect(hasDesktopControlIntent('去飞书里给江涵发消息')).toBe(true);
    expect(hasDesktopControlIntent('使用computer-use')).toBe(true);
    expect(hasDesktopControlIntent('用飞书给江涵发消息')).toBe(true);
    expect(hasDesktopControlIntent('打开企业微信')).toBe(true);
    expect(hasDesktopControlIntent('Can you open Edge on my desktop?')).toBe(true);
    expect(hasDesktopControlIntent('帮我打开 https://example.com 查一下')).toBe(false);
    expect(
      hasDesktopControlIntent('帮我用电脑 Edge 打开 https://example.com', { allowPublicUrl: true }),
    ).toBe(true);
    expect(hasDesktopControlIntent('不要操作我的电脑，直接文字回答就行')).toBe(false);
    expect(hasDesktopControlIntent('不要使用computer-use，直接回答就行')).toBe(false);
    expect(hasDesktopControlIntent('明天早上8点提醒我开会')).toBe(false);

    expect(shouldContinueDesktopConversation('给江涵发一句你好')).toBe(true);
    expect(shouldContinueDesktopConversation('点一下搜索框')).toBe(true);
    expect(shouldContinueDesktopConversation('不用操作电脑了，切回普通聊天')).toBe(false);
    expect(shouldContinueDesktopConversation('明天早上8点提醒我开会')).toBe(false);

    const missingDesktop = detectMissingBotPermissions({
      text: '帮我打开飞书给江涵发条消息',
      hasFiles: false,
      hasAttachments: false,
      hasNewsEdition: false,
      hasCardRef: false,
      hasClarification: false,
      hasTargetContinuation: false,
      suppliedFeishuUrl: null,
      hasSkill: false,
      hasWechatTask: false,
      downloadRequested: false,
      explicitBrowserUse: false,
      effectiveBrowserUse: false,
      allowedTools: new Set(['create_reminder']),
      allowedWorkspaces: new Set(),
      browserEnabled: false,
    });
    expect(missingDesktop).toEqual([{ tool_id: 'desktop_use', label: '本机桌面操控' }]);
  });
});
