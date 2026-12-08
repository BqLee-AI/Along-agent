import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { chromium } from 'playwright-core';
import { HttpError } from './http.mjs';

// CDP's flattened protocol rides Chromium's inherited pipes, never a listening
// debug port. We own target startup so first requests cannot race interception.
export class BrowserPipe extends EventEmitter {
  static async launch() {
    const profile = await mkdtemp(join(tmpdir(), 'along-interactive-'));
    const child = spawn(
      chromium.executablePath(),
      [
        '--headless',
        '--remote-debugging-pipe',
        `--user-data-dir=${profile}`,
        '--no-startup-window',
        '--disable-setuid-sandbox',
        '--no-first-run',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-extensions',
        '--disable-popup-blocking',
        '--site-per-process',
        '--no-default-browser-check',
        '--disable-features=Translate,OptimizationHints,MediaRouter',
      ],
      { stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'] },
    );
    const pipe = new BrowserPipe(child, profile);
    try {
      await pipe.send('Browser.getVersion');
      await pipe.verifySandbox();
      return pipe;
    } catch (error) {
      await pipe.close();
      throw error;
    }
  }

  constructor(child, profile) {
    super();
    this.child = child;
    this.sequence = 0;
    this.callbacks = new Map();
    this.exited = new Promise((resolve) => child.once('close', resolve));
    let tail = '';
    child.stdio[4].setEncoding('utf8');
    child.stdio[4].on('data', (chunk) => {
      tail += chunk;
      if (tail.length > 12 * 1024 * 1024) return this.disconnect();
      let start = 0;
      for (let end; (end = tail.indexOf('\0', start)) !== -1; start = end + 1) {
        let message;
        try {
          message = JSON.parse(tail.slice(start, end));
        } catch {
          return this.disconnect();
        }
        if (message.id) {
          const callback = this.callbacks.get(message.id);
          if (message.error) callback?.reject(new HttpError(502, 'browser_operation_failed'));
          else callback?.resolve(message.result);
        } else this.emit('event', message.method, message.params, message.sessionId);
      }
      tail = tail.slice(start);
    });
    child.stdio[3].on('error', () => this.disconnect());
    child.stdio[4].on('error', () => this.disconnect());
    child.once('error', () => this.disconnect());
    child.once('close', () => this.disconnect());
    this.cleanup = this.exited
      .then(() => rm(profile, { recursive: true, force: true }))
      .catch(() => {});
  }

  send(method, params = {}, sessionId, signal = AbortSignal.timeout(8_000)) {
    return new Promise((resolve, reject) => {
      if (this.closed) return reject(new HttpError(410, 'browser_session_lost'));
      if (signal.aborted) return reject(signal.reason);
      const id = ++this.sequence;
      const abort = () => finish(reject, signal.reason);
      const finish = (done, value) => {
        signal.removeEventListener('abort', abort);
        this.callbacks.delete(id);
        done(value);
      };
      signal.addEventListener('abort', abort, { once: true });
      this.callbacks.set(id, {
        resolve: (value) => finish(resolve, value),
        reject: (error) => finish(reject, error),
      });
      this.child.stdio[3].write(`${JSON.stringify({ id, method, params, sessionId })}\0`);
    });
  }

  async verifySandbox() {
    const { browserContextId } = await this.send('Target.createBrowserContext');
    try {
      const { targetId } = await this.send('Target.createTarget', {
        browserContextId,
        url: 'about:blank',
      });
      const { sessionId } = await this.send('Target.attachToTarget', { targetId, flatten: true });
      await this.send('Page.enable', {}, sessionId);
      const signal = AbortSignal.timeout(5_000);
      let listener;
      const loaded = new Promise((resolve) => {
        listener = (method, _params, source) => {
          if (method === 'Page.loadEventFired' && source === sessionId) resolve();
        };
        this.on('event', listener);
      });
      try {
        await this.send('Page.navigate', { url: 'chrome://sandbox/' }, sessionId, signal);
        await new Promise((resolve, reject) => {
          const abort = () => reject(signal.reason);
          if (signal.aborted) return abort();
          signal.addEventListener('abort', abort, { once: true });
          loaded.then(() => {
            signal.removeEventListener('abort', abort);
            resolve();
          });
        });
        const result = await this.send(
          'Runtime.evaluate',
          {
            expression: 'document.querySelector("#evaluation")?.innerText',
            returnByValue: true,
          },
          sessionId,
          signal,
        );
        if (result.result.value !== 'You are adequately sandboxed.')
          throw new Error('Chromium renderer sandbox is not active');
      } finally {
        this.off('event', listener);
      }
    } finally {
      await this.send('Target.disposeBrowserContext', { browserContextId });
    }
  }

  disconnect() {
    if (this.closed) return;
    this.closed = true;
    for (const callback of this.callbacks.values())
      callback.reject(new HttpError(410, 'browser_session_lost'));
    this.child.kill('SIGKILL');
    this.emit('disconnect');
  }

  async close() {
    if (!this.closed)
      await this.send('Browser.close', {}, undefined, AbortSignal.timeout(1500)).catch(() => {});
    this.disconnect();
    await this.cleanup;
  }
}
