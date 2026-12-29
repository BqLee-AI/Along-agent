import { HttpError } from '../../shared/http.mjs';
import { publicUrl } from '../../egress/public-page.mjs';
import { launchChromium, readProcessUsage } from '../render.mjs';
import {
  conflict,
  leaseMs,
  lost,
  maxMemoryKiB,
  maxProcesses,
  parseOperation,
  raceSignal,
  viewport,
} from './protocol.mjs';
import { BrowserSession } from './session.mjs';

export { viewport };

export class InteractiveBrowser {
  constructor(
    exchange,
    {
      launch = (signal) => launchChromium({ signal }),
      sampleUsage = process.platform === 'linux' ? readProcessUsage : undefined,
      maxSessions = process.env.BROWSER_MAX_SESSIONS,
      leaseMs: sessionLeaseMs = leaseMs,
    } = {},
  ) {
    this.exchange = exchange;
    this.launch = launch;
    this.sampleUsage = sampleUsage;
    const limit =
      typeof maxSessions === 'string' && !maxSessions.trim() ? NaN : Number(maxSessions);
    this.maxSessions = Number.isFinite(limit) ? Math.max(1, Math.min(16, Math.trunc(limit))) : 2;
    this.leaseMs = sessionLeaseMs;
    this.sessions = new Map();
    this.recentlyClosed = new Map();
    this.ended = new AbortController();
  }

  async qualify(signal) {
    if (!this.qualifying) {
      const live = [...this.sessions.values()].filter((s) => !s.ended.signal.aborted);
      if (!live.some((s) => s.initialized)) {
        if (this.sessions.size >= this.maxSessions) {
          if (!live.length) throw new HttpError(503, 'busy');
          await raceSignal(Promise.any(live.map((s) => s.starting)), signal);
        } else {
          const probeSignal = AbortSignal.any([
            signal,
            this.ended.signal,
            AbortSignal.timeout(15_000),
          ]);
          this.qualifying = (async () => {
            const pw = await this.launch(probeSignal);
            await pw.close();
            probeSignal.throwIfAborted();
          })().finally(() => {
            this.qualifying = undefined;
          });
        }
      }
    }
    await this.qualifying;
    this.ended.signal.throwIfAborted();
    signal.throwIfAborted();
    return { qualified: (await this.exchange({ control: 'qualify' }, signal))?.qualified === true };
  }

  async handle(raw, signal, ownerId) {
    this.ended.signal.throwIfAborted();
    if (raw?.op === 'qualify' && Object.keys(raw).length === 1) return this.qualify(signal);
    const request = parseOperation(raw);
    const { sessionId, op } = request;
    let session = this.sessions.get(sessionId);
    if (session && session.ownerId !== ownerId) throw new HttpError(401, 'unauthorized');
    if (op === 'retire' || op === 'close') {
      this.rememberClosed(sessionId);
      const retired = session
        ? await session.close()
        : op === 'close' ||
          (await this.exchange({ control: 'retire', sessionId }, signal))?.retired === sessionId;
      if (!retired) throw conflict('retirement_unconfirmed');
      return {
        state: 'model',
        origin: null,
        ...(op === 'retire' ? { result: { retired: sessionId } } : {}),
      };
    }
    if (op === 'start') {
      if (session || this.recentlyClosed.has(sessionId)) throw conflict('browser_already_started');
      if (this.sessions.size + Number(Boolean(this.qualifying)) >= this.maxSessions)
        throw new HttpError(503, 'busy');
      const url = publicUrl(request.url);
      session = new BrowserSession(this, sessionId, url.origin, ownerId);
      this.sessions.set(sessionId, session);
      if (this.sampleUsage && !this.monitorTimer) {
        this.monitorTimer = setInterval(() => void this.monitorProcesses(), 1000);
        this.monitorTimer.unref();
      }
      try {
        return await session.start(url, signal);
      } catch (error) {
        await session.close();
        throw error;
      }
    }
    if (!session || session.ended.signal.aborted) {
      await session?.close();
      throw lost();
    }
    if (op === 'act' && request.action.type === 'wait_for_user')
      return session.waitForHuman(signal);
    if (op === 'act' && session.mode === 'human') throw conflict('human_control_active');
    return session.run(request, signal);
  }

  async monitorProcesses() {
    if (this.monitoring) return;
    const active = new Map();
    for (const s of this.sessions.values()) {
      if (s.pwBrowser?.pid && !s.ended.signal.aborted) active.set(s.pwBrowser.pid, s);
    }
    if (!active.size) return;
    this.monitoring = true;
    let usage;
    try {
      usage = await this.sampleUsage(active.keys());
    } catch {
      // Fail closed if process accounting is unavailable.
    } finally {
      this.monitoring = false;
    }
    for (const [pid, session] of active) {
      const tree = usage?.get(pid);
      if (!tree || tree.count > maxProcesses || tree.memoryKiB > maxMemoryKiB) void session.close();
    }
  }

  removeSession(id) {
    this.sessions.delete(id);
    if (!this.sessions.size) {
      clearInterval(this.monitorTimer);
      this.monitorTimer = undefined;
    }
  }

  rememberClosed(id) {
    const now = Date.now();
    for (const [k, exp] of this.recentlyClosed) {
      if (exp > now) break;
      this.recentlyClosed.delete(k);
    }
    this.recentlyClosed.delete(id);
    this.recentlyClosed.set(id, now + leaseMs);
  }

  async close() {
    this.ended.abort(lost());
    const results = await Promise.allSettled([
      ...[...this.sessions.values()].map((s) => s.close()),
      this.qualifying?.catch(() => {}),
    ]);
    const errors = results.filter((r) => r.status === 'rejected').map((r) => r.reason);
    if (errors.length) throw new AggregateError(errors, 'browser session cleanup failed');
  }
}
