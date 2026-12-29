import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import {
  ConversationRunPageSchema,
  DocumentApprovalDetailSchema,
  RunViewSchema,
  type GoalResult,
} from '@along/contracts';
import { withTestDom } from './helpers/dom';
import { archivedReplyRuns } from '../src/features/conversations/model/presentation';
import { AssistantMarkdown } from '../src/features/conversations/view/assistant-markdown';
import {
  ConversationReplies,
  MessageRow,
  StreamingMessage,
  WechatReceipt,
} from '../src/features/conversations/view/conversation-messages';
import {
  GoalResultPanel,
  RunStatusPanel,
  TaskComposer,
} from '../src/features/conversations/view/task-views';
import type { ConversationTask } from '../src/features/conversations/viewmodel/use-conversation-task';
import { useConversationPresentation } from '../src/features/conversations/viewmodel/use-conversation-presentation';
import { RunResults } from '../src/features/conversations/view/run-results';

const botName = 'Research Bot';
const cid = '11111111-1111-4111-8111-111111111111';
const rid = '22222222-2222-4222-8222-222222222222';
const receipt = '33333333-3333-4333-8333-333333333333';
const ts = '2026-11-11T00:00:00.000000Z';

function withMarkupDom<T>(markup: string, inspect: (doc: Document) => T): T {
  const page = new Window();
  try {
    page.document.body.innerHTML = markup;
    return inspect(page.document as unknown as Document);
  } finally {
    page.happyDOM.close();
  }
}

function composerTask(overrides: Partial<ConversationTask> = {}): ConversationTask {
  const noop = () => {};
  const asyncNoop = async () => {};
  return {
    input: 'A real message',
    setInput: noop,
    pendingNewsEditionId: null,
    files: [],
    fileError: null,
    fileBlockedReason: null,
    addFiles: asyncNoop,
    removeFile: noop,
    storageEnabled: false,
    modelImageInput: null,
    attachments: [],
    uploadingAttachments: false,
    addAttachments: asyncNoop,
    removeAttachment: noop,
    intent: 'chat',
    setIntent: noop,
    browserAllowed: false,
    browserUrl: '',
    setBrowserUrl: noop,
    workspaces: [],
    workspaceId: '',
    setWorkspaceId: noop,
    skill: null,
    setSkill: noop,
    availableSkills: [],
    readingSkills: false,
    skillReadError: null,
    refreshSkills: asyncNoop,
    hasAssignedSkills: false,
    workspaceState: 'ready',
    workspaceError: null,
    readWorkspaces: asyncNoop,
    reminderAllowed: true,
    documentAllowed: true,
    events: [],
    messages: [],
    openingPending: false,
    runs: [],
    wechatReceipts: new Map(),
    liveReply: false,
    liveOriginal: null,
    liveSkill: null,
    liveAttachments: [],
    run: null,
    selected: null,
    error: null,
    readError: null,
    busy: false,
    reading: false,
    stopping: false,
    pauseBusy: false,
    compactStatus: null,
    compactBusy: false,
    compactAvailable: true,
    streaming: false,
    retryResume: null,
    sendUncertain: false,
    sendRetryEligible: false,
    admitting: false,
    clarificationSourceId: null,
    clarificationReply: false,
    setClarificationReply: noop,
    ambiguousProposal: null,
    foldChoice: '',
    setFoldChoice: noop,
    eligibility: { allowed: true, reason: null },
    active: false,
    effectsUnknown: false,
    transcript: new Map(),
    send: asyncNoop,
    documentResults: {},
    documentError: null,
    confirmDocument: asyncNoop,
    resume: asyncNoop,
    resumeBrowser: asyncNoop,
    controlBrowser: async () => {
      throw new Error('Unexpected browser command');
    },
    pause: asyncNoop,
    continuePaused: asyncNoop,
    stop: asyncNoop,
    refresh: asyncNoop,
    leaving: false,
    setLeaving: noop,
    leave: noop,
    ...overrides,
  };
}

const renderReplies = (task: ConversationTask) =>
  renderToStaticMarkup(
    createElement(ConversationReplies, {
      task,
      botId: 'bot-1',
      replyRuns: archivedReplyRuns(task.messages, task.transcript),
    }),
  );

const renderComposer = (overrides: Partial<ConversationTask> = {}) =>
  renderToStaticMarkup(createElement(TaskComposer, { botName, task: composerTask(overrides) }));

const renderStatus = (overrides: Partial<ConversationTask> = {}) =>
  renderToStaticMarkup(createElement(RunStatusPanel, { task: composerTask(overrides) }));

function openingTag(markup: string, testId: string): string {
  const tag = markup.match(new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`));
  expect(tag).not.toBeNull();
  return tag![0];
}

describe('Markdown XSS sanitization, avatars, and reply metadata', () => {
  it.each([
    { label: 'unassociated', run: undefined, expectedMenu: false },
    { label: 'reply_run_id', run: { reply_run_id: 'run-1' }, expectedMenu: true },
    { label: 'source_run_id', run: { source_run_id: 'run-2' }, expectedMenu: true },
  ])('tucks standing-task prefill into overflow menu ($label)', ({ run, expectedMenu }) => {
    const markup = renderToStaticMarkup(
      createElement(MessageRow, {
        botId: 'bot-1',
        standingConversationId: 'conversation-1',
        message: {
          role: 'assistant',
          message_id: 'msg-1',
          content: '核对清单',
          created_at: ts,
          ...run,
        },
      }),
    );
    withMarkupDom(markup, (doc) => {
      const actions = [...doc.querySelectorAll('article[data-message-role="assistant"] button, a')];
      expect(actions.some((el) => el.textContent?.includes('按这个节奏定期办'))).toBe(false);
      expect(
        Boolean(
          doc.querySelector(
            'article[data-message-role="assistant"] button[aria-label="更多回复操作"]',
          ),
        ),
      ).toBe(expectedMenu);
    });
  });

  it('renders partial/final Markdown and sanitizes raw HTML, javascript: URLs, and remote images', async () => {
    const partial = '# Heading\n\n- first\n- **second**\n\n```ts\nconst answer = 42;';
    const final = `${partial}\n\`\`\`\n\n[reference](https://example.com)\n\n| A | B |\n| - | - |\n| 1 | 2 |`;
    for (const text of [partial, final]) {
      const html = renderToStaticMarkup(createElement(AssistantMarkdown, { text }));
      expect(html).toContain('<h1>Heading</h1>');
      expect(html).toContain('<strong>second</strong>');
      expect(html).toContain('const answer = 42;');
    }
    const finalHtml = renderToStaticMarkup(createElement(AssistantMarkdown, { text: final }));
    expect(finalHtml).toMatch(/<table(?:\s|>)/);
    expect(finalHtml).toMatch(/href="https:\/\/example\.com\/?"/);
    expect(finalHtml).toContain('rel="noopener noreferrer"');

    const unsafe = renderToStaticMarkup(
      createElement(AssistantMarkdown, {
        text: '<script>alert(1)</script>\n\n<iframe src="https://untrusted.example"></iframe>\n\n[bad](javascript:alert%281%29)\n\n![diagram](https://example.com/pixel.png)',
      }),
    );
    expect(unsafe).not.toContain('<script');
    expect(unsafe).not.toContain('<iframe');
    expect(unsafe).not.toContain('javascript:');
    expect(unsafe).not.toContain('<img');
    expect(unsafe).toContain('href="https://example.com/pixel.png"');
  });

  it('renders bot avatar left of Markdown and user avatar/icon right of user content in saved and live rows', () => {
    const botAvatar = 'data:image/jpeg;base64,Ym90';
    for (const html of [
      renderToStaticMarkup(
        createElement(MessageRow, {
          botId: 'bot-1',
          botAvatar,
          message: { message_id: 'r', role: 'assistant', content: '**An answer**', created_at: ts },
        }),
      ),
      renderToStaticMarkup(
        createElement(StreamingMessage, {
          botId: 'bot-1',
          botAvatar,
          original: null,
          text: '**An answer**',
          streaming: true,
        }),
      ),
    ]) {
      expect(html).toMatch(
        /<img [^>]*src="data:image\/jpeg;base64,Ym90"[^>]*>.*<strong>An answer<\/strong>/,
      );
    }
    for (const userAvatar of ['data:image/jpeg;base64,dXNlcg==', null]) {
      for (const html of [
        renderToStaticMarkup(
          createElement(MessageRow, {
            botId: 'bot-1',
            userAvatar,
            message: { message_id: 'q', role: 'user', content: 'A question', created_at: ts },
          }),
        ),
        renderToStaticMarkup(
          createElement(StreamingMessage, {
            botId: 'bot-1',
            userAvatar,
            original: 'A question',
            text: '',
            streaming: true,
          }),
        ),
      ]) {
        const row =
          html.match(/<article [^>]*data-message-role="user"[^>]*>.*?<\/article>/)?.[0] ?? '';
        expect(row).toMatch(
          userAvatar
            ? /A question.*<img [^>]*src="data:image\/jpeg;base64,dXNlcg=="/
            : /A question.*<svg [^>]*lucide-user-round/,
        );
      }
    }
  });

  it('shows frozen skill in history, separates prior revision in composer, and maps unique/explicit reply runs', () => {
    const selected = { id: cid, name: 'weekly-report', revision: 1 };
    expect(
      renderToStaticMarkup(
        createElement(MessageRow, {
          botId: 'bot-1',
          message: {
            message_id: 'm',
            role: 'user',
            content: 'notes',
            created_at: ts,
            skill: selected,
          },
        }),
      ),
    ).toContain('技能 · weekly-report · 版本 1');

    withMarkupDom(
      renderComposer({
        skill: selected,
        hasAssignedSkills: true,
        availableSkills: [{ ...selected, revision: 2, description: 'Organize', disabled_at: null }],
      }),
      (doc) => {
        const opts = [...doc.querySelectorAll<HTMLOptionElement>('select#task-skill option')];
        expect(opts[0]?.value).toBe('');
        expect(opts.some((o) => o.textContent?.includes('版本 1') && o.disabled)).toBe(true);
        expect(
          opts.some((o) => o.value === `${selected.id}:2` && o.textContent?.includes('版本 2')),
        ).toBe(true);
      },
    );

    expect([
      ...archivedReplyRuns(
        [
          { message_id: 'match', role: 'assistant', content: 'Unique', created_at: ts },
          { message_id: 'ambiguous', role: 'assistant', content: 'Dup', created_at: ts },
          {
            message_id: 'explicit',
            role: 'assistant',
            content: 'Dup',
            created_at: ts,
            source_run_id: 'run-3',
          },
        ],
        new Map([
          ['run-1', { text: 'Unique', approvals: [] }],
          ['run-2', { text: 'Dup', approvals: [] }],
          ['run-3', { text: 'Dup', approvals: [] }],
        ]),
      ),
    ]).toEqual([
      ['match', 'run-1'],
      ['explicit', 'run-3'],
    ]);
  });
});

describe('durable research, saved report, and D10 WeChat receipts', () => {
  it('renders durable public web research and tool usage without confusing summary with page excerpt', () => {
    const history = ConversationRunPageSchema.parse({
      items: [
        {
          run_id: rid,
          conversation_id: cid,
          execution: 'harness',
          model_selection: { state: 'legacy_unavailable' },
          status: 'done',
          created_at: ts,
          ended_at: ts,
          original: { state: 'legacy_unavailable' },
          tool_usage: [
            { kind: 'skill_loaded', invocation_id: receipt, name: 'weekly-report', revision: 2 },
            {
              kind: 'remote_mcp',
              invocation_id: '44444444-4444-4444-8444-444444444444',
              model_name: 'mcp__records__lookup',
              outcome: 'success',
            },
            {
              kind: 'remote_mcp',
              invocation_id: '55555555-5555-4555-8555-555555555555',
              model_name: 'mcp__records__lookup',
              outcome: 'denied',
            },
          ],
          public_web_research: {
            provider: 'deepseek',
            search_attempts: 3,
            searches_completed: 1,
            searches_failed: 1,
            read_attempts: 3,
            pages_read: 1,
            page_reads_failed: 1,
            sources: [
              {
                url: 'https://example.org/read',
                title: 'Read',
                snippet: 'Earlier summary',
                evidence: 'page_excerpt',
              },
              {
                url: 'https://example.org/summary',
                title: 'Sum',
                snippet: '<img src=x> literal',
                evidence: 'search_summary',
              },
            ],
          },
        },
      ],
      next_cursor: null,
    }).items[0]!;
    const msg = {
      message_id: 'reply',
      role: 'assistant' as const,
      content: 'Answer',
      created_at: ts,
      source_run_id: rid,
    };
    const live = composerTask({
      runs: [history],
      selected: { conversationId: cid, runId: rid },
      liveReply: true,
      wechatReceipts: new Map([[rid, 'accepted']]),
    });
    const liveMarkup = renderReplies(live);
    expect(liveMarkup).toContain('微信已受理本次结果');
    for (const html of [
      renderReplies(composerTask({ runs: [history], messages: [msg] })),
      liveMarkup,
    ]) {
      expect(html).toContain('DeepSeek 公开网页研究');
      expect(html).toContain('已记录搜索尝试 3 次 · 取得 1 页正文或节选');
      expect(html).toContain('取得网页节选');
      expect(html).toContain('搜索摘要');
      expect(html).toContain('&lt;img src=x&gt; literal');
      expect(html).not.toContain('Earlier summary');
    }
    expect(renderReplies({ ...live, streaming: true })).not.toContain(
      'data-testid="public-web-research"',
    );
    function HistoryResults({ researchInChat }: { researchInChat?: ReadonlySet<string> }) {
      const task = composerTask({ runs: [history] });
      const { entries, needsAction } = useConversationPresentation(task);
      return createElement(RunResults, {
        task,
        entries,
        needsAction,
        conversationId: cid,
        researchInChat,
      });
    }
    const unmatched = renderToStaticMarkup(createElement(HistoryResults));
    expect(unmatched).toContain('data-testid="public-web-research"');
    expect(unmatched).toContain('已加载技能：weekly-report · 版本 2');
    expect(unmatched).toContain('远程 MCP：mcp__records__lookup · 拒绝');
    expect(
      renderToStaticMarkup(createElement(HistoryResults, { researchInChat: new Set([rid]) })),
    ).not.toContain('data-testid="public-web-research"');
  });

  it('attaches saved browser report without leaking source_url', () => {
    const runs = ConversationRunPageSchema.parse({
      next_cursor: null,
      items: [
        {
          conversation_id: cid,
          run_id: rid,
          execution: 'harness',
          model_selection: { state: 'legacy_unavailable' },
          status: 'done',
          created_at: ts,
          ended_at: ts,
          original: { state: 'legacy_unavailable' },
          browser_report: {
            source_url: 'https://example.org/report',
            cutoff: '2026-12-01',
            total: 7,
            overdue: 2,
          },
        },
      ],
    }).items;
    const answer = {
      message_id: receipt,
      role: 'assistant' as const,
      content: '7 项中有 2 项逾期。',
      created_at: ts,
      source_run_id: rid,
    };
    for (const [i, task] of [
      composerTask({ runs }),
      composerTask({ runs, messages: [answer] }),
      composerTask({
        runs,
        selected: { conversationId: cid, runId: rid },
        liveReply: true,
        transcript: new Map([[rid, { text: answer.content, approvals: [] }]]),
      }),
    ].entries()) {
      const html = renderReplies(task);
      expect(html.split(`href="/api/v1/conversations/runs/${rid}/browser-report"`)).toHaveLength(2);
      expect(html).toContain(
        i > 0 ? answer.content : '截至 2026-12-01，共 7 项任务，其中 2 项逾期。',
      );
      expect(html).not.toContain('https://example.org/report');
    }
  });

  it.each([
    { delivery: 'unbound' as const, explanation: '未绑定微信' },
    { delivery: 'failed' as const, explanation: '微信投递失败' },
    { delivery: 'unknown' as const, explanation: '微信投递结果未知' },
  ])('preserves D10 WeChat receipt wording for $delivery', ({ delivery, explanation }) => {
    const html = renderToStaticMarkup(
      createElement(StreamingMessage, {
        botId: 'bot-1',
        receipt: createElement(WechatReceipt, { runId: 'run-1', delivery }),
        original: null,
        streaming: false,
        text: '已核实其中两项。',
      }),
    );
    expect(html).toContain('已核实其中两项。');
    expect(html).toContain(explanation);
    expect(html).not.toContain('微信已受理');
  });

  it('scopes pending and turn-level WeChat receipts accurately across identical archived replies', () => {
    const pendingHtml = renderReplies(
      composerTask({
        selected: { conversationId: cid, runId: 'run-1' },
        wechatReceipts: new Map([['run-1', 'pending']]),
      }),
    );
    expect(pendingHtml).toContain('已接收本次微信委托，可以关闭网页。');
    expect(pendingHtml).not.toContain('data-message-role="assistant"');

    const u1 = { message_id: 'u1', role: 'user' as const, content: '第一条', created_at: ts };
    const u2 = { message_id: 'u2', role: 'user' as const, content: '第二条', created_at: ts };
    const a = { role: 'assistant' as const, content: '相同回复', created_at: ts };
    const html = renderReplies(
      composerTask({
        selected: { conversationId: cid, runId: 'run-1' },
        liveReply: true,
        transcript: new Map([['run-1', { text: a.content, approvals: [] }]]),
        runs: [u1, u2].map((m, i) => ({
          run_id: `run-${i + 1}`,
          conversation_id: cid,
          execution: 'harness',
          status: 'done',
          model_selection: { state: 'legacy_unavailable' },
          created_at: ts,
          ended_at: ts,
          original: {
            state: 'available',
            source: 'input_message',
            message: { message_id: m.message_id, content: m.content, created_at: ts },
          },
        })),
        messages: [
          u1,
          { ...a, message_id: 'r1' },
          u2,
          { ...a, message_id: 'r2' },
          { ...a, message_id: 'r3', source_run_id: 'run-3' },
        ],
        wechatReceipts: new Map([
          ['run-2', 'failed'],
          ['run-1', 'accepted'],
          ['run-3', 'skipped'],
        ]),
      }),
    );
    const firstTurn = html.slice(html.indexOf(u1.content), html.indexOf(u2.content));
    const secondTurn = html.slice(html.indexOf(u2.content));
    expect(firstTurn).toContain('data-wechat-run-id="run-1">微信已受理');
    expect(firstTurn).not.toContain('data-wechat-run-id="run-2"');
    expect(secondTurn).toContain('data-wechat-run-id="run-2">微信投递失败');
    expect(secondTurn).toContain('data-wechat-run-id="run-3">本次结果未发送到微信');
  });
});

describe('durable goal result, composer states, and interactive callbacks', () => {
  const result: GoalResult = {
    status: 'partial',
    outcomes: [
      { description: 'Saved Asia/Shanghai', status: 'achieved', receipt_refs: [receipt] },
      { description: 'Destination unresolved', status: 'blocked', receipt_refs: [] },
    ],
    clarification: { kind: 'destination', question: 'Which destination?' },
    answer: '**Accepted setting remains saved.**',
  };
  const run = RunViewSchema.parse({
    run_id: rid,
    conversation_id: cid,
    execution: 'harness',
    model_selection: { state: 'legacy_unavailable' },
    status: 'done',
    attempt_id: cid,
    attempt_no: 1,
    waiting: null,
    can_resume: false,
    authorization_revision: 'delegation/1',
    execution_lifecycle: 'request-bound',
    goal_result: result,
  });
  const selected = { conversationId: cid, runId: rid };

  it.each(['completed', 'partial', 'blocked', 'cancelled', 'unknown'] as const)(
    'projects durable goal outcomes, clarification, and receipts for status %s',
    (status) => {
      withMarkupDom(
        renderToStaticMarkup(createElement(GoalResultPanel, { result: { ...result, status } })),
        (doc) => {
          const panel = doc.querySelector('[data-testid="goal-result"]')!;
          expect(panel.getAttribute('data-goal-status')).toBe(status);
          expect(panel.querySelector('[data-outcome-status="achieved"]')?.textContent).toContain(
            'Saved Asia/Shanghai',
          );
          expect(panel.querySelector('[data-outcome-status="blocked"]')?.textContent).toContain(
            'Destination unresolved',
          );
          expect(panel.textContent).toContain(receipt);
          expect(panel.textContent).toContain('Which destination?');
          expect(panel.querySelector('strong')?.textContent).toBe(
            'Accepted setting remains saved.',
          );
        },
      );
    },
  );

  it('suppresses duplicate GoalResultPanel for live/report/legacy runs and surfaces clarification when live reply absent', () => {
    expect(
      renderToStaticMarkup(
        createElement(RunResults, {
          task: composerTask(),
          conversationId: cid,
          entries: [],
          needsAction: false,
        }),
      ),
    ).toBe('');
    expect(
      renderStatus({
        selected,
        run: { ...run, goal_result: undefined },
        reading: true,
        liveReply: true,
      }),
    ).toBe('');
    expect(renderStatus({ selected, run, liveReply: true })).toBe('');
    expect(
      renderStatus({
        selected,
        run: {
          ...run,
          authorization_revision: undefined,
          execution_lifecycle: undefined,
          goal_result: undefined,
        },
      }),
    ).toBe('');
    expect(
      renderToStaticMarkup(createElement(GoalResultPanel, { result, showAnswer: false })),
    ).not.toContain('Accepted setting remains saved.');

    const blocked = {
      ...run,
      goal_result: { ...result, status: 'blocked' as const, outcomes: [result.outcomes[1]!] },
    };
    const unavailable = renderStatus({ selected, run: blocked, liveReply: false });
    expect(unavailable).toContain('Which destination?');
    expect(unavailable).not.toContain('Accepted setting remains saved.');
    expect(
      renderComposer({
        selected,
        run: { ...run, status: 'running', goal_result: undefined },
        readError: '事件连接中断',
      }),
    ).toContain('重新读取会话');
    expect(
      renderComposer({ selected, run: { ...run, status: 'running', goal_result: undefined } }),
    ).toContain('读取最新状态');
  });

  it('shows approved but unavailable separately from waiting for a decision', () => {
    const detail = DocumentApprovalDetailSchema.parse({
      kind: 'document_replace',
      approval_id: receipt,
      run_id: rid,
      conversation_id: cid,
      workspace_id: 'managed-copy',
      relative_path: 'notes.md',
      base_read_invocation_id: cid,
      base_version: 'a'.repeat(64),
      new_version: 'b'.repeat(64),
      exact_new_content: 'After',
      presentation_version: 'document_replace.v1',
      presentation_hash: 'c'.repeat(64),
      preview: { before: 'Before', after: 'After', body: 'Frozen' },
      replaces_approval_id: null,
      state: 'approved',
      apply_invocation_id: null,
      effect: {
        status: 'not_started',
        apply_invocation_id: null,
        read_invocation_id: null,
        successor_approval_id: null,
      },
    });
    const waiting = {
      ...run,
      status: 'suspended_approval' as const,
      waiting: {
        checkpoint_id: cid,
        invocation_id: rid,
        approval_id: receipt,
        approval_kind: 'document' as const,
      },
      goal_result: null,
    };
    const overrides = { selected, run: waiting, documentResults: { [receipt]: detail } };
    const status = renderStatus(overrides);
    expect(status).toContain('已授权，当前无法继续执行');
    expect(status).not.toContain('等待确认后继续');
    expect(openingTag(status, 'resume-run')).toMatch(/\sdisabled(?:=|[\s>])/);

    const history = renderToStaticMarkup(
      createElement(RunResults, {
        task: composerTask(overrides),
        conversationId: cid,
        entries: [{ runId: rid }],
        needsAction: true,
      }),
    );
    expect(history).toContain('已授权，尚无保存结果。当前无法继续执行。');
    expect(history).not.toContain('confirm-document-inline');
    expect(
      renderStatus({
        ...overrides,
        documentResults: { [receipt]: { ...detail, run_id: cid } },
      }),
    ).not.toContain('已授权');
  });

  it('shows single pause/stop/continue composer action matching run state', () => {
    const pause = renderComposer({
      selected,
      run: { ...run, status: 'running', can_pause: true, goal_result: undefined },
    });
    expect(openingTag(pause, 'pause-reply')).toContain('aria-label="暂停此运行"');
    expect(pause).not.toContain('data-testid="stop-reply"');
    expect(
      renderComposer({
        selected,
        run: { ...run, status: 'running', can_pause: true, goal_result: undefined },
        pauseBusy: true,
      }),
    ).toContain('停止此运行');
    const pending = renderComposer({
      selected,
      run: {
        ...run,
        status: 'running',
        can_pause: false,
        pause: { pause_id: rid, status: 'pending', reason: 'user', purpose: 'none' },
      },
    });
    expect(openingTag(pending, 'pause-reply')).toMatch(/\sdisabled(?:=|[\s>])/);
    expect(
      openingTag(
        renderComposer({ selected, run: { ...run, status: 'running', can_pause: false } }),
        'stop-reply',
      ),
    ).not.toMatch(/\sdisabled(?:=|[\s>])/);

    const pausedBase = {
      ...run,
      status: 'paused' as const,
      pause: {
        pause_id: rid,
        status: 'paused' as const,
        reason: 'user' as const,
        purpose: 'none' as const,
      },
      goal_result: undefined,
    };
    expect(renderStatus({ selected, run: pausedBase })).toBe('');
    expect(renderComposer({ selected, run: pausedBase })).toContain(
      'data-testid="continue-paused-run"',
    );
    expect(renderComposer({ selected, run: { ...pausedBase, can_continue: false } })).toContain(
      'data-testid="stop-paused-run"',
    );
  });

  it.each(['chat', 'reminder', 'document'] as const)(
    'keeps %s composer minimal without side effects',
    (intent) => {
      let sends = 0;
      withMarkupDom(
        renderComposer({
          intent,
          async send() {
            sends++;
          },
        }),
        (doc) => {
          expect(doc.querySelector('[data-testid="send-message"]')?.getAttribute('type')).toBe(
            'submit',
          );
          expect(doc.querySelector('textarea#task-message')?.getAttribute('aria-label')).toBe(
            `发给 ${botName} 的消息`,
          );
          expect(doc.querySelector('[data-testid="selected-tool"]') !== null).toBe(
            intent !== 'chat',
          );
          expect(doc.querySelector('#workspace') !== null).toBe(intent === 'document');
        },
      );
      expect(sends).toBe(0);
    },
  );

  it('enforces D10 copy, streaming/compact, sendUncertain, workspace capabilities, and DST send gating', () => {
    const streaming = renderComposer({
      streaming: true,
      active: true,
      selected,
      eligibility: { allowed: false, reason: 'blocked' },
    });
    expect(openingTag(streaming, 'stop-reply')).not.toMatch(/\sdisabled(?:=|[\s>])/);
    expect(openingTag(streaming, 'chat-tools')).toMatch(/\sdisabled(?:=|[\s>])/);

    const compactStreaming = renderComposer({
      input: '/compact',
      streaming: true,
      active: true,
      selected,
      eligibility: { allowed: false, reason: 'blocked' },
    });
    expect(openingTag(compactStreaming, 'send-message')).toContain('aria-label="执行压缩命令"');
    const compactErr = renderComposer({
      compactStatus: { phase: 'done', message: '上下文压缩失败', receipt: null },
      compactAvailable: false,
    });
    expect(compactErr).toContain('上下文压缩失败');
    expect(compactErr).not.toContain('会话上下文已压缩');

    for (const retryEligible of [true, false]) {
      withMarkupDom(
        renderComposer({
          sendUncertain: true,
          sendRetryEligible: retryEligible,
          active: true,
          eligibility: { allowed: false, reason: '待核实' },
        }),
        (doc) => {
          expect(
            doc.querySelector<HTMLButtonElement>('[data-testid="send-message"]')?.disabled,
          ).toBe(true);
          const btns = [...doc.querySelectorAll('[role="alert"] button')].map((b) =>
            b.textContent?.trim(),
          );
          expect(btns).toEqual(
            retryEligible ? ['重试原发送（同键）', '读取当前会话历史'] : ['读取当前会话历史'],
          );
        },
      );
    }

    const docOut = renderComposer({
      intent: 'document',
      workspaceId: 'out',
      workspaces: [
        {
          workspace_id: 'out',
          label: '输出',
          readable_paths: ['a.md'],
          writable_paths: [],
          output_directories: ['outputs/reports'],
        },
      ],
    });
    expect(docOut).toContain('仅可创建新文件，不可覆盖已有名称或创建目录。');
    expect(docOut).toContain('授权不等于已保存');
    expect(openingTag(docOut, 'workspace-scope').startsWith('<details')).toBe(true);
    expect(openingTag(docOut, 'workspace-scope')).not.toContain('open=');

    expect(renderComposer({ intent: 'reminder' })).toContain(
      '本人委托内明确且具备资格的提醒会直接创建',
    );
    expect(
      renderComposer({
        intent: 'reminder',
        reminderAllowed: false,
        eligibility: { allowed: false, reason: '未获准创建提醒' },
      }),
    ).toContain('未获准创建提醒');

    const waitingRun = {
      ...run,
      status: 'suspended_approval' as const,
      can_resume: true,
      waiting: { checkpoint_id: 'c', invocation_id: 'i', approval_id: 'a' },
    };
    expect(openingTag(renderStatus({ selected, run: waitingRun }), 'resume-run')).not.toMatch(
      /\sdisabled(?:=|[\s>])/,
    );

    const ambiguousProposal: NonNullable<ConversationTask['ambiguousProposal']> = {
      raw_text: 'original',
      source_run_id: rid,
      wall_time: '2026-11-01T01:30:00',
      timezone_id: 'America/New_York',
      ruleset_id: 'FIXTURE_V1',
      candidates: [
        { fold_choice: 'first', offset_seconds: -14400, fire_at_utc: '2026-11-01T05:30:00Z' },
        { fold_choice: 'second', offset_seconds: -18000, fire_at_utc: '2026-11-01T06:30:00Z' },
      ],
    };
    for (const [overrides, disabled] of [
      [
        { eligibility: { allowed: false, reason: '超出容量' }, fileBlockedReason: '超出容量' },
        true,
      ],
      [
        { active: true, effectsUnknown: true, eligibility: { allowed: false, reason: 'unknown' } },
        true,
      ],
      [{ intent: 'reminder' as const, ambiguousProposal, foldChoice: '' as const }, true],
      [{ intent: 'reminder' as const, ambiguousProposal, foldChoice: 'second' as const }, false],
    ] as const) {
      withMarkupDom(renderComposer(overrides), (doc) => {
        expect(doc.querySelector<HTMLButtonElement>('[data-testid="send-message"]')?.disabled).toBe(
          disabled,
        );
      });
    }
  });

  it('dispatches continuePaused, resume, pause, intent reset, and submit callbacks', async () => {
    const events: string[] = [];
    const paused = {
      ...run,
      status: 'paused' as const,
      can_continue: true,
      pause: {
        pause_id: rid,
        status: 'paused' as const,
        reason: 'user' as const,
        purpose: 'none' as const,
      },
    };
    await withTestDom({ url: 'http://web.test/conversations' }, async ({ dom }) => {
      const m1 = await dom.mount(
        createElement(TaskComposer, {
          botName,
          task: composerTask({
            selected,
            run: paused,
            async continuePaused() {
              events.push('continue');
            },
          }),
        }),
      );
      await act(async () =>
        m1.container
          .querySelector<HTMLButtonElement>('[data-testid="continue-paused-run"]')!
          .click(),
      );

      const m2 = await dom.mount(
        createElement(RunStatusPanel, {
          task: composerTask({
            selected,
            run: {
              ...run,
              status: 'suspended_approval',
              can_resume: true,
              waiting: { checkpoint_id: cid, invocation_id: rid, approval_id: receipt },
            },
            async resume() {
              events.push('resume');
            },
          }),
        }),
      );
      await act(async () =>
        m2.container.querySelector<HTMLButtonElement>('[data-testid="resume-run"]')!.click(),
      );

      const m3 = await dom.mount(
        createElement(TaskComposer, {
          botName,
          task: composerTask({
            selected,
            run: { ...run, status: 'running', can_pause: true },
            async pause() {
              events.push('pause');
            },
          }),
        }),
      );
      await act(async () =>
        m3.container.querySelector<HTMLButtonElement>('[data-testid="pause-reply"]')!.click(),
      );

      const m4 = await dom.mount(
        createElement(TaskComposer, {
          botName,
          task: composerTask({
            intent: 'reminder',
            setIntent(next) {
              events.push(`intent:${next}`);
            },
            async send() {
              events.push('send');
            },
          }),
        }),
      );
      await act(async () =>
        m4.container
          .querySelector<HTMLButtonElement>('button[aria-label="移除工具，返回普通对话"]')!
          .click(),
      );
      await act(async () => {
        m4.container
          .querySelector('form')!
          .dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
    });
    expect(events).toEqual(['continue', 'resume', 'pause', 'intent:chat', 'send']);
  });
});
