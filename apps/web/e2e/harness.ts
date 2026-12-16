import { spawn, type ChildProcessByStdio } from 'node:child_process';
import { createInterface } from 'node:readline';
import { resolve } from 'node:path';
import type { Readable, Writable } from 'node:stream';
import { fileURLToPath } from 'node:url';
import { chromium, type Browser, type BrowserContext, type Page } from 'playwright-core';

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

/**
 * Gracefully closes a stdio child process via stdin EOF, escalating to SIGTERM/SIGKILL,
 * awaits actual exit, and fails closed whenever the child exits non-zero, terminates by
 * signal, exited abnormally before shutdown, or required forced termination.
 */
export async function stopChildProcess(
  proc: ChildProcessByStdio<Writable, Readable, Readable | null>,
  label = 'child process',
  graceMs = 12_000,
): Promise<void> {
  const verifyExit = (
    code: number | null,
    signal: NodeJS.Signals | null,
    forced: boolean,
  ): void => {
    if (forced) {
      throw new Error(
        `${label} did not exit cleanly within ${graceMs}ms and required forced termination (code=${code}, signal=${signal})`,
      );
    }
    if (code !== 0 || signal !== null) {
      throw new Error(`${label} exited abnormally (code=${code}, signal=${signal})`);
    }
  };

  if (proc.exitCode !== null || proc.signalCode !== null) {
    verifyExit(proc.exitCode, proc.signalCode, false);
    return;
  }
  const exited = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>(
    (resolveExit) => {
      proc.once('exit', (code, signal) => resolveExit({ code, signal }));
    },
  );
  const waitForExit = async (
    timeoutMs: number,
  ): Promise<
    | { timedOut: false; code: number | null; signal: NodeJS.Signals | null }
    | { timedOut: true; code: null; signal: null }
  > => {
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      return await Promise.race([
        exited.then((outcome) => ({ timedOut: false as const, ...outcome })),
        new Promise<{ timedOut: true; code: null; signal: null }>((resolveTimeout) => {
          timer = setTimeout(
            () => resolveTimeout({ timedOut: true, code: null, signal: null }),
            timeoutMs,
          );
        }),
      ]);
    } finally {
      if (timer !== undefined) clearTimeout(timer);
    }
  };

  try {
    proc.stdin.end();
  } catch {}
  const cleanOutcome = await waitForExit(graceMs);
  if (!cleanOutcome.timedOut) {
    verifyExit(cleanOutcome.code, cleanOutcome.signal, false);
    return;
  }
  try {
    proc.kill('SIGTERM');
  } catch {}
  const termOutcome = await waitForExit(3_000);
  if (!termOutcome.timedOut) {
    verifyExit(termOutcome.code, termOutcome.signal, true);
    return;
  }
  try {
    proc.kill('SIGKILL');
  } catch {}
  const killedOutcome = await exited;
  verifyExit(killedOutcome.code, killedOutcome.signal, true);
}

/** Reads the first line from a readline interface with a bounded timeout so hung handshakes enter teardown. */
export async function readFirstLineWithTimeout(
  reader: ReturnType<typeof createInterface>,
  label: string,
  timeoutMs = 90_000,
): Promise<string> {
  const iterator = reader[Symbol.asyncIterator]();
  let timer: ReturnType<typeof setTimeout> | undefined;
  try {
    const result = await Promise.race([
      iterator.next(),
      new Promise<never>((_resolve, reject) => {
        timer = setTimeout(() => {
          reject(new Error(`${label} timed out after ${timeoutMs}ms waiting for handshake`));
        }, timeoutMs);
      }),
    ]);
    if (result.done || !result.value) {
      throw new Error(`${label} exited before reporting its handshake endpoint`);
    }
    return result.value;
  } finally {
    if (timer !== undefined) clearTimeout(timer);
  }
}

async function launchChromiumBrowser(): Promise<{
  browser: Browser;
  closeBrowser(): Promise<void>;
}> {
  // On Linux CI, Playwright launches headless Chromium directly under Bun.
  // On Windows, Bun's stdio pipe differs from Node so bridge via launchServer.
  if (process.platform !== 'win32') {
    const browser = await chromium.launch({ headless: true });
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
        const server = await chromium.launchServer({ headless: true, timeout: 15000 });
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

/** Completes the real `/login` username + password flow and waits for post-login navigation. */
export async function signInViaLoginForm(
  page: Page,
  info: E2eHostInfo,
  expectedPathPrefix = '/',
): Promise<void> {
  // Scope inside `#main-content` so Next.js streaming `<div hidden>` templates never collide.
  const form = page.locator('#main-content form');
  await form.getByRole('textbox', { name: '用户名' }).fill(info.credentials.loginName);
  await form.locator('input[name="password"]').fill(info.credentials.password);
  await form.getByRole('button', { name: '登录', exact: true }).click();
  await page.waitForURL(
    (url) => url.pathname !== '/login' && url.pathname.startsWith(expectedPathPrefix),
  );
}

/** Opens the E2E bot and starts a clean conversation when already inside an active thread. */
export async function openFreshConversation(page: Page, info: E2eHostInfo): Promise<void> {
  await page.goto(`${info.webUrl}/conversations?bot_id=${encodeURIComponent(info.botId)}`);
  await page.locator('#task-message').waitFor({ state: 'visible' });
  const newChatButton = page.getByRole('button', { name: '新对话', exact: true });
  if (await newChatButton.isVisible()) {
    const previousUrl = page.url();
    await newChatButton.click();
    await page.waitForURL(
      (url) => url.href !== previousUrl && url.searchParams.has('conversation_id'),
    );
    await page.locator('#task-message').waitFor({ state: 'visible' });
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
