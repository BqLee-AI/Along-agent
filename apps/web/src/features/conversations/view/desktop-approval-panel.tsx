'use client';

import { useEffect, useState } from 'react';
import {
  decideDesktopApproval,
  desktopDeviceError,
  extractPendingDesktopApprovals,
  listDesktopSessionEvents,
  listDesktopSessions,
  type PendingDesktopApprovalItem,
} from '@/features/account/model/desktop-devices';
import { DesktopApprovalCard } from '@/features/account/view/desktop-approval-card';
import { ErrorNotice } from '@/shared/ui/page';
import type { ConversationTask } from '../viewmodel/use-conversation-task';

/**
 * Inline chat approval panel for a suspended `desktop_use` Run.
 * Reuses `DesktopApprovalCard` and resumes the suspended Run immediately after the
 * owner approves or denies the frozen action.
 */
export function DesktopApprovalPanel({
  conversationId,
  runId,
  checkpointId,
  approvalId,
  task,
}: {
  conversationId: string;
  runId: string;
  checkpointId: string;
  approvalId: string;
  task: Pick<ConversationTask, 'resumeDesktop' | 'busy' | 'stopping'>;
}) {
  const [approval, setApproval] = useState<PendingDesktopApprovalItem | null>(null);
  const [loading, setLoading] = useState(true);
  const [deciding, setDeciding] = useState(false);
  const [error, setError] = useState<string | null>(null);
  const [reloadTick, setReloadTick] = useState(0);

  useEffect(() => {
    const controller = new AbortController();
    let active = true;
    setLoading(true);
    setError(null);
    void (async () => {
      try {
        const sessions = await listDesktopSessions(controller.signal);
        const matchedSession = sessions.find((item) => item.run_id === runId);
        if (!matchedSession) {
          if (active) setApproval(null);
          return;
        }
        const events = await listDesktopSessionEvents(matchedSession.id, controller.signal);
        const pending = extractPendingDesktopApprovals(events).find(
          (item) => item.approvalId === approvalId,
        );
        if (active) setApproval(pending ?? null);
      } catch (err) {
        if (active && !controller.signal.aborted) {
          setError(desktopDeviceError(err));
        }
      } finally {
        if (active) setLoading(false);
      }
    })();
    return () => {
      active = false;
      controller.abort();
    };
  }, [runId, approvalId, reloadTick]);

  async function handleDecide(
    item: PendingDesktopApprovalItem,
    decision: 'approve' | 'deny',
  ): Promise<void> {
    if (deciding || task.busy || task.stopping) return;
    setDeciding(true);
    setError(null);
    try {
      await decideDesktopApproval(item.sessionId, item.approvalId, {
        presentation_hash: item.presentationHash,
        decision,
      });
      setApproval(null);
      await task.resumeDesktop({ conversationId, runId }, checkpointId, item.approvalId);
    } catch (err) {
      setError(desktopDeviceError(err));
    } finally {
      setDeciding(false);
    }
  }

  return (
    <div className="space-y-2 border-t border-separator pt-4" data-testid="desktop-approval-panel">
      {error ? (
        <ErrorNotice message={error}>
          <button
            type="button"
            className="mt-1 underline underline-offset-4"
            onClick={() => setReloadTick((n) => n + 1)}
          >
            重试读取
          </button>
        </ErrorNotice>
      ) : null}
      {loading ? (
        <p role="status" className="type-body-sm text-muted-foreground">
          正在读取桌面高风险动作审批详情…
        </p>
      ) : approval ? (
        <DesktopApprovalCard
          approval={approval}
          deciding={deciding || task.busy || task.stopping}
          onDecide={(item, decision) => void handleDecide(item, decision)}
        />
      ) : !error ? (
        <div className="flex flex-wrap items-center gap-3 text-sm text-muted-foreground">
          <span>当前等待审批的桌面动作已处理或不可继续。</span>
          <button
            type="button"
            className="underline underline-offset-4 hover:text-foreground"
            onClick={() => setReloadTick((n) => n + 1)}
          >
            重新检查
          </button>
        </div>
      ) : null}
    </div>
  );
}
