import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';
import {
  readFirstLineWithTimeout,
  stopChildProcess,
} from '../test/helpers/child-process-lifecycle';

const REPO_ROOT = resolve(fileURLToPath(new URL('../../..', import.meta.url)));

export type E2eScriptedStreamStage = {
  chunk: string;
  gate?: string;
};

export type E2eScriptedTurn = {
  chunks?: string[];
  gateAfterFirstChunk?: string;
  stages?: E2eScriptedStreamStage[];
  toolCall?: {
    name: string;
    args: Record<string, unknown>;
    injectReceiptTools?: string[];
    injectReadInvocation?: boolean;
    injectLatestDocumentApproval?: boolean;
  };
};

export type E2eHostInfo = {
  webUrl: string;
  apiUrl: string;
  ownerId: string;
  botId: string;
  botName: string;
  workspaceId: string;
  mcpEndpoint: string;
  credentials: {
    loginName: string;
    password: string;
    displayName: string;
  };
};

export type E2eControlClient = {
  info(): Promise<E2eHostInfo>;
  resetModel(): Promise<void>;
  modelCallCount(): Promise<number>;
  queueTurns(turns: E2eScriptedTurn[]): Promise<void>;
  waitForGate(name: string, timeoutMs?: number): Promise<{ entered: boolean; aborted: boolean }>;
  gateStatus(name: string): Promise<{
    exists: boolean;
    entered: boolean;
    released: boolean;
    aborted: boolean;
  }>;
  releaseGate(name: string): Promise<void>;
  revokeAllSessions(): Promise<number>;
  resetWorkspaceFile(content?: string): Promise<void>;
  readWorkspaceFile(): Promise<string>;
  latestDocumentApproval(): Promise<{
    id: string;
    state: string;
    run_id: string;
    conversation_id: string;
  } | null>;
  readTask(taskId: string): Promise<{ id: string; state: string; wall_time: string } | null>;
  readRun(runId: string): Promise<{ id: string; status: string; conversation_id: string } | null>;
  latestRun(): Promise<{ id: string; status: string; conversation_id: string } | null>;
};

export type E2eHarness = {
  control: E2eControlClient;
  info: E2eHostInfo;
  browser: Browser;
  newPage(): Promise<{ context: BrowserContext; page: Page }>;
  close(): Promise<void>;
};

async function controlJson<T>(controlUrl: string, path: string, init?: RequestInit): Promise<T> {
  const response = await fetch(`${controlUrl}${path}`, {
    ...init,
    headers: {
      'content-type': 'application/json',
      ...(init?.headers ?? {}),
    },
  });
  const text = await response.text();
  if (!response.ok) {
    throw new Error(`E2E control ${path} failed (${response.status}): ${text}`);
  }
  return JSON.parse(text) as T;
}

function createControlClient(controlUrl: string): E2eControlClient {
  return {
    info: () => controlJson<E2eHostInfo>(controlUrl, '/control/info'),
    async resetModel() {
      await controlJson(controlUrl, '/control/model/reset', { method: 'POST', body: '{}' });
    },
    async modelCallCount() {
      const data = await controlJson<{ count: number }>(controlUrl, '/control/model/calls');
      return data.count;
    },
    async queueTurns(turns) {
      await controlJson(controlUrl, '/control/model/queue', {
        method: 'POST',
        body: JSON.stringify({ turns }),
      });
    },
    waitForGate: (name, timeoutMs = 20_000) =>
      controlJson<{ entered: boolean; aborted: boolean }>(controlUrl, '/control/model/gate/wait', {
        method: 'POST',
        body: JSON.stringify({ name, timeoutMs }),
      }),
    gateStatus: (name) =>
      controlJson<{ exists: boolean; entered: boolean; released: boolean; aborted: boolean }>(
        controlUrl,
        `/control/model/gate/status?name=${encodeURIComponent(name)}`,
      ),
    async releaseGate(name) {
      await controlJson(controlUrl, '/control/model/gate/release', {
        method: 'POST',
        body: JSON.stringify({ name }),
      });
    },
    async revokeAllSessions() {
      const data = await controlJson<{ revoked: number }>(
        controlUrl,
        '/control/sessions/revoke-all',
        { method: 'POST', body: '{}' },
      );
      return data.revoked;
    },
    async resetWorkspaceFile(content) {
      await controlJson(controlUrl, '/control/workspace/reset', {
        method: 'POST',
        body: JSON.stringify(content === undefined ? {} : { content }),
      });
    },
    async readWorkspaceFile() {
      const data = await controlJson<{ content: string }>(controlUrl, '/control/workspace/file');
      return data.content;
    },
    async latestDocumentApproval() {
      const data = await controlJson<{
        approval: { id: string; state: string; run_id: string; conversation_id: string } | null;
      }>(controlUrl, '/control/db/latest-document-approval');
      return data.approval;
    },
    async readTask(taskId) {
      const data = await controlJson<{
        task: { id: string; state: string; wall_time: string } | null;
      }>(controlUrl, `/control/db/task/${encodeURIComponent(taskId)}`);
      return data.task;
    },
    async readRun(runId) {
      const data = await controlJson<{
        run: { id: string; status: string; conversation_id: string } | null;
      }>(controlUrl, `/control/db/run/${encodeURIComponent(runId)}`);
      return data.run;
    },
    async latestRun() {
      const data = await controlJson<{
        run: { id: string; status: string; conversation_id: string } | null;
      }>(controlUrl, '/control/db/latest-run');
      return data.run;
    },
  };
}

async function launchChromiumBrowser(): Promise<{
  browser: Browser;
  closeBrowser(): Promise<void>;
}> {
  // On Linux CI, Playwright launches headless Chromium directly under Bun.
  // On Windows, Bun's stdio pipe differs from Node so bridge via launchServer.
  if (process.platform !== 'win32') {
    const browser = await chromium.launch({
      headless: true,
      executablePath: process.env.WEB_E2E_CHROMIUM_EXECUTABLE,
    });
    return {
      browser,
      closeBrowser: () => browser.close(),
    };
  }
  const driver = spawn(
    'node',
    [
      '--input-type=module',
      '-e',
      `
        import { chromium } from 'playwright-core';
        // CI uses the pinned Playwright bundle; local isolated fixture runs may use an installed Chromium.
        const server = await chromium.launchServer({ headless: true, timeout: 15000, executablePath: process.env.WEB_E2E_CHROMIUM_EXECUTABLE });
        console.log(server.wsEndpoint());
        process.stdin.resume();
        process.stdin.once('end', () => server.close());
      `,
    ],
    { cwd: resolve(REPO_ROOT, 'apps/web'), stdio: ['pipe', 'pipe', 'inherit'] },
  );
  const output = createInterface({ input: driver.stdout });
  let browser: Browser | undefined;
  const teardownDriver = async () => {
    const errors: unknown[] = [];
    try {
      await browser?.close();
    } catch (error) {
      errors.push(error);
    }
    output.close();
    try {
      await stopChildProcess(driver, 'Playwright Chromium driver', 5_000);
    } catch (error) {
      errors.push(error);
    }
    if (errors.length === 1) throw errors[0];
    if (errors.length > 1) {
      throw new AggregateError(errors, 'Playwright Chromium driver teardown failed');
    }
  };
  try {
    const wsEndpoint = await readFirstLineWithTimeout(output, 'Playwright Chromium server', 20_000);
    browser = await chromium.connect(wsEndpoint, { timeout: 10_000 });
    return {
      browser,
      closeBrowser: teardownDriver,
    };
  } catch (error) {
    try {
      await teardownDriver();
    } catch (cleanupError) {
      throw new AggregateError(
        [error, cleanupError],
        'Playwright Chromium launch and cleanup failed',
      );
    }
    throw error;
  }
}

/**
 * Boots the isolated PG16 + API + Next.js + model fixture host and headless Chromium.
 * Fails closed when neither DATABASE_URL nor E2E_CONTROL_URL is configured and tears down
 * any partially started host/browser resources before propagating startup errors.
 */
export async function startE2eHarness(): Promise<E2eHarness> {
  if (!process.env.DATABASE_URL && !process.env.E2E_CONTROL_URL) {
    throw new Error(
      'Web E2E requires DATABASE_URL or E2E_CONTROL_URL; refusing to skip critical journeys.',
    );
  }

  let hostProc: ChildProcessByStdio<Writable, Readable, null> | undefined;
  let hostLineReader: ReturnType<typeof createInterface> | undefined;
  let closeBrowser: (() => Promise<void>) | undefined;
  let closingPromise: Promise<void> | undefined;

  const teardownAll = () => {
    closingPromise ??= (async () => {
      const errors: unknown[] = [];
      try {
        await closeBrowser?.();
      } catch (error) {
        errors.push(error);
      }
      hostLineReader?.close();
      if (hostProc) {
        try {
          await stopChildProcess(hostProc, 'web-e2e-host', 12_000);
        } catch (error) {
          errors.push(error);
        }
      }
      if (errors.length === 1) throw errors[0];
      if (errors.length > 1) {
        throw new AggregateError(errors, 'E2E harness teardown encountered multiple errors');
      }
    })();
    return closingPromise;
  };

  try {
    let controlUrl = process.env.E2E_CONTROL_URL;
    if (!controlUrl) {
      hostProc = spawn(
        process.execPath,
        ['--no-env-file', resolve(REPO_ROOT, 'scripts/ci/web-e2e-host.ts')],
        {
          cwd: REPO_ROOT,
          env: process.env,
          stdio: ['pipe', 'pipe', 'inherit'],
        },
      );
      hostLineReader = createInterface({ input: hostProc.stdout });
      const handshakeLine = await readFirstLineWithTimeout(hostLineReader, 'web-e2e-host', 90_000);
      const parsed = JSON.parse(handshakeLine) as { controlUrl?: string };
      if (!parsed.controlUrl) {
        throw new Error(`Unexpected web-e2e-host handshake: ${handshakeLine}`);
      }
      controlUrl = parsed.controlUrl;
    }

    const control = createControlClient(controlUrl);
    const info = await control.info();
    const launched = await launchChromiumBrowser();
    closeBrowser = launched.closeBrowser;

    return {
      control,
      info,
      browser: launched.browser,
      async newPage() {
        const context = await launched.browser.newContext({
          viewport: { width: 1440, height: 900 },
          reducedMotion: 'reduce',
        });
        const page = await context.newPage();
        page.setDefaultTimeout(20_000);
        return { context, page };
      },
      close: teardownAll,
    };
  } catch (error) {
    try {
      await teardownAll();
    } catch (cleanupError) {
      throw new AggregateError([error, cleanupError], 'E2E harness startup and cleanup failed');
    }
    throw error;
  }
}

/** Completes the real two-step `/login` username -> password flow and waits for post-login navigation. */
export async function signInViaLoginForm(
  page: Page,
  info: E2eHostInfo,
  expectedPathPrefix = '/',
): Promise<void> {
  // Scope inside `#main-content` so Next.js streaming `<div hidden>` templates never collide.
  const form = page.locator('#main-content form');
  await form.getByRole('textbox', { name: '用户名' }).fill(info.credentials.loginName);
  await form.getByRole('button', { name: '下一步', exact: true }).click();
  await form.locator('input[name="password"]').fill(info.credentials.password);
  await form.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(
    (url) => url.pathname !== '/login' && url.pathname.startsWith(expectedPathPrefix),
  );
}

/** Opens the E2E bot and starts a clean conversation when already inside an active thread. */
export async function openFreshConversation(page: Page, info: E2eHostInfo): Promise<void> {
  const loadedConversations = new Set<string>();
  const waiters = new Map<string, Array<() => void>>();
  const onResponse = (response: {
    url(): string;
    ok(): boolean;
    request(): { method(): string };
  }) => {
    if (response.request().method() !== 'GET' || !response.ok()) return;
    const match = /^\/api\/v1\/conversations\/([^/]+)\/messages$/.exec(
      new URL(response.url()).pathname,
    );
    if (!match?.[1]) return;
    const conversationId = decodeURIComponent(match[1]);
    loadedConversations.add(conversationId);
    const pending = waiters.get(conversationId);
    if (pending) {
      waiters.delete(conversationId);
      for (const resolve of pending) resolve();
    }
  };
  const waitForConversationReady = async (conversationId: string) => {
    if (!loadedConversations.has(conversationId)) {
      await new Promise<void>((resolve, reject) => {
        const timer = setTimeout(() => {
          const list = waiters.get(conversationId);
          if (list) {
            const index = list.indexOf(onLoaded);
            if (index >= 0) list.splice(index, 1);
            if (!list.length) waiters.delete(conversationId);
          }
          reject(new Error(`Timed out waiting for conversation ${conversationId} messages load`));
        }, 20_000);
        const onLoaded = () => {
          clearTimeout(timer);
          resolve();
        };
        const list = waiters.get(conversationId) ?? [];
        list.push(onLoaded);
        waiters.set(conversationId, list);
      });
    }
    // Waiting for the specific conversation's GET /messages AND enabled chat-tools proves React
    // committed hydration, ran the mount reset effect (setInput('')), and finished initial refresh().
    await page.locator('#task-message').waitFor({ state: 'visible' });
    await page.locator('[data-testid="chat-tools"]:not([disabled])').waitFor({ state: 'visible' });
  };

  page.on('response', onResponse);
  try {
    await page.goto(`${info.webUrl}/conversations?bot_id=${encodeURIComponent(info.botId)}`);
    await page.locator('#task-message').waitFor({ state: 'visible' });
    const initialConversationId = new URL(page.url()).searchParams.get('conversation_id');
    if (initialConversationId) await waitForConversationReady(initialConversationId);
    const newChatButton = page.getByRole('button', { name: '新对话', exact: true });
    if (await newChatButton.isVisible()) {
      const previousUrl = page.url();
      await newChatButton.click();
      await page.waitForURL(
        (url) => url.href !== previousUrl && url.searchParams.has('conversation_id'),
      );
      const nextConversationId = new URL(page.url()).searchParams.get('conversation_id');
      if (nextConversationId) await waitForConversationReady(nextConversationId);
    }
  } finally {
    page.off('response', onResponse);
  }
}

/** Polls an async predicate with a bounded attempt budget (zero Date construction). */
export async function pollUntil<T>(
  check: () => Promise<T | null | undefined | false>,
  label: string,
  maxAttempts = 80,
  intervalMs = 200,
): Promise<T> {
  for (let attempt = 0; attempt < maxAttempts; attempt += 1) {
    const value = await check();
    if (value) return value;
    await Bun.sleep(intervalMs);
  }
  throw new Error(`Timed out waiting for ${label}`);
}
