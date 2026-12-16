import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  openFreshConversation,
  pollUntil,
  signInViaLoginForm,
  startE2eHarness,
  type E2eHarness,
} from './harness';

const maybe = process.env.DATABASE_URL || process.env.E2E_CONTROL_URL ? describe : describe.skip;

maybe('Web Playwright critical user journeys', () => {
  let harness: E2eHarness;

  beforeAll(async () => {
    harness = await startE2eHarness();
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  beforeEach(async () => {
    await harness.control.resetModel();
    await harness.control.resetWorkspaceFile();
  });

  it('signs in with cookie and CSRF enforcement, then recovers read-only access after 401 session revocation', async () => {
    const { context, page } = await harness.newPage();
    try {
      // Unauthenticated protected page redirects to /login with returnTo preserved.
      await page.goto(`${harness.info.webUrl}/tasks`);
      await page.waitForURL((url) => new URL(url).pathname === '/login');
      expect(new URL(page.url()).searchParams.get('returnTo')).toBe('/tasks');

      await signInViaLoginForm(page, harness.info, '/tasks');
      await page.getByRole('heading', { name: '任务', exact: true }).waitFor();

      const cookies = await context.cookies();
      const sessionCookie = cookies.find((cookie) => cookie.name === 'better-auth.session_token');
      expect(sessionCookie).toBeDefined();
      expect(sessionCookie?.httpOnly).toBe(true);

      // Verify /api/v1/me returns CSRF token and mutating POST without CSRF is rejected.
      const authProbe = await page.evaluate(async () => {
        const meResponse = await fetch('/api/v1/me', { cache: 'no-store' });
        const meJson = (await meResponse.json()) as { data?: { csrf_token?: string } };
        const missingCsrf = await fetch('/api/v1/auth/account/profile', {
          method: 'POST',
          headers: { 'content-type': 'application/json' },
          body: JSON.stringify({ display_name: 'Blocked Without CSRF' }),
        });
        return {
          meStatus: meResponse.status,
          hasCsrf: Boolean(meJson.data?.csrf_token),
          missingCsrfStatus: missingCsrf.status,
        };
      });
      expect(authProbe.meStatus).toBe(200);
      expect(authProbe.hasCsrf).toBe(true);
      expect(authProbe.missingCsrfStatus).toBe(403);

      // Revoke the session in PG16 and reload protected /tasks -> 401 redirects cleanly to /login.
      expect(await harness.control.revokeAllSessions()).toBeGreaterThanOrEqual(1);
      await page.goto(`${harness.info.webUrl}/tasks`);
      await page.waitForURL((url) => new URL(url).pathname === '/login');
      expect(new URL(page.url()).searchParams.get('returnTo')).toBe('/tasks');
      expect(await harness.control.modelCallCount()).toBe(0);

      // Re-login restores read-only access without replaying writes.
      await signInViaLoginForm(page, harness.info, '/tasks');
      await page.getByRole('heading', { name: '任务', exact: true }).waitFor();
      expect(await harness.control.modelCallCount()).toBe(0);
    } finally {
      await context.close();
    }
  });

  it('streams incremental SSE deltas live in a new conversation and restores persisted history on reload', async () => {
    const { context, page } = await harness.newPage();
    try {
      await page.goto(`${harness.info.webUrl}/login`);
      await signInViaLoginForm(page, harness.info);
      await openFreshConversation(page, harness.info);

      const firstChunk = '第一段实时流式输出，';
      const secondChunk = '第二段完整收尾。';
      const fullReply = `${firstChunk}${secondChunk}`;

      await harness.control.queueTurns([
        {
          chunks: [firstChunk, secondChunk],
          gateAfterFirstChunk: 'journey-2-stream',
          toolCall: {
            name: 'finish_goal',
            args: {
              status: 'completed',
              outcomes: [{ description: '回答流式验证问题', status: 'achieved', receipt_refs: [] }],
              clarification: null,
              answer: fullReply,
            },
          },
        },
      ]);

      await page.locator('#task-message').fill('请演示实时流式增量回复');
      await page.getByTestId('send-message').click();

      // Confirm the model stream is paused after the first chunk AND the browser already displays it live.
      const gateEntered = await harness.control.waitForGate('journey-2-stream');
      expect(gateEntered.entered).toBe(true);
      const chatPane = page.getByTestId('persistent-chat-pane');
      await chatPane.getByText(firstChunk).waitFor({ state: 'visible' });
      expect(await chatPane.getByText(secondChunk).count()).toBe(0);

      // Release the stream gate and wait for completion.
      await harness.control.releaseGate('journey-2-stream');
      await chatPane.getByText(fullReply).waitFor({ state: 'visible' });
      await pollUntil(async () => {
        const run = await harness.control.latestRun();
        return run?.status === 'done' ? run : null;
      }, 'Journey 2 run completion');

      const callsBeforeReload = await harness.control.modelCallCount();
      expect(callsBeforeReload).toBe(1);

      // Reload verifies read-only persistence without re-sending or triggering extra model calls.
      await page.reload();
      await chatPane.getByText('请演示实时流式增量回复').waitFor({ state: 'visible' });
      await chatPane.getByText(fullReply).waitFor({ state: 'visible' });
      expect(await harness.control.modelCallCount()).toBe(callsBeforeReload);
    } finally {
      await context.close();
    }
  });

  it('creates an explicit reminder directly, verifies it in task list and detail, and cancels it explicitly', async () => {
    const { context, page } = await harness.newPage();
    try {
      await page.goto(`${harness.info.webUrl}/login`);
      await signInViaLoginForm(page, harness.info);
      await openFreshConversation(page, harness.info);

      await harness.control.queueTurns([
        {
          toolCall: {
            name: 'create_reminder',
            args: {
              raw_time_text: '九十秒后提醒我核对 E2E 周报',
              note: '核对 E2E 周报',
              occurrence: 'once',
              time_kind: 'elapsed',
              duration_seconds: 90,
            },
          },
        },
        {
          toolCall: {
            name: 'finish_goal',
            injectReceiptTools: ['create_reminder'],
            args: {
              status: 'completed',
              outcomes: [
                {
                  description: '直接创建九十秒后的提醒',
                  status: 'achieved',
                  receipt_refs: [],
                },
              ],
              clarification: null,
              answer: '已保存提醒：九十秒后核对 E2E 周报。',
            },
          },
        },
      ]);

      // Use the composer's explicit reminder tool menu.
      await page.getByTestId('chat-tools').click();
      await page.getByRole('menuitem', { name: '创建提醒' }).click();
      await page.getByTestId('selected-tool').waitFor({ state: 'visible' });

      await page.locator('#task-message').fill('九十秒后提醒我核对 E2E 周报');
      await page.getByTestId('send-message').click();

      // Wait for the created reminder receipt link in RunStatusPanel.
      const reminderList = page.getByRole('list', { name: '此次已创建的提醒' });
      const taskLink = reminderList.locator('a[href^="/tasks/"]').first();
      await taskLink.waitFor({ state: 'visible' });
      const taskHref = await taskLink.getAttribute('href');
      expect(taskHref).not.toBeNull();
      const taskPathname = new URL(taskHref!, harness.info.webUrl).pathname;
      expect(taskPathname).toMatch(/^\/tasks\/[0-9a-f-]{36}$/i);
      const taskId = taskPathname.slice('/tasks/'.length);

      // Verify the task appears in /tasks list first.
      await page.goto(`${harness.info.webUrl}/tasks`);
      const workspaceBody = page.getByTestId('workspace-body');
      const taskListLink = workspaceBody
        .locator(`a[href="/tasks/${taskId}"], a[href^="/tasks/${taskId}?"]`)
        .first();
      await taskListLink.waitFor({ state: 'visible' });

      // Navigate to the task detail page, inspect frozen reminder details, and cancel explicitly.
      await taskListLink.click();
      await page.waitForURL((url) => new URL(url).pathname === `/tasks/${taskId}`);
      await workspaceBody
        .getByRole('heading', { name: '冻结提醒时间' })
        .waitFor({ state: 'visible' });
      await workspaceBody
        .getByText('Asia/Shanghai · 创建时冻结的本地时间，不在 Web 换算')
        .waitFor({ state: 'visible' });
      await workspaceBody.getByText('本人委托直接创建 · 来源调用').waitFor({ state: 'visible' });

      await workspaceBody.getByRole('button', { name: '取消这条提醒', exact: true }).click();
      await workspaceBody.getByRole('button', { name: '确认取消此提醒', exact: true }).click();

      // Verify UI reports an accepted cancellation receipt (never fabricating cancelled if pending).
      await workspaceBody
        .getByText(/取消请求已接受|已取得取消完成回执/)
        .waitFor({ state: 'visible' });

      const persistedTask = await pollUntil(async () => {
        const task = await harness.control.readTask(taskId);
        return task && ['cancel_pending', 'cancelled'].includes(task.state) ? task : null;
      }, 'persisted cancelled reminder state');
      expect(['cancel_pending', 'cancelled']).toContain(persistedTask.state);
    } finally {
      await context.close();
    }
  });

  it('reviews frozen document proposals on the standalone approval page for both approve-and-resume and explicit reject', async () => {
    const { context, page } = await harness.newPage();
    try {
      await page.goto(`${harness.info.webUrl}/login`);
      await signInViaLoginForm(page, harness.info);

      // Part A: Propose managed workspace edit -> approve on standalone page (zero file write) -> resume Run -> verify file saved.
      await openFreshConversation(page, harness.info);
      await harness.control.queueTurns([
        {
          toolCall: {
            name: 'workspace_read',
            args: { workspace_id: harness.info.workspaceId, path: 'memo.txt' },
          },
        },
        {
          toolCall: {
            name: 'workspace_propose_replace',
            injectReadInvocation: true,
            args: {
              change: {
                kind: 'literal',
                old_text: 'Old paragraph',
                new_text: 'Approved E2E paragraph',
              },
            },
          },
        },
        {
          toolCall: {
            name: 'workspace_apply_replace',
            injectLatestDocumentApproval: true,
            args: {},
          },
        },
        {
          toolCall: {
            name: 'workspace_read',
            args: { workspace_id: harness.info.workspaceId, path: 'memo.txt' },
          },
        },
        {
          toolCall: {
            name: 'finish_goal',
            injectReceiptTools: ['workspace_apply_replace', 'workspace_read'],
            args: {
              status: 'completed',
              outcomes: [
                {
                  description: '已按批准版本更新并核对 memo.txt',
                  status: 'achieved',
                  receipt_refs: [],
                },
              ],
              clarification: null,
              answer: '已保存并核对 memo.txt 的修改。',
            },
          },
        },
      ]);

      await page.getByTestId('chat-tools').click();
      await page.getByRole('menuitem', { name: '使用已登记目录' }).click();
      await page.locator('#workspace').waitFor({ state: 'visible' });
      await page.locator('#workspace').click();
      await page.getByRole('option', { name: 'E2E 受管资料' }).click();

      await page
        .locator('#task-message')
        .fill('请把 memo.txt 中的 Old paragraph 改为 Approved E2E paragraph');
      await page.getByTestId('send-message').click();

      await page.getByTestId('run-waiting').waitFor({ state: 'visible' });
      const firstApproval = await pollUntil(
        () => harness.control.latestDocumentApproval(),
        'first document approval record',
      );
      expect(firstApproval.state).toBe('pending');

      // Open standalone document approval page in a separate tab so original conversation stays intact.
      const approvalPage = await context.newPage();
      approvalPage.setDefaultTimeout(20_000);
      try {
        await approvalPage.goto(
          `${harness.info.webUrl}/document-approvals/${encodeURIComponent(firstApproval.id)}`,
        );
        const approvalBody = approvalPage.getByTestId('workspace-body');
        await approvalBody
          .getByRole('heading', { name: /审阅对 memo\.txt 的修改/ })
          .waitFor({ state: 'visible' });
        await approvalBody
          .locator('#change')
          .getByText('Old paragraph')
          .waitFor({ state: 'visible' });
        await approvalBody
          .locator('#change')
          .getByText('Approved E2E paragraph')
          .waitFor({ state: 'visible' });
        await approvalBody
          .locator('#target')
          .getByText('Approved E2E paragraph')
          .waitFor({ state: 'visible' });

        await approvalBody
          .getByRole('button', { name: '批准此版本（仅授权）', exact: true })
          .click();
        await approvalBody.getByText('已授权，不代表已保存').waitFor({ state: 'visible' });

        // Standalone approval page MUST NOT write to disk before explicit resume.
        expect(await harness.control.readWorkspaceFile()).toContain('Old paragraph');
        expect(await harness.control.readWorkspaceFile()).not.toContain('Approved E2E paragraph');
      } finally {
        await approvalPage.close();
      }

      // Return to original conversation tab, refresh status if needed, and explicitly resume.
      const resumeButton = page.getByTestId('resume-run');
      const refreshButton = page
        .getByTestId('run-waiting')
        .getByRole('button', { name: '读取最新状态', exact: true });
      await refreshButton.click();
      await pollUntil(
        async () => ((await resumeButton.isDisabled()) ? false : true),
        'resume button enabled after approval',
      );
      await resumeButton.click();

      await pollUntil(async () => {
        const content = await harness.control.readWorkspaceFile();
        return content.includes('Approved E2E paragraph') ? content : null;
      }, 'approved workspace file write');
      await page.getByText('已保存并经新全文读取核对。').waitFor({ state: 'visible' });

      // Part B: Second document proposal -> explicit reject on standalone approval page leaves file untouched.
      await harness.control.resetModel();
      await harness.control.resetWorkspaceFile();
      await openFreshConversation(page, harness.info);
      await harness.control.queueTurns([
        {
          toolCall: {
            name: 'workspace_read',
            args: { workspace_id: harness.info.workspaceId, path: 'memo.txt' },
          },
        },
        {
          toolCall: {
            name: 'workspace_propose_replace',
            injectReadInvocation: true,
            args: {
              change: {
                kind: 'literal',
                old_text: 'Old paragraph',
                new_text: 'Rejected E2E paragraph',
              },
            },
          },
        },
      ]);

      await page.getByTestId('chat-tools').click();
      await page.getByRole('menuitem', { name: '使用已登记目录' }).click();
      await page.locator('#workspace').waitFor({ state: 'visible' });
      await page.locator('#workspace').click();
      await page.getByRole('option', { name: 'E2E 受管资料' }).click();

      await page.locator('#task-message').fill('请把 memo.txt 改为 Rejected E2E paragraph');
      await page.getByTestId('send-message').click();
      await page.getByTestId('run-waiting').waitFor({ state: 'visible' });

      const secondApproval = await pollUntil(async () => {
        const latest = await harness.control.latestDocumentApproval();
        return latest && latest.id !== firstApproval.id ? latest : null;
      }, 'second document approval record');

      const rejectPage = await context.newPage();
      rejectPage.setDefaultTimeout(20_000);
      try {
        await rejectPage.goto(
          `${harness.info.webUrl}/document-approvals/${encodeURIComponent(secondApproval.id)}`,
        );
        const rejectBody = rejectPage.getByTestId('workspace-body');
        await rejectBody
          .locator('#change')
          .getByText('Rejected E2E paragraph')
          .waitFor({ state: 'visible' });
        await rejectBody.getByRole('button', { name: '拒绝本次修改', exact: true }).click();
        await rejectBody.getByRole('status').filter({ hasText: '已拒绝' }).first().waitFor();
      } finally {
        await rejectPage.close();
      }

      const rejectedRecord = await harness.control.latestDocumentApproval();
      expect(rejectedRecord?.id).toBe(secondApproval.id);
      expect(rejectedRecord?.state).toBe('rejected');
      expect(await harness.control.readWorkspaceFile()).toContain('Old paragraph');
      expect(await harness.control.readWorkspaceFile()).not.toContain('Rejected E2E paragraph');
    } finally {
      await context.close();
    }
  });

  it('keeps an in-flight Run alive across workspace tab switches and cancels it cleanly on explicit stop', async () => {
    const { context, page } = await harness.newPage();
    try {
      await page.goto(`${harness.info.webUrl}/login`);
      await signInViaLoginForm(page, harness.info);
      await openFreshConversation(page, harness.info);

      const liveChunk = '正在执行在途长任务，等待显式停止测试…';
      await harness.control.queueTurns([
        {
          chunks: [liveChunk, '不应在停止后继续输出。'],
          gateAfterFirstChunk: 'journey-5-stop',
          toolCall: {
            name: 'finish_goal',
            args: {
              status: 'completed',
              outcomes: [{ description: '不会到达的完成', status: 'achieved', receipt_refs: [] }],
              clarification: null,
              answer: '不应在停止后完成。',
            },
          },
        },
      ]);

      await page.locator('#task-message').fill('请开始长耗时分析任务');
      await page.getByTestId('send-message').click();

      const gate = await harness.control.waitForGate('journey-5-stop');
      expect(gate.entered).toBe(true);

      const chatPane = page.getByTestId('persistent-chat-pane');
      await chatPane.getByText(liveChunk).waitFor({ state: 'visible' });

      // Switch workspace tabs on desktop while the Run is mid-stream; persistent chat pane stays alive.
      const workspaceNav = page.getByRole('navigation', { name: '工作区工具' });
      await workspaceNav.getByRole('link', { name: '提醒' }).click();
      await page.waitForURL((url) => new URL(url).pathname === '/tasks');
      await page
        .getByTestId('assistant-workspace')
        .getByRole('heading', { name: '任务' })
        .waitFor();

      await workspaceNav.getByRole('link', { name: '记忆' }).click();
      await page.waitForURL((url) => new URL(url).pathname === '/memories');

      // Confirm switching workspace tabs did NOT abort the upstream model stream or cancel the Run.
      const gateAfterSwitch = await harness.control.gateStatus('journey-5-stop');
      expect(gateAfterSwitch.aborted).toBe(false);
      const runBeforeStop = await harness.control.latestRun();
      expect(runBeforeStop?.status).toBe('running');
      expect(await chatPane.getByText(liveChunk).isVisible()).toBe(true);

      // Explicitly stop the in-flight Run (either direct stop-reply or pause -> explicit stop).
      const stopReply = chatPane.getByTestId('stop-reply');
      const pauseReply = chatPane.getByTestId('pause-reply');
      if (await stopReply.isVisible()) {
        await stopReply.click();
      } else {
        await pauseReply.waitFor({ state: 'visible' });
        await pauseReply.click();
        const explicitStop = chatPane.getByRole('button', { name: '停止此运行', exact: true });
        await explicitStop.waitFor({ state: 'visible' });
        await explicitStop.click();
      }

      const cancelledRun = await pollUntil(async () => {
        const latest = await harness.control.latestRun();
        return latest?.status === 'cancelled' ? latest : null;
      }, 'explicitly stopped run reaching cancelled status');
      expect(cancelledRun.status).toBe('cancelled');
      expect(await chatPane.getByText('不应在停止后继续输出。').count()).toBe(0);
    } finally {
      await context.close();
    }
  });
});
