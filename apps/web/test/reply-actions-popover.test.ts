import { describe, expect, it } from 'bun:test';
import { act, createElement } from 'react';
import { withTestDom } from './helpers/dom';

describe('reply info and overflow popovers', () => {
  it('opens touch-accessible reply info popup with outcomes, receipts, and historical workspace scope, and reveals standing-task prefill behind overflow menu', async () => {
    await withTestDom({ url: 'http://web.test/conversations' }, async ({ dom }) => {
      // Dynamic import after installWindow so Base UI Popover portals bind cleanly in Happy DOM.
      const { ConversationReplies } =
        await import('../src/features/conversations/view/conversation-messages');

      const historicalRunId = '11111111-1111-4111-8111-111111111111';
      const newerRunId = '22222222-2222-4222-8222-222222222222';
      const conversationId = '33333333-3333-4333-8333-333333333333';

      const { container } = await dom.mount(
        createElement(ConversationReplies, {
          botId: 'bot-1',
          standingConversationId: conversationId,
          replyRuns: new Map([['msg-hist', historicalRunId]]),
          task: {
            messages: [
              {
                role: 'assistant',
                message_id: 'msg-hist',
                content: '已整理完你的资料清单。',
                created_at: '2026-11-01T06:31:00Z',
                reply_run_id: historicalRunId,
              },
            ],
            runs: [
              {
                run_id: historicalRunId,
                conversation_id: conversationId,
                execution: 'harness' as const,
                model_selection: { state: 'legacy_unavailable' as const },
                status: 'done' as const,
                created_at: '2026-11-01T06:30:00Z',
                ended_at: '2026-11-01T06:31:00Z',
                original: { state: 'legacy_unavailable' as const },
              },
            ],
            runScopes: new Map([
              [
                historicalRunId,
                {
                  workspaces: [
                    {
                      workspace_id: 'ws-project',
                      label: '项目资料库',
                      readable_paths: ['notes/q4.md'],
                      writable_paths: ['notes/summary.md'],
                      output_directories: ['drafts/'],
                    },
                  ],
                },
              ],
            ]),
            run: null,
            selected: { conversationId, runId: newerRunId },
            transcript: new Map([
              [
                historicalRunId,
                {
                  text: '已整理完你的资料清单。',
                  approvals: [],
                  goal_result: {
                    status: 'completed' as const,
                    answer: '已整理完你的资料清单。',
                    clarification: null,
                    outcomes: [
                      {
                        description: '已核对项目资料并写入摘要',
                        status: 'achieved' as const,
                        receipt_refs: ['rcpt-101'],
                      },
                    ],
                  },
                  usage: { iterations: 2, tokens: 1200 },
                },
              ],
            ]),
            liveReply: false,
            liveOriginal: null,
            liveSkill: null,
            streaming: false,
            reading: false,
            wechatReceipts: new Map(),
          },
        }),
      );

      // Inline reply stays clutter-free before any popover is opened.
      expect(container.textContent).not.toContain('按这个节奏定期办');
      expect(container.textContent).not.toContain('rcpt-101');
      expect(container.textContent).not.toContain('项目资料库');

      // Clicking the (i) info trigger opens the popover with outcomes, receipts, and historical workspace scope.
      const infoTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="本次运行信息"]',
      );
      expect(infoTrigger).not.toBeNull();
      await act(async () => infoTrigger!.click());
      expect(document.body.textContent).toContain('已核对项目资料并写入摘要');
      expect(document.body.textContent).toContain('rcpt-101');
      expect(document.body.textContent).toContain('冻结资料范围');
      expect(document.body.textContent).toContain('项目资料库');
      expect(document.body.textContent).toContain('notes/q4.md');
      expect(document.body.textContent).toContain('drafts/');

      // Clicking the overflow menu trigger reveals the standing-task prefill action.
      const overflowTrigger = container.querySelector<HTMLButtonElement>(
        'button[aria-label="更多回复操作"]',
      );
      expect(overflowTrigger).not.toBeNull();
      await act(async () => overflowTrigger!.click());
      expect(document.body.textContent).toContain('按这个节奏定期办');
    });
  });
});
