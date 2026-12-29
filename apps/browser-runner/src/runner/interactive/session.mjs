import { randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
import { HttpError, MAX_DOWNLOAD_BYTES } from '../../shared/http.mjs';
import { publicUrl } from '../../egress/public-page.mjs';
import { runHumanInput, runSessionAction } from './actions.mjs';
import {
  clip,
  conflict,
  invalid,
  lost,
  maxActions,
  maxHumanImageBytes,
  maxResourceUrls,
  maxSites,
  maxTabs,
  raceSignal,
  uuid,
  viewport,
} from './protocol.mjs';
import { forwardRoute, handleSessionRoute, sanitizeDownloadName } from './route.mjs';

export class BrowserSession {
  constructor(browser, id, origin, ownerId) {
    Object.assign(this, {
      browser,
      id,
      ownerId,
      sites: new Map([[origin, 'site']]),
      resourceUrls: new Set(),
      blockedResources: new Map(),
      mode: 'model',
      ended: new AbortController(),
      activity: new AbortController(),
      tabs: new Map(),
      byPage: new Map(),
      refs: new Map(),
      dialog: undefined,
      requests: 0,
      sentBytes: 0,
      actions: 0,
      outbound: 0,
      outboundQueue: [],
      executing: 0,
      epoch: 0,
      humanReturned: 0,
      modelSeenReturn: 0,
      busy: true,
    });
    this.timer = setTimeout(() => void this.close(), browser.leaseMs);
    this.timer.unref();
  }

  signal(s) {
    return AbortSignal.any([this.ended.signal, s]);
  }
  bump() {
    this.lastActivity = Date.now();
    this.activity.abort();
    this.activity = new AbortController();
  }
  invalidate() {
    this.refs.clear();
  }
  origin(tab = this.active) {
    try {
      const origin = publicUrl(tab?.page?.url() ?? '').origin;
      return this.sites.get(origin) === 'site' ? origin : null;
    } catch {
      return null;
    }
  }
  privateDocument(tab) {
    return Boolean(tab && tab.privateDocSeq !== undefined && tab.privateDocSeq === tab.docSeq);
  }
  markPrivate(tab) {
    tab.privateDocSeq = tab.docSeq;
    tab.privateView = true;
    tab.title = '';
  }
  dialogView() {
    return this.dialog ? { type: this.dialog.type, message: this.dialog.message } : undefined;
  }
  state(extra) {
    return {
      state: this.mode,
      origin: this.origin(),
      ...(this.mode === 'human' ? { generation: this.epoch } : {}),
      ...(this.pending ? { pending: this.pending.preview } : {}),
      ...(this.blockedOrigin ? { blockedOrigin: this.blockedOrigin } : {}),
      ...(this.blockedResources.size
        ? { blockedResources: [...this.blockedResources.values()] }
        : {}),
      ...extra,
    };
  }

  async start(url, inputSignal) {
    const signal = this.signal(inputSignal);
    try {
      this.starting = this.initialize(signal);
      await this.starting;
      this.active = await this.newTab(signal);
      return await this.perform(this.active, () => this.navigate(this.active, url), signal);
    } finally {
      this.busy = false;
    }
  }

  async initialize(signal) {
    signal.throwIfAborted();
    const { generation } = await this.browser.exchange(
      { control: 'open', sessionId: this.id },
      AbortSignal.timeout(2000),
    );
    if (typeof generation !== 'string' || !uuid.test(generation)) throw lost();
    this.egressGeneration = generation;
    signal.throwIfAborted();
    this.pwBrowser = await this.browser.launch(signal, (pw) => {
      this.pwBrowser = pw;
    });
    this.pwBrowser.once('disconnected', () => void this.close());
    signal.throwIfAborted();
    this.context = await this.pwBrowser.newContext({
      viewport,
      deviceScaleFactor: 1,
      isMobile: false,
      serviceWorkers: 'block',
      acceptDownloads: true,
    });
    await this.context.route('**/*', (route) => handleSessionRoute(this, route));
    this.context.on('page', (page) => this.attachPage(page, true));
    this.initialized = true;
  }

  close() {
    if (!this.closing) {
      this.closing = Promise.resolve().then(() => this.finishClose());
      void this.closing.catch(() => console.error('browser_session_cleanup_failed'));
      this.ended.abort(lost());
      clearTimeout(this.timer);
      this.activity.abort();
      this.browser.rememberClosed(this.id);
    }
    return this.closing;
  }

  async finishClose() {
    await this.dropPending();
    this.dismissDialogSync();
    this.tabs.clear();
    this.byPage.clear();
    this.refs.clear();
    this.blockedResources.clear();
    const retirement = Promise.resolve()
      .then(() =>
        this.browser.exchange({ control: 'retire', sessionId: this.id }, AbortSignal.timeout(2000)),
      )
      .then(
        (r) => r?.retired === this.id,
        () => false,
      );
    const closed = await Promise.allSettled([
      this.context?.close().catch(() => {}),
      this.pwBrowser?.close().catch(() => {}),
      retirement,
    ]);
    this.browser.removeSession(this.id);
    return closed[2].status === 'fulfilled' && closed[2].value === true;
  }

  attachPage(page, isPopup = false) {
    if (this.byPage.has(page)) return this.byPage.get(page);
    if (this.ended.signal.aborted || this.tabs.size >= maxTabs) {
      void page.close().catch(() => {});
      return undefined;
    }
    const tab = {
      id: randomUUID(),
      page,
      docSeq: 1,
      privateDocSeq: undefined,
      privateView: this.mode === 'human',
      title: '',
      loading: isPopup,
    };
    this.tabs.set(tab.id, tab);
    this.byPage.set(page, tab);
    page.on('domcontentloaded', () => {
      tab.docSeq++;
      tab.loading = false;
      tab.privateView = this.mode === 'human';
      tab.title = '';
      if (this.pending?.tab === tab) void this.dropPending();
      this.invalidate();
      this.bump();
    });
    page.on('load', () => {
      tab.loading = false;
      this.bump();
    });
    page.on('framenavigated', (f) => {
      if (f === page.mainFrame()) {
        this.invalidate();
        this.bump();
      }
    });
    page.on('dialog', (dialog) => {
      if (this.mode === 'human' || this.ended.signal.aborted)
        return void dialog.dismiss().catch(() => {});
      const type = ['alert', 'confirm', 'prompt', 'beforeunload'].includes(dialog.type())
        ? dialog.type()
        : 'alert';
      this.dialog = { tab, dialog, type, message: clip(dialog.message(), 500) };
      this.bump();
    });
    page.on('download', (d) => this.handleDownload(tab, d));
    page.on('filechooser', () => {});
    page.on('close', () => this.detachPage(tab));
    page.on('crash', () => void this.close());
    this.bump();
    return tab;
  }

  detachPage(tab) {
    this.tabs.delete(tab.id);
    this.byPage.delete(tab.page);
    if (this.pending?.tab === tab) void this.dropPending();
    if (this.dialog?.tab === tab) this.dialog = undefined;
    if (this.active === tab) {
      this.active = [...this.tabs.values()].at(-1);
      this.blockedResources.clear();
      if (!this.active) void this.close();
    }
    this.invalidate();
    this.bump();
  }

  async newTab(signal) {
    if (this.tabs.size >= maxTabs) throw conflict('tab_limit');
    const page = await raceSignal(this.context.newPage(), signal);
    const tab = this.attachPage(page, false);
    if (!tab) throw conflict('tab_limit');
    return tab;
  }

  async run(request, inputSignal) {
    if (this.busy) throw conflict('browser_busy');
    if (request.op === 'act' && this.actions >= maxActions)
      throw new HttpError(429, 'browser_budget_exhausted');
    const signal = this.signal(inputSignal);
    this.busy = true;
    try {
      if (request.op === 'state') {
        return this.mode === 'human' ? await this.withImage(signal) : this.state();
      }
      if (request.op === 'grant') return this.grant(request);
      if (request.op === 'takeover') {
        if (!this.active) throw lost();
        if (this.mode !== 'human') {
          this.mode = 'human';
          this.epoch++;
          await this.dropPending();
          this.dismissDialogSync();
          this.invalidate();
          this.markPrivate(this.active);
        }
        return await this.withImage(signal);
      }
      if (request.op === 'return') {
        this.requireHumanGeneration(request.generation);
        this.mode = 'model';
        this.epoch++;
        this.humanReturned++;
        await this.dropPending();
        this.dismissDialogSync();
        this.invalidate();
        this.bump();
        return this.state();
      }
      if (request.op === 'deny') {
        if (request.human) this.requireHumanGeneration(this.epoch);
        this.requirePending(request);
        await this.dropPending();
        return request.human ? await this.withImage(signal) : this.state();
      }
      if (request.op === 'release') return await this.release(request, signal);
      if (request.op === 'human') {
        this.requireHumanGeneration(request.generation);
        if (this.pending) throw conflict('pending_effect_active');
        return await runHumanInput(this, request.input, request.origin, signal);
      }
      this.actions++;
      return await runSessionAction(this, request.action, signal);
    } finally {
      this.busy = false;
    }
  }

  grant(request) {
    if (request.scope === 'site') {
      const origin = publicUrl(request.origin).origin;
      if (request.origin !== origin || (!this.sites.has(origin) && this.sites.size >= maxSites))
        throw invalid();
      this.sites.set(origin, 'site');
      for (const [href, item] of this.blockedResources)
        if (item.origin === origin) this.blockedResources.delete(href);
      if (this.blockedOrigin === origin) this.blockedOrigin = undefined;
      return this.state();
    }
    const items =
      request.scope === 'resources'
        ? request.resources
        : [{ origin: request.origin, url: request.resourceUrl }];
    const parsed = [];
    const newSites = new Set();
    const newUrls = new Set();
    for (const item of items) {
      const origin = publicUrl(item.origin).origin;
      const url = publicUrl(item.url);
      if (item.origin !== origin || url.origin !== origin) throw invalid();
      if (!this.sites.has(origin)) newSites.add(origin);
      if (!this.resourceUrls.has(url.href)) newUrls.add(url.href);
      parsed.push({ origin, href: url.href });
    }
    if (
      this.sites.size + newSites.size > maxSites ||
      this.resourceUrls.size + newUrls.size > maxResourceUrls
    )
      throw invalid();
    for (const { origin, href } of parsed) {
      this.resourceUrls.add(href);
      if (!this.sites.has(origin)) this.sites.set(origin, 'resource');
      this.blockedResources.delete(href);
      if (this.blockedOrigin === origin) this.blockedOrigin = undefined;
    }
    return this.state();
  }

  requireHumanGeneration(generation) {
    if (this.mode !== 'human') throw conflict('human_control_inactive');
    if (generation !== this.epoch) throw conflict('stale_human_generation');
  }

  async waitForHuman(inputSignal) {
    const signal = this.signal(inputSignal);
    while (this.mode !== 'model' || this.modelSeenReturn === this.humanReturned)
      await this.waitActivity(signal);
    signal.throwIfAborted();
    this.modelSeenReturn = this.humanReturned;
    return this.state({ result: { kind: 'action' } });
  }

  async dropPending() {
    const p = this.pending;
    this.pending = undefined;
    if (p) await p.route.abort('blockedbyclient').catch(() => {});
  }

  dismissDialogSync() {
    const d = this.dialog;
    this.dialog = undefined;
    if (d) void d.dialog.dismiss().catch(() => {});
  }

  requirePending(req) {
    const p = this.pending;
    const human = this.mode === 'human';
    if (
      !p ||
      p.preview.requestId !== req.requestId ||
      p.mode !== this.mode ||
      p.epoch !== this.epoch ||
      (req.human === true) !== human ||
      ((req.op === 'release' || human) && p.preview.digest !== req.digest)
    )
      throw conflict('request_not_pending');
    return p;
  }

  async release(request, signal) {
    const pending = this.requirePending(request);
    this.pending = undefined;
    const result = await this.perform(
      pending.tab,
      async () => {
        try {
          const status = await forwardRoute(
            this,
            pending.route,
            {
              ...pending.input,
              authorized: true,
              sessionId: this.id,
              generation: this.egressGeneration,
              dispatchDeadline: request.dispatchDeadline,
            },
            signal,
          );
          return { kind: 'released', status };
        } catch {
          await pending.route.abort('blockedbyclient').catch(() => {});
          throw new HttpError(502, 'dispatch_unknown');
        }
      },
      signal,
      true,
    );
    return request.human ? await this.withImage(signal) : result;
  }

  async waitActivity(signal, quietMs) {
    const ev = this.activity.signal;
    if (ev.aborted) return;
    await new Promise((resolve, reject) => {
      const onAct = () => done(resolve);
      const onAbort = () => done(reject, signal.reason);
      const timer = quietMs === undefined ? undefined : setTimeout(onAct, quietMs);
      const done = (fn, v) => {
        clearTimeout(timer);
        ev.removeEventListener('abort', onAct);
        signal.removeEventListener('abort', onAbort);
        fn(v);
      };
      if (signal.aborted) return onAbort();
      ev.addEventListener('abort', onAct, { once: true });
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async perform(tab, executable, signal, releasing = false) {
    const op = { tab, releasing, acceptsDownload: this.mode === 'model' };
    this.operation = op;
    this.blockedOrigin = undefined;
    this.bump();
    let done = false;
    let result;
    let failed;
    this.executing++;
    const running = Promise.resolve()
      .then(() => executable(this.ended.signal))
      .then(
        (v) => (result = v),
        (e) => (failed = e),
      )
      .finally(() => ((done = true), this.executing--, this.bump()));
    try {
      for (;;) {
        signal.throwIfAborted();
        if (this.pending) return this.state({ result: { kind: 'action' } });
        if (this.dialog)
          return this.state({ result: { kind: 'action', dialog: this.dialogView() } });
        if (done && !this.outbound && !op.download) {
          const quietMs = [...this.tabs.values()].some((t) => t.loading) ? 1500 : 130;
          const remaining = quietMs - (Date.now() - this.lastActivity);
          if (remaining <= 0) break;
          await this.waitActivity(signal, remaining);
        } else if (done && !this.outbound && op.download?.done) break;
        else await this.waitActivity(signal);
      }
      await running;
      signal.throwIfAborted();
      if (failed) throw failed;
      if (op.blockedEffect) throw new HttpError(403, 'request_not_presentable');
      if (op.download?.error)
        throw new HttpError(
          op.download.error === 'download_too_large' ? 413 : 502,
          op.download.error,
        );
      return this.state({
        result: result ?? { kind: 'action' },
        ...(op.download?.artifact ? { artifact: op.download.artifact } : {}),
      });
    } finally {
      if (op.download && !op.download.done) void op.download.download?.cancel().catch(() => {});
      if (this.operation === op) this.operation = undefined;
    }
  }

  handleDownload(tab, download) {
    if (!this.operation?.acceptsDownload || this.operation.tab !== tab || this.operation.download)
      return void download.cancel().catch(() => {});
    const item = { download, done: false };
    this.operation.download = item;
    this.bump();
    void (async () => {
      try {
        if (await download.failure()) return void (item.error = 'download_failed');
        const filePath = await download.path();
        if (!filePath) return void (item.error = 'download_failed');
        const info = await stat(filePath);
        if (!info.isFile() || info.size > MAX_DOWNLOAD_BYTES)
          return void (item.error = 'download_too_large');
        const bytes = await readFile(filePath);
        if (bytes.length !== info.size) return void (item.error = 'download_failed');
        item.artifact = {
          name: sanitizeDownloadName(download.suggestedFilename()),
          bytesBase64: bytes.toString('base64'),
        };
      } catch {
        item.error = 'download_failed';
      } finally {
        await download.delete().catch(() => {});
        item.done = true;
        this.bump();
      }
    })();
  }

  async navigate(tab, url) {
    if (this.sites.get(url.origin) !== 'site') return void (this.blockedOrigin = url.origin);
    tab.loading = true;
    try {
      await tab.page.goto(url.href, { waitUntil: 'domcontentloaded', timeout: 8000 });
    } catch (error) {
      if (
        !this.blockedOrigin &&
        !this.pending &&
        !this.dialog &&
        !this.operation?.download &&
        !/Download is starting/iu.test(String(error?.message ?? ''))
      )
        throw new HttpError(502, 'navigation_failed');
    } finally {
      tab.loading = false;
    }
  }

  async withImage(signal) {
    const tab = this.active;
    if (this.mode !== 'human' || !this.origin(tab) || this.pending) return this.state();
    const url = tab.page.url();
    const png = await raceSignal(
      tab.page.screenshot({ type: 'png', fullPage: false, timeout: 5000 }),
      signal,
    );
    const image = png.byteLength <= maxHumanImageBytes ? png.toString('base64') : undefined;
    return this.state(
      image && this.active === tab && tab.page.url() === url ? { image } : undefined,
    );
  }
}
