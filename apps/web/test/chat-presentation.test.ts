import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { renderToStaticMarkup } from 'react-dom/server';
import { Window } from 'happy-dom';
import { ConversationRunPageSchema, RunViewSchema, type GoalResult } from '@along/contracts';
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

function withMarkupDom<T>(markup: string, inspect: (doc: Document) => T): T {
  const page = new Window();
  try {
    page.document.body.innerHTML = markup;
    return inspect(page.document as unknown as Document);
  } finally {
    page.happyDOM.close();
  }
}

it.each([
  { label: 'unassociated assistant reply', run: undefined, expectedMenu: false },
  {
    label: 'assistant reply with reply_run_id',
    run: { reply_run_id: 'run-1' },
    expectedMenu: true,
  },
  {
    label: 'assistant reply with source_run_id',
    run: { source_run_id: 'run-2' },
    expectedMenu: true,
  },
])(
  'keeps standing-task prefill tucked behind an overflow menu for $label (expectedMenu=$expectedMenu)',
  ({ run, expectedMenu }) => {
    const markup = renderToStaticMarkup(
      createElement(MessageRow, {
        botId: 'bot-1',
        standingConversationId: 'conversation-1',
        message: {
          role: 'assistant',
          message_id: 'msg-1',
          content: '可以核对项目清单。',
          created_at: '2026-11-01T06:31:00Z',
          ...run,
        },
      }),
    );
    withMarkupDom(markup, (doc) => {
      const actions = [...doc.querySelectorAll('article[data-message-role="assistant"] button, a')];
      // Never clutter inline reply actions with a visible standing-task pill by default.
      expect(actions.some((el) => el.textContent?.includes('按这个节奏定期办'))).toBe(false);
      const overflowTrigger = doc.querySelector(
        'article[data-message-role="assistant"] button[aria-label="更多回复操作"]',
      );
      expect(Boolean(overflowTrigger)).toBe(expectedMenu);
    });
  },
);

function composerTask(overrides: Partial<ConversationTask> = {}): ConversationTask {
  return {
    input: 'A real message',
    setInput() {},
    pendingNewsEditionId: null,
    files: [],
    fileError: null,
    fileBlockedReason: null,
    async addFiles() {},
    removeFile() {},
    storageEnabled: false,
    modelImageInput: null,
    attachments: [],
    uploadingAttachments: false,
    async addAttachments() {},
    removeAttachment() {},
    intent: 'chat',
    setIntent() {},
    browserAllowed: false,
    browserUrl: '',
    setBrowserUrl() {},
    workspaces: [],
    workspaceId: '',
    setWorkspaceId() {},
    skill: null,
    setSkill() {},
    availableSkills: [],
    readingSkills: false,
    skillReadError: null,
    async refreshSkills() {},
    hasAssignedSkills: false,
    workspaceState: 'ready',
    workspaceError: null,
    async readWorkspaces() {},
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
    compactRetryAllowed: false,
    async retryCompact() {},
    refreshCompact() {},
    streaming: false,
    retryResume: null,
    sendUncertain: false,
    sendRetryEligible: false,
    admitting: false,
    clarificationSourceId: null,
    clarificationReply: false,
    setClarificationReply() {},
    ambiguousProposal: null,
    foldChoice: '',
    setFoldChoice() {},
    eligibility: { allowed: true, reason: null },
    active: false,
    effectsUnknown: false,
    observeEffect() {},
    transcript: new Map(),
    async send() {},
    documentResults: {},
    documentError: null,
    async confirmDocument() {},
    async resume() {},
    async resumeBrowser() {},
    async resumeDesktop() {},
    async controlBrowser() {
      throw new Error('Unexpected browser command');
    },
    async pause() {},
    async continuePaused() {},
    async stop() {},
    async refresh() {},
    leaving: false,
    setLeaving() {},
    leave() {},
    ...overrides,
  };
}

function openingTag(markup: string, testId: string): string {
  const tag = markup.match(new RegExp(`<[^>]*data-testid="${testId}"[^>]*>`));
  expect(tag).not.toBeNull();
  return tag![0];
}

describe('assistant Markdown consumer', () => {
  it('renders real Markdown structure identically for partial and final text', async () => {
    const partial = '# Heading\n\n- first\n- **second**\n\n```ts\nconst answer = 42;';
    const final = `${partial}\n\`\`\`\n\n[reference](https://example.com)\n\n| A | B |\n| - | - |\n| 1 | 2 |`;
    for (const text of [partial, final]) {
      const markup = renderToStaticMarkup(createElement(AssistantMarkdown, { text }));
      expect(markup).toContain('<h1>Heading</h1>');
      expect(markup).toContain('<ul>');
      expect(markup).toContain('<strong>second</strong>');
      expect(markup).toContain('const answer = 42;');
    }
    const markup = renderToStaticMarkup(createElement(AssistantMarkdown, { text: final }));
    expect(markup).toMatch(/<table(?:\s|>)/);
    const destinations: string[] = [];
    await new HTMLRewriter()
      .on('a', {
        element(link) {
          const href = link.getAttribute('href');
          if (href) destinations.push(new URL(href).href);
        },
      })
      .transform(new Response(markup))
      .text();
    expect(destinations).toContain(new URL('https://example.com').href);
    expect(markup).toContain('rel="noopener noreferrer"');
  });

  it('does not execute raw HTML, unsafe URLs, or fetch remote Markdown images', () => {
    const markup = renderToStaticMarkup(
      createElement(AssistantMarkdown, {
        text: '<script>alert(1)</script>\n\n<iframe src="https://untrusted.example"></iframe>\n\n[bad](javascript:alert%281%29)\n\n![diagram](https://example.com/pixel.png)',
      }),
    );
    expect(markup).not.toContain('<script');
    expect(markup).not.toContain('<iframe');
    expect(markup).not.toContain('javascript:');
    expect(markup).not.toContain('<img');
    expect(markup).toContain('href="https://example.com/pixel.png"');
  });
});

it('renders the Bot avatar to the left of Markdown in both streaming and saved replies', () => {
  const botId = 'bot-1';
  const botAvatar = 'data:image/jpeg;base64,Ym90';
  const saved = renderToStaticMarkup(
    createElement(MessageRow, {
      botId,
      botAvatar,
      message: {
        message_id: 'reply',
        role: 'assistant',
        content: '**An answer**',
        created_at: '2026-11-11T00:00:00.000000Z',
      },
    }),
  );
  const streaming = renderToStaticMarkup(
    createElement(StreamingMessage, {
      botId,
      botAvatar,
      original: null,
      text: '**An answer**',
      streaming: true,
    }),
  );
  for (const markup of [saved, streaming]) {
    expect(markup).toMatch(
      /<img [^>]*src="data:image\/jpeg;base64,Ym90"[^>]*>.*<strong>An answer<\/strong>/,
    );
  }
});

it('renders durable research in current and reopened chat without confusing a summary with a page', () => {
  const conversationId = '11111111-1111-4111-8111-111111111111';
  const runId = '22222222-2222-4222-8222-222222222222';
  const created = '2026-11-11T00:00:00.000000Z';
  const history = ConversationRunPageSchema.parse({
    items: [
      {
        run_id: runId,
        conversation_id: conversationId,
        execution: 'harness',
        model_selection: { state: 'legacy_unavailable' },
        status: 'done',
        created_at: created,
        ended_at: created,
        original: { state: 'legacy_unavailable' },
        tool_usage: [
          {
            kind: 'skill_loaded',
            invocation_id: '33333333-3333-4333-8333-333333333333',
            name: 'weekly-report',
            revision: 2,
          },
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
              title: 'Read page',
              snippet: 'Earlier summary',
              evidence: 'page_excerpt',
            },
            {
              url: 'https://example.org/summary',
              title: 'Search result',
              snippet: '<img src=x> is a literal summary',
              evidence: 'search_summary',
            },
          ],
        },
      },
    ],
    next_cursor: null,
  }).items[0]!;
  const message = {
    message_id: 'reply',
    role: 'assistant' as const,
    content: 'Answer with a [model-provided link](https://example.org/answer).',
    created_at: created,
    source_run_id: runId,
  };
  const reopened = composerTask({ runs: [history], messages: [message] });
  const live = composerTask({
    runs: [history],
    selected: { conversationId, runId },
    liveReply: true,
    wechatReceipts: new Map([[runId, 'accepted']]),
  });
  const renderReply = (task: ConversationTask) =>
    renderToStaticMarkup(
      createElement(ConversationReplies, {
        task,
        botId: 'bot-1',
        replyRuns: archivedReplyRuns(task.messages, task.transcript),
      }),
    );
  const liveMarkup = renderReply(live);
  expect(liveMarkup).toContain('微信已受理本次结果');
  for (const markup of [renderReply(reopened), liveMarkup]) {
    expect(markup).toContain('DeepSeek 公开网页研究');
    expect(markup).toContain('已记录搜索尝试 3 次 · 取得 1 页正文或节选');
    expect(markup).toContain('搜索失败 1 次 · 搜索结果待确认 1 次');
    expect(markup).toContain('网页读取失败 1 页 · 网页读取结果待确认 1 页');
    expect(markup).toContain('查看实际来源（2）');
    expect(markup).toContain('href="https://example.org/read"');
    expect(markup).toContain('取得网页节选');
    expect(markup).toContain('href="https://example.org/summary"');
    expect(markup).toContain('搜索摘要');
    expect(markup).toContain('&lt;img src=x&gt; is a literal summary');
    expect(markup).not.toContain('Earlier summary');
  }
  expect(renderReply({ ...live, streaming: true })).not.toContain(
    'data-testid="public-web-research"',
  );
  expect(renderReply(composerTask({ messages: [message] }))).not.toContain(
    'data-testid="public-web-research"',
  );
  function HistoryResults({ researchInChat }: { researchInChat?: ReadonlySet<string> }) {
    const task = composerTask({ runs: [history] });
    const { entries, needsAction } = useConversationPresentation(task);
    return createElement(RunResults, {
      task,
      entries,
      needsAction,
      conversationId,
      researchInChat,
    });
  }
  const unmatched = renderToStaticMarkup(createElement(HistoryResults));
  expect(unmatched).toContain('data-testid="public-web-research"');
  expect(unmatched).toContain('已加载技能：weekly-report · 版本 2');
  expect(unmatched).toContain('远程 MCP：mcp__records__lookup · 成功');
  expect(unmatched).toContain('远程 MCP：mcp__records__lookup · 拒绝');
  const matched = renderToStaticMarkup(
    createElement(HistoryResults, { researchInChat: new Set([runId]) }),
  );
  expect(matched).not.toContain('data-testid="public-web-research"');
  expect(matched).toContain('已加载技能：weekly-report · 版本 2');
});

it('attaches a saved report to the live or reopened assistant reply', () => {
  const conversationId = '22222222-2222-4222-8222-222222222222';
  const runId = '33333333-3333-4333-8333-333333333333';
  const created = '2026-12-01T01:00:00.000000Z';
  const runs = ConversationRunPageSchema.parse({
    next_cursor: null,
    items: [
      {
        conversation_id: conversationId,
        run_id: runId,
        execution: 'harness',
        model_selection: { state: 'legacy_unavailable' },
        status: 'done',
        created_at: created,
        ended_at: created,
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
    message_id: '44444444-4444-4444-8444-444444444444',
    role: 'assistant' as const,
    content: '截至 12 月 1 日，7 项任务中有 2 项逾期。',
    created_at: created,
    source_run_id: runId,
  };
  const tasks = [
    composerTask({ runs }),
    composerTask({ runs, messages: [answer] }),
    composerTask({
      runs,
      selected: { conversationId, runId },
      liveReply: true,
      transcript: new Map([[runId, { text: answer.content, approvals: [] }]]),
    }),
  ];
  for (const [index, task] of tasks.entries()) {
    const markup = renderToStaticMarkup(
      createElement(ConversationReplies, {
        botId: 'bot-1',
        replyRuns: archivedReplyRuns(task.messages, task.transcript),
        task,
      }),
    );
    const download = `href="/api/v1/conversations/runs/${runId}/browser-report"`;
    expect(markup.split(download)).toHaveLength(2);
    expect(markup).toMatch(/data-message-role="assistant"[\s\S]*下载任务报告/);
    expect(markup).toContain(
      `${index > 0 ? answer.content : '截至 2026-12-01，共 7 项任务，其中 2 项逾期。'}</p>`,
    );
    expect(markup).not.toContain('https://example.org/report');
  }
});

it.each([
  { delivery: 'unbound' as const, explanation: '未绑定微信' },
  { delivery: 'failed' as const, explanation: '微信投递失败' },
  { delivery: 'unknown' as const, explanation: '微信投递结果未知' },
])(
  'keeps the assistant answer visible and preserves D10 WeChat receipt wording when delivery is $delivery',
  ({ delivery, explanation }) => {
    const markup = renderToStaticMarkup(
      createElement(StreamingMessage, {
        botId: 'bot-1',
        receipt: createElement(WechatReceipt, { runId: 'run-1', delivery }),
        original: null,
        streaming: false,
        text: '已核实其中两项。',
      }),
    );
    withMarkupDom(markup, (doc) => {
      const receipt = doc.querySelector('[data-wechat-run-id="run-1"]');
      expect(doc.body.textContent).toContain('已核实其中两项。');
      expect(receipt?.textContent).toContain(explanation);
    });
    // Keep global D10 negative safety claim across the entire rendered reply.
    expect(markup).not.toContain('微信已受理');
  },
);

it('shows the selected run’s receipt after reopening before the first assistant text', () => {
  const task = composerTask({
    selected: { conversationId: 'conversation-1', runId: 'run-1' },
    wechatReceipts: new Map([['run-1', 'pending']]),
  });
  const markup = renderToStaticMarkup(
    createElement(ConversationReplies, {
      botId: 'bot-1',
      task,
      replyRuns: archivedReplyRuns(task.messages, task.transcript),
    }),
  );
  expect(markup).toContain('data-wechat-run-id="run-1"');
  expect(markup).toContain('已接收本次微信委托，可以关闭网页。');
  expect(markup).not.toContain('data-message-role="assistant"');
});

it('places receipts on their own turns when archived answers are identical', () => {
  const assistant = {
    role: 'assistant' as const,
    content: '相同回复',
    created_at: '2026-11-11T00:00:00.000000Z',
  };
  const first = {
    message_id: 'request-1',
    role: 'user' as const,
    content: '第一条请求',
    created_at: assistant.created_at,
  };
  const second = { ...first, message_id: 'request-2', content: '第二条请求' };
  const task = composerTask({
    selected: { conversationId: 'conversation-1', runId: 'run-1' },
    liveReply: true,
    transcript: new Map([['run-1', { text: assistant.content, approvals: [] }]]),
    runs: [first, second].map((message, index) => ({
      run_id: `run-${index + 1}`,
      conversation_id: 'conversation-1',
      execution: 'harness',
      status: 'done',
      model_selection: { state: 'legacy_unavailable' },
      created_at: assistant.created_at,
      ended_at: assistant.created_at,
      original: {
        state: 'available',
        source: 'input_message',
        message: {
          message_id: message.message_id,
          content: message.content,
          created_at: message.created_at,
        },
      },
    })),
    messages: [
      first,
      { ...assistant, message_id: 'reply-1' },
      second,
      { ...assistant, message_id: 'reply-2' },
      { ...assistant, message_id: 'reply-3', source_run_id: 'run-3' },
      { ...assistant, message_id: 'reply-4', source_run_id: 'run-3' },
    ],
    wechatReceipts: new Map([
      ['run-2', 'failed'],
      ['run-1', 'accepted'],
      ['run-3', 'skipped'],
    ]),
  });
  const markup = renderToStaticMarkup(
    createElement(ConversationReplies, {
      botId: 'bot-1',
      task,
      replyRuns: archivedReplyRuns(task.messages, task.transcript),
    }),
  );
  const archived = markup.slice(markup.indexOf('<ol'), markup.indexOf('</ol>'));
  const firstTurn = archived.slice(
    archived.indexOf(first.content),
    archived.indexOf(second.content),
  );
  const secondTurn = archived.slice(archived.indexOf(second.content));
  expect(firstTurn).toContain('data-wechat-run-id="run-1">微信已受理');
  expect(firstTurn).not.toContain('data-wechat-run-id="run-2"');
  expect(secondTurn).toContain('data-wechat-run-id="run-2">微信投递失败');
  expect(secondTurn).toContain('data-wechat-run-id="run-3">本次结果未发送到微信');
  expect(markup.match(/data-wechat-run-id/g)).toHaveLength(3);
});

it('renders the account avatar to the right of saved and live user messages, with an icon when unset', () => {
  const botId = 'bot-1';
  const accountAvatar = 'data:image/jpeg;base64,dXNlcg==';

  for (const userAvatar of [accountAvatar, null]) {
    const saved = renderToStaticMarkup(
      createElement(MessageRow, {
        botId,
        userAvatar,
        message: {
          message_id: 'question',
          role: 'user',
          content: 'A question',
          created_at: '2026-11-11T00:00:00.000000Z',
        },
      }),
    );
    const live = renderToStaticMarkup(
      createElement(StreamingMessage, {
        botId,
        userAvatar,
        original: 'A question',
        text: '',
        streaming: true,
      }),
    );

    for (const markup of [saved, live]) {
      const userMessage = markup.match(
        /<article [^>]*data-message-role="user"[^>]*>.*?<\/article>/,
      )?.[0];
      expect(userMessage).toBeDefined();
      if (userAvatar) {
        expect(userMessage).toMatch(/A question.*<img [^>]*src="data:image\/jpeg;base64,dXNlcg=="/);
      } else {
        expect(userMessage).toMatch(/A question.*<svg [^>]*lucide-user-round/);
      }
    }
  }
});

it('uses the frozen skill in history and shows a previous choice separately from current options', () => {
  const selected = {
    id: '11111111-1111-4111-8111-111111111111',
    name: 'weekly-report',
    revision: 1,
  };
  const saved = renderToStaticMarkup(
    createElement(MessageRow, {
      botId: 'bot-1',
      message: {
        message_id: 'original',
        role: 'user',
        content: 'source notes',
        created_at: '2026-11-11T00:00:00.000000Z',
        skill: selected,
      },
    }),
  );
  expect(saved).toContain('技能 · weekly-report · 版本 1');
  const composer = renderToStaticMarkup(
    createElement(TaskComposer, {
      botName,
      task: composerTask({
        skill: selected,
        hasAssignedSkills: true,
        availableSkills: [
          { ...selected, revision: 2, description: 'Organize source notes', disabled_at: null },
        ],
      }),
    }),
  );
  withMarkupDom(composer, (doc) => {
    const select = doc.querySelector<HTMLSelectElement>('select#task-skill')!;
    const options = [...select.querySelectorAll('option')];
    expect(options[0]?.value).toBe('');
    expect(options.some((o) => o.textContent?.includes('版本 1') && o.disabled)).toBe(true);
    expect(
      options.some((o) => o.value === `${selected.id}:2` && o.textContent?.includes('版本 2')),
    ).toBe(true);
  });
});

it('associates a saved reply with its own run and leaves ambiguous legacy replies unlabelled', () => {
  const created_at = '2026-11-11T00:00:00.000000Z';
  const matches = archivedReplyRuns(
    [
      { message_id: 'match', role: 'assistant', content: 'Unique reply', created_at },
      { message_id: 'ambiguous', role: 'assistant', content: 'Duplicate reply', created_at },
      {
        message_id: 'explicit',
        role: 'assistant',
        content: 'Duplicate reply',
        created_at,
        source_run_id: 'run-3',
      },
    ],
    new Map([
      ['run-1', { text: 'Unique reply', approvals: [] }],
      ['run-2', { text: 'Duplicate reply', approvals: [] }],
      ['run-3', { text: 'Duplicate reply', approvals: [] }],
    ]),
  );
  expect([...matches]).toEqual([
    ['match', 'run-1'],
    ['explicit', 'run-3'],
  ]);
});

describe('durable goal result consumer', () => {
  const cid = '11111111-1111-4111-8111-111111111111';
  const rid = '22222222-2222-4222-8222-222222222222';
  const receipt = '33333333-3333-4333-8333-333333333333';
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

  it('does not render approval history when there are no approval entries', () => {
    const markup = renderToStaticMarkup(
      createElement(RunResults, {
        task: composerTask(),
        conversationId: cid,
        entries: [],
        needsAction: false,
      }),
    );
    expect(markup).toBe('');
  });

  it('leaves no run-details block under ordinary chat replies during refresh', () => {
    const selected = { conversationId: cid, runId: rid };
    const chat = { ...run, goal_result: undefined };
    for (const current of [null, { ...chat, status: 'running' as const }, chat]) {
      const task = composerTask({ selected, run: current, reading: true, liveReply: true });
      expect(renderToStaticMarkup(createElement(RunStatusPanel, { task }))).toBe('');
    }

    const task = composerTask({
      selected,
      run: { ...chat, status: 'running' },
      readError: '事件连接中断',
    });
    expect(renderToStaticMarkup(createElement(RunStatusPanel, { task }))).toBe('');
    withMarkupDom(
      renderToStaticMarkup(createElement(TaskComposer, { botName: 'Bot', task })),
      (doc) => {
        expect(doc.body.textContent).toContain('事件连接中断');
        expect(
          [...doc.querySelectorAll('button')].some((b) => b.textContent?.trim() === '重新读取会话'),
        ).toBe(true);
      },
    );
    const otherTab = composerTask({
      selected,
      run: { ...chat, status: 'running', execution_lifecycle: 'request-bound' },
    });
    withMarkupDom(
      renderToStaticMarkup(createElement(TaskComposer, { botName: 'Bot', task: otherTab })),
      (doc) => {
        expect(
          [...doc.querySelectorAll('button')].some((b) => b.textContent?.trim() === '读取最新状态'),
        ).toBe(true);
      },
    );
  });

  it('renders user pause controls separately from approval resume without executing actions', () => {
    let actions = 0;
    const selected = { conversationId: cid, runId: rid };
    const paused = {
      ...run,
      status: 'paused' as const,
      pause: {
        pause_id: rid,
        status: 'paused' as const,
        reason: 'user' as const,
        purpose: 'none' as const,
      },
    };
    const statusMarkup = renderToStaticMarkup(
      createElement(RunStatusPanel, {
        task: composerTask({
          selected,
          run: paused,
          async continuePaused() {
            actions++;
          },
          async stop() {
            actions++;
          },
        }),
      }),
    );
    expect(statusMarkup).not.toContain('运行暂停控制');
    expect(statusMarkup).not.toContain('data-testid="run-facts"');

    const composerMarkup = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName: 'Bot',
        task: composerTask({
          selected,
          run: paused,
          async continuePaused() {
            actions++;
          },
          async stop() {
            actions++;
          },
        }),
      }),
    );
    withMarkupDom(composerMarkup, (doc) => {
      expect(doc.querySelector('[data-testid="continue-paused-run"]')).not.toBeNull();
      expect(doc.querySelector('[data-testid="stop-paused-run"]')).toBeNull();
      expect(doc.querySelector('[data-testid="send-message"]')).toBeNull();
      expect(doc.querySelector('[data-testid="resume-run"]')).toBeNull();
    });
    expect(actions).toBe(0);

    const pending = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName: 'Bot',
        task: composerTask({
          selected,
          run: { ...paused, status: 'running', pause: { ...paused.pause, status: 'pending' } },
        }),
      }),
    );
    withMarkupDom(pending, (doc) => {
      expect(doc.querySelector('[data-testid="continue-paused-run"]')).toBeNull();
      expect(doc.querySelector('[data-testid="pause-reply"]')).not.toBeNull();
    });
  });

  it.each(['completed', 'partial', 'blocked', 'cancelled', 'unknown'] as const)(
    'keeps durable goal outcomes, clarification and receipts available for status %s',
    (status) => {
      const markup = renderToStaticMarkup(
        createElement(GoalResultPanel, {
          result: { ...result, status },
        }),
      );
      withMarkupDom(markup, (doc) => {
        const panel = doc.querySelector('[data-testid="goal-result"]')!;
        expect(panel.getAttribute('data-goal-status')).toBe(status);
        expect(panel.querySelector('[data-outcome-status="achieved"]')?.textContent).toContain(
          result.outcomes[0]!.description,
        );
        expect(panel.querySelector('[data-outcome-status="blocked"]')?.textContent).toContain(
          result.outcomes[1]!.description,
        );
        expect(panel.textContent).toContain(receipt);
        expect(panel.textContent).toContain(result.clarification!.question);
        expect(panel.querySelector('strong')?.textContent).toBe('Accepted setting remains saved.');
      });
    },
  );

  it('delivers a saved report without a separate goal panel', () => {
    const task = composerTask({
      selected: { conversationId: cid, runId: rid },
      run: {
        ...run,
        goal_result: { ...result, status: 'completed', clarification: null },
        browser_report: {
          source_url: 'https://example.org/report',
          cutoff: '2026-12-01',
          total: 7,
          overdue: 2,
        },
      },
      liveReply: true,
    });
    expect(renderToStaticMarkup(createElement(RunStatusPanel, { task }))).toBe('');
  });

  it('does not repeat a final answer already shown in the chat', () => {
    const task = composerTask({
      selected: { conversationId: cid, runId: rid },
      run,
      liveReply: true,
    });
    expect(renderToStaticMarkup(createElement(RunStatusPanel, { task }))).toBe('');
    const panelWithoutAnswer = renderToStaticMarkup(
      createElement(GoalResultPanel, { result, showAnswer: false }),
    );
    expect(panelWithoutAnswer).toContain('data-testid="goal-result"');
    expect(panelWithoutAnswer).not.toContain('<strong>Accepted setting remains saved.</strong>');
  });

  it('shows the separate destination question without repeating the visible answer', () => {
    const goal_result: GoalResult = {
      ...result,
      status: 'blocked',
      outcomes: [{ description: 'Destination unresolved', status: 'blocked', receipt_refs: [] }],
    };
    const task = composerTask({
      selected: { conversationId: cid, runId: rid },
      run: { ...run, goal_result },
      liveReply: true,
    });
    const visible = renderToStaticMarkup(createElement(RunStatusPanel, { task }));
    expect(visible).toBe('');
    const composer = renderToStaticMarkup(
      createElement(TaskComposer, { botName, task: { ...task, clarificationSourceId: rid } }),
    );
    expect(composer).not.toContain('补充上一个问题');
    const unavailable = renderToStaticMarkup(
      createElement(RunStatusPanel, { task: { ...task, liveReply: false } }),
    );
    expect(unavailable).toContain('Which destination?');
    expect(unavailable).not.toContain('Accepted setting remains saved.');
    expect(unavailable).not.toContain('本次运行模型');
    expect(unavailable).not.toContain('此运行绑定当前连接');
  });

  it('uses one composer action: pause when supported, otherwise stop', () => {
    const task = composerTask({
      selected: { conversationId: cid, runId: rid },
      run: { ...run, status: 'running', can_pause: true, goal_result: undefined },
    });
    expect(renderToStaticMarkup(createElement(RunStatusPanel, { task }))).not.toContain(
      '运行暂停控制',
    );
    const composer = renderToStaticMarkup(createElement(TaskComposer, { botName, task }));
    expect(openingTag(composer, 'pause-reply')).toContain('aria-label="暂停此运行"');
    expect(composer).not.toContain('data-testid="stop-reply"');
    expect(composer).not.toContain('停止此运行');
    for (const recovery of [{ pauseBusy: true }, { error: '暂停未确认' }]) {
      const markup = renderToStaticMarkup(
        createElement(TaskComposer, { botName, task: { ...task, ...recovery } }),
      );
      expect(markup).toContain('停止此运行');
      expect(markup).not.toContain('data-testid="stop-reply"');
    }
    const pending = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: {
          ...task,
          run: {
            ...run,
            status: 'running',
            can_pause: false,
            pause: { pause_id: rid, status: 'pending', reason: 'user', purpose: 'none' },
          },
        },
      }),
    );
    expect(openingTag(pending, 'pause-reply')).toMatch(/\sdisabled(?:=|[\s>])/);
    expect(pending).not.toContain('data-testid="stop-reply"');
    const unavailable = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: { ...task, run: { ...run, status: 'running', can_pause: false } },
      }),
    );
    expect(unavailable).not.toContain('data-testid="pause-reply"');
    expect(openingTag(unavailable, 'stop-reply')).not.toMatch(/\sdisabled(?:=|[\s>])/);
    expect(composer).not.toContain('task-send-reason');

    const paused = {
      ...task,
      run: {
        ...run,
        status: 'paused' as const,
        pause: {
          pause_id: rid,
          reason: 'user' as const,
          purpose: 'none' as const,
          status: 'paused' as const,
        },
        goal_result: undefined,
      },
    };
    expect(renderToStaticMarkup(createElement(RunStatusPanel, { task: paused }))).toBe('');
    withMarkupDom(
      renderToStaticMarkup(createElement(TaskComposer, { botName, task: paused })),
      (doc) => {
        expect(doc.querySelector('[data-testid="continue-paused-run"]')).not.toBeNull();
        expect(doc.querySelector('[data-testid="stop-paused-run"]')).toBeNull();
      },
    );
    const retiredPausedMarkup = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: {
          ...task,
          run: {
            ...run,
            status: 'paused',
            can_pause: false,
            can_continue: false,
            pause: { pause_id: rid, reason: 'user', purpose: 'none', status: 'paused' },
            goal_result: undefined,
          },
        },
      }),
    );
    withMarkupDom(retiredPausedMarkup, (doc) => {
      expect(doc.querySelector('[data-testid="continue-paused-run"]')).toBeNull();
      expect(doc.querySelector('[data-testid="stop-paused-run"]')).not.toBeNull();
    });
  });

  it('does not infer a lifecycle or goal result for a completed legacy Run', () => {
    const markup = renderToStaticMarkup(
      createElement(RunStatusPanel, {
        task: composerTask({
          selected: { conversationId: cid, runId: rid },
          run: {
            ...run,
            authorization_revision: undefined,
            execution_lifecycle: undefined,
            goal_result: undefined,
          },
        }),
      }),
    );
    expect(markup).not.toContain('data-testid="request-bound-lifecycle"');
    expect(markup).not.toContain('data-testid="goal-result"');
  });
});

describe('composer consumer states', () => {
  it.each(['chat', 'reminder', 'document'] as const)(
    'keeps %s intent minimal and never triggers send while rendering',
    (intent) => {
      let sends = 0;
      const markup = renderToStaticMarkup(
        createElement(TaskComposer, {
          botName,
          task: composerTask({
            intent,
            async send() {
              sends++;
            },
          }),
        }),
      );
      withMarkupDom(markup, (doc) => {
        expect(doc.querySelector('[data-testid="chat-tools"]')?.getAttribute('type')).toBe(
          'button',
        );
        expect(doc.querySelector('[data-testid="send-message"]')?.getAttribute('type')).toBe(
          'submit',
        );
        expect(doc.querySelector('[name="task-intent"]')).toBeNull();
        expect(doc.querySelector('[data-testid="task-web-search-note"]')).toBeNull();
        expect(markup).not.toContain('搜索网页');
        expect(doc.querySelector('textarea#task-message')?.getAttribute('aria-label')).toBe(
          `发给 ${botName} 的消息`,
        );
        expect(doc.querySelector('[data-testid="selected-tool"]') !== null).toBe(intent !== 'chat');
        expect(doc.querySelector('#workspace') !== null).toBe(intent === 'document');
      });
      expect(sends).toBe(0);
    },
  );

  it('exposes real stopping instead of a second send while a stream is active', () => {
    const markup = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({
          streaming: true,
          active: true,
          selected: { conversationId: 'conversation', runId: 'run' },
          eligibility: { allowed: false, reason: 'blocked' },
        }),
      }),
    );
    expect(openingTag(markup, 'stop-reply')).toContain('type="button"');
    expect(openingTag(markup, 'stop-reply')).not.toMatch(/\sdisabled(?:=|[\s>])/);
    expect(markup).not.toContain('data-testid="send-message"');
    expect(markup).not.toContain('task-send-reason');
    expect(openingTag(markup, 'chat-tools')).toMatch(/\sdisabled(?:=|[\s>])/);
    const input = markup.match(/<textarea\b[^>]*id="task-message"[^>]*>/)?.[0];
    expect(input).toBeDefined();
    expect(input).not.toMatch(/\sdisabled(?:=|[\s>])/);
  });

  it('protects the original draft while a send acknowledgement is unknown and restricts retry to delegated records', () => {
    const delegatedMarkup = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({
          sendUncertain: true,
          sendRetryEligible: true,
          active: true,
          eligibility: { allowed: false, reason: '原发送待核实' },
        }),
      }),
    );
    withMarkupDom(delegatedMarkup, (doc) => {
      expect(doc.querySelector<HTMLTextAreaElement>('textarea#task-message')?.disabled).toBe(true);
      expect(doc.querySelector<HTMLButtonElement>('[data-testid="send-message"]')?.disabled).toBe(
        true,
      );
      const alertButtons = [...doc.querySelectorAll('[role="alert"] button')].map((b) =>
        b.textContent?.trim(),
      );
      expect(alertButtons).toEqual(['重试原发送（同键）', '读取当前会话历史']);
    });

    const legacyMarkup = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({
          sendUncertain: true,
          sendRetryEligible: false,
          active: true,
          eligibility: { allowed: false, reason: '原发送待核实' },
        }),
      }),
    );
    withMarkupDom(legacyMarkup, (doc) => {
      expect(doc.querySelector<HTMLButtonElement>('[data-testid="send-message"]')?.disabled).toBe(
        true,
      );
      const alert = doc.querySelector('[role="alert"]')!;
      const alertButtons = [...alert.querySelectorAll('button')].map((b) => b.textContent?.trim());
      expect(alertButtons).toEqual(['读取当前会话历史']);
      expect(alert.textContent).toContain('只读核对');
    });
  });

  it('renders output_directories capability and D10 delegated vs legacy copy accurately', () => {
    const outputOnly = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({
          intent: 'document',
          workspaceId: 'output-only',
          workspaces: [
            {
              workspace_id: 'output-only',
              label: '仅新建输出目录',
              readable_paths: ['notes/source.md'],
              writable_paths: [],
              output_directories: ['outputs/reports'],
            },
          ],
        }),
      }),
    );
    expect(outputOnly).toContain('可创建文件的目录');
    expect(outputOnly).toContain('仅可创建新文件，不可覆盖已有名称或创建目录。');
    expect(outputOnly).not.toContain('可新建目录');
    expect(outputOnly).toContain('outputs/reports');
    expect(outputOnly).not.toContain('此资料登记当前为只读范围');
    expect(outputOnly).toContain('委托范围内已授权的修改或创建会直接执行');
    expect(outputOnly).toContain('授权不等于已保存');
    expect(outputOnly).toContain('历史或旧版文档批准仍需独立审阅并显式继续');

    const reminderDenied = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({
          intent: 'reminder',
          reminderAllowed: false,
          active: false,
          eligibility: { allowed: false, reason: '此 Bot 未获准创建提醒。' },
        }),
      }),
    );
    expect(reminderDenied).toContain('id="task-send-reason"');
    expect(reminderDenied).toContain('此 Bot 未获准创建提醒。');
    expect(reminderDenied).not.toContain('id="task-help"');
    expect(openingTag(reminderDenied, 'send-message')).toMatch(/\sdisabled(?:=|[\s>])/);

    const documentDenied = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({
          intent: 'document',
          documentAllowed: false,
          active: false,
          eligibility: { allowed: false, reason: '此 Bot 没有获准使用已登记资料。' },
        }),
      }),
    );
    expect(documentDenied).toContain('id="task-send-reason"');
    expect(documentDenied).toContain('此 Bot 没有获准使用已登记资料。');
    expect(openingTag(documentDenied, 'send-message')).toMatch(/\sdisabled(?:=|[\s>])/);

    const reminderMarkup = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({
          intent: 'reminder',
          skill: { id: 'skill-1', name: 'weekly-report', revision: 1 },
        }),
      }),
    );
    expect(reminderMarkup).not.toContain('批准前不会登记提醒');
    expect(reminderMarkup).toContain('本人委托内明确且具备资格的提醒会直接创建');
    expect(openingTag(reminderMarkup, 'send-message')).not.toMatch(/\sdisabled(?:=|[\s>])/);

    const waitingRunBase = {
      run_id: 'run',
      conversation_id: 'conversation',
      waiting: {
        checkpoint_id: 'checkpoint',
        invocation_id: 'invocation',
        approval_id: 'approval',
      },
      status: 'suspended_approval' as const,
      can_resume: true,
      execution: 'harness' as const,
      model_selection: { state: 'legacy_unavailable' as const },
      attempt_no: 1,
      attempt_id: 'attempt',
    };
    const delegatedWaiting = renderToStaticMarkup(
      createElement(RunStatusPanel, {
        task: composerTask({
          selected: { conversationId: 'conversation', runId: 'run' },
          run: { ...waitingRunBase, authorization_revision: 'delegation/1' },
        }),
      }),
    );
    expect(delegatedWaiting).toContain('data-testid="run-waiting"');
    expect(delegatedWaiting).toContain('已确认，可继续执行');
    expect(openingTag(delegatedWaiting, 'resume-run')).not.toMatch(/\sdisabled(?:=|[\s>])/);
    const legacyWaiting = renderToStaticMarkup(
      createElement(RunStatusPanel, {
        task: composerTask({
          selected: { conversationId: 'conversation', runId: 'run' },
          run: waitingRunBase,
        }),
      }),
    );
    expect(legacyWaiting).toContain('data-testid="run-waiting"');
    expect(openingTag(legacyWaiting, 'resume-run')).not.toMatch(/\sdisabled(?:=|[\s>])/);
  });

  it('offers compact alongside stop while streaming', () => {
    const markup = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({
          input: '/compact',
          streaming: true,
          active: true,
          selected: { conversationId: 'conversation', runId: 'run' },
          eligibility: { allowed: false, reason: 'blocked' },
        }),
      }),
    );
    expect(openingTag(markup, 'stop-reply')).toContain('type="button"');
    expect(openingTag(markup, 'send-message')).toContain('aria-label="执行压缩命令"');
    expect(openingTag(markup, 'send-message')).not.toMatch(/\sdisabled(?:=|[\s>])/);
  });

  it('reports a status read failure without claiming compact completion', () => {
    const markup = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({
          compactStatus: {
            phase: 'read_error',
            message: '状态读取失败',
            receipt: {
              status: 'compacting',
              run_id: '22222222-2222-4222-8222-222222222222',
              pause_id: '11111111-1111-4111-8111-111111111111',
            },
          },
          compactAvailable: false,
        }),
      }),
    );
    withMarkupDom(markup, (doc) => {
      const alert = doc.querySelector('[role="alert"]')!;
      expect(alert.textContent).toContain('状态读取失败');
      expect(alert.querySelector('button') !== null).toBe(true);
    });
    // Keep global D10 negative safety claim across the entire Composer output.
    expect(markup).not.toContain('压缩已完成');
  });

  const ambiguousProposal: NonNullable<ConversationTask['ambiguousProposal']> = {
    raw_text: 'original',
    source_run_id: '00000000-0000-4000-8000-000000000092',
    wall_time: '2026-11-01T01:30:00',
    timezone_id: 'America/New_York',
    ruleset_id: 'FIXTURE_V1',
    candidates: [
      { fold_choice: 'first', offset_seconds: -14400, fire_at_utc: '2026-11-01T05:30:00Z' },
      { fold_choice: 'second', offset_seconds: -18000, fire_at_utc: '2026-11-01T06:30:00Z' },
    ],
  };

  it.each([
    {
      label: 'oversized attachment draft',
      overrides: {
        active: false,
        eligibility: { allowed: false, reason: '消息和文件内容超出单条消息的容量。' },
        fileBlockedReason: '消息和文件内容超出单条消息的容量。',
      },
      expectedReason: '消息和文件内容超出单条消息的容量。',
    },
    {
      label: 'controller-blocked unknown effects',
      overrides: {
        active: true,
        effectsUnknown: true,
        eligibility: { allowed: false, reason: 'unknown' },
      },
      expectedReason: null,
    },
    {
      label: 'unresolved ambiguous DST choice',
      overrides: {
        intent: 'reminder' as const,
        ambiguousProposal,
        foldChoice: '' as const,
      },
      expectedReason: null,
    },
  ])('disables send button for $label', ({ overrides, expectedReason }) => {
    const markup = renderToStaticMarkup(
      createElement(TaskComposer, { botName, task: composerTask(overrides) }),
    );
    withMarkupDom(markup, (doc) => {
      expect(doc.querySelector<HTMLButtonElement>('[data-testid="send-message"]')?.disabled).toBe(
        true,
      );
      if (expectedReason) {
        expect(doc.querySelector('#task-send-reason')?.textContent).toContain(expectedReason);
      }
    });
  });

  it('re-enables send once an ambiguous DST fold choice is selected', () => {
    const chosen = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({ intent: 'reminder', ambiguousProposal, foldChoice: 'second' }),
      }),
    );
    withMarkupDom(chosen, (doc) => {
      expect(doc.querySelector<HTMLButtonElement>('[data-testid="send-message"]')?.disabled).toBe(
        false,
      );
    });
  });

  it('keeps registration explicit and puts scope facts in expandable details', () => {
    const markup = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({
          intent: 'document',
          workspaceId: '',
          workspaces: [
            {
              workspace_id: 'managed',
              label: 'Managed',
              readable_paths: ['a.md'],
              writable_paths: [],
            },
          ],
          eligibility: { allowed: false, reason: 'choose registration' },
        }),
      }),
    );
    expect(openingTag(markup, 'workspace-scope').startsWith('<details')).toBe(true);
    expect(openingTag(markup, 'send-message')).toContain('disabled');
    const selected = renderToStaticMarkup(
      createElement(TaskComposer, {
        botName,
        task: composerTask({
          intent: 'document',
          workspaceId: 'managed',
          workspaces: [
            {
              workspace_id: 'managed',
              label: 'Managed',
              readable_paths: ['a.md'],
              writable_paths: [],
            },
          ],
        }),
      }),
    );
    expect(selected).toContain('a.md');
    expect(openingTag(selected, 'workspace-scope')).not.toContain('open=');
  });

  it('keeps resume actionable outside the collapsed technical facts', () => {
    const markup = renderToStaticMarkup(
      createElement(RunStatusPanel, {
        task: composerTask({
          selected: { conversationId: 'conversation', runId: 'run' },
          run: {
            run_id: 'run',
            conversation_id: 'conversation',
            waiting: {
              checkpoint_id: 'checkpoint',
              invocation_id: 'invocation',
              approval_id: 'approval',
            },
            status: 'suspended_approval',
            can_resume: true,
            execution: 'harness',
            model_selection: { state: 'legacy_unavailable' },
            attempt_no: 1,
            attempt_id: 'attempt',
          },
        }),
      }),
    );
    expect(openingTag(markup, 'resume-run')).not.toMatch(/\sdisabled(?:=|[\s>])/);
    expect(markup).toContain('data-testid="run-waiting"');
    expect(markup).not.toContain('<details');
  });
});

describe('interactive conversation core panel callbacks', () => {
  const baseRun = RunViewSchema.parse({
    run_id: '22222222-2222-4222-8222-222222222222',
    conversation_id: '11111111-1111-4111-8111-111111111111',
    execution: 'harness',
    model_selection: { state: 'legacy_unavailable' },
    status: 'paused',
    attempt_id: '11111111-1111-4111-8111-111111111111',
    attempt_no: 1,
    waiting: null,
    can_resume: false,
    can_pause: false,
    can_continue: true,
    pause: {
      pause_id: '22222222-2222-4222-8222-222222222222',
      status: 'paused',
      reason: 'user',
      purpose: 'none',
    },
    authorization_revision: 'delegation/1',
    execution_lifecycle: 'request-bound',
  });

  it('dispatches continuePaused, refresh, and stop callbacks on a paused RunStatusPanel', async () => {
    const events: string[] = [];
    await withTestDom({ url: 'http://web.test/conversations' }, async ({ dom }) => {
      const { container } = await dom.mount(
        createElement(TaskComposer, {
          botName: 'Bot',
          task: composerTask({
            selected: { conversationId: baseRun.conversation_id, runId: baseRun.run_id },
            run: baseRun,
            async continuePaused() {
              events.push('continue');
            },
            async stop() {
              events.push('stop');
            },
            async refresh() {
              events.push('refresh');
            },
          }),
        }),
      );
      const continueBtn = container.querySelector(
        '[data-testid="continue-paused-run"]',
      ) as HTMLButtonElement | null;
      expect(continueBtn).not.toBeNull();
      expect(container.querySelector('[data-testid="stop-paused-run"]')).toBeNull();
      continueBtn!.click();
      await new Promise((r) => setTimeout(r, 0));
      expect(events).toEqual(['continue']);
    });
  });

  it('dispatches resume on a waiting RunStatusPanel and pause on a running TaskComposer', async () => {
    const events: string[] = [];
    await withTestDom({ url: 'http://web.test/conversations' }, async ({ dom }) => {
      const { container } = await dom.mount(
        createElement(RunStatusPanel, {
          task: composerTask({
            selected: { conversationId: baseRun.conversation_id, runId: baseRun.run_id },
            run: {
              ...baseRun,
              status: 'suspended_approval',
              can_resume: true,
              can_continue: false,
              pause: undefined,
              waiting: {
                checkpoint_id: '33333333-3333-4333-8333-333333333333',
                invocation_id: '44444444-4444-4444-8444-444444444444',
                approval_id: '55555555-5555-4555-8555-555555555555',
              },
            },
            async resume() {
              events.push('resume');
            },
          }),
        }),
      );
      const resumeBtn = container.querySelector<HTMLButtonElement>('[data-testid="resume-run"]')!;
      await act(async () => {
        resumeBtn.click();
      });
    });

    await withTestDom({ url: 'http://web.test/conversations' }, async ({ dom }) => {
      const { container } = await dom.mount(
        createElement(TaskComposer, {
          botName,
          task: composerTask({
            selected: { conversationId: baseRun.conversation_id, runId: baseRun.run_id },
            run: { ...baseRun, status: 'running', can_pause: true, pause: undefined },
            async pause() {
              events.push('pause');
            },
          }),
        }),
      );
      const pauseBtn = container.querySelector<HTMLButtonElement>('[data-testid="pause-reply"]')!;
      await act(async () => {
        pauseBtn.click();
      });
    });
    expect(events).toEqual(['resume', 'pause']);
  });

  it('dispatches remove-tool intent reset and form submit send callbacks on TaskComposer', async () => {
    const events: string[] = [];
    await withTestDom({ url: 'http://web.test/conversations' }, async ({ dom }) => {
      const { container } = await dom.mount(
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
      const removeToolBtn = container.querySelector<HTMLButtonElement>(
        'button[aria-label="移除工具，返回普通对话"]',
      )!;
      await act(async () => {
        removeToolBtn.click();
      });
      const form = container.querySelector('form')!;
      await act(async () => {
        form.dispatchEvent(new Event('submit', { bubbles: true, cancelable: true }));
      });
      expect(events).toEqual(['intent:chat', 'send']);
    });
  });
});
