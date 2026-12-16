import { afterAll, beforeAll, beforeEach, describe, expect, it } from 'bun:test';
import {
  openFreshConversation,
  pollUntil,
  signInViaLoginForm,
  startE2eHarness,
  type E2eHarness,
} from './harness';

const BASELINE_MEMO = 'Alpha baseline\nOld paragraph\nFooter\n';
const APPROVED_MEMO = 'Alpha baseline\nApproved E2E paragraph\nFooter\n';
const REJECTED_MEMO = 'Alpha baseline\nRejected E2E paragraph\nFooter\n';

function isApiMutation(method: string, url: string): boolean {
  if (!['POST', 'PUT', 'PATCH', 'DELETE'].includes(method.toUpperCase())) return false;
  return new URL(url).pathname.startsWith('/api/v1/');
}

describe('Web Playwright critical user journeys', () => {
  let harness: E2eHarness;

  beforeAll(async () => {
    harness = await startE2eHarness();
  }, 120_000);

  afterAll(async () => {
    await harness?.close();
  });

  beforeEach(async () => {
    await harness.control.resetModel();
    await harness.control.resetWorkspaceFile(BASELINE_MEMO);
  });

  it('signs in with cookie and CSRF enforcement, then recovers read-only access after 401 session revocation', async () => {
    const { context, page } = await harness.newPage();
    try {
      // Unauthenticated protected page redirects to /login with returnTo preserved.
      await page.goto(`${harness.info.webUrl}/tasks`);
      await page.waitForURL((url) => url.pathname === '/login');
      expect(new URL(page.url()).searchParams.get('returnTo')).toBe('/tasks');

      await signInViaLoginForm(page, harness.info, '/tasks');
      await page.getByRole('heading', { name: '任务', exact: true }).waitFor();

      const cookies = await context.cookies();
      const sessionCookie = cookies.find((cookie) => cookie.name === 'better-auth.session_token');
      expect(sessionCookie).toBeDefined();
      expect(sessionCookie?.httpOnly).toBe(true);

      // Verify /api/v1/me returns CSRF token and mutating POST without CSRF is rejected with 403.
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

      // Revoke the session in PG16 and confirm protected API immediately returns HTTP 401.
      expect(await harness.control.revokeAllSessions()).toBeGreaterThanOrEqual(1);
      const revokedMeStatus = await page.evaluate(async () => {
        const response = await fetch('/api/v1/me', { cache: 'no-store' });
        return response.status;
      });
      expect(revokedMeStatus).toBe(401);

      // Track every mutating /api/v1/* request across 401 redirect and re-login recovery.
      const recoveryMutations: string[] = [];
      const onRequest = (request: { method(): string; url(): string }) => {
        if (isApiMutation(request.method(), request.url())) {
          recoveryMutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
        }
      };
      page.on('request', onRequest);
      try {
        await page.goto(`${harness.info.webUrl}/tasks`);
        await page.waitForURL((url) => url.pathname === '/login');
        expect(new URL(page.url()).searchParams.get('returnTo')).toBe('/tasks');
        expect(recoveryMutations).toEqual([]);

        // Re-login restores read-only access with sign-in as the sole mutating API request.
        await signInViaLoginForm(page, harness.info, '/tasks');
        await page.getByRole('heading', { name: '任务', exact: true }).waitFor();
        expect(recoveryMutations).toEqual(['POST /api/v1/auth/sign-in']);
        expect(await harness.control.modelCallCount()).toBe(0);
      } finally {
        page.off('request', onRequest);
      }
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
      const completedRun = await pollUntil(async () => {
        const run = await harness.control.latestRun();
        return run?.status === 'done' ? run : null;
      }, 'Journey 2 run completion');

      const conversationIdBeforeReload = new URL(page.url()).searchParams.get('conversation_id');
      expect(conversationIdBeforeReload).toBe(completedRun.conversation_id);
      const callsBeforeReload = await harness.control.modelCallCount();
      expect(callsBeforeReload).toBe(1);

      // Reload verifies read-only persistence: zero mutating API writes, same Run ID, zero new model calls.
      const reloadMutations: string[] = [];
      const onRequest = (request: { method(): string; url(): string }) => {
        if (isApiMutation(request.method(), request.url())) {
          reloadMutations.push(`${request.method()} ${new URL(request.url()).pathname}`);
        }
      };
      page.on('request', onRequest);
      try {
        await page.reload();
        const messagesList = chatPane.getByTestId('chat-messages');
        await messagesList.getByText('请演示实时流式增量回复').waitFor({ state: 'visible' });
        await messagesList.getByText(fullReply).waitFor({ state: 'visible' });
        expect(new URL(page.url()).searchParams.get('conversation_id')).toBe(
          conversationIdBeforeReload,
        );
        expect(reloadMutations).toEqual([]);
        expect((await harness.control.latestRun())?.id).toBe(completedRun.id);
        expect(await harness.control.modelCallCount()).toBe(callsBeforeReload);
      } finally {
        page.off('request', onRequest);
      }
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

      // Wait for the created reminder receipt link in RunStatusPanel and verify its frozen wall_time.
      const reminderList = page.getByRole('list', { name: '此次已创建的提醒' });
      const taskLink = reminderList.locator('a[href^="/tasks/"]').first();
      await taskLink.waitFor({ state: 'visible' });
      const taskHref = await taskLink.getAttribute('href');
      expect(taskHref).not.toBeNull();
      const taskPathname = new URL(taskHref!, harness.info.webUrl).pathname;
      expect(taskPathname).toMatch(/^\/tasks\/[0-9a-f-]{36}$/i);
      const taskId = taskPathname.slice('/tasks/'.length);

      const createdTask = await harness.control.readTask(taskId);
      expect(createdTask).not.toBeNull();
      const frozenWallTime = createdTask!.wall_time;
      expect(frozenWallTime).toMatch(/^\d{4}-\d{2}-\d{2} \d{2}:\d{2}(?::\d{2})?$/);
      expect(await taskLink.textContent()).toContain(frozenWallTime);

      // Verify the task and its exact frozen wall time appear in /tasks list first.
      await page.goto(`${harness.info.webUrl}/tasks`);
      const workspaceBody = page.getByTestId('workspace-body');
      const taskListLink = workspaceBody
        .locator(`a[href="/tasks/${taskId}"], a[href^="/tasks/${taskId}?"]`)
        .first();
      await taskListLink.waitFor({ state: 'visible' });
      expect(await taskListLink.textContent()).toContain(frozenWallTime);

      // Navigate to the task detail page, inspect exact frozen wall time and origin, and cancel explicitly.
      await taskListLink.click();
      await page.waitForURL((url) => url.pathname === `/tasks/${taskId}`);
      await workspaceBody
        .getByRole('heading', { name: '冻结提醒时间' })
        .waitFor({ state: 'visible' });
      await workspaceBody.getByText(frozenWallTime, { exact: true }).waitFor({ state: 'visible' });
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

      // Part A: Propose managed workspace edit -> verify full frozen preview -> approve (zero write) -> resume -> verify full file saved.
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

        // Verify all three frozen sections are visible AND match exact full content:
        // #change (full before & after), #target (exact new content), and #frozen (frozen approval JSON).
        const changePres = approvalBody.locator('#change pre');
        const targetPre = approvalBody.locator('#target pre');
        const frozenPre = approvalBody.locator('#frozen pre');
        await changePres.nth(0).waitFor({ state: 'visible' });
        await changePres.nth(1).waitFor({ state: 'visible' });
        await targetPre.waitFor({ state: 'visible' });
        await frozenPre.waitFor({ state: 'visible' });
        expect(await changePres.count()).toBe(2);
        expect(await changePres.nth(0).textContent()).toBe(BASELINE_MEMO);
        expect(await changePres.nth(1).textContent()).toBe(APPROVED_MEMO);
        expect(await targetPre.textContent()).toBe(APPROVED_MEMO);
        const frozenBody = (await frozenPre.textContent()) ?? '';
        const parsedFrozen = JSON.parse(frozenBody) as {
          presentation_version?: string;
          workspace_id?: string;
          relative_path?: string;
          before?: string;
          after?: string;
        };
        expect(parsedFrozen.presentation_version).toBe('document_replace.v1');
        expect(parsedFrozen.workspace_id).toBe(harness.info.workspaceId);
        expect(parsedFrozen.relative_path).toBe('memo.txt');
        expect(parsedFrozen.before).toBe(BASELINE_MEMO);
        expect(parsedFrozen.after).toBe(APPROVED_MEMO);

        await approvalBody
          .getByRole('button', { name: '批准此版本（仅授权）', exact: true })
          .click();
        await approvalBody.getByText('已授权，不代表已保存').waitFor({ state: 'visible' });

        // Standalone approval page MUST NOT write to disk before explicit resume.
        expect(await harness.control.readWorkspaceFile()).toBe(BASELINE_MEMO);
      } finally {
        await approvalPage.close();
      }

      // Return to original conversation tab, refresh status, and explicitly resume.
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

      const writtenContent = await pollUntil(async () => {
        const content = await harness.control.readWorkspaceFile();
        return content === APPROVED_MEMO ? content : null;
      }, 'approved full workspace file write');
      expect(writtenContent).toBe(APPROVED_MEMO);
      await page.getByText('已保存并经新全文读取核对。').waitFor({ state: 'visible' });

      // Part B: Second document proposal -> explicit reject on standalone approval page leaves full file untouched.
      await harness.control.resetModel();
      await harness.control.resetWorkspaceFile(BASELINE_MEMO);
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
          .getByRole('heading', { name: /审阅对 memo\.txt 的修改/ })
          .waitFor({ state: 'visible' });
        const rejectChangePres = rejectBody.locator('#change pre');
        const rejectTargetPre = rejectBody.locator('#target pre');
        const rejectFrozenPre = rejectBody.locator('#frozen pre');
        await rejectChangePres.nth(0).waitFor({ state: 'visible' });
        await rejectChangePres.nth(1).waitFor({ state: 'visible' });
        await rejectTargetPre.waitFor({ state: 'visible' });
        await rejectFrozenPre.waitFor({ state: 'visible' });
        expect(await rejectChangePres.count()).toBe(2);
        expect(await rejectChangePres.nth(0).textContent()).toBe(BASELINE_MEMO);
        expect(await rejectChangePres.nth(1).textContent()).toBe(REJECTED_MEMO);
        expect(await rejectTargetPre.textContent()).toBe(REJECTED_MEMO);
        const rejectFrozenBody = (await rejectFrozenPre.textContent()) ?? '';
        const parsedRejectFrozen = JSON.parse(rejectFrozenBody) as {
          presentation_version?: string;
          workspace_id?: string;
          relative_path?: string;
          before?: string;
          after?: string;
        };
        expect(parsedRejectFrozen.presentation_version).toBe('document_replace.v1');
        expect(parsedRejectFrozen.workspace_id).toBe(harness.info.workspaceId);
        expect(parsedRejectFrozen.relative_path).toBe('memo.txt');
        expect(parsedRejectFrozen.before).toBe(BASELINE_MEMO);
        expect(parsedRejectFrozen.after).toBe(REJECTED_MEMO);

        await rejectBody.getByRole('button', { name: '拒绝本次修改', exact: true }).click();
        await rejectBody.getByRole('status').filter({ hasText: '已拒绝' }).first().waitFor();
      } finally {
        await rejectPage.close();
      }

      const rejectedRecord = await harness.control.latestDocumentApproval();
      expect(rejectedRecord?.id).toBe(secondApproval.id);
      expect(rejectedRecord?.state).toBe('rejected');
      expect(await harness.control.readWorkspaceFile()).toBe(BASELINE_MEMO);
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

      const firstStageChunk = '第一阶段在途流式输出：';
      const postSwitchChunk = '切页后经同一原连接持续送达的新增量。';
      const blockedAfterStopChunk = '停止后绝不应输出的内容。';

      await harness.control.queueTurns([
        {
          stages: [
            { chunk: firstStageChunk, gate: 'journey-5-before-switch' },
            { chunk: postSwitchChunk, gate: 'journey-5-before-stop' },
            { chunk: blockedAfterStopChunk },
          ],
          toolCall: {
            name: 'finish_goal',
            args: {
              status: 'completed',
              outcomes: [{ description: '不会到达的完成', status: 'achieved', receipt_refs: [] }],
              clarification: null,
              answer: `${firstStageChunk}${postSwitchChunk}${blockedAfterStopChunk}`,
            },
          },
        },
      ]);

      // Monitor browser-side SSE stream requests and failures to distinguish continuous streaming
      // from disconnect-and-refollow during workspace tab switches.
      const followStreamRequests: string[] = [];
      const failedStreamRequests: string[] = [];
      const isSseEndpoint = (url: string) => {
        const pathname = new URL(url).pathname;
        return (
          pathname === '/api/v1/conversations/messages' ||
          /^\/api\/v1\/conversations\/[^/]+\/runs\/[^/]+\/events$/.test(pathname)
        );
      };
      const onRequest = (request: { method(): string; url(): string }) => {
        const pathname = new URL(request.url()).pathname;
        if (/^\/api\/v1\/conversations\/[^/]+\/runs\/[^/]+\/events$/.test(pathname)) {
          followStreamRequests.push(`${request.method()} ${pathname}`);
        }
      };
      const onRequestFailed = (request: { method(): string; url(): string }) => {
        if (isSseEndpoint(request.url())) {
          failedStreamRequests.push(`${request.method()} ${new URL(request.url()).pathname}`);
        }
      };
      page.on('request', onRequest);
      page.on('requestfailed', onRequestFailed);

      try {
        await page.locator('#task-message').fill('请开始长耗时分析任务');
        await page.getByTestId('send-message').click();

        const firstGate = await harness.control.waitForGate('journey-5-before-switch');
        expect(firstGate.entered).toBe(true);

        const chatPane = page.getByTestId('persistent-chat-pane');
        await chatPane.getByText(firstStageChunk).waitFor({ state: 'visible' });
        const activeRun = await harness.control.latestRun();
        expect(activeRun?.status).toBe('running');

        // Switch workspace tabs on desktop while the Run is mid-stream; persistent chat pane stays mounted.
        const workspaceNav = page.getByRole('navigation', { name: '工作区工具' });
        await workspaceNav.getByRole('link', { name: '提醒' }).click();
        await page.waitForURL((url) => url.pathname === '/tasks');
        await page
          .getByTestId('assistant-workspace')
          .getByRole('heading', { name: '任务' })
          .waitFor();

        await workspaceNav.getByRole('link', { name: '记忆' }).click();
        await page.waitForURL((url) => url.pathname === '/memories');

        // Release stage 1 WHILE still on /memories and prove brand-new SSE delta arrives on the SAME
        // unbroken browser stream connection (zero stream failures, zero follow/reconnect requests).
        await harness.control.releaseGate('journey-5-before-switch');
        const secondGate = await harness.control.waitForGate('journey-5-before-stop');
        expect(secondGate.entered).toBe(true);
        await chatPane.getByText(postSwitchChunk).waitFor({ state: 'visible' });
        expect(failedStreamRequests).toEqual([]);
        expect(followStreamRequests).toEqual([]);
        expect((await harness.control.readRun(activeRun!.id))?.status).toBe('running');

        // Explicitly stop the in-flight Run (direct stop-reply or pause -> explicit stop).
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

        // Verify the SAME Run reaches cancelled AND the upstream model HTTP request was genuinely aborted.
        const cancelledRun = await pollUntil(async () => {
          const current = await harness.control.readRun(activeRun!.id);
          return current?.status === 'cancelled' ? current : null;
        }, 'explicitly stopped run reaching cancelled status');
        expect(cancelledRun.id).toBe(activeRun!.id);
        expect(cancelledRun.status).toBe('cancelled');

        const stopGateStatus = await pollUntil(async () => {
          const status = await harness.control.gateStatus('journey-5-before-stop');
          return status.aborted ? status : null;
        }, 'upstream model stream abort after explicit stop');
        expect(stopGateStatus.aborted).toBe(true);
        expect(await chatPane.getByText(blockedAfterStopChunk).count()).toBe(0);
      } finally {
        page.off('request', onRequest);
        page.off('requestfailed', onRequestFailed);
      }
    } finally {
      await context.close();
    }
  });
});
