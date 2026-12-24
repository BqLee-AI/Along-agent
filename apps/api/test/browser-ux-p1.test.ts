import { describe, expect, test } from 'bun:test';
import {
  HARNESS_CONTEXT_PROTOCOL_VERSION,
  type HarnessR3ContextStart,
  type MissingBotPermission,
} from '@along/contracts';
import {
  extractPublicBrowserUrl,
  hasInteractiveBrowserIntent,
  resolveNaturalBrowserUse,
} from '../src/agent/run/admission/browser-trigger.js';
import { detectMissingBotPermissions } from '../src/agent/run/admission/missing-permissions.js';
import { resolveBrowserAndSearchAllowlist } from '../src/agent/run/admission/allowlist.js';
import { resolveBrowserMaxIterations } from '../src/agent/run/admit-message.js';
import { bootstrapPrompts } from '../src/agent/runtime/runtime-prompts.js';

const MSG_ID = '22222222-2222-4222-8222-222222222222';
const CONV_ID = '11111111-1111-4111-8111-111111111111';

function makeOrdinaryStart(missingPermissions?: MissingBotPermission[]): HarnessR3ContextStart {
  return {
    protocol: HARNESS_CONTEXT_PROTOCOL_VERSION,
    type: 'start',
    trusted_context: {
      version: 1,
      authorization_revision: 'delegation/1',
      execution_lifecycle: 'server-owned',
      input_message_id: MSG_ID,
      received_at_utc: '2026-12-24T08:00:00Z',
      request_anchor_utc: '2026-12-24T08:00:00Z',
      continuation: null,
      timezone: {
        timezone_id: 'Asia/Shanghai',
        source: 'preference',
        reference: '33333333-3333-4333-8333-333333333333',
      },
      time_capabilities: {
        elapsed_revision: 'elapsed/1',
        wall_rules: {
          ruleset_id: 'fixture-v1',
          tzdb_version: '2026a',
          alias_version: 'v1',
        },
      },
      workspaces: [],
      ...(missingPermissions?.length ? { missing_permissions: missingPermissions } : {}),
    },
    r3_context: {
      manifest: { message_ids: [] },
      summary: null,
      messages: [],
      input: {
        type: 'user',
        message_id: MSG_ID,
        content: '你好，帮我解释一下 Promise.all 和 Promise.allSettled 的区别',
      },
    },
    tools: [],
    context_policy: {
      revision: 'r2a/1',
      completion_cap: 1024,
      model_window_tokens: 32_000,
      input_meter: 'estimated',
      meter_revision: 'est/1',
      reserve_tokens: 1024,
      model_binding: { model: 'test-model', adapter_revision: 'v1' },
    },
    budget: { max_iterations: 8, max_tokens: 8000 },
    snapshot: null,
    observations: [],
    approval: null,
    workspace: null,
  };
}

function baseNaturalInput(overrides: Partial<Parameters<typeof resolveNaturalBrowserUse>[0]> = {}) {
  return {
    text: '帮我打开 https://example.com/app 并点击登录按钮',
    fromExtension: false,
    hasExplicitBrowserUse: false,
    hasPageContext: false,
    hasFiles: false,
    hasAttachments: false,
    hasNewsEdition: false,
    hasCardRef: false,
    hasClarification: false,
    hasTargetContinuation: false,
    hasWorkspaceIds: false,
    suppliedFeishuUrl: null,
    downloadRequested: false,
    hasSkill: false,
    hasWechatTask: false,
    serverOwned: true,
    allowedTools: new Set(['browser_use', 'browser_read_public_page']),
    ...overrides,
  };
}

describe('P1-4 natural browser_use trigger (Task 4.1)', () => {
  test('extracts valid public HTTPS URLs and strictly rejects intranet, private IP, non-HTTPS, and malformed URLs', () => {
    expect(extractPublicBrowserUrl('帮我打开 https://example.com/form 并填写提交')).toBe(
      'https://example.com/form',
    );
    expect(
      extractPublicBrowserUrl('请访问「https://docs.example.org/pricing?plan=pro」并筛选'),
    ).toBe('https://docs.example.org/pricing?plan=pro');
    expect(extractPublicBrowserUrl('打开https://example.com/login，帮我点下一步')).toBe(
      'https://example.com/login',
    );
    expect(extractPublicBrowserUrl('点击 [官网](https://shop.example.com/cart) 下单')).toBe(
      'https://shop.example.com/cart',
    );

    const rejected = [
      '打开 http://example.com/login',
      '打开 https://localhost/admin',
      '打开 https://sub.localhost/admin',
      '打开 https://127.0.0.1/admin',
      '打开 https://10.0.0.5/internal',
      '打开 https://172.16.0.8/internal',
      '打开 https://192.168.1.20/router',
      '打开 https://169.254.169.254/latest/meta-data',
      '打开 https://100.64.0.1/cgnat',
      '打开 https://0.0.0.0/zero',
      '打开 https://[::1]/loopback',
      '打开 https://[fe80::1]/link-local',
      '打开 https://[fc00::1]/ula',
      '打开 https://printer.local/status',
      '打开 https://service.internal/api',
      '打开 https://intranet/portal',
      '打开 https://example.com:8443/custom-port',
      '打开 https://user:pass@example.com/secret',
    ];
    for (const text of rejected) {
      expect(extractPublicBrowserUrl(text)).toBeNull();
    }
  });

  test('distinguishes interactive browsing intent from static summary/translation and negated/meta prose', () => {
    expect(hasInteractiveBrowserIntent('帮我打开 https://example.com 并点击登录')).toBe(true);
    expect(hasInteractiveBrowserIntent('去 https://shop.example.com 搜索机械键盘并筛选价格')).toBe(
      true,
    );
    expect(hasInteractiveBrowserIntent('在 https://forms.example.com 填写报名表并提交')).toBe(true);
    expect(hasInteractiveBrowserIntent('Open https://example.com and click the Pricing tab')).toBe(
      true,
    );
    expect(hasInteractiveBrowserIntent('Visit https://example.com/signup to fill the form')).toBe(
      true,
    );
    expect(hasInteractiveBrowserIntent('帮我访问 https://example.com/dashboard')).toBe(true);

    // Pure static reading / summarization / translation should stay on lightweight reader
    expect(hasInteractiveBrowserIntent('帮我总结这篇文章 https://example.com/article')).toBe(false);
    expect(hasInteractiveBrowserIntent('翻译一下 https://example.com/docs/intro')).toBe(false);
    expect(hasInteractiveBrowserIntent('打开 https://example.com/post 总结一下要点')).toBe(false);
    expect(hasInteractiveBrowserIntent('Summarize https://example.com/blog/post')).toBe(false);

    // Negation, quotes, and meta discussion must NOT be treated as interactive intent
    expect(hasInteractiveBrowserIntent('不要打开 https://example.com，直接分析这个域名')).toBe(
      false,
    );
    expect(hasInteractiveBrowserIntent('解释一下「点击登录提交」这句话 https://example.com')).toBe(
      false,
    );
    expect(hasInteractiveBrowserIntent("Don't open https://example.com, just explain HTTPS")).toBe(
      false,
    );
  });

  test('routes interactive URL to browser_use, static URL to reader when enabled, and falls back to browser_use when reader is disabled', () => {
    // Case A: URL + interactive intent -> natural browser_use (including bracket-wrapped URLs)
    expect(resolveNaturalBrowserUse(baseNaturalInput())).toEqual({
      url: 'https://example.com/app',
      reason: 'interactive_intent',
    });
    expect(
      resolveNaturalBrowserUse(
        baseNaturalInput({ text: '请访问「https://docs.example.org/pricing?plan=pro」并筛选' }),
      ),
    ).toEqual({
      url: 'https://docs.example.org/pricing?plan=pro',
      reason: 'interactive_intent',
    });

    // Negated URL must never trigger even when reader is disabled
    expect(
      resolveNaturalBrowserUse(
        baseNaturalInput({
          text: '不要帮我打开 https://example.com，直接讲解 HTTP 缓存头',
          allowedTools: new Set(['browser_use']),
        }),
      ),
    ).toBeNull();

    // Case B1: static summary URL + Bot has browser_read_public_page -> stay on lightweight reader
    expect(
      resolveNaturalBrowserUse(
        baseNaturalInput({
          text: '帮我总结这篇文章 https://example.com/article',
          allowedTools: new Set(['browser_use', 'browser_read_public_page']),
        }),
      ),
    ).toBeNull();

    // Case B2: static summary URL + Bot lacks browser_read_public_page but has browser_use -> fallback
    expect(
      resolveNaturalBrowserUse(
        baseNaturalInput({
          text: '帮我总结这篇文章 https://example.com/article',
          allowedTools: new Set(['browser_use']),
        }),
      ),
    ).toEqual({
      url: 'https://example.com/article',
      reason: 'read_fallback',
    });

    // Missing browser_use permission or non-serverOwned -> never triggers
    expect(
      resolveNaturalBrowserUse(
        baseNaturalInput({ allowedTools: new Set(['browser_read_public_page']) }),
      ),
    ).toBeNull();
    expect(resolveNaturalBrowserUse(baseNaturalInput({ serverOwned: false }))).toBeNull();
  });

  test('never auto-triggers on excluded scenarios (extension, files, attachments, page_context, skill, feishu, download, wechat, intranet)', () => {
    const excludedCases: Array<Partial<Parameters<typeof resolveNaturalBrowserUse>[0]>> = [
      { fromExtension: true },
      { hasExplicitBrowserUse: true },
      { hasPageContext: true },
      { hasFiles: true },
      { hasAttachments: true },
      { hasNewsEdition: true },
      { hasCardRef: true },
      { hasClarification: true },
      { hasTargetContinuation: true },
      { hasWorkspaceIds: true },
      { suppliedFeishuUrl: 'https://foo.feishu.cn/docx/123456789012345678901234567' },
      { downloadRequested: true },
      { hasSkill: true },
      { hasWechatTask: true },
      { text: '帮我打开 https://127.0.0.1/admin 并点击登录' },
    ];
    for (const overrides of excludedCases) {
      expect(resolveNaturalBrowserUse(baseNaturalInput(overrides))).toBeNull();
    }
  });

  test('effectiveBrowserUse isolates allowlist to ["browser_use"] and grants >= 40 step budget', () => {
    const result = resolveBrowserAndSearchAllowlist(['get_user_prefs', 'create_reminder'], {
      text: '帮我打开 https://example.com/app 并点击登录',
      input: {
        conversation_id: CONV_ID,
        execution: 'harness',
        authorization_revision: 'delegation/1',
        raw_text: '帮我打开 https://example.com/app 并点击登录',
        fold_choice: 'none',
      },
      browserUse: { url: 'https://example.com/app' },
      serverOwned: true,
      fromExtension: false,
      explicitReminderIntent: false,
      suppliedFeishuUrl: null,
      hasFeishuDocx: false,
      hasTargetContinuation: false,
      reminderSourceKind: 'new',
      hasSkill: false,
      hasWechatTask: false,
      allowedTools: new Set(['browser_use', 'browser_read_public_page', 'get_user_prefs']),
      botConfig: { tool_ids: ['browser_use', 'browser_read_public_page'], workspace_ids: [] },
    });
    expect(result.allowlist).toEqual(['browser_use']);
    expect(result.hasBrowserLink).toBe(false);
    expect(result.browserSearch).toBe(false);
    expect(resolveBrowserMaxIterations(8, {})).toBe(40);
  });
});

describe('P1-4 missing-permission detection & 0-token overhead prompts (Task 4.3)', () => {
  function detect(overrides: Partial<Parameters<typeof detectMissingBotPermissions>[0]> = {}) {
    return detectMissingBotPermissions({
      text: '普通闲聊消息',
      fromExtension: false,
      hasPageContext: false,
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
      allowedTools: new Set<string>(),
      allowedWorkspaces: new Set<string>(),
      browserEnabled: true,
      ...overrides,
    });
  }

  test('detects missing browser_use, browser_read_public_page, create_reminder, cancel_reminder, and workspace_read accurately', () => {
    expect(detect({ text: '帮我打开 https://example.com 并点击登录' })).toEqual([
      { tool_id: 'browser_use', label: '交互式操作网页' },
    ]);
    expect(detect({ text: '帮我登录网站并填写报名表' })).toEqual([
      { tool_id: 'browser_use', label: '交互式操作网页' },
    ]);
    expect(detect({ text: '帮我总结一下这篇文章 https://example.com/post' })).toEqual([
      { tool_id: 'browser_read_public_page', label: '读取公开网页' },
    ]);
    // If Bot has browser_read_public_page, static URL does NOT report missing permission
    expect(
      detect({
        text: '帮我总结一下这篇文章 https://example.com/post',
        allowedTools: new Set(['browser_read_public_page']),
      }),
    ).toEqual([]);
    // Missing create_reminder / cancel_reminder
    expect(detect({ text: '明天上午9点提醒我开会' })).toEqual([
      { tool_id: 'create_reminder', label: '创建提醒' },
    ]);
    expect(detect({ text: '帮我取消明天的提醒' })).toEqual([
      { tool_id: 'cancel_reminder', label: '取消提醒' },
    ]);
    // Missing workspace_read or workspace assignment
    expect(detect({ text: '请读取我的受管资料目录里的周报文件' })).toEqual([
      { tool_id: 'workspace_read', label: '访问受管资料' },
    ]);
    expect(
      detect({
        text: '请读取我的受管资料目录里的周报文件',
        allowedTools: new Set(['workspace_read']),
        allowedWorkspaces: new Set(),
      }),
    ).toEqual([{ tool_id: 'workspace_read', label: '访问受管资料' }]);
    expect(
      detect({
        text: '请读取我的受管资料目录里的周报文件',
        allowedTools: new Set(['workspace_read']),
        allowedWorkspaces: new Set(['ws-1']),
      }),
    ).toEqual([]);
  });

  test('produces zero false positives on ordinary chat, coding, idioms, negations, quotes, or extension runs', () => {
    const ordinary = [
      '你好，今天天气怎么样？',
      '帮我写一段 TypeScript 快速排序代码',
      '我记得上周我们讨论过这个方案',
      '写完函数别忘了补充单元测试',
      '不要帮我打开 https://example.com，直接讲解 HTTP 缓存头',
      '解释一下「明天9点提醒我开会」这句话的语法',
      '帮我总结一下刚才贴出来的这段文字',
      '怎么在浏览器里查看 Network 面板？',
    ];
    for (const text of ordinary) {
      expect(detect({ text })).toEqual([]);
    }
    // Extension-originated runs never emit Bot permission banners
    expect(
      detect({
        text: '帮我打开 https://example.com 并点击登录',
        fromExtension: true,
      }),
    ).toEqual([]);
    // Deployment without browser runner never nudges browser_use
    expect(
      detect({
        text: '帮我打开 https://example.com 并点击登录',
        browserEnabled: false,
      }),
    ).toEqual([]);
  });

  test('injects missing-permission guidance strictly on-demand with +0 bytes on ordinary runs', () => {
    const baseline = makeOrdinaryStart();
    const baselinePrompts = bootstrapPrompts(baseline, new Set(['get_user_prefs']));
    const baselineBytes = Buffer.byteLength(JSON.stringify(baselinePrompts), 'utf8');

    // Repeating with undefined missing_permissions produces identical bytes
    const ordinaryAgain = bootstrapPrompts(
      makeOrdinaryStart(undefined),
      new Set(['get_user_prefs']),
    );
    expect(ordinaryAgain).toEqual(baselinePrompts);
    expect(Buffer.byteLength(JSON.stringify(ordinaryAgain), 'utf8') - baselineBytes).toBe(0);
    expect(JSON.stringify(ordinaryAgain)).not.toContain('前往 Bot 设置开启权限');

    // When missing_permissions is present, injects exactly one short guidance prompt
    const missing = makeOrdinaryStart([{ tool_id: 'browser_use', label: '交互式操作网页' }]);
    const missingPrompts = bootstrapPrompts(missing, new Set(['get_user_prefs']));
    expect(missingPrompts.length).toBe(baselinePrompts.length + 1);
    const added = missingPrompts.find((msg) => msg.content.includes('前往 Bot 设置开启权限'));
    expect(added?.role).toBe('system');
    expect(added?.content).toContain('交互式操作网页');
    expect(added?.content).toContain('never claim or pretend');
  });
});
