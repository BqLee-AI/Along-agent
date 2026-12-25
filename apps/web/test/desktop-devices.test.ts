import { describe, expect, test } from 'bun:test';
import type { DesktopActionEventView, ProviderView } from '@along/contracts';
import {
  extractPendingDesktopApprovals,
  filterRealtimeDesktopProviders,
  parseAppScopeInput,
} from '../src/features/account/model/desktop-devices.js';

const SESS = '11111111-1111-4111-8111-111111111111';
const APP_A = '22222222-2222-4222-8222-222222222222';
const APP_B = '33333333-3333-4333-8333-333333333333';

describe('desktop-devices web model helpers', () => {
  test('extractPendingDesktopApprovals returns only unsettled pending approvals', () => {
    const events: DesktopActionEventView[] = [
      {
        id: '00000000-0000-4000-8000-000000000001',
        session_id: SESS,
        seq: 1,
        kind: 'approval_wait',
        foreground_app: 'wechat.exe',
        summary: {
          approval_id: APP_A,
          presentation_hash: 'a'.repeat(64),
          control_generation: 1,
          reason: 'high_risk_action',
          action_summary: '点击高风险目标: 确认发送',
        },
        outcome: 'pending',
        created_at: '2026-12-24T12:00:00.000Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000002',
        session_id: SESS,
        seq: 2,
        kind: 'approval_wait',
        foreground_app: 'wechat.exe',
        summary: { approval_id: APP_A, presentation_hash: 'a'.repeat(64) },
        outcome: 'approved',
        created_at: '2026-12-24T12:00:05.000Z',
      },
      {
        id: '00000000-0000-4000-8000-000000000003',
        session_id: SESS,
        seq: 3,
        kind: 'approval_wait',
        foreground_app: 'explorer.exe',
        summary: {
          approval_id: APP_B,
          presentation_hash: 'b'.repeat(64),
          control_generation: 2,
          reason: 'out_of_scope_app',
          action_summary: '跨应用操作 explorer.exe',
        },
        outcome: 'pending',
        created_at: '2026-12-24T12:01:00.000Z',
      },
    ];

    const pending = extractPendingDesktopApprovals(events);
    expect(pending).toHaveLength(1);
    expect(pending[0]).toEqual({
      approvalId: APP_B,
      sessionId: SESS,
      presentationHash: 'b'.repeat(64),
      controlGeneration: 2,
      reason: 'out_of_scope_app',
      foregroundApp: 'explorer.exe',
      actionSummary: '跨应用操作 explorer.exe',
      createdAt: '2026-12-24T12:01:00.000Z',
    });
  });

  test('filterRealtimeDesktopProviders keeps only enabled providers with a realtime protocol', () => {
    const base: ProviderView = {
      id: APP_A,
      name: 'OpenAI',
      enabled: true,
      base_url: 'https://api.openai.com/v1',
      has_api_key: true,
      key_hint: null,
      default_model_id: 'gpt-4o',
      models: ['gpt-4o'],
      model_context_windows: {},
      realtime_protocol: 'openai_realtime_ws',
      realtime_ws_url: null,
      realtime_model: 'gpt-realtime-mini',
    };
    const filtered = filterRealtimeDesktopProviders([
      base,
      { ...base, id: APP_B, enabled: false },
      { ...base, id: SESS, realtime_protocol: 'none' },
      { ...base, id: '44444444-4444-4444-8444-444444444444', realtime_protocol: undefined },
    ]);
    expect(filtered.map((item) => item.id)).toEqual([APP_A]);
  });

  test('parseAppScopeInput splits English/Chinese commas and whitespace cleanly', () => {
    expect(parseAppScopeInput(' notepad.exe, excel.exe，WeChat.exe  ')).toEqual([
      'notepad.exe',
      'excel.exe',
      'WeChat.exe',
    ]);
    expect(parseAppScopeInput('   ')).toEqual([]);
  });
});
