import { expect, test } from 'bun:test';
import { createElement } from 'react';
import { collectRunTranscripts } from '../src/features/conversations/model/conversation-run';
import { useConversationPresentation } from '../src/features/conversations/viewmodel/use-conversation-presentation';
import { RunResults } from '../src/features/conversations/view/run-results';
import type { ConversationTask } from '../src/features/conversations/viewmodel/use-conversation-task';
import { withTestDom } from './helpers/dom';

function LiveHarness({ task }: { task: ConversationTask }) {
  const { entries, needsAction } = useConversationPresentation(task);
  return createElement(RunResults, {
    task,
    conversationId: '11111111-1111-4111-8111-111111111111',
    entries,
    needsAction,
  });
}

test('P1-4 & P1-6: live card.proposed external action proposal passes useConversationPresentation and renders while streaming', async () => {
  const convId = '11111111-1111-4111-8111-111111111111';
  const runId = '22222222-2222-4222-8222-222222222222';
  const approvalId = '33333333-3333-4333-8333-333333333333';
  const transcript = collectRunTranscripts([
    {
      protocol_version: 'v2',
      seq: 1,
      type: 'thread.started',
      request_id: 'req-1',
      payload: {
        conversation_id: convId,
        run_id: runId,
        stream_protocol_version: 'v2',
        authorization_revision: 'delegation/1',
        execution_lifecycle: 'server-owned',
        ruleset_id: 'FIXTURE_V1',
        tzdb_version: 'fixture-v1',
      },
    },
    {
      protocol_version: 'v2',
      seq: 2,
      type: 'card.proposed',
      request_id: 'req-2',
      payload: {
        conversation_id: convId,
        run_id: runId,
        card_id: `external-action-proposal:${approvalId}`,
        schema_version: 'external_action_proposal/v1',
        approval_kind: 'external_action',
        approval_id: approvalId,
        action_kind: 'email_send',
        presentation_hash: 'a'.repeat(64),
        expires_at: '2026-12-25T00:00:00.000Z',
      },
    },
  ]);

  const fakeTask = {
    selected: { conversationId: convId, runId },
    runs: [],
    run: {
      run_id: runId,
      conversation_id: convId,
      execution: 'harness',
      status: 'running',
      waiting: null,
      model_selection: { state: 'legacy_unavailable' },
    },
    effectsUnknown: false,
    transcript,
    observeEffect: () => {},
  } as unknown as ConversationTask;

  await withTestDom({ url: 'http://web.test/' }, async ({ dom }) => {
    const { container } = await dom.mount(createElement(LiveHarness, { task: fakeTask }));
    expect(container.textContent).toContain('发送邮件提案');
    expect(container.textContent).toContain('待本人核对');
    const link = container.querySelector(`a[href="/external-action-approvals/${approvalId}"]`);
    expect(link).not.toBeNull();
  });
});
