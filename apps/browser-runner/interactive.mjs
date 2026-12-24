import { createHash, randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm, stat } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { BrowserPipe, readProcessUsage } from './browser-pipe.mjs';
import {
  allowedModelKeys,
  checkWait,
  click,
  clip,
  extractFrame,
  finishScreenshot,
  hover,
  mountScreenshotOverlay,
  press,
  resolveElement,
  scroll,
  snapshotFrame,
  viewport,
} from './browser-dom.mjs';
import { HttpError, MAX_DOWNLOAD_BYTES } from './http.mjs';
import {
  commandText,
  commandUrl,
  effectMethods,
  formPreview,
  hasPresentableEffectHeaders,
  isSafeCorsPreflight,
  MAX_EFFECT_BYTES,
  outboundHeaders,
  resourceAllowed,
  safeMethods,
} from './interactive-egress.mjs';
import { publicUrl } from './public-page.mjs';

const leaseMs = 10 * 60_000;
const defaultMaxSessions = 2;
const maxProcesses = 32;
// RssAnon counts the same zygote pages in multiple renderers; even a single
// blank sandboxed tab can exceed 300 MiB by this measure.
const maxMemoryKiB = 512 * 1024;
const maxTabs = 4;
const maxSites = 24;
const maxResourceUrls = 192;
const maxBlockedResources = 64;
const maxFrames = 6;
const maxRequests = 600;
const maxActions = 180;
const maxTransfer = 64 * 1024 * 1024;
const maxOutbound = 12;
const maxOutboundQueue = 24;
const maxModelImageBytes = 800 * 1024;
const maxHumanImageBytes = 1024 * 1024;
const telemetryTypes = new Set(['Ping', 'CSPViolationReport']);
// Pure analytics/beacon ingestion hosts that must never consume the sole
// approval slot or pollute user-facing blocked-origin/resource prompts.
const telemetryHost =
  /(?:^|\.)(?:google-analytics\.com|googletagmanager\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|clarity\.ms|hotjar\.io|nr-data\.net|browser-intake(?:-us5)?-datadoghq\.(?:com|eu)|ingest(?:\.[a-z0-9-]+)?\.sentry\.io)$|^(?:analytics\.google\.com|api\.segment\.io|cdn\.segment\.com|api2?\.amplitude\.com|api(?:-js)?\.mixpanel\.com|hm\.baidu\.com|bat\.bing\.com|analytics\.tiktok\.com|connect\.facebook\.net)$/iu;
// Narrow path fallback to unambiguous browser telemetry endpoints on write-like
// methods so business APIs (e.g. POST /api/collect, GET /analytics/data.json) are never dropped.
const telemetryPath =
  /(?:^|\/)(?:telemetry|beacon|csp-report|report-uri|cdn-cgi\/rum|_vercel\/(?:insights|speed-insights)\/)(?:\/|$|\.)/iu;

function isTelemetryRequest(url, type, method) {
  if (telemetryTypes.has(type)) return true;
  if (type === 'Document') return false;
  if (telemetryHost.test(url.hostname)) return true;
  return !safeMethods.has(method) && telemetryPath.test(url.pathname);
}
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;
const invalid = () => new HttpError(400, 'invalid_request');
const lost = () => new HttpError(410, 'browser_session_lost');
const conflict = (code) => new HttpError(409, code);
const denied = () => new HttpError(403, 'site_not_authorized');
const isObject = (value) => value && typeof value === 'object' && !Array.isArray(value);
const isText = (value, length) => typeof value === 'string' && value.length <= length;
const json = (value) => JSON.stringify(value);
const autoAttach = {
  autoAttach: true,
  waitForDebuggerOnStart: true,
  flatten: true,
  filter: [{ type: 'browser', exclude: true }, { type: 'tab', exclude: true }, {}],
};
const attachPages = { ...autoAttach, filter: [{ type: 'page' }] };
const secretKey =
  /(?:password|passcode|passwd|credential|csrf|xsrf|otp|token|secret|signature|api.?key|auth|session)/iu;
const downloadGuid = /^[0-9a-f-]{36}$/u;

function visibleUrl(value, effect = false) {
  try {
    const url = publicUrl(value);
    if (!effect) url.search = '';
    else if ([...url.searchParams.keys()].some((key) => secretKey.test(key))) return null;
    return url.href;
  } catch {
    return value === 'about:blank' ? value : null;
  }
}

function exactKeys(value, required, optional = []) {
  if (
    !isObject(value) ||
    required.some((key) => !Object.hasOwn(value, key)) ||
    Object.keys(value).some((key) => !required.includes(key) && !optional.includes(key))
  )
    throw invalid();
}

function parseOperation(input) {
  const fields = {
    start: ['url'],
    act: ['action'],
    human: ['input', 'generation', 'origin'],
    grant: ['origin', 'scope'],
    release: ['requestId', 'digest', 'dispatchDeadline'],
    retire: [],
    deny: ['requestId'],
    state: [],
    takeover: [],
    return: ['generation'],
    close: [],
  };
  const op = input?.op;
  if (!Object.hasOwn(fields, op)) throw invalid();
  if (op === 'grant' && input.scope === 'resources') {
    exactKeys(input, ['sessionId', 'op', 'scope', 'resources']);
    if (
      !Array.isArray(input.resources) ||
      input.resources.length < 1 ||
      input.resources.length > maxBlockedResources
    )
      throw invalid();
    for (const item of input.resources) {
      exactKeys(item, ['origin', 'url']);
      if (!isText(item.origin, 2048) || !isText(item.url, 2048)) throw invalid();
    }
  } else {
    const optional =
      op === 'release'
        ? ['human']
        : op === 'deny'
          ? ['human', 'digest']
          : op === 'grant' && input.scope === 'resource'
            ? ['resourceUrl']
            : [];
    exactKeys(input, ['sessionId', 'op', ...fields[op]], optional);
  }
  if (typeof input.sessionId !== 'string' || !uuid.test(input.sessionId)) throw invalid();
  if (op === 'start' && !isText(input.url, 2048)) throw invalid();
  if (
    op === 'release' &&
    (!Number.isSafeInteger(input.dispatchDeadline) ||
      input.dispatchDeadline <= Date.now() ||
      input.dispatchDeadline > Date.now() + 2_000)
  )
    throw invalid();
  if (
    op === 'grant' &&
    input.scope !== 'resources' &&
    (!isText(input.origin, 2048) ||
      !['site', 'resource'].includes(input.scope) ||
      (input.scope === 'resource' && !isText(input.resourceUrl, 2048)))
  )
    throw invalid();
  if (
    (op === 'human' || op === 'return') &&
    (!Number.isSafeInteger(input.generation) || input.generation <= 0)
  )
    throw invalid();
  if (op === 'release' || op === 'deny') {
    if (typeof input.requestId !== 'string' || !uuid.test(input.requestId)) throw invalid();
    if (input.human !== undefined && input.human !== true) throw invalid();
    if (op === 'release' || input.human) {
      if (typeof input.digest !== 'string' || !/^[0-9a-f]{64}$/u.test(input.digest))
        throw invalid();
    } else if (input.digest !== undefined) throw invalid();
  }
  if (op === 'act') parseAction(input.action);
  if (op === 'human') {
    if (!isText(input.origin, 2048) || publicUrl(input.origin).origin !== input.origin)
      throw invalid();
    parseHuman(input.input);
  }
  return input;
}

const batchStepFields = {
  click: [['ref']],
  hover: [['ref']],
  fill: [['ref', 'value']],
  select: [['ref', 'value']],
  press: [['key'], ['ref']],
  scroll: [['direction'], ['ref']],
};

function parseActionStep(action, table) {
  const type = action?.type;
  if (!Object.hasOwn(table, type)) throw invalid();
  const [required, optional] = table[type];
  exactKeys(action, ['type', ...required], optional);
  for (const [key, length] of Object.entries({
    url: 2048,
    ref: 80,
    ref_gone: 80,
    tab: 36,
    value: 2000,
    key: 30,
    text: 200,
    prompt_text: 500,
  })) {
    if (Object.hasOwn(action, key) && !isText(action[key], length)) throw invalid();
  }
  if (Object.hasOwn(action, 'screenshot') && typeof action.screenshot !== 'boolean')
    throw invalid();
  if (Object.hasOwn(action, 'accept') && typeof action.accept !== 'boolean') throw invalid();
  if (Object.hasOwn(action, 'mode') && !['full', 'interactive', 'text'].includes(action.mode))
    throw invalid();
  if (
    Object.hasOwn(action, 'max_elements') &&
    (!Number.isSafeInteger(action.max_elements) ||
      action.max_elements < 1 ||
      action.max_elements > 140)
  )
    throw invalid();
  if (
    Object.hasOwn(action, 'text_offset') &&
    (!Number.isSafeInteger(action.text_offset) ||
      action.text_offset < 0 ||
      action.text_offset > 100_000)
  )
    throw invalid();
  if (
    Object.hasOwn(action, 'timeout_ms') &&
    (!Number.isSafeInteger(action.timeout_ms) ||
      action.timeout_ms < 100 ||
      action.timeout_ms > 10_000)
  )
    throw invalid();
  if (Object.hasOwn(action, 'kind') && !['tables', 'links', 'lists'].includes(action.kind))
    throw invalid();
  if (
    Object.hasOwn(action, 'limit') &&
    (!Number.isSafeInteger(action.limit) || action.limit < 1 || action.limit > 100)
  )
    throw invalid();
  if (type === 'scroll' && !['up', 'down', 'left', 'right'].includes(action.direction))
    throw invalid();
  if (type === 'press' && !allowedModelKeys.has(action.key)) throw invalid();
  if (type === 'wait_for' && action.text === undefined && action.ref_gone === undefined)
    throw invalid();
  if (type === 'wait_for' && action.text !== undefined && action.text.length < 1) throw invalid();
  if (type === 'wait_for' && action.ref_gone !== undefined && action.ref_gone.length < 1)
    throw invalid();
}

function parseAction(action) {
  const fields = {
    observe: [[], ['screenshot', 'mode', 'max_elements', 'text_offset']],
    navigate: [['url']],
    back: [[]],
    forward: [[]],
    reload: [[]],
    tabs: [[]],
    new_tab: [[], ['url']],
    switch_tab: [['tab']],
    close_tab: [['tab']],
    ...batchStepFields,
    wait_for: [[], ['text', 'ref_gone', 'timeout_ms']],
    dialog: [['accept'], ['prompt_text']],
    extract: [['kind'], ['limit']],
    batch: [['actions']],
    wait_for_user: [[]],
  };
  parseActionStep(action, fields);
  if (action.type === 'batch') {
    if (!Array.isArray(action.actions) || action.actions.length < 1 || action.actions.length > 4)
      throw invalid();
    for (const step of action.actions) parseActionStep(step, batchStepFields);
  }
}

function parseHuman(input) {
  switch (input?.type) {
    case 'click':
      exactKeys(input, ['type', 'x', 'y']);
      if (![input.x, input.y].every((value) => Number.isFinite(value) && value >= 0 && value <= 1))
        throw invalid();
      break;
    case 'text':
      exactKeys(input, ['type', 'text']);
      if (!isText(input.text, 2000)) throw invalid();
      break;
    case 'key':
      exactKeys(input, ['type', 'key']);
      if (!isText(input.key, 30)) throw invalid();
      break;
    case 'scroll':
      exactKeys(input, ['type', 'delta']);
      if (!Number.isFinite(input.delta) || Math.abs(input.delta) > 1500) throw invalid();
      break;
    default:
      throw invalid();
  }
}

function raceSignal(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    const finish = (done, value) => {
      signal.removeEventListener('abort', stop);
      done(value);
    };
    promise.then(
      (value) => finish(resolve, value),
      (error) => finish(reject, error),
    );
  });
}

export class InteractiveBrowser {
  constructor(
    exchange,
    {
      launch = BrowserPipe.launch,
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
    this.maxSessions = Number.isFinite(limit)
      ? Math.max(1, Math.min(16, Math.trunc(limit)))
      : defaultMaxSessions;
    this.leaseMs = sessionLeaseMs;
    this.sessions = new Map();
    this.recentlyClosed = new Map();
    this.ended = new AbortController();
  }

  async qualify(signal) {
    // An initialized session already proves this executable passed the sandbox
    // diagnostic. Otherwise reserve a slot for a disposable, shared probe.
    if (!this.qualifying) {
      const sessions = [...this.sessions.values()].filter(
        (session) => !session.ended.signal.aborted,
      );
      if (!sessions.some((session) => session.initialized)) {
        if (this.sessions.size >= this.maxSessions) {
          if (!sessions.length) throw new HttpError(503, 'busy');
          await raceSignal(Promise.any(sessions.map((session) => session.starting)), signal);
        } else {
          const probeSignal = AbortSignal.any([
            signal,
            this.ended.signal,
            AbortSignal.timeout(15_000),
          ]);
          this.qualifying = (async () => {
            const pipe = await this.launch(probeSignal);
            await pipe.close();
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
    const exit = await this.exchange({ control: 'qualify' }, signal);
    return { qualified: exit?.qualified === true };
  }

  async handle(raw, signal, ownerId) {
    this.ended.signal.throwIfAborted();
    if (raw?.op === 'qualify' && Object.keys(raw).length === 1) return this.qualify(signal);
    const request = parseOperation(raw);
    const { sessionId, op } = request;
    let session = this.sessions.get(sessionId);
    if (session && session.ownerId !== ownerId) throw new HttpError(401, 'unauthorized');
    if (op === 'retire') {
      this.rememberClosed(sessionId);
      const retired = session
        ? await session.close()
        : (await this.exchange({ control: 'retire', sessionId }, signal))?.retired === sessionId;
      if (!retired) throw conflict('retirement_unconfirmed');
      return { state: 'model', origin: null, result: { retired: sessionId } };
    }
    if (op === 'close') {
      this.rememberClosed(sessionId);
      if (session && !(await session.close())) throw conflict('retirement_unconfirmed');
      return { state: 'model', origin: null };
    }
    if (op === 'start') {
      if (session || this.recentlyClosed.has(sessionId)) throw conflict('browser_already_started');
      if (this.sessions.size + Number(Boolean(this.qualifying)) >= this.maxSessions)
        throw new HttpError(503, 'busy');
      const url = publicUrl(request.url);
      session = new BrowserSession(this, sessionId, url.origin, ownerId);
      this.sessions.set(sessionId, session);
      this.startMonitor();
      try {
        return await session.start(url, signal);
      } catch (error) {
        await session.close();
        throw error;
      }
    }
    if (!session) throw lost();
    if (session.ended.signal.aborted) {
      await session.close();
      throw lost();
    }
    if (op === 'act' && request.action.type === 'wait_for_user')
      return session.waitForHuman(signal);
    // Private viewport refresh/input may own the session lock. Never expose
    // its response to a model action or confuse private control with a failure.
    if (op === 'act' && session.mode === 'human') throw conflict('human_control_active');
    return session.run(request, signal);
  }

  startMonitor() {
    if (!this.sampleUsage || this.monitorTimer) return;
    this.monitorTimer = setInterval(() => void this.monitorProcesses(), 1000);
    this.monitorTimer.unref();
  }

  async monitorProcesses() {
    // Never overlap scans, including when the last session closed and another
    // started while the previous tick was reading /proc.
    if (this.monitoring) return;
    const active = new Map();
    for (const session of this.sessions.values()) {
      const pid = session.pipe?.pid;
      if (pid && !session.ended.signal.aborted) active.set(pid, session);
    }
    if (!active.size) return;
    this.monitoring = true;
    let usage;
    try {
      usage = await this.sampleUsage(active.keys());
    } catch {
      // If the snapshot cannot identify process trees at all, fail closed.
    } finally {
      this.monitoring = false;
    }
    // Apply the sample only to the sessions that were active at its start,
    // never to a later session even if its PID was reused.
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
    // The controller also records Run admission across process restarts. Keep
    // locally expired/closed contexts non-restartable throughout the Run lease.
    const now = Date.now();
    for (const [key, expires] of this.recentlyClosed) {
      if (expires > now) break;
      this.recentlyClosed.delete(key);
    }
    this.recentlyClosed.delete(id);
    this.recentlyClosed.set(id, now + leaseMs);
  }

  async close() {
    this.ended.abort(lost());
    const results = await Promise.allSettled([
      ...[...this.sessions.values()].map((session) => session.close()),
      this.qualifying?.catch(() => {}),
    ]);
    // The caller may exit as soon as close settles. Join every process and
    // directory cleanup even if an earlier session failed.
    const errors = results
      .filter((result) => result.status === 'rejected')
      .map((result) => result.reason);
    if (errors.length) throw new AggregateError(errors, 'browser session cleanup failed');
  }
}

class BrowserSession {
  constructor(browser, id, origin, ownerId) {
    this.browser = browser;
    this.id = id;
    this.ownerId = ownerId;
    this.sites = new Map([[origin, 'site']]);
    this.resourceUrls = new Set();
    this.blockedResources = new Map();
    this.mode = 'model';
    this.ended = new AbortController();
    this.activity = new AbortController();
    this.targets = new Map();
    this.bySource = new Map();
    this.tabs = new Map();
    this.frames = new Map();
    this.refs = new Map();
    this.downloads = new Map();
    this.dialog = undefined;
    this.requests = 0;
    this.sentBytes = 0;
    this.actions = 0;
    this.outbound = 0;
    this.outboundQueue = [];
    this.executing = 0;
    this.epoch = 0;
    this.humanReturned = 0;
    this.modelSeenReturn = 0;
    this.busy = true;
    this.timer = setTimeout(() => void this.close(), browser.leaseMs);
    this.timer.unref();
  }

  root(method, params, signal) {
    return this.pipe.send(method, params, undefined, signal);
  }
  signal(signal) {
    return AbortSignal.any([this.ended.signal, signal]);
  }

  async start(url, inputSignal) {
    const signal = this.signal(inputSignal);
    this.starting = this.initialize(signal);
    try {
      await this.starting;
      signal.throwIfAborted();
      const tab = await this.newTab(signal);
      return await this.perform(tab, (execution) => this.navigate(tab, url, execution), signal);
    } finally {
      this.busy = false;
    }
  }

  async initialize(signal) {
    signal.throwIfAborted();
    // Even if input is cancelled, settle open before issuing retirement.
    // The egress lease also fences an open delayed beyond its transport timeout.
    const { generation } = await this.browser.exchange(
      { control: 'open', sessionId: this.id },
      AbortSignal.timeout(2000),
    );
    if (typeof generation !== 'string' || !uuid.test(generation)) throw lost();
    this.egressGeneration = generation;
    signal.throwIfAborted();
    // Register the process before sandbox qualification completes so startup
    // is also covered by the resource monitor.
    this.pipe = await this.browser.launch(signal, (pipe) => {
      this.pipe = pipe;
    });
    this.pipe.on('event', (method, params, source) => this.pipeEvent(method, params, source));
    this.pipe.once('disconnect', () => void this.close());
    signal.throwIfAborted();
    if (this.pipe.closed) throw lost();
    const { browserContextId } = await this.root('Target.createBrowserContext', {}, signal);
    this.context = browserContextId;
    this.directory = await mkdtemp(join(tmpdir(), 'along-browser-files-'));
    signal.throwIfAborted();
    await this.root(
      'Browser.setDownloadBehavior',
      {
        behavior: 'allowAndName',
        downloadPath: this.directory,
        browserContextId: this.context,
        eventsEnabled: true,
      },
      signal,
    );
    await this.root('Target.setAutoAttach', attachPages, signal);
    this.initialized = true;
  }

  close() {
    if (!this.closing) {
      // Publish the shared cleanup promise before any disconnect/abort callback
      // can re-enter close. Admission holds the slot until cleanup finishes.
      this.closing = Promise.resolve().then(() => this.finishClose());
      // A background crash/lease callback has no caller to catch a filesystem
      // error. Keep the failed slot quarantined without killing other tenants.
      void this.closing.catch(() => console.error('browser_session_cleanup_failed'));
      this.ended.abort(lost());
      clearTimeout(this.timer);
      this.activity.abort();
      this.browser.rememberClosed(this.id);
    }
    return this.closing;
  }

  async finishClose() {
    await this.starting?.catch(() => {});
    this.targets.clear();
    this.bySource.clear();
    this.tabs.clear();
    this.frames.clear();
    this.refs.clear();
    this.blockedResources.clear();
    this.pending = undefined;
    this.dismissDialogSync();
    this.downloads.clear();
    const retirement = Promise.resolve()
      .then(() =>
        this.browser.exchange({ control: 'retire', sessionId: this.id }, AbortSignal.timeout(2000)),
      )
      .then(
        (receipt) => receipt?.retired === this.id,
        () => false,
      );
    // Wait for the process tree before touching the download directory.
    const stopped = Promise.resolve().then(async () => {
      await this.pipe?.close();
      if (this.directory) await rm(this.directory, { recursive: true, force: true });
    });
    const [retired] = await Promise.all([retirement, stopped]);
    this.browser.removeSession(this.id);
    return retired;
  }

  pipeEvent(method, params, source) {
    if (this.ended.signal.aborted) return;
    const target = this.bySource.get(source);
    if (method === 'Target.attachedToTarget') {
      if (params.targetInfo.browserContextId === this.context || target)
        this.attach(params, target);
      else
        void this.root('Target.closeTarget', { targetId: params.targetInfo.targetId }).catch(
          () => {},
        );
      return;
    }
    if (method === 'Target.detachedFromTarget') {
      const detached = this.bySource.get(params.sessionId);
      if (detached) this.detach(detached);
      return;
    }
    if (method.startsWith('Browser.download')) {
      this.download(method, params);
      return;
    }
    if (target) this.event(method, params, target);
  }

  bump() {
    this.lastActivity = Date.now();
    this.activity.abort();
    this.activity = new AbortController();
  }

  invalidate() {
    this.refs.clear();
  }

  attach({ sessionId: source, targetInfo: info, waitingForDebugger }, parent) {
    if (
      this.ended.signal.aborted ||
      !waitingForDebugger ||
      (info.type !== 'page' && info.type !== 'iframe') ||
      (info.type === 'page' && this.tabs.size >= maxTabs) ||
      this.targets.size >= maxTabs + maxFrames
    ) {
      void this.root('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
      return;
    }
    const target = {
      id: info.targetId,
      source,
      parent,
      initializing: true,
      url: 'about:blank',
      title: '',
      send: (method, params, signal) => this.pipe.send(method, params, source, signal),
    };
    target.tab = info.type === 'page' ? target : parent?.tab;
    if (!target.tab) {
      void this.root('Target.closeTarget', { targetId: info.targetId }).catch(() => {});
      return;
    }
    this.targets.set(target.id, target);
    this.bySource.set(source, target);
    if (target.tab === target) this.tabs.set(target.id, target);
    target.ready = (async () => {
      const armed = Promise.all([
        target.send('Target.setAutoAttach', autoAttach),
        target.send('Fetch.enable', { patterns: [{ urlPattern: '*', requestStage: 'Request' }] }),
      ]);
      const setup = Promise.all([
        target.send('Page.enable'),
        target.send('Network.enable', { maxPostDataSize: MAX_EFFECT_BYTES }),
        target.send('Network.setBypassServiceWorker', { bypass: true }),
        target.send('Network.setCacheDisabled', { cacheDisabled: true }),
        ...(target.tab === target
          ? [
              target.send('Emulation.setDeviceMetricsOverride', {
                ...viewport,
                deviceScaleFactor: 1,
                mobile: false,
              }),
              target.send('Page.setInterceptFileChooserDialog', { enabled: true }),
            ]
          : []),
      ]);
      // Chromium applies the browser-side network settings as these ordered
      // commands arrive, but holds their renderer replies until the original
      // navigation has loaded in a new noopener tab. Acknowledge Fetch and
      // child auto-attach before resuming it, then join the deferred replies.
      await Promise.all([setup, armed.then(() => target.send('Runtime.runIfWaitingForDebugger'))]);
      target.initializing = false;
      this.bump();
      return target;
    })().catch((error) => {
      void this.root('Target.closeTarget', { targetId: target.id }).catch(() => {});
      this.detach(target);
      throw error;
    });
    void target.ready.catch(() => {});
    this.bump();
  }

  detach(target) {
    this.bySource.delete(target.source);
    this.targets.delete(target.id);
    this.tabs.delete(target.id);
    for (const [id, frame] of this.frames) if (frame.target === target) this.frames.delete(id);
    if (this.pending?.target === target || this.pending?.target.tab === target)
      this.pending = undefined;
    if (this.dialog?.target === target || this.dialog?.target.tab === target)
      this.dialog = undefined;
    if (this.active === target) {
      this.active = this.tabs.values().next().value;
      this.blockedResources.clear();
    }
    this.invalidate();
    this.bump();
  }

  event(method, event, target) {
    if (method === 'Fetch.requestPaused') {
      void this.request(event, target).catch(() => this.fail(target, event.requestId));
      return;
    }
    if (method === 'Page.frameStartedLoading' || method === 'Page.frameStoppedLoading') {
      // Input acknowledgements precede interception, especially in fresh
      // renderer processes. Keep the operation bound to its navigation.
      if (event.frameId === target.id || event.frameId === target.frame) {
        target.loading = method === 'Page.frameStartedLoading';
        this.bump();
      }
    } else if (method === 'Page.frameNavigated') {
      const { frame } = event;
      this.frames.set(frame.id, {
        target,
        parentId: frame.parentId ?? this.frames.get(frame.id)?.parentId,
        url: frame.url,
      });
      if (!frame.parentId) {
        target.frame = frame.id;
        target.url = frame.url;
        if (target === target.tab && target.loaderId !== frame.loaderId) {
          target.loaderId = frame.loaderId;
          target.privateView = this.mode === 'human';
          target.title = '';
          if (target === this.active) this.blockedResources.clear();
        }
      }
      if (this.pending?.target === target) void this.dropPending();
      this.invalidate();
      this.bump();
    } else if (method === 'Page.frameAttached') {
      if (!this.frames.has(event.frameId))
        this.frames.set(event.frameId, { target, parentId: event.parentFrameId });
    } else if (method === 'Page.frameDetached') {
      const frame = this.frames.get(event.frameId);
      if (frame?.target === target && event.reason !== 'swap') this.frames.delete(event.frameId);
      this.invalidate();
    } else if (method === 'Page.navigatedWithinDocument') {
      if (target.frame === event.frameId) target.url = event.url;
      this.invalidate();
      this.bump();
    } else if (method === 'Page.loadEventFired' || method === 'Page.domContentEventFired') {
      this.bump();
    } else if (method === 'Page.javascriptDialogOpening') {
      if (this.mode === 'human' || this.ended.signal.aborted) {
        void target.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
      } else {
        const dialogType = ['alert', 'confirm', 'prompt', 'beforeunload'].includes(event.type)
          ? event.type
          : 'alert';
        this.dialog = { target, type: dialogType, message: clip(event.message, 500) };
        this.bump();
      }
    } else if (method === 'Page.javascriptDialogClosed') {
      if (this.dialog?.target === target) {
        this.dialog = undefined;
        this.bump();
      }
    } else if (method === 'Inspector.targetCrashed') {
      void this.close();
    }
  }

  async newTab(signal) {
    if (this.tabs.size >= maxTabs) throw conflict('tab_limit');
    const { targetId } = await this.root(
      'Target.createTarget',
      { browserContextId: this.context, url: 'about:blank' },
      signal,
    );
    while (!this.tabs.has(targetId)) await this.waitActivity(signal);
    const tab = await raceSignal(this.tabs.get(targetId).ready, signal);
    this.active = tab;
    this.blockedResources.clear();
    this.invalidate();
    return tab;
  }

  origin(tab = this.active) {
    try {
      const origin = publicUrl(tab?.url ?? '').origin;
      return this.sites.get(origin) === 'site' ? origin : null;
    } catch {
      return null;
    }
  }

  privateDocument(tab) {
    return tab.privateDocuments?.has(tab.loaderId) === true;
  }

  markPrivate(tab) {
    if (!tab.loaderId) throw conflict('page_changed');
    (tab.privateDocuments ??= new Set()).add(tab.loaderId);
    tab.privateView = true;
    tab.title = '';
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

  async run(request, inputSignal) {
    if (this.busy) throw conflict('browser_busy');
    if (this.ended.signal.aborted) throw lost();
    this.busy = true;
    const signal = this.signal(inputSignal);
    try {
      switch (request.op) {
        case 'state':
          return await this.withImage(signal);
        case 'act': {
          if (this.pending) throw conflict('request_pending');
          if (this.executing) throw conflict('browser_busy');
          this.countAction();
          return await this.act(request.action, signal);
        }
        case 'takeover':
        case 'return': {
          const next = request.op === 'takeover' ? 'human' : 'model';
          if (next === 'model') this.requireHumanGeneration(request.generation);
          else if (this.mode === 'human') return await this.withImage(signal);
          // Keep the prior generation active until prior input is quiescent
          // and the pending request and element references are invalidated.
          await this.dropPending();
          this.dismissDialogSync();
          if (this.executing || this.outbound || this.outboundQueue.length)
            throw conflict('browser_busy');
          this.invalidate();
          if (next === 'human') {
            if (!this.origin()) throw denied();
            this.markPrivate(this.active);
          } else if (this.active && this.origin()) {
            const { executionContextId } = await this.world(this.active, this.active.frame, signal);
            await this.active.send(
              'Runtime.evaluate',
              {
                contextId: executionContextId,
                expression: 'document.activeElement?.blur()',
              },
              signal,
            );
          }
          this.epoch++;
          this.mode = next;
          if (next === 'model') this.humanReturned++;
          this.bump();
          return await this.withImage(signal);
        }
        case 'grant': {
          if (request.scope === 'resources') {
            // Validate every resource entry and budget before mutating session state.
            const parsed = [];
            const newSites = new Set();
            const newUrls = new Set();
            for (const item of request.resources) {
              const itemOrigin = publicUrl(item.origin).origin;
              const itemUrl = publicUrl(item.url);
              if (item.origin !== itemOrigin || itemUrl.origin !== itemOrigin) throw invalid();
              if (!this.sites.has(itemOrigin)) newSites.add(itemOrigin);
              if (!this.resourceUrls.has(itemUrl.href)) newUrls.add(itemUrl.href);
              parsed.push({ origin: itemOrigin, href: itemUrl.href });
            }
            if (
              this.sites.size + newSites.size > maxSites ||
              this.resourceUrls.size + newUrls.size > maxResourceUrls
            )
              throw invalid();
            const grantedOrigins = new Set();
            for (const { origin: itemOrigin, href } of parsed) {
              this.resourceUrls.add(href);
              if (!this.sites.has(itemOrigin)) this.sites.set(itemOrigin, 'resource');
              this.blockedResources.delete(href);
              grantedOrigins.add(itemOrigin);
            }
            if (this.blockedOrigin && grantedOrigins.has(this.blockedOrigin))
              this.blockedOrigin = undefined;
            return this.state();
          }
          const origin = publicUrl(request.origin).origin;
          if (request.origin !== origin || (!this.sites.has(origin) && this.sites.size >= maxSites))
            throw invalid();
          if (request.scope === 'resource') {
            const url = publicUrl(request.resourceUrl);
            if (
              url.origin !== origin ||
              (!this.resourceUrls.has(url.href) && this.resourceUrls.size >= maxResourceUrls)
            )
              throw invalid();
            // An origin alone cannot authorize a page-controlled path/query to carry data there.
            this.resourceUrls.add(url.href);
            if (!this.sites.has(origin)) this.sites.set(origin, 'resource');
            this.blockedResources.delete(url.href);
          } else {
            this.sites.set(origin, 'site');
            for (const [href, item] of this.blockedResources) {
              if (item.origin === origin) this.blockedResources.delete(href);
            }
          }
          if (this.blockedOrigin === origin) this.blockedOrigin = undefined;
          return this.state();
        }
        case 'human': {
          this.requireHumanGeneration(request.generation);
          if (this.origin() !== request.origin) throw conflict('stale_human_origin');
          if (this.pending) throw conflict('request_pending');
          if (this.executing) throw conflict('browser_busy');
          this.countAction();
          return await this.human(request.input, request.origin, signal);
        }
        case 'deny':
          this.requirePending(request);
          await this.dropPending();
          return await this.withImage(signal);
        case 'release':
          return await this.release(request, signal);
        default:
          throw invalid();
      }
    } catch (error) {
      if (signal.aborted) await this.close();
      throw error;
    } finally {
      this.busy = false;
    }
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

  countAction() {
    if (++this.actions > maxActions) {
      void this.close();
      throw new HttpError(429, 'browser_budget_exhausted');
    }
  }

  async fail(target, requestId) {
    await target
      .send('Fetch.failRequest', { requestId, errorReason: 'BlockedByClient' })
      .catch(() => {});
  }

  async dropPending() {
    const pending = this.pending;
    this.pending = undefined;
    if (pending) await this.fail(pending.target, pending.requestId);
  }

  dismissDialogSync() {
    const dialog = this.dialog;
    this.dialog = undefined;
    if (dialog) {
      void dialog.target.send('Page.handleJavaScriptDialog', { accept: false }).catch(() => {});
    }
  }

  dialogView() {
    return this.dialog ? { type: this.dialog.type, message: this.dialog.message } : undefined;
  }

  async request(event, target) {
    const { requestId, resourceType: type, request } = event;
    if (this.ended.signal.aborted || ++this.requests > maxRequests || this.sentBytes > maxTransfer)
      return this.fail(target, requestId);
    let url;
    try {
      url = publicUrl(request.url);
    } catch {
      return this.fail(target, requestId);
    }
    const scope =
      this.sites.get(url.origin) === 'site'
        ? 'site'
        : this.resourceUrls.has(url.href)
          ? 'resource'
          : undefined;
    const method = request.method;
    if (isTelemetryRequest(url, type, method)) return this.fail(target, requestId);
    if (!scope || (scope === 'resource' && !resourceAllowed(method, type))) {
      if (
        !scope &&
        target.tab === this.active &&
        resourceAllowed(method, type) &&
        ![...url.searchParams.keys()].some((key) => secretKey.test(key)) &&
        !this.blockedResources.has(url.href) &&
        this.blockedResources.size < maxBlockedResources
      ) {
        this.blockedResources.set(url.href, { origin: url.origin, url: url.href, type });
      }
      if (!this.blockedOrigin || type === 'Document') this.blockedOrigin = url.origin;
      this.bump();
      return this.fail(target, requestId);
    }
    const headers = outboundHeaders(request.headers, scope);
    const input = { url: url.href, origin: url.origin, scope, method, type, headers };
    const readMethod = safeMethods.has(method);
    const hasBody = Boolean(
      request.hasPostData || request.postData || request.postDataEntries?.length,
    );
    const preflight = isSafeCorsPreflight(method, scope, headers, hasBody);
    if (preflight || (readMethod && !this.operation?.commandControl && !commandUrl(url))) {
      return this.forward(target, requestId, input, this.signal(AbortSignal.timeout(8000))).catch(
        () => this.fail(target, requestId),
      );
    }
    // Freeze only one original request generated on the currently driven page.
    // Later/background requests cannot consume the resulting one-use decision.
    if (
      (!readMethod && !effectMethods.has(method)) ||
      scope !== 'site' ||
      !this.operation ||
      this.pending ||
      target.tab !== this.operation.tab ||
      target.tab !== this.active ||
      this.operation.releasing ||
      (this.mode === 'human' && (target !== this.active || url.origin !== this.origin()))
    )
      return this.fail(target, requestId);
    const body = this.effectBody(request, headers);
    if (!body || !hasPresentableEffectHeaders(headers)) {
      this.operation.blockedEffect = true;
      this.bump();
      return this.fail(target, requestId);
    }
    const { bytes, display } = body;
    // Only the owner-only, ephemeral private view may see sensitive fields.
    // Do not omit query parameters or hidden form fields from its approval.
    const previewUrl = this.mode === 'human' ? url.href : visibleUrl(url.href, true);
    if (!previewUrl || (this.mode === 'model' && display.sensitive)) {
      this.operation.blockedEffect = true;
      this.bump();
      return this.fail(target, requestId);
    }
    if (!readMethod) input.body = bytes.toString('base64');
    const digest = createHash('sha256')
      .update(
        json({
          method,
          url: input.url,
          body: input.body,
          headers: Object.entries(headers).sort(([a], [b]) => a.localeCompare(b)),
        }),
      )
      .digest('hex');
    this.pending = {
      preview: {
        requestId: randomUUID(),
        digest,
        method,
        url: previewUrl,
        body: display.text,
      },
      requestId,
      target,
      input,
      epoch: this.epoch,
      mode: this.mode,
    };
    this.bump();
  }

  effectBody(request, headers) {
    let bytes = Buffer.alloc(0);
    if (request.hasPostData || request.postData || request.postDataEntries?.length) {
      const entries = request.postDataEntries;
      if (
        Array.isArray(entries) &&
        entries.length &&
        entries.every(
          (entry) =>
            typeof entry.bytes === 'string' &&
            entry.bytes.length <= 4 * Math.ceil(MAX_EFFECT_BYTES / 3),
        )
      ) {
        const parts = entries.map((entry) => Buffer.from(entry.bytes, 'base64'));
        if (parts.reduce((sum, part) => sum + part.length, 0) > MAX_EFFECT_BYTES) return;
        bytes = Buffer.concat(parts);
      } else if (
        typeof request.postData === 'string' &&
        Buffer.byteLength(request.postData) <= MAX_EFFECT_BYTES
      ) {
        // CDP exposes form text directly for some frame/request combinations.
        // Do not use this fallback for encodings that are not defined as UTF-8.
        bytes = Buffer.from(request.postData, 'utf8');
      } else return;
    }
    if (!bytes.length) return { bytes, display: { text: '', sensitive: false } };
    const contentType = headers['content-type']?.toLowerCase().split(';', 1)[0];
    if (
      !['application/json', 'text/plain', 'application/x-www-form-urlencoded'].includes(
        contentType,
      ) ||
      /charset\s*=\s*(?!utf-8\b)/iu.test(headers['content-type'])
    )
      return;
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return;
    }
    if (contentType === 'application/x-www-form-urlencoded') {
      const display = formPreview(text, secretKey);
      return display && { bytes, display };
    }
    if (text.length > MAX_EFFECT_BYTES) return;
    return { bytes, display: { text, sensitive: secretKey.test(text) } };
  }

  acquireOutbound(signal) {
    signal.throwIfAborted();
    if (this.sentBytes > maxTransfer) throw new HttpError(429, 'network_budget_exhausted');
    if (this.outbound < maxOutbound) {
      this.outbound++;
      this.bump();
      return Promise.resolve();
    }
    if (this.outboundQueue.length >= maxOutboundQueue)
      throw new HttpError(429, 'network_budget_exhausted');
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => {
          signal.removeEventListener('abort', onAbort);
          resolve();
        },
        reject,
      };
      const onAbort = () => {
        const index = this.outboundQueue.indexOf(waiter);
        if (index !== -1) this.outboundQueue.splice(index, 1);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.outboundQueue.push(waiter);
      this.bump();
    });
  }

  releaseOutbound() {
    const next = this.outboundQueue.shift();
    if (next) {
      // Hand the slot directly to the next queued request so this.outbound stays
      // non-zero without a quiet-window gap while queued work is still pending.
      next.resolve();
      this.bump();
      return;
    }
    this.outbound--;
    this.bump();
  }

  async forward(target, requestId, input, signal) {
    await this.acquireOutbound(signal);
    try {
      signal.throwIfAborted();
      if (this.sentBytes > maxTransfer) throw new HttpError(429, 'network_budget_exhausted');
      const result = await this.browser.exchange(input, signal);
      this.sentBytes += Buffer.byteLength(result.body, 'base64');
      signal.throwIfAborted();
      await target.send(
        'Fetch.fulfillRequest',
        {
          requestId,
          responseCode: result.status,
          responseHeaders: result.headers,
          body: result.body,
        },
        signal,
      );
      return result.status;
    } finally {
      this.releaseOutbound();
    }
  }

  requirePending(request) {
    const pending = this.pending;
    const human = this.mode === 'human';
    if (
      !pending ||
      pending.preview.requestId !== request.requestId ||
      pending.mode !== this.mode ||
      pending.epoch !== this.epoch ||
      (request.human === true) !== human ||
      ((request.op === 'release' || human) && pending.preview.digest !== request.digest)
    )
      throw conflict('request_not_pending');
    return pending;
  }

  async release(request, signal) {
    const pending = this.requirePending(request);
    this.pending = undefined; // consumed synchronously, before awaiting dispatch
    const result = await this.perform(
      pending.target.tab,
      async () => {
        try {
          const status = await this.forward(
            pending.target,
            pending.requestId,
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
          await this.fail(pending.target, pending.requestId);
          throw new HttpError(502, 'dispatch_unknown');
        }
      },
      signal,
      true,
    );
    return request.human ? await this.withImage(signal) : result;
  }

  async waitActivity(signal, quietMs) {
    const event = this.activity.signal;
    if (event.aborted) return;
    await new Promise((resolve, reject) => {
      const onActivity = () => finish(resolve);
      const onAbort = () => finish(reject, signal.reason);
      const timer = quietMs === undefined ? undefined : setTimeout(onActivity, quietMs);
      const finish = (done, value) => {
        clearTimeout(timer);
        event.removeEventListener('abort', onActivity);
        signal.removeEventListener('abort', onAbort);
        done(value);
      };
      if (signal.aborted) return onAbort();
      event.addEventListener('abort', onActivity, { once: true });
      signal.addEventListener('abort', onAbort, { once: true });
    });
  }

  async perform(tab, executable, signal, releasing = false) {
    const operation = { tab, releasing, acceptsDownload: this.mode === 'model' };
    this.operation = operation;
    this.blockedOrigin = undefined;
    this.bump();
    let done = false;
    let result;
    let failed;
    // Returning a frozen request closes the caller's HTTP socket, not the
    // already-issued CDP command. Keep tracking it on the session signal until
    // Chromium acknowledges it; callers cannot hand over a still-running input.
    this.executing++;
    const executing = Promise.resolve()
      .then(() => executable(this.ended.signal))
      .then(
        (value) => {
          result = value;
        },
        (error) => {
          failed = error;
        },
      )
      .finally(() => {
        done = true;
        this.executing--;
        this.bump();
      });
    try {
      // Wait on browser activity, not a guessed page-load delay. A quiet window
      // coalesces immediately triggered subrequests and download event delivery.
      for (;;) {
        signal.throwIfAborted();
        if (this.pending) return this.state({ result: { kind: 'action' } });
        if (this.dialog) {
          return this.state({ result: { kind: 'action', dialog: this.dialogView() } });
        }
        if (done && !this.outbound && !operation.download) {
          // An in-flight popup or document is not quiet just because no
          // bytes are currently crossing egress. Bound stalled loads too.
          let quietMs = 130;
          for (const target of this.targets.values()) {
            if (target.initializing || target.loading) {
              quietMs = 1500;
              break;
            }
          }
          const remaining = quietMs - (Date.now() - this.lastActivity);
          if (remaining <= 0) break;
          await this.waitActivity(signal, remaining);
        } else if (done && !this.outbound && operation.download?.done) break;
        else await this.waitActivity(signal);
      }
      await executing;
      signal.throwIfAborted();
      if (failed) throw failed;
      if (operation.blockedEffect) throw new HttpError(403, 'request_not_presentable');
      const artifact = operation.download && (await this.artifact(operation.download));
      return this.state({
        result: result ?? { kind: 'action' },
        ...(artifact ? { artifact } : {}),
      });
    } finally {
      if (operation.download && this.downloads.has(operation.download.guid))
        this.cancelDownload(operation.download);
      if (this.operation === operation) this.operation = undefined;
    }
  }

  download(method, event) {
    const { guid } = event;
    if (!downloadGuid.test(guid)) return;
    if (method === 'Browser.downloadWillBegin') {
      const frame = this.frames.get(event.frameId);
      const tab = frame?.target.tab ?? this.tabs.get(event.frameId);
      if (!tab) return;
      const item = { guid, name: clip(event.suggestedFilename, 160) };
      if (
        !this.operation?.acceptsDownload ||
        this.operation.tab !== tab ||
        this.operation.download
      ) {
        this.cancelDownload(item);
        return;
      }
      this.operation.download = item;
      this.downloads.set(guid, item);
      this.bump();
    } else {
      const download = this.downloads.get(guid);
      if (!download) return;
      if (event.receivedBytes > MAX_DOWNLOAD_BYTES || event.totalBytes > MAX_DOWNLOAD_BYTES) {
        download.error = 'download_too_large';
        download.done = true;
        this.cancelDownload(download);
      } else if (event.state !== 'inProgress') {
        download.done = true;
        if (event.state !== 'completed') download.error = 'download_failed';
      }
      this.bump();
    }
  }

  cancelDownload(item) {
    this.downloads.delete(item.guid);
    void this.root('Browser.cancelDownload', {
      guid: item.guid,
      browserContextId: this.context,
    }).catch(() => {});
  }

  async artifact(item) {
    if (item.error)
      throw new HttpError(item.error === 'download_too_large' ? 413 : 502, item.error);
    const file = join(this.directory, item.guid);
    try {
      const info = await stat(file);
      if (!info.isFile() || info.size > MAX_DOWNLOAD_BYTES)
        throw new HttpError(413, 'download_too_large');
      const bytes = await readFile(file);
      if (bytes.length !== info.size) throw new HttpError(502, 'download_failed');
      // eslint-disable-next-line no-control-regex -- Strip unsafe filename delimiters and control characters.
      const name = item.name.replace(/[\\/\u0000-\u001f\u007f]/gu, '_').trim();
      return {
        name: !name || name === '.' || name === '..' ? 'download' : name,
        bytesBase64: bytes.toString('base64'),
      };
    } finally {
      this.downloads.delete(item.guid);
      await rm(file, { force: true }).catch(() => {});
    }
  }

  async navigate(tab, url, signal) {
    if (this.sites.get(url.origin) !== 'site') {
      this.blockedOrigin = url.origin;
      return;
    }
    const result = await tab.send('Page.navigate', { url: url.href }, signal);
    if (result.errorText && !result.isDownload && !this.blockedOrigin)
      throw new HttpError(502, 'navigation_failed');
  }

  world(target, frameId, signal) {
    return target.send('Page.createIsolatedWorld', { frameId, worldName: 'along-observe' }, signal);
  }

  async screenshot(tab, signal) {
    const { data } = await tab.send(
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: false },
      signal,
    );
    return Buffer.byteLength(data, 'base64') <= maxHumanImageBytes ? data : undefined;
  }

  async captureModelScreenshot(tab, signal) {
    const png = await tab.send(
      'Page.captureScreenshot',
      { format: 'png', captureBeyondViewport: false },
      signal,
    );
    if (png?.data && Buffer.byteLength(png.data, 'base64') <= maxModelImageBytes) {
      return { data: png.data, mediaType: 'image/png' };
    }
    const jpeg = await tab.send(
      'Page.captureScreenshot',
      { format: 'jpeg', quality: 80, captureBeyondViewport: false },
      signal,
    );
    if (jpeg?.data && Buffer.byteLength(jpeg.data, 'base64') <= maxModelImageBytes) {
      return { data: jpeg.data, mediaType: 'image/jpeg' };
    }
    return undefined;
  }

  async withImage(signal) {
    const tab = this.active;
    if (this.mode !== 'human' || !this.origin(tab) || this.pending) return this.state();
    const url = tab.url;
    const image = await this.screenshot(tab, signal);
    return this.state(image && this.active === tab && tab.url === url ? { image } : undefined);
  }

  async frameList(target, signal) {
    const { frameTree } = await target.send('Page.getFrameTree', {}, signal);
    const frames = [];
    const visit = (tree) => {
      const frame = tree.frame;
      const info = this.frames.get(frame.id);
      const owner = info?.target ?? target;
      frames.push({ ...frame, target: owner, parentId: frame.parentId ?? info?.parentId });
      for (const child of tree.childFrames ?? []) if (frames.length < maxFrames) visit(child);
    };
    visit(frameTree);
    for (const [id, frame] of this.frames) {
      if (frames.length >= maxFrames) break;
      if (frame.target.tab === target && !frames.some((item) => item.id === id))
        frames.push({ id, ...frame });
    }
    for (const frame of frames) {
      this.frames.set(frame.id, { target: frame.target, parentId: frame.parentId, url: frame.url });
    }
    target.frame ??= frameTree.frame.id;
    return frames;
  }

  async childFrameRects(tab, frames, signal) {
    const rects = [];
    let resolvedAll = true;
    for (const frame of frames) {
      if (frame.id === tab.frame) continue;
      try {
        const parent = frame.parentId ? this.frames.get(frame.parentId) : undefined;
        const ownerTarget = parent?.target ?? tab;
        const { backendNodeId } = await ownerTarget.send(
          'DOM.getFrameOwner',
          { frameId: frame.id },
          signal,
        );
        if (!backendNodeId) {
          resolvedAll = false;
          continue;
        }
        const { model } = await ownerTarget.send('DOM.getBoxModel', { backendNodeId }, signal);
        const quad = model?.border ?? model?.content;
        if (!Array.isArray(quad) || quad.length < 8) {
          resolvedAll = false;
          continue;
        }
        const xs = [quad[0], quad[2], quad[4], quad[6]];
        const ys = [quad[1], quad[3], quad[5], quad[7]];
        const left = Math.min(...xs);
        const top = Math.min(...ys);
        const width = Math.max(...xs) - left;
        const height = Math.max(...ys) - top;
        if (width > 0 && height > 0) rects.push({ left, top, width, height });
      } catch {
        resolvedAll = false;
      }
    }
    return { rects, resolvedAll };
  }

  async snapshot(tab, options, signal) {
    if (!this.origin(tab)) throw denied();
    const opt = typeof options === 'boolean' ? { screenshot: options } : (options ?? {});
    const wantImage = opt.screenshot === true;
    const mode = opt.mode ?? 'full';
    const maxTotalElements = Math.min(Math.max(1, opt.max_elements ?? 140), 140);
    const perFrameLimit = Math.min(maxTotalElements, 120);
    const textOffset = Math.max(0, opt.text_offset ?? 0);
    const textLimit = 12000;

    const navigatedUrl = tab.url;
    const loaderId = tab.loaderId;
    const url = visibleUrl(navigatedUrl);
    if (this.dialog) {
      return {
        kind: 'snapshot',
        url,
        title: tab.title ?? '',
        text: '',
        elements: [],
        dialog: this.dialogView(),
      };
    }

    this.invalidate();
    const version = randomUUID();
    const unchanged = () =>
      this.active === tab &&
      navigatedUrl === tab.url &&
      loaderId === tab.loaderId &&
      !this.privateDocument(tab) &&
      !this.dialog;
    const frames = await this.frameList(tab, signal);
    const data = { kind: 'snapshot', url, title: '', text: '', elements: [] };
    let screenshotBlocked = Boolean(tab.privateView || this.privateDocument(tab));
    let mainWorld;
    let mainIframeCount = 0;
    let omittedElements = 0;
    let textTotal = 0;
    const mainMarkItems = [];

    for (const frame of frames) {
      try {
        const origin = publicUrl(frame.url).origin;
        if (this.sites.get(origin) !== 'site') continue;
        const { executionContextId: contextId } = await this.world(frame.target, frame.id, signal);
        const send = (method, params) => frame.target.send(method, params, signal);
        const isMain = frame.id === tab.frame;
        const view = await snapshotFrame(send, contextId, version, {
          mode,
          maxElements: perFrameLimit,
          textOffset: isMain ? textOffset : 0,
          textLimit,
        });
        if (isMain) {
          data.title = view.title ?? '';
          mainIframeCount = view.iframeCount ?? 0;
          textTotal = view.textTotal ?? view.text?.length ?? 0;
          if (!view.privateView && !view.screenshotBlocked) mainWorld = { send, contextId };
        }
        if (view.privateView || view.screenshotBlocked) screenshotBlocked = true;
        if (mode !== 'interactive' && view.text) {
          data.text = clip(`${data.text} ${view.text}`.trim(), textLimit);
        }
        omittedElements += view.omittedElements ?? 0;

        for (const element of view.elements) {
          if (data.elements.length >= maxTotalElements) {
            omittedElements++;
            continue;
          }
          const mark = data.elements.length + 1;
          const ref = `${version}:${mark}`;
          const name = element.name ?? '';
          this.refs.set(ref, {
            tab,
            frame,
            loaderId,
            id: element.id,
            version,
            contextId,
            commandControl: commandText(name),
          });
          if (isMain) mainMarkItems.push({ id: element.id, mark });
          const { role, options: selectOptions } = element;
          data.elements.push({
            ref,
            role,
            name,
            mark,
            ...(selectOptions ? { options: selectOptions } : {}),
          });
        }
      } catch (error) {
        if (signal.aborted || frame.id === tab.frame) throw error;
      }
    }
    if (!unchanged()) throw conflict('page_changed');
    tab.title = data.title;

    const textTruncated = mode !== 'interactive' && textOffset + data.text.length < textTotal;
    const truncated = omittedElements > 0 || textTruncated;
    if (truncated || omittedElements > 0 || textOffset > 0) {
      data.truncated = truncated;
      if (omittedElements > 0) data.omitted_elements = omittedElements;
      if (mode !== 'interactive') {
        data.text_offset = textOffset;
        data.text_total = textTotal;
      }
    }

    if (wantImage && !screenshotBlocked && mainWorld) {
      // Verify every child frame can be deterministically covered by a redaction box.
      // If any uninspectable/cross-origin frame cannot be localized, fail closed to no-image.
      const subFrameCount = Math.max(0, frames.length - 1);
      let extraRects = [];
      let canSafelyCapture = true;
      if (subFrameCount > 0) {
        const { rects, resolvedAll } = await this.childFrameRects(tab, frames, signal);
        extraRects = rects;
        if (!resolvedAll && mainIframeCount < subFrameCount) canSafelyCapture = false;
      }
      if (canSafelyCapture) {
        const overlay = await mountScreenshotOverlay(
          mainWorld.send,
          mainWorld.contextId,
          version,
          extraRects,
          mainMarkItems,
        ).catch(() => ({ ok: false, redactedCount: 0, somCount: 0 }));
        if (overlay?.ok) {
          let captured;
          let intact = false;
          try {
            captured = await this.captureModelScreenshot(tab, signal);
          } finally {
            intact = await finishScreenshot(mainWorld.send, mainWorld.contextId, version).catch(
              (error) => {
                if (signal.aborted) throw error;
                return false;
              },
            );
          }
          if (!unchanged()) throw conflict('page_changed');
          if (captured && intact && unchanged() && !tab.privateView && !this.dialog) {
            data.screenshot = captured.data;
            data.screenshot_media_type = captured.mediaType;
            if (overlay.redactedCount > 0) data.screenshot_redacted = true;
            if (overlay.somCount > 0) data.screenshot_som = true;
          }
        }
      }
    }
    return data;
  }

  async frameOffset(ref, signal) {
    let frame = ref.frame;
    let x = 0;
    let y = 0;
    for (let i = 0; frame.parentId && i < maxFrames; i++) {
      const parentId = frame.parentId;
      const parent = this.frames.get(parentId);
      if (!parent) throw conflict('stale_element');
      const { backendNodeId } = await parent.target.send(
        'DOM.getFrameOwner',
        { frameId: frame.id },
        signal,
      );
      await parent.target.send('DOM.scrollIntoViewIfNeeded', { backendNodeId }, signal);
      const { model } = await parent.target.send('DOM.getBoxModel', { backendNodeId }, signal);
      x += model.content[0];
      y += model.content[1];
      // In-process frame owner quads are already expressed in their target's
      // viewport, so only add offsets across distinct renderer targets.
      if (parent.target === ref.tab) return { x, y };
      frame = { id: parent.target.frame ?? parentId, ...parent };
    }
    return { x, y };
  }

  async executeDomStep(tab, action, ref, execution) {
    const send = (method, params) => tab.send(method, params, execution);
    if (action.type === 'scroll' && !ref) {
      const deltaY = action.direction === 'down' ? 500 : action.direction === 'up' ? -500 : 0;
      const deltaX = action.direction === 'right' ? 500 : action.direction === 'left' ? -500 : 0;
      return scroll(send, deltaY, deltaX);
    }
    const resolved =
      ref &&
      (await resolveElement(
        (method, params) => ref.frame.target.send(method, params, execution),
        ref,
        action,
      ));
    // An opaque URL doesn't erase the visible meaning of the activated control.
    // Only retain the classification, not another copy of page text.
    if (
      ref?.commandControl &&
      (action.type === 'click' ||
        (action.type === 'press' && ['Enter', 'Space'].includes(action.key)))
    ) {
      this.operation.commandControl = true;
    }
    if (action.type === 'click' || action.type === 'hover' || action.type === 'scroll') {
      const offset = await this.frameOffset(ref, execution);
      const x = resolved.x + offset.x;
      const y = resolved.y + offset.y;
      if (x < 0 || y < 0 || x >= viewport.width || y >= viewport.height)
        throw conflict('stale_element');
      if (action.type === 'click') await click(send, x, y);
      else if (action.type === 'hover') await hover(send, x, y);
      else {
        const deltaY = action.direction === 'down' ? 500 : action.direction === 'up' ? -500 : 0;
        const deltaX = action.direction === 'right' ? 500 : action.direction === 'left' ? -500 : 0;
        await scroll(send, deltaY, deltaX, { x, y });
      }
    } else if (action.type === 'fill') {
      if (action.value) await send('Input.insertText', { text: action.value });
      else await press(send, 'Backspace');
    } else if (action.type === 'press') {
      await press(send, action.key);
    }
  }

  async waitForCondition(tab, action, signal) {
    const timeoutMs = Math.min(Math.max(100, action.timeout_ms ?? 5000), 10_000);
    const deadline = Date.now() + timeoutMs;
    const waitSignal = AbortSignal.any([signal, AbortSignal.timeout(timeoutMs + 500)]);
    const targetRef = action.ref_gone ? this.refs.get(action.ref_gone) : undefined;
    for (;;) {
      signal.throwIfAborted();
      if (this.pending || this.dialog || this.privateDocument(tab) || this.active !== tab) {
        return this.state({
          result: {
            kind: 'action',
            matched: false,
            ...(this.dialog ? { dialog: this.dialogView() } : {}),
          },
        });
      }
      let matched = true;
      if (action.ref_gone !== undefined && targetRef && targetRef.tab === tab) {
        try {
          const gone = await checkWait(
            (method, params) => targetRef.frame.target.send(method, params, waitSignal),
            targetRef.contextId,
            targetRef.version,
            null,
            targetRef.id,
          );
          if (!gone) matched = false;
        } catch {
          // Stale context or detached frame implies the ref is gone.
        }
      }
      if (matched && action.text !== undefined) {
        try {
          const { executionContextId: contextId } = await this.world(tab, tab.frame, waitSignal);
          const found = await checkWait(
            (method, params) => tab.send(method, params, waitSignal),
            contextId,
            null,
            action.text,
            null,
          );
          if (!found) matched = false;
        } catch {
          matched = false;
        }
      }
      if (matched) {
        return this.state({ result: { kind: 'action', matched: true } });
      }
      const remaining = deadline - Date.now();
      if (remaining <= 0) {
        return this.state({ result: { kind: 'action', matched: false } });
      }
      await this.waitActivity(signal, Math.min(150, remaining));
    }
  }

  async executeBatch(tab, steps, signal) {
    const startLoaderId = tab.loaderId;
    const startUrl = tab.url;
    let completed = 0;
    let stoppedReason;
    try {
      for (const step of steps) {
        signal.throwIfAborted();
        if (this.active !== tab || tab.loaderId !== startLoaderId || tab.url !== startUrl) {
          stoppedReason = 'navigation';
          break;
        }
        if (this.privateDocument(tab)) {
          stoppedReason = 'private_document';
          break;
        }
        if (this.pending) {
          stoppedReason = 'pending';
          break;
        }
        if (this.dialog) {
          stoppedReason = 'dialog';
          break;
        }
        if (this.blockedOrigin) {
          stoppedReason = 'blocked_origin';
          break;
        }
        const ref = step.ref !== undefined ? this.refs.get(step.ref) : undefined;
        if (step.ref !== undefined && (!ref || ref.tab !== tab || ref.loaderId !== tab.loaderId)) {
          stoppedReason = 'stale_element';
          break;
        }
        try {
          await this.perform(
            tab,
            (execution) => this.executeDomStep(tab, step, ref, execution),
            signal,
          );
        } catch (error) {
          if (signal.aborted || this.ended.signal.aborted) throw error;
          if (error instanceof HttpError && error.message === 'stale_element') {
            stoppedReason = 'stale_element';
          } else {
            stoppedReason = 'error';
          }
          break;
        }
        completed++;
        if (this.pending) {
          stoppedReason = 'pending';
          break;
        }
        if (this.dialog) {
          stoppedReason = 'dialog';
          break;
        }
        if (this.privateDocument(tab)) {
          stoppedReason = 'private_document';
          break;
        }
        if (this.active !== tab || tab.loaderId !== startLoaderId || tab.url !== startUrl) {
          stoppedReason = 'navigation';
          break;
        }
        if (this.blockedOrigin) {
          stoppedReason = 'blocked_origin';
          break;
        }
      }
    } finally {
      this.invalidate();
    }
    return this.state({
      result: {
        kind: 'batch',
        completed,
        total: steps.length,
        ...(stoppedReason ? { stopped_reason: stoppedReason } : {}),
        ...(this.dialog ? { dialog: this.dialogView() } : {}),
      },
    });
  }

  async act(action, signal) {
    let tab = this.active;
    if (action.type === 'tabs') {
      return this.state({
        result: {
          kind: 'tabs',
          tabs: [...this.tabs.values()].map((item) => {
            const privateDocument = this.privateDocument(item);
            return {
              tab: item.id,
              url: (privateDocument ? this.origin(item) : visibleUrl(item.url)) ?? 'about:blank',
              title: privateDocument ? '' : item.title,
              active: item === tab,
            };
          }),
        },
      });
    }
    if (action.type === 'new_tab') {
      const url = action.url === undefined ? undefined : publicUrl(action.url);
      tab = await this.newTab(signal);
      return this.perform(tab, (execution) => url && this.navigate(tab, url, execution), signal);
    }
    if (action.type === 'switch_tab' || action.type === 'close_tab') {
      const selected = this.tabs.get(action.tab);
      if (!selected) throw conflict('tab_not_found');
      this.invalidate();
      if (action.type === 'switch_tab') {
        this.active = await raceSignal(selected.ready, signal);
        this.blockedResources.clear();
        await this.root('Target.activateTarget', { targetId: selected.id }, signal);
      } else {
        await this.root('Target.closeTarget', { targetId: selected.id }, signal);
        this.detach(selected);
      }
      return this.state({ result: { kind: 'action' } });
    }
    if (!tab) throw conflict('tab_not_found');
    await raceSignal(tab.ready, signal);
    if (action.type === 'navigate') {
      this.dismissDialogSync();
      this.invalidate();
      const nextUrl = publicUrl(action.url);
      if (this.sites.get(nextUrl.origin) === 'site') this.blockedResources.clear();
      return this.perform(tab, (execution) => this.navigate(tab, nextUrl, execution), signal);
    }
    // A document used for credential entry stays private across same-document
    // routing and history restoration. Explicit new navigation remains allowed.
    if (this.privateDocument(tab)) throw conflict('private_view_active');
    if (action.type === 'dialog') {
      const dialog = this.dialog;
      if (!dialog) throw conflict('no_dialog');
      this.dialog = undefined;
      return this.perform(
        tab,
        async (execution) => {
          await dialog.target.send(
            'Page.handleJavaScriptDialog',
            {
              accept: action.accept,
              ...(action.accept && action.prompt_text !== undefined
                ? { promptText: action.prompt_text }
                : {}),
            },
            execution,
          );
        },
        signal,
      );
    }
    if (action.type === 'back' || action.type === 'forward') {
      this.dismissDialogSync();
      this.invalidate();
      this.blockedResources.clear();
      const delta = action.type === 'back' ? -1 : 1;
      return this.perform(
        tab,
        async (execution) => {
          const { currentIndex, entries } = await tab.send(
            'Page.getNavigationHistory',
            {},
            execution,
          );
          const targetEntry = entries[currentIndex + delta];
          if (!targetEntry) throw conflict('no_history');
          if (targetEntry.url !== 'about:blank') {
            const url = publicUrl(targetEntry.url);
            if (this.sites.get(url.origin) !== 'site') {
              this.blockedOrigin = url.origin;
              return;
            }
          }
          await tab.send('Page.navigateToHistoryEntry', { entryId: targetEntry.id }, execution);
        },
        signal,
      );
    }
    if (!this.origin(tab)) throw denied();
    if (action.type === 'reload') {
      this.dismissDialogSync();
      this.invalidate();
      this.blockedResources.clear();
      // Always issue an explicit GET navigation rather than Page.reload so a prior
      // non-GET form submission can never be silently replayed.
      const currentUrl = publicUrl(tab.url);
      return this.perform(tab, (execution) => this.navigate(tab, currentUrl, execution), signal);
    }
    if (action.type === 'observe') {
      const snapshot = await this.snapshot(tab, action, signal);
      this.modelSeenReturn = this.humanReturned;
      return this.state({ result: snapshot });
    }
    if (this.dialog) {
      return this.state({ result: { kind: 'action', dialog: this.dialogView() } });
    }
    if (action.type === 'wait_for') {
      return this.waitForCondition(tab, action, signal);
    }
    if (action.type === 'extract') {
      const { executionContextId: contextId } = await this.world(tab, tab.frame, signal);
      const extracted = await extractFrame(
        (method, params) => tab.send(method, params, signal),
        contextId,
        action.kind,
        action.limit,
      );
      return this.state({
        result: {
          kind: 'extract',
          url: visibleUrl(tab.url),
          ...extracted,
        },
      });
    }
    if (action.type === 'batch') {
      return this.executeBatch(tab, action.actions, signal);
    }
    const ref = action.ref && this.refs.get(action.ref);
    if (action.ref !== undefined && (!ref || ref.tab !== tab)) throw conflict('stale_element');
    this.invalidate();
    return this.perform(
      tab,
      (execution) => this.executeDomStep(tab, action, ref, execution),
      signal,
    );
  }

  async human(input, origin, signal) {
    const tab = this.active;
    const loaderId = tab.loaderId;
    await this.perform(
      tab,
      async (execution) => {
        const send = (method, params) => {
          if (method.startsWith('Input.')) {
            if (this.active !== tab || this.origin(tab) !== origin)
              throw conflict('stale_human_origin');
            if (tab.loaderId !== loaderId) throw conflict('page_changed');
            this.markPrivate(tab);
          }
          return tab.send(method, params, execution);
        };
        if (input.type === 'click') {
          const x = input.x * (viewport.width - 1);
          const y = input.y * (viewport.height - 1);
          const hit = await send('DOM.getNodeForLocation', { x: Math.floor(x), y: Math.floor(y) });
          if (hit.frameId !== tab.frame) {
            const hitFrame = this.frames.get(hit.frameId);
            if (!hitFrame?.url || publicUrl(hitFrame.url).origin !== origin) throw denied();
          }
          return click(send, x, y);
        }
        if (input.type === 'text' || input.type === 'key') {
          const { executionContextId: contextId } = await this.world(tab, tab.frame, execution);
          const { result } = await send('Runtime.evaluate', {
            contextId,
            returnByValue: true,
            expression: `(() => {
            let node = document.activeElement;
            for (let i = 0; i < 8 && node?.matches('iframe,frame'); i++) {
              if (!node.contentDocument || node.contentDocument.location.origin !== location.origin) return false;
              node = node.contentDocument.activeElement;
            }
            return !node?.matches('iframe,frame');
          })()`,
          });
          if (result?.value !== true) throw denied();
          if (input.type === 'text') return send('Input.insertText', { text: input.text });
          return press(send, input.key, true);
        }
        return scroll(send, input.delta);
      },
      signal,
    );
    return this.withImage(signal);
  }
}
