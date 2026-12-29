'use client';

import Link from '@/shell/view/workspace-link';
import { memo, useMemo } from 'react';
import { conversationHref, modelSelectionLabel, runStatusLabel } from '../model/conversation-run';
import type { RunTranscript } from '../model/conversation-run';
import { runApprovalReferences } from '../model/presentation';
import type { RunHistoryEntry } from '../model/presentation';
import type { ConversationTask } from '../viewmodel/use-conversation-task';
import { AssistantMarkdown } from './assistant-markdown';
import { PublicWebResearch } from './conversation-messages';
import { ExternalActionProposalCard } from './external-action-proposal-card';
import {
  DocumentApprovalHistory,
  TaskApprovalHistory,
  type DocumentRead,
} from './approval-history';
import { GoalResultPanel } from './task-views';

const RunHistoryRow = memo(function RunHistoryRow({
  entry,
  reply,
  conversationId,
  isSelected,
  needsAction,
  task,
  documents,
  documentRead,
  showResearch,
}: {
  entry: RunHistoryEntry;
  reply: RunTranscript | undefined;
  conversationId: string;
  isSelected: boolean;
  needsAction: boolean;
  task?: ConversationTask;
  documents: ConversationTask['documentResults'];
  documentRead?: DocumentRead;
  showResearch: boolean;
}) {
  const waiting = task?.run?.waiting;
  const approvals = useMemo(
    () => runApprovalReferences(reply?.approvals, waiting),
    [reply?.approvals, waiting],
  );
  const research = showResearch ? entry.history?.public_web_research : undefined;
  return (
    <details
      className="min-w-0 border-t border-separator pt-4"
      open={Boolean(research || (isSelected && needsAction)) || undefined}
      key={entry.runId}
    >
      <summary className="along-control min-h-8 max-lg:min-h-11 content-center text-sm font-medium [overflow-wrap:anywhere] hover:text-brand-ink">
        运行 {entry.runId.slice(0, 8)} ·{' '}
        {task?.run
          ? runStatusLabel[task.run.status]
          : entry.history
            ? runStatusLabel[entry.history.status]
            : '状态尚未确认'}
        {isSelected ? ' · 当前所选' : ''}
      </summary>
      <div className="space-y-4 pt-3">
        <p className="text-sm text-secondary-foreground" data-testid="history-model-selection">
          运行模型：
          {modelSelectionLabel(
            entry.history?.model_selection ?? (isSelected ? task?.run?.model_selection : undefined),
          )}
        </p>
        {research ? <PublicWebResearch receipt={research} /> : null}
        {entry.history?.tool_usage?.length ? (
          <section aria-label="实际工具使用" className="space-y-2 text-sm">
            <h4 className="font-medium">实际工具使用</h4>
            <ul className="space-y-1 [overflow-wrap:anywhere]">
              {entry.history.tool_usage.map((usage) => (
                <li key={usage.invocation_id}>
                  {usage.kind === 'skill_loaded' ? (
                    `已加载技能：${usage.name} · 版本 ${usage.revision}`
                  ) : usage.kind === 'external_action_proposal' ? (
                    <ExternalActionProposalCard
                      receipt={{
                        kind: 'external_action_proposal',
                        approval_kind: usage.approval_kind,
                        approval_id: usage.approval_id,
                        action_kind: usage.action_kind,
                        presentation_hash: usage.presentation_hash,
                        expires_at: usage.expires_at,
                      }}
                    />
                  ) : (
                    `远程 MCP：${usage.model_name} · ${{ success: '成功', denied: '拒绝', failed: '失败' }[usage.outcome]}`
                  )}
                </li>
              ))}
            </ul>
          </section>
        ) : null}
        {(() => {
          const persistedIds = new Set(
            (entry.history?.tool_usage ?? [])
              .filter((u) => u.kind === 'external_action_proposal')
              .map((u) => u.approval_id),
          );
          const liveProposals = (reply?.externalActionProposals ?? []).filter(
            (p) => !persistedIds.has(p.approval_id),
          );
          if (!liveProposals.length) return null;
          return (
            <section aria-label="实时外部行动提案" className="space-y-2 text-sm">
              <ul className="space-y-2">
                {liveProposals.map((receipt) => (
                  <li key={receipt.approval_id}>
                    <ExternalActionProposalCard receipt={receipt} />
                  </li>
                ))}
              </ul>
            </section>
          );
        })()}
        {!isSelected && reply?.goal_result && !entry.history?.browser_report ? (
          <GoalResultPanel result={reply.goal_result} />
        ) : null}
        <Link
          className="inline-flex min-h-8 max-lg:min-h-11 items-center text-sm text-brand-ink underline"
          href={conversationHref(conversationId, entry.runId)}
        >
          读取此运行并操作原等待点
        </Link>
        <details className="text-sm">
          <summary className="along-control min-h-8 max-lg:min-h-11 content-center hover:text-brand-ink">
            原话与运行文本
          </summary>
          <div className="space-y-3 py-3">
            {entry.history?.original.state === 'available' ? (
              <>
                <p className="whitespace-pre-wrap [overflow-wrap:anywhere]">
                  {entry.history.original.message.content}
                </p>
                <p className="text-sm leading-[22px] text-secondary-foreground [overflow-wrap:anywhere]">
                  引用：{entry.history.original.message.message_id} ·{' '}
                  {entry.history.original.source}
                </p>
              </>
            ) : entry.history ? (
              <p className="text-secondary-foreground">
                {entry.history.original.state === 'invalid_reference'
                  ? '原话引用完整性异常，不猜测关联。'
                  : '旧运行没有可信原话引用，消息仍独立展示。'}
              </p>
            ) : null}
            {reply?.text ? <AssistantMarkdown text={reply.text} /> : null}
          </div>
        </details>
        {approvals.length && documentRead ? (
          <ul className="divide-y divide-separator">
            {approvals.map((reference) => {
              const props = { reference, conversationId, runId: entry.runId, task };
              const key = `${reference.kind}:${reference.approvalId}`;
              return reference.kind === 'task' ? (
                <TaskApprovalHistory key={key} {...props} />
              ) : (
                <DocumentApprovalHistory
                  key={key}
                  {...props}
                  documentDetail={documents[reference.approvalId]}
                  documentRead={documentRead}
                />
              );
            })}
          </ul>
        ) : (
          <p className="text-sm leading-[22px] text-secondary-foreground">
            当前读取范围尚无批准引用，不推断工具效果。
          </p>
        )}
      </div>
    </details>
  );
});

export function RunResults({
  task,
  conversationId,
  entries,
  researchInChat,
  needsAction,
}: {
  task: ConversationTask;
  conversationId: string | null;
  entries: RunHistoryEntry[];
  researchInChat?: ReadonlySet<string>;
  needsAction: boolean;
}) {
  const { selected, reading, busy, stopping, readError, refresh } = task;
  const documentRead = useMemo<DocumentRead>(
    () => ({ reading, busy, stopping, readError, refresh }),
    [reading, busy, stopping, readError, refresh],
  );
  if (!entries.length || !conversationId) return null;
  return (
    <section
      id="run-results"
      aria-label="批准与结果"
      className="min-w-0 space-y-4"
      data-testid="run-results"
    >
      {entries.map((entry) => {
        const isSelected = entry.runId === selected?.runId;
        const reply = task.transcript.get(entry.runId);
        return (
          <RunHistoryRow
            key={entry.runId}
            entry={entry}
            reply={reply}
            conversationId={conversationId}
            isSelected={isSelected}
            showResearch={!researchInChat?.has(entry.runId)}
            needsAction={isSelected && needsAction}
            task={isSelected ? task : undefined}
            documents={task.documentResults}
            // Keep the changing refresh callback out of unrelated memoized rows.
            documentRead={isSelected || reply?.approvals.length ? documentRead : undefined}
          />
        );
      })}
    </section>
  );
}
