import { spawn } from 'node:child_process';
import { EventEmitter } from 'node:events';
import { mkdtemp, readdir, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { HttpError } from './http.mjs';

const linux = process.platform === 'linux';
const startupMs = 15_000;
const terminationMs = 1500;

export function chromiumEnvironment(home = tmpdir()) {
  // Never inherit runner authentication keys, tokens, or unrelated app config.
  return {
    PATH: process.env.PATH ?? '/usr/bin:/bin',
    LANG: process.env.LANG ?? 'C.UTF-8',
    HOME: home,
    TMPDIR: home,
  };
}

async function readProc(pid, name) {
  try {
    return await readFile(`/proc/${pid}/${name}`, 'utf8');
  } catch (error) {
    if (error.code !== 'ENOENT' && error.code !== 'ESRCH') throw error;
  }
}

async function sessionMembers(leaders) {
  const trees = new Map();
  for (const leader of leaders) trees.set(leader, []);
  for (const pid of await readdir('/proc')) {
    if (!/^\d+$/u.test(pid)) continue;
    const stat = await readProc(pid, 'stat');
    if (!stat) continue;
    const [state, , group, session] = stat.slice(stat.lastIndexOf(')') + 2).split(' ');
    const tree = trees.get(Number(session));
    if (tree && state !== 'Z' && state !== 'X')
      tree.push({ pid: Number(pid), group: Number(group) });
  }
  return trees;
}

async function members(leader) {
  if (!linux || !leader) return [];
  return (await sessionMembers([leader])).get(leader);
}

// Each detached Chromium owns a Linux session. Scan /proc once for all live
// session IDs, including descendants that have changed process groups.
export async function readProcessUsage(leaders) {
  const trees = await sessionMembers(leaders);
  const usage = new Map();
  for (const [leader, processes] of trees) {
    let memoryKiB = 0;
    try {
      for (const { pid } of processes) {
        const status = await readProc(pid, 'status');
        if (!status) continue;
        // Anonymous resident + swapped pages approximate private pressure
        // without counting shared Chromium libraries against every renderer.
        memoryKiB += Number(/^RssAnon:\s+(\d+)/mu.exec(status)?.[1] ?? 0);
        memoryKiB += Number(/^VmSwap:\s+(\d+)/mu.exec(status)?.[1] ?? 0);
      }
    } catch {
      // An unreadable tree fails closed without losing accounting for its peers.
      continue;
    }
    usage.set(leader, { count: processes.length, memoryKiB });
  }
  return usage;
}

function kill(pid, signal) {
  try {
    process.kill(pid, signal);
  } catch (error) {
    if (error.code !== 'ESRCH') throw error;
  }
}

// CDP's flattened protocol rides Chromium's inherited pipes, never a listening
// debug port. We own target startup so first requests cannot race interception.
export class BrowserPipe extends EventEmitter {
  static async launch(inputSignal = AbortSignal.timeout(startupMs), onSpawn) {
    const signal = AbortSignal.any([inputSignal, AbortSignal.timeout(startupMs)]);
    signal.throwIfAborted();
    const profile = await mkdtemp(join(tmpdir(), 'along-interactive-session-'));
    let pipe;
    try {
      signal.throwIfAborted();
      // Playwright is present only in the runner image, not on API or unit-test hosts.
      const { chromium } = await import('playwright-core');
      signal.throwIfAborted();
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
          '--disable-crash-reporter',
          '--disable-breakpad',
          '--disable-sync',
          '--disable-extensions',
          '--disable-popup-blocking',
          '--site-per-process',
          '--no-default-browser-check',
          '--disable-features=Translate,OptimizationHints,MediaRouter',
        ],
        {
          detached: linux,
          env: chromiumEnvironment(profile),
          stdio: ['ignore', 'ignore', 'ignore', 'pipe', 'pipe'],
        },
      );
      pipe = new BrowserPipe(child, profile);
      onSpawn?.(pipe);
      await pipe.send('Browser.getVersion', {}, undefined, signal);
      await pipe.verifySandbox(signal);
      signal.throwIfAborted();
      return pipe;
    } catch (error) {
      if (pipe) await pipe.close();
      else await rm(profile, { recursive: true, force: true });
      throw error;
    }
  }

  constructor(child, profile) {
    super();
    this.child = child;
    this.profile = profile;
    this.sequence = 0;
    this.callbacks = new Map();
    this.exited = new Promise((resolve) =>
      child.once('close', () => {
        this.childExited = true;
        resolve();
      }),
    );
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
    // Descendants can keep inherited descriptors open after the leader crashes.
    // Start reaping on exit; still wait for close before removing its profile.
    child.once('exit', () => this.disconnect());
  }

  get pid() {
    return this.child.pid;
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

  async verifySandbox(signal) {
    const { browserContextId } = await this.send(
      'Target.createBrowserContext',
      {},
      undefined,
      signal,
    );
    try {
      const { targetId } = await this.send(
        'Target.createTarget',
        { browserContextId, url: 'about:blank' },
        undefined,
        signal,
      );
      const { sessionId } = await this.send(
        'Target.attachToTarget',
        { targetId, flatten: true },
        undefined,
        signal,
      );
      await this.send('Page.enable', {}, sessionId, signal);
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
      if (!signal.aborted)
        await this.send('Target.disposeBrowserContext', { browserContextId }, undefined, signal);
    }
  }

  async signalTree(signal) {
    if (linux && this.child.pid) {
      const leader = this.child.pid;
      kill(-leader, signal);
      // Chromium subprocesses normally inherit the process group. Include
      // any subprocess that created another group inside the same session.
      for (const { pid, group } of await members(leader)) if (group !== leader) kill(pid, signal);
    } else if (!this.childExited) this.child.kill(signal);
  }

  async terminate() {
    await this.signalTree('SIGTERM');
    let timer;
    try {
      await Promise.race([
        this.exited,
        new Promise((resolve) => {
          timer = setTimeout(resolve, terminationMs);
        }),
      ]);
    } finally {
      clearTimeout(timer);
    }
    if (!this.childExited || (await members(this.child.pid)).length)
      await this.signalTree('SIGKILL');
    await this.exited;
    // The leader's exit alone does not imply every renderer is gone.
    const deadline = Date.now() + terminationMs;
    while ((await members(this.child.pid)).length) {
      if (Date.now() >= deadline) throw new Error('Chromium subprocesses did not terminate');
      await new Promise((resolve) => setTimeout(resolve, 20));
    }
    await rm(this.profile, { recursive: true, force: true });
  }

  disconnect() {
    if (this.closed) return;
    this.closed = true;
    for (const callback of this.callbacks.values())
      callback.reject(new HttpError(410, 'browser_session_lost'));
    this.cleanup = this.terminate();
    // Launch or the owning session joins this cleanup, including on crashes.
    void this.cleanup.catch(() => {});
    this.emit('disconnect');
  }

  close() {
    this.disconnect();
    return this.cleanup;
  }
}
