import { describe, expect, test } from 'bun:test';
import {
  IM_MINIMAL_TOOL_ALLOWLIST,
  narrowImAllowlist,
} from '../src/agent/run/admission/allowlist.js';
import {
  createWechatIlinkProvider,
  isAmbiguousApprovalAck,
  isExplicitApprovalPhrase,
  parseInboundCommand,
  parseWechatIlinkInboundEntry,
  parseWechatJsonLossless,
  sanitizeInboundText,
  sealWechatIlinkBinding,
} from '../src/features/channels/public.js';

describe('channels inbound unit contracts (#401 Inc-4)', () => {
  test('parseWechatJsonLossless preserves >53-bit integer message IDs as strings', () => {
    const raw =
      '{"ret":0,"get_updates_buf":"buf-1","msgs":[{"message_type":1,"msg_id":9007199254740993123,"create_time_ms":1766570000123,"from_user_id":"wx-1","context_token":"ctx-1","item_list":[{"type":1,"text_item":{"text":"hi"}}]}]}';
    const parsed = parseWechatJsonLossless(raw) as {
      msgs: Array<{ msg_id: unknown; create_time_ms: unknown }>;
    };
    expect(parsed.msgs[0]?.msg_id).toBe('9007199254740993123');
    expect(parsed.msgs[0]?.create_time_ms).toBe(1766570000123);
  });

  test('parseWechatIlinkInboundEntry filters group/foreign/non-private and fails closed on missing ID or timestamp', () => {
    const base = {
      message_type: 1,
      from_user_id: 'wx-owner',
      msg_id: '1001',
      create_time_ms: 1_766_570_000_000,
      context_token: 'ctx-1',
      item_list: [{ type: 1, text_item: { text: 'hello' } }],
    };

    expect(parseWechatIlinkInboundEntry(base, 'wx-owner')).toEqual({
      ok: true,
      message: {
        externalMessageId: '1001',
        timestampMs: 1_766_570_000_000,
        contextToken: 'ctx-1',
        kind: 'text',
        text: 'hello',
      },
    });
    expect(parseWechatIlinkInboundEntry({ ...base, group_id: 'grp-1' }, 'wx-owner')).toEqual({
      ok: false,
      drop: { reason: 'non_private_or_group' },
    });
    expect(parseWechatIlinkInboundEntry({ ...base, from_user_id: 'stranger' }, 'wx-owner')).toEqual(
      {
        ok: false,
        drop: { reason: 'sender_mismatch' },
      },
    );
    expect(parseWechatIlinkInboundEntry({ ...base, message_type: 2 }, 'wx-owner')).toEqual({
      ok: false,
      drop: { reason: 'non_private_or_group' },
    });
    const noId = { ...base } as Record<string, unknown>;
    delete noId.msg_id;
    expect(parseWechatIlinkInboundEntry(noId, 'wx-owner')).toEqual({
      ok: false,
      drop: { reason: 'missing_message_id' },
    });
    const noTs = { ...base } as Record<string, unknown>;
    delete noTs.create_time_ms;
    expect(parseWechatIlinkInboundEntry(noTs, 'wx-owner')).toEqual({
      ok: false,
      drop: { reason: 'missing_timestamp' },
    });
    expect(parseWechatIlinkInboundEntry({ ...base, item_list: [{ type: 3 }] }, 'wx-owner')).toEqual(
      {
        ok: true,
        message: {
          externalMessageId: '1001',
          timestampMs: 1_766_570_000_000,
          contextToken: 'ctx-1',
          kind: 'unsupported',
        },
      },
    );
  });

  test('pullUpdates distinguishes -14 session_expired, batch protocol errors, and valid mixed batches', async () => {
    const prevKey = process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
    process.env.MODEL_PROVIDER_ENCRYPTION_KEY = Buffer.alloc(32, 7).toString('base64');
    try {
      const ownerId = '11111111-1111-4111-8111-111111111111';
      const bindingId = '22222222-2222-4222-8222-222222222222';
      const ciphertext = sealWechatIlinkBinding(ownerId, bindingId, {
        origin: 'https://ilinkai.weixin.qq.com',
        token: 'tok-abc',
        botId: 'bot-1',
        recipient: 'wx-me',
        contextToken: 'ctx-old',
      });

      const expired = createWechatIlinkProvider(
        async () => new Response(JSON.stringify({ errcode: -14 }), { status: 200 }),
      );
      expect(await expired.pullUpdates(ciphertext, ownerId, bindingId, 'wx-me', 'cur-1')).toEqual({
        ok: false,
        kind: 'session_expired',
        failureCode: 'ilink_-14',
      });

      const badJson = createWechatIlinkProvider(
        async () => new Response('not-json', { status: 200 }),
      );
      expect(await badJson.pullUpdates(ciphertext, ownerId, bindingId, 'wx-me', 'cur-1')).toEqual({
        ok: false,
        kind: 'transport_error',
        failureCode: 'transport_error',
      });

      const mixed = createWechatIlinkProvider(
        async () =>
          new Response(
            '{"ret":0,"get_updates_buf":"cur-2","msgs":[{"message_type":1,"from_user_id":"wx-me","msg_id":9007199254740993999,"create_time":1766570001,"context_token":"ctx-new","item_list":[{"type":1,"text_item":{"text":"hi"}}]},{"message_type":1,"from_user_id":"wx-me","context_token":"ctx-bad","item_list":[{"type":1,"text_item":{"text":"no-id"}}]}]}',
            { status: 200 },
          ),
      );
      const res = await mixed.pullUpdates(ciphertext, ownerId, bindingId, 'wx-me', 'cur-1');
      expect(res.ok).toBe(true);
      if (res.ok) {
        expect(res.nextCursor).toBe('cur-2');
        expect(res.messages).toHaveLength(1);
        expect(res.messages[0]?.externalMessageId).toBe('9007199254740993999');
        expect(res.messages[0]?.timestampMs).toBe(1_766_570_001_000);
        expect(res.drops).toEqual([{ reason: 'missing_message_id' }]);
      }
    } finally {
      if (prevKey === undefined) delete process.env.MODEL_PROVIDER_ENCRYPTION_KEY;
      else process.env.MODEL_PROVIDER_ENCRYPTION_KEY = prevKey;
    }
  });

  test('parseInboundCommand handles /new, /bot, /stop, and unknown commands deterministically', () => {
    expect(parseInboundCommand('  /new  ')).toEqual({ kind: 'new' });
    expect(parseInboundCommand('/new extra')).toEqual({ kind: 'unknown', command: '/new' });
    expect(parseInboundCommand('/stop')).toEqual({ kind: 'stop' });
    expect(parseInboundCommand('/bot')).toEqual({ kind: 'bot_list' });
    expect(parseInboundCommand('/bot  研究助手 ')).toEqual({
      kind: 'bot_switch',
      target: '研究助手',
    });
    expect(parseInboundCommand('/help')).toEqual({ kind: 'unknown', command: '/help' });
    expect(parseInboundCommand('明天 9 点提醒我喝水')).toBeNull();
  });

  test('approval phrase guard distinguishes explicit commands from casual chat acknowledgements', () => {
    expect(isExplicitApprovalPhrase('确认 A-1234')).toBe(true);
    expect(isExplicitApprovalPhrase('同意发送')).toBe(true);
    expect(isExplicitApprovalPhrase('approve')).toBe(true);
    expect(isExplicitApprovalPhrase('好')).toBe(false);
    expect(isExplicitApprovalPhrase('行')).toBe(false);
    expect(isAmbiguousApprovalAck('好')).toBe(true);
    expect(isAmbiguousApprovalAck('行')).toBe(true);
    expect(isAmbiguousApprovalAck('确认')).toBe(true);
    expect(isAmbiguousApprovalAck('好的，顺便帮我查下明天的天气')).toBe(false);
  });

  test('sanitizeInboundText rejects empty, null-byte, and oversized payloads', () => {
    expect(sanitizeInboundText('   ')).toEqual({ ok: false, reason: 'empty' });
    expect(sanitizeInboundText('a\0b')).toEqual({ ok: false, reason: 'invalid_chars' });
    expect(sanitizeInboundText('x'.repeat(16_001))).toEqual({ ok: false, reason: 'too_long' });
    expect(sanitizeInboundText('  hello  ')).toEqual({ ok: true, text: 'hello' });
  });

  test('IM_MINIMAL_TOOL_ALLOWLIST enforces positive Q5 capabilities only', () => {
    const input = [
      'get_user_prefs',
      'create_reminder',
      'cancel_reminder',
      'list_recurring_reminders',
      'create_recurring_reminder',
      'update_recurring_reminder',
      'cancel_recurring_reminder',
      'browser_search_public_web',
      'workspace_read',
      'workspace_replace',
      'feishu_docx_read',
      'remember_memory',
      'recall_memories',
      'read_memory_source',
      'sandbox_run',
      'browser_use',
      'browser_read_public_page',
      'browser_download_public_csv',
      'load_skill',
      'read_attachment_slice',
      'read_brief_cards',
      'read_run_observation',
      'register_followup',
      'mcp__secret__query',
    ];
    expect(narrowImAllowlist(input)).toEqual([
      'get_user_prefs',
      'create_reminder',
      'cancel_reminder',
      'list_recurring_reminders',
      'browser_search_public_web',
    ]);
    expect(IM_MINIMAL_TOOL_ALLOWLIST.has('mcp__secret__query')).toBe(false);
    expect(IM_MINIMAL_TOOL_ALLOWLIST.has('create_recurring_reminder')).toBe(false);
    expect(IM_MINIMAL_TOOL_ALLOWLIST.has('update_recurring_reminder')).toBe(false);
    expect(IM_MINIMAL_TOOL_ALLOWLIST.has('cancel_recurring_reminder')).toBe(false);
  });
});
