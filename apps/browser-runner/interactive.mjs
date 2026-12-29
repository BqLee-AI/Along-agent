import { createHash, randomUUID } from 'node:crypto';
import { readFile, stat } from 'node:fs/promises';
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
import { launchChromium, readProcessUsage } from './render.mjs';

export const viewport = { width: 1280, height: 800 };
const leaseMs = 10 * 60_000;
const maxProcesses = 32;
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

const allowedModelKeys = new Set(
  'Enter Tab Escape Space ArrowDown ArrowUp ArrowLeft ArrowRight Backspace Delete Home End PageUp PageDown Control+a Meta+a Shift+Tab'.split(
    ' ',
  ),
);
const resourceTypes = Object.freeze({
  document: 'Document',
  stylesheet: 'Stylesheet',
  image: 'Image',
  media: 'Media',
  font: 'Font',
  script: 'Script',
  texttrack: 'TextTrack',
  xhr: 'XHR',
  fetch: 'Fetch',
  eventsource: 'EventSource',
  websocket: 'WebSocket',
  manifest: 'Manifest',
  ping: 'Ping',
  cspviolationreport: 'CSPViolationReport',
  preflight: 'Preflight',
});
const telemetryTypes = new Set(['Ping', 'CSPViolationReport']);
const telemetryHost =
  /(?:^|\.)(?:google-analytics\.com|googletagmanager\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|clarity\.ms|hotjar\.io|nr-data\.net|browser-intake(?:-us5)?-datadoghq\.(?:com|eu)|ingest(?:\.[a-z0-9-]+)?\.sentry\.io)$|^(?:analytics\.google\.com|api\.segment\.io|cdn\.segment\.com|api2?\.amplitude\.com|api(?:-js)?\.mixpanel\.com|hm\.baidu\.com|bat\.bing\.com|analytics\.tiktok\.com|connect\.facebook\.net)$/iu;
const telemetryPath =
  /(?:^|\/)(?:telemetry|beacon|csp-report|report-uri|cdn-cgi\/rum|_vercel\/(?:insights|speed-insights)\/)(?:\/|$|\.)/iu;
const redactLocators = [
  'input:not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="image"]):not([type="checkbox"]):not([type="radio"]):not([type="hidden"])',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  'iframe',
  'frame',
];
const redactSelector = redactLocators.join(',');
const secretKey =
  /(?:password|passcode|passwd|credential|csrf|xsrf|otp|token|secret|signature|api.?key|auth|session)/iu;
const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const clip = (v, n) => String(v ?? '').slice(0, n);
const invalid = () => new HttpError(400, 'invalid_request');
const lost = () => new HttpError(410, 'browser_session_lost');
const conflict = (code) => new HttpError(409, code);
const denied = () => new HttpError(403, 'site_not_authorized');
const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
const isText = (v, max, min = 0) => typeof v === 'string' && v.length >= min && v.length <= max;
const isInt = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;

const isTelemetryRequest = (url, type, method) =>
  telemetryTypes.has(type) ||
  (type !== 'Document' &&
    (telemetryHost.test(url.hostname) ||
      (!safeMethods.has(method) && telemetryPath.test(url.pathname))));

function visibleUrl(value, effect = false) {
  try {
    const url = publicUrl(value);
    if (!effect) url.search = '';
    else if ([...url.searchParams.keys()].some((k) => secretKey.test(k))) return null;
    return url.href;
  } catch {
    return value === 'about:blank' ? value : null;
  }
}

function toPlaywrightHeaders(list) {
  const headers = Object.create(null);
  for (const { name, value } of list ?? []) {
    const key = name.toLowerCase();
    headers[key] =
      key in headers
        ? key === 'set-cookie'
          ? `${headers[key]}\n${value}`
          : `${headers[key]}, ${value}`
        : value;
  }
  return headers;
}

function exactKeys(value, required, optional = []) {
  if (
    !isObject(value) ||
    required.some((k) => !Object.hasOwn(value, k)) ||
    Object.keys(value).some((k) => !required.includes(k) && !optional.includes(k))
  )
    throw invalid();
}

const batchStepFields = {
  click: [['ref']],
  hover: [['ref']],
  fill: [['ref', 'value']],
  select: [['ref', 'value']],
  press: [['key'], ['ref']],
  scroll: [['direction'], ['ref']],
};
const actionFields = {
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
const actionTextLimits = {
  url: [0, 2048],
  ref: [1, 80],
  ref_gone: [1, 80],
  tab: [1, 36],
  value: [0, 2000],
  key: [1, 30],
  text: [1, 200],
  prompt_text: [0, 500],
};
const actionIntLimits = {
  max_elements: [1, 140],
  text_offset: [0, 100_000],
  timeout_ms: [100, 10_000],
  limit: [1, 100],
};
const actionEnums = {
  mode: ['full', 'interactive', 'text'],
  kind: ['tables', 'links', 'lists'],
  direction: ['up', 'down', 'left', 'right'],
};

function parseActionStep(action, table) {
  const type = action?.type;
  if (!Object.hasOwn(table, type)) throw invalid();
  const [req, opt] = table[type];
  exactKeys(action, ['type', ...req], opt);
  for (const [k, [min, max]] of Object.entries(actionTextLimits))
    if (Object.hasOwn(action, k) && !isText(action[k], max, min)) throw invalid();
  for (const [k, [min, max]] of Object.entries(actionIntLimits))
    if (Object.hasOwn(action, k) && !isInt(action[k], min, max)) throw invalid();
  for (const [k, vals] of Object.entries(actionEnums))
    if (Object.hasOwn(action, k) && !vals.includes(action[k])) throw invalid();
  for (const k of ['screenshot', 'accept'])
    if (Object.hasOwn(action, k) && typeof action[k] !== 'boolean') throw invalid();
  if (type === 'press' && !allowedModelKeys.has(action.key)) throw invalid();
  if (type === 'wait_for' && action.text === undefined && action.ref_gone === undefined)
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
    if (!Array.isArray(input.resources) || !isInt(input.resources.length, 1, maxBlockedResources))
      throw invalid();
    for (const item of input.resources) {
      exactKeys(item, ['origin', 'url']);
      if (!isText(item.origin, 2048) || !isText(item.url, 2048)) throw invalid();
    }
  } else {
    const opt =
      op === 'release'
        ? ['human']
        : op === 'deny'
          ? ['human', 'digest']
          : op === 'grant' && input.scope === 'resource'
            ? ['resourceUrl']
            : [];
    exactKeys(input, ['sessionId', 'op', ...fields[op]], opt);
  }
  if (typeof input.sessionId !== 'string' || !uuid.test(input.sessionId)) throw invalid();
  if (op === 'start' && !isText(input.url, 2048)) throw invalid();
  if (op === 'release' && !isInt(input.dispatchDeadline, Date.now() + 1, Date.now() + 2_000))
    throw invalid();
  if (
    op === 'grant' &&
    input.scope !== 'resources' &&
    (!isText(input.origin, 2048) ||
      !['site', 'resource'].includes(input.scope) ||
      (input.scope === 'resource' && !isText(input.resourceUrl, 2048)))
  )
    throw invalid();
  if ((op === 'human' || op === 'return') && !isInt(input.generation, 1, Number.MAX_SAFE_INTEGER))
    throw invalid();
  if (op === 'release' || op === 'deny') {
    if (typeof input.requestId !== 'string' || !uuid.test(input.requestId)) throw invalid();
    if (input.human !== undefined && input.human !== true) throw invalid();
    if (op === 'release' || input.human) {
      if (typeof input.digest !== 'string' || !/^[0-9a-f]{64}$/u.test(input.digest))
        throw invalid();
    } else if (input.digest !== undefined) throw invalid();
  }
  if (op === 'act') {
    parseActionStep(input.action, actionFields);
    if (input.action.type === 'batch') {
      if (!Array.isArray(input.action.actions) || !isInt(input.action.actions.length, 1, 4))
        throw invalid();
      for (const step of input.action.actions) parseActionStep(step, batchStepFields);
    }
  }
  if (op === 'human') {
    if (!isText(input.origin, 2048) || publicUrl(input.origin).origin !== input.origin)
      throw invalid();
    const h = input.input;
    if (h?.type === 'click') {
      exactKeys(h, ['type', 'x', 'y']);
      if (![h.x, h.y].every((v) => Number.isFinite(v) && v >= 0 && v <= 1)) throw invalid();
    } else if (h?.type === 'text') {
      exactKeys(h, ['type', 'text']);
      if (!isText(h.text, 2000)) throw invalid();
    } else if (h?.type === 'key') {
      exactKeys(h, ['type', 'key']);
      if (!isText(h.key, 30) || !allowedModelKeys.has(h.key)) throw invalid();
    } else if (h?.type === 'scroll') {
      exactKeys(h, ['type', 'delta']);
      if (!Number.isFinite(h.delta) || Math.abs(h.delta) > 1500) throw invalid();
    } else throw invalid();
  }
  return input;
}

function raceSignal(promise, signal) {
  return new Promise((resolve, reject) => {
    if (signal.aborted) return reject(signal.reason);
    const stop = () => reject(signal.reason);
    signal.addEventListener('abort', stop, { once: true });
    promise.then(
      (v) => (signal.removeEventListener('abort', stop), resolve(v)),
      (e) => (signal.removeEventListener('abort', stop), reject(e)),
    );
  });
}

// Concise page-side scanner: zero .value reads on editable controls, open Shadow DOM traversal,
// challenge/OTP detection.
function scanFrameDom({ version, mode, maxElements, textOffset, textLimit }) {
  const editable = '[contenteditable]:not([contenteditable=false])';
  const priv = `input,textarea,select,${editable},iframe,frame`;
  const skip = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|FRAME|SVG)$/u;
  const challenge =
    /(?:recaptcha|hcaptcha|turnstile|captcha|verify (?:you are|that you are) human)/i;
  const clean = (s, n) =>
    String(s ?? '')
      .slice(0, n * 2)
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, n);
  const parentOf = (n) => n?.parentElement ?? n?.getRootNode?.()?.host ?? null;
  const closestOf = (el, sel) => {
    for (let c = el, i = 0; c && i < 48; c = parentOf(c), i++)
      if (c.nodeType === 1 && c.matches?.(sel)) return c;
    return null;
  };
  const vis = (el) => {
    if (!el?.getClientRects?.().length || closestOf(el, '[hidden],[inert],[aria-hidden=true]'))
      return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility === 'visible' && s.opacity !== '0';
  };
  const title = clean(document.title, 160);
  const privateView =
    challenge.test(`${title} ${clean(document.body?.textContent, 900)}`) ||
    Boolean(
      document.querySelector(
        'iframe[src*="captcha" i],iframe[src*="turnstile" i],input[autocomplete="one-time-code" i]',
      ),
    );
  if (privateView || !document.body)
    return { title: '', text: '', textTotal: 0, elements: [], omittedElements: 0, privateView };
  document
    .querySelectorAll('[data-along-ref]')
    .forEach((el) => el.removeAttribute('data-along-ref'));
  const safeText = (root, max) => {
    if (!root || closestOf(root, priv)) return '';
    let out = '';
    const w = (n, d) => {
      if (!n || out.length >= max * 2 || d > 4) return;
      if (n.nodeType === 3) {
        out += String(n.data ?? '');
        return;
      }
      if (n.nodeType === 1) {
        if (
          skip.test(n.tagName) ||
          n.matches?.(priv) ||
          n.matches?.('[hidden],[inert],[aria-hidden=true]')
        )
          return;
        if (n.shadowRoot) w(n.shadowRoot, d + 1);
      }
      for (const c of n.childNodes ?? []) w(c, d);
    };
    w(root, 0);
    return clean(out, max);
  };
  const tagRole = {
    A: 'link',
    BUTTON: 'button',
    INPUT: 'textbox',
    TEXTAREA: 'textbox',
    SELECT: 'combobox',
    SUMMARY: 'button',
    H1: 'heading',
    H2: 'heading',
    H3: 'heading',
    H4: 'heading',
    H5: 'heading',
    H6: 'heading',
  };
  const roles = new Set(
    'button link textbox checkbox radio combobox option tab switch menuitem slider spinbutton searchbox heading'.split(
      ' ',
    ),
  );
  const words = [];
  const elements = [];
  let buf = 0;
  let visited = 0;
  let omitted = 0;
  const visit = (node, d) => {
    if (!node || visited++ >= 12000 || d > 4) return;
    if (node.nodeType === 3) {
      if (mode !== 'interactive' && buf < 60000) {
        const p = parentOf(node);
        if (p && !closestOf(p, priv) && vis(p)) {
          const w = clean(node.textContent, 1000);
          if (w) {
            words.push(w);
            buf += w.length + 1;
          }
        }
      }
      return;
    }
    if (node.nodeType === 1) {
      if (skip.test(node.tagName) || node.matches?.('[hidden],[inert],[aria-hidden=true]')) return;
      if (mode !== 'text' && vis(node) && !closestOf(parentOf(node), editable)) {
        const t = node.getAttribute('type')?.toLowerCase() ?? '';
        const ac = node.getAttribute('autocomplete')?.toLowerCase() ?? '';
        const secret =
          node.tagName === 'INPUT' &&
          (['hidden', 'password', 'file'].includes(t) ||
            ac.includes('password') ||
            ac === 'one-time-code');
        if (!secret && !(node.tagName === 'A' && !node.hasAttribute('href'))) {
          let role =
            node.getAttribute('role') ||
            tagRole[node.tagName] ||
            (node.isContentEditable ? 'textbox' : '');
          if (node.tagName === 'INPUT') {
            if (['button', 'submit', 'reset', 'image'].includes(t)) role = 'button';
            else if (t === 'checkbox' || t === 'radio') role = t;
          }
          if (
            !role &&
            (node.hasAttribute('onclick') ||
              (node.hasAttribute('tabindex') && Number(node.getAttribute('tabindex')) >= 0))
          )
            role = 'button';
          if (roles.has(role)) {
            const rootDoc = node.getRootNode?.() ?? document;
            const labelledBy = (node.getAttribute('aria-labelledby') ?? '')
              .split(/\s+/u)
              .filter(Boolean)
              .slice(0, 4)
              .map((id) =>
                safeText(rootDoc.getElementById?.(id) ?? document.getElementById(id), 120),
              )
              .join(' ')
              .trim();
            const labelText = Array.from(node.labels ?? [])
              .slice(0, 3)
              .map((l) => safeText(l, 120))
              .join(' ')
              .trim();
            const btnVal =
              node.tagName === 'INPUT' && role === 'button' ? node.getAttribute('value') : null;
            const name = clean(
              node.getAttribute('aria-label') ||
                labelledBy ||
                labelText ||
                btnVal ||
                node.getAttribute('placeholder') ||
                node.getAttribute('title') ||
                safeText(node, 120),
              120,
            );
            if (name || role === 'textbox' || role === 'combobox') {
              if (elements.length < maxElements) {
                const attrValue = `${version}:${elements.length + 1}`;
                node.setAttribute('data-along-ref', attrValue);
                const options =
                  node.tagName === 'SELECT'
                    ? Array.from(node.options ?? [])
                        .filter((o) => !o.disabled && !o.closest?.('optgroup:disabled'))
                        .slice(0, 24)
                        .map((o) => clean(o.label || o.textContent, 120))
                    : undefined;
                elements.push({ attrValue, role, name, ...(options?.length ? { options } : {}) });
              } else omitted++;
            }
          }
        }
      }
      if (node.shadowRoot) visit(node.shadowRoot, d + 1);
    }
    for (const c of node.childNodes ?? []) visit(c, d);
  };
  visit(document.body, 0);
  const fullText = mode === 'interactive' ? '' : words.join(' ').trim();
  return {
    title,
    text: fullText.slice(textOffset, textOffset + textLimit),
    textTotal: fullText.length,
    elements,
    omittedElements: omitted,
    privateView: false,
  };
}

function extractFrameDom({ kind, limit }) {
  const priv = 'input,textarea,select,[contenteditable]:not([contenteditable=false]),iframe,frame';
  const skip = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|FRAME|SVG)$/u;
  const secret =
    /(?:password|passcode|passwd|credential|csrf|xsrf|otp|token|secret|signature|api.?key|auth|session)/iu;
  const clean = (s, n) =>
    String(s ?? '')
      .slice(0, n * 2)
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, n);
  const vis = (el) => {
    if (!el?.getClientRects?.().length || el.closest?.('[hidden],[inert],[aria-hidden=true]'))
      return false;
    const s = getComputedStyle(el);
    return s.display !== 'none' && s.visibility === 'visible' && s.opacity !== '0';
  };
  const safeText = (root, max) => {
    if (!root || root.closest?.(priv)) return '';
    let out = '';
    const w = (n) => {
      if (!n || out.length >= max * 2) return;
      if (n.nodeType === 3) return void (out += String(n.data ?? ''));
      if (n.nodeType === 1 && (skip.test(n.tagName) || n.matches(priv))) return;
      for (const c of n.childNodes ?? []) w(c);
    };
    w(root);
    return clean(out, max);
  };
  const title = clean(document.title, 160);
  if (!document.body) return { extract_kind: kind, title, truncated: false, total: 0 };
  if (kind === 'tables') {
    const cap = Math.min(Math.max(1, limit ?? 10), 12);
    const nodes = Array.from(document.querySelectorAll('table')).filter(
      (t) => vis(t) && !t.closest(priv),
    );
    let truncated = nodes.length > cap;
    const tables = nodes.slice(0, cap).map((table) => {
      let headers;
      const rows = [];
      for (const tr of Array.from(table.querySelectorAll('tr')).filter(vis)) {
        const ch = Array.from(tr.children);
        const ths = ch.filter((c) => c.tagName === 'TH');
        const tds = ch.filter((c) => c.tagName === 'TD');
        if (!headers && ths.length && !tds.length) {
          headers = ths.slice(0, 32).map((c) => safeText(c, 256));
          continue;
        }
        if (rows.length >= 60) {
          truncated = true;
          break;
        }
        const cells = ch
          .filter((c) => c.tagName === 'TD' || c.tagName === 'TH')
          .slice(0, 32)
          .map((c) => safeText(c, 512));
        if (cells.length) rows.push(cells);
      }
      return { ...(headers ? { headers } : {}), rows };
    });
    return { extract_kind: 'tables', title, tables, truncated, total: nodes.length };
  }
  if (kind === 'links') {
    const cap = Math.min(Math.max(1, limit ?? 50), 100);
    const links = [];
    let total = 0;
    for (const a of Array.from(document.querySelectorAll('a[href]')).filter(
      (el) => vis(el) && !el.closest(priv),
    )) {
      let parsed;
      try {
        parsed = new URL(a.href || a.getAttribute('href'), location.href);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      if ([...parsed.searchParams.keys()].some((k) => secret.test(k))) parsed.search = '';
      if (total++ < cap) links.push({ text: safeText(a, 256), href: parsed.href.slice(0, 2048) });
    }
    return { extract_kind: 'links', title, links, truncated: total > links.length, total };
  }
  const cap = Math.min(Math.max(1, limit ?? 15), 20);
  const nodes = Array.from(document.querySelectorAll('ul,ol')).filter(
    (el) => vis(el) && !el.closest(priv),
  );
  let truncated = nodes.length > cap;
  const lists = nodes.slice(0, cap).map((list) => {
    const items = Array.from(list.children)
      .filter((c) => c.tagName === 'LI' && vis(c))
      .map((li) => safeText(li, 512))
      .filter(Boolean);
    if (items.length > 60) truncated = true;
    return items.slice(0, 60);
  });
  return { extract_kind: 'lists', title, lists, truncated, total: nodes.length };
}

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

class BrowserSession {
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
      const o = publicUrl(tab?.page.url() ?? '').origin;
      return this.sites.get(o) === 'site' ? o : null;
    } catch {
      return null;
    }
  }
  privateDocument(tab) {
    return tab.privateDocSeq !== undefined && tab.privateDocSeq === tab.docSeq;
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
    this.starting = this.initialize(signal);
    try {
      await this.starting;
      signal.throwIfAborted();
      const tab = await this.newTab(signal);
      return await this.perform(tab, () => this.navigate(tab, url), signal);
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
    await this.context.route('**/*', (route) => this.handleRoute(route));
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
    await this.starting?.catch(() => {});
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
    const stopped = Promise.resolve().then(async () => {
      await this.context?.close().catch(() => {});
      await this.pwBrowser?.close();
    });
    const [retired] = await Promise.all([retirement, stopped]);
    this.browser.removeSession(this.id);
    return retired;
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
      this.active = this.tabs.values().next().value;
      this.blockedResources.clear();
    }
    this.invalidate();
    this.bump();
  }

  async newTab(signal) {
    if (this.tabs.size >= maxTabs) throw conflict('tab_limit');
    const tab = this.attachPage(await raceSignal(this.context.newPage(), signal), false);
    if (!tab) throw conflict('tab_limit');
    tab.loading = false;
    this.active = tab;
    this.blockedResources.clear();
    this.invalidate();
    return tab;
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
        case 'act':
          if (this.pending) throw conflict('request_pending');
          if (this.executing && !(request.action.type === 'dialog' && this.dialog))
            throw conflict('browser_busy');
          if (++this.actions > maxActions) {
            void this.close();
            throw new HttpError(429, 'browser_budget_exhausted');
          }
          return await this.act(request.action, signal);
        case 'takeover':
        case 'return': {
          const next = request.op === 'takeover' ? 'human' : 'model';
          if (next === 'model') this.requireHumanGeneration(request.generation);
          else if (this.mode === 'human') return await this.withImage(signal);
          await this.dropPending();
          this.dismissDialogSync();
          if (this.executing || this.outbound || this.outboundQueue.length)
            throw conflict('browser_busy');
          this.invalidate();
          if (next === 'human') {
            if (!this.origin()) throw denied();
            this.markPrivate(this.active);
          } else if (this.active && this.origin()) {
            await this.active.page.evaluate(() => document.activeElement?.blur()).catch(() => {});
          }
          this.epoch++;
          this.mode = next;
          if (next === 'model') this.humanReturned++;
          this.bump();
          return await this.withImage(signal);
        }
        case 'grant':
          return this.grant(request);
        case 'human':
          this.requireHumanGeneration(request.generation);
          if (this.origin() !== request.origin) throw conflict('stale_human_origin');
          if (this.pending) throw conflict('request_pending');
          if (this.executing) throw conflict('browser_busy');
          if (++this.actions > maxActions) {
            void this.close();
            throw new HttpError(429, 'browser_budget_exhausted');
          }
          return await this.human(request.input, request.origin, signal);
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

  async handleRoute(route) {
    const fail = () => route.abort('blockedbyclient').catch(() => {});
    if (this.ended.signal.aborted || ++this.requests > maxRequests || this.sentBytes > maxTransfer)
      return fail();
    const request = route.request();
    let url;
    try {
      url = publicUrl(request.url());
    } catch {
      return fail();
    }
    const type = resourceTypes[request.resourceType()] ?? 'Other';
    const method = request.method().toUpperCase();
    if (isTelemetryRequest(url, type, method)) return fail();
    const scope =
      this.sites.get(url.origin) === 'site'
        ? 'site'
        : this.resourceUrls.has(url.href)
          ? 'resource'
          : undefined;
    let frame = null;
    try {
      frame = request.frame();
    } catch {}
    const tab = frame?.page?.() ? this.byPage.get(frame.page()) : undefined;
    const isMain = Boolean(tab && frame === tab.page.mainFrame());
    if (!scope || (scope === 'resource' && !resourceAllowed(method, type))) {
      if (
        !scope &&
        tab === this.active &&
        resourceAllowed(method, type) &&
        ![...url.searchParams.keys()].some((k) => secretKey.test(k)) &&
        !this.blockedResources.has(url.href) &&
        this.blockedResources.size < maxBlockedResources
      ) {
        this.blockedResources.set(url.href, { origin: url.origin, url: url.href, type });
      }
      if (!this.blockedOrigin || type === 'Document') this.blockedOrigin = url.origin;
      if (isMain && type === 'Document') tab.loading = false;
      this.bump();
      return fail();
    }
    if (isMain && type === 'Document') {
      tab.loading = true;
      if (tab === this.active) this.blockedResources.clear();
    }
    const rawHeaders = { ...request.headers() };
    if (scope === 'site' && !rawHeaders.cookie) {
      try {
        const cookies = await this.context.cookies?.(url.href);
        if (cookies?.length)
          rawHeaders.cookie = cookies.map((c) => `${c.name}=${c.value}`).join('; ');
      } catch {}
    }
    let headers;
    try {
      headers = outboundHeaders(rawHeaders, scope);
    } catch {
      return fail();
    }
    const input = { url: url.href, origin: url.origin, scope, method, type, headers };
    const readMethod = safeMethods.has(method);
    const postBuffer = request.postDataBuffer?.() ?? null;
    if (
      isSafeCorsPreflight(method, scope, headers, Boolean(postBuffer?.length)) ||
      (readMethod && !this.operation?.commandControl && !commandUrl(url))
    ) {
      return this.forward(route, input, this.signal(AbortSignal.timeout(8000))).catch(fail);
    }
    if (
      (!readMethod && !effectMethods.has(method)) ||
      scope !== 'site' ||
      !this.operation ||
      this.pending ||
      tab !== this.operation.tab ||
      tab !== this.active ||
      this.operation.releasing ||
      (this.mode === 'human' && (!isMain || url.origin !== this.origin()))
    )
      return fail();
    const body = this.effectBody(postBuffer, headers);
    const previewUrl = this.mode === 'human' ? url.href : visibleUrl(url.href, true);
    if (
      !body ||
      !hasPresentableEffectHeaders(headers) ||
      !previewUrl ||
      (this.mode === 'model' && body.display.sensitive)
    ) {
      this.operation.blockedEffect = true;
      this.bump();
      return fail();
    }
    if (!readMethod) input.body = body.bytes.toString('base64');
    const digest = createHash('sha256')
      .update(
        JSON.stringify({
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
        body: body.display.text,
      },
      route,
      tab,
      input,
      epoch: this.epoch,
      mode: this.mode,
    };
    this.bump();
  }

  effectBody(postBuffer, headers) {
    const bytes = postBuffer ?? Buffer.alloc(0);
    if (bytes.length > MAX_EFFECT_BYTES) return;
    if (!bytes.length) return { bytes, display: { text: '', sensitive: false } };
    const ct = headers['content-type']?.toLowerCase().split(';', 1)[0];
    if (
      !['application/json', 'text/plain', 'application/x-www-form-urlencoded'].includes(ct) ||
      /charset\s*=\s*(?!utf-8\b)/iu.test(headers['content-type'])
    )
      return;
    let text;
    try {
      text = new TextDecoder('utf-8', { fatal: true, ignoreBOM: true }).decode(bytes);
    } catch {
      return;
    }
    if (ct === 'application/x-www-form-urlencoded') {
      const display = formPreview(text, secretKey);
      return display && { bytes, display };
    }
    return text.length <= MAX_EFFECT_BYTES
      ? { bytes, display: { text, sensitive: secretKey.test(text) } }
      : undefined;
  }

  acquireOutbound(signal) {
    signal.throwIfAborted();
    if (this.sentBytes > maxTransfer) throw new HttpError(429, 'network_budget_exhausted');
    if (this.outbound < maxOutbound) return (this.outbound++, this.bump(), Promise.resolve());
    if (this.outboundQueue.length >= maxOutboundQueue)
      throw new HttpError(429, 'network_budget_exhausted');
    return new Promise((resolve, reject) => {
      const waiter = {
        resolve: () => (signal.removeEventListener('abort', onAbort), resolve()),
      };
      const onAbort = () => {
        const i = this.outboundQueue.indexOf(waiter);
        if (i !== -1) this.outboundQueue.splice(i, 1);
        reject(signal.reason);
      };
      signal.addEventListener('abort', onAbort, { once: true });
      this.outboundQueue.push(waiter);
      this.bump();
    });
  }

  async forward(route, input, signal) {
    await this.acquireOutbound(signal);
    try {
      signal.throwIfAborted();
      if (this.sentBytes > maxTransfer) throw new HttpError(429, 'network_budget_exhausted');
      const result = await this.browser.exchange(input, signal);
      const body = Buffer.from(result.body, 'base64');
      this.sentBytes += body.byteLength;
      signal.throwIfAborted();
      const headers = toPlaywrightHeaders(result.headers);
      if (result.status >= 300 && result.status < 400 && headers.location) {
        try {
          const next = publicUrl(headers.location, input.url);
          const allowed =
            this.sites.get(next.origin) === 'site' ||
            (this.resourceUrls.has(next.href) && resourceAllowed('GET', input.type));
          if (!allowed) {
            if (!this.blockedOrigin || input.type === 'Document') this.blockedOrigin = next.origin;
            this.bump();
            await route.abort('blockedbyclient').catch(() => {});
            return result.status;
          }
        } catch {
          await route.abort('blockedbyclient').catch(() => {});
          return result.status;
        }
      }
      await route.fulfill({
        status: result.status,
        headers,
        body: body.byteLength ? body : undefined,
      });
      return result.status;
    } finally {
      const next = this.outboundQueue.shift();
      if (next) next.resolve();
      else this.outbound--;
      this.bump();
    }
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
          const status = await this.forward(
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
      if (op.download && !op.download.done) void op.download.download.cancel().catch(() => {});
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
        const rawName = clip(download.suggestedFilename(), 160);
        // eslint-disable-next-line no-control-regex -- Strip unsafe filename delimiters and control characters.
        const name = rawName.replace(/[\\/\u0000-\u001f\u007f]/gu, '_').trim();
        item.artifact = {
          name: !name || name === '.' || name === '..' ? 'download' : name,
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

  async snapshot(tab, options, signal) {
    if (!this.origin(tab)) throw denied();
    const opt = typeof options === 'boolean' ? { screenshot: options } : (options ?? {});
    const mode = opt.mode ?? 'full';
    const maxTotal = Math.min(Math.max(1, opt.max_elements ?? 140), 140);
    const textOffset = Math.max(0, opt.text_offset ?? 0);
    const navigatedUrl = tab.page.url();
    const docSeq = tab.docSeq;
    const url = visibleUrl(navigatedUrl);
    if (this.dialog)
      return {
        kind: 'snapshot',
        url,
        title: tab.title ?? '',
        text: '',
        elements: [],
        dialog: this.dialogView(),
      };
    this.invalidate();
    const version = randomUUID();
    const unchanged = () =>
      this.active === tab &&
      navigatedUrl === tab.page.url() &&
      docSeq === tab.docSeq &&
      !this.privateDocument(tab) &&
      !this.dialog;
    const data = { kind: 'snapshot', url, title: '', text: '', elements: [] };
    let screenshotBlocked = Boolean(tab.privateView || this.privateDocument(tab));
    let omitted = 0;
    let textTotal = 0;
    const mainFrame = tab.page.mainFrame();
    for (const frame of tab.page.frames().slice(0, maxFrames)) {
      try {
        if (this.sites.get(publicUrl(frame.url()).origin) !== 'site') continue;
        const isMain = frame === mainFrame;
        const view = await raceSignal(
          frame.evaluate(scanFrameDom, {
            version,
            mode,
            maxElements: Math.min(maxTotal, 120),
            textOffset: isMain ? textOffset : 0,
            textLimit: 12000,
          }),
          signal,
        );
        if (isMain) {
          data.title = view.title ?? '';
          textTotal = view.textTotal ?? view.text?.length ?? 0;
        }
        if (view.privateView) screenshotBlocked = true;
        if (mode !== 'interactive' && view.text)
          data.text = clip(`${data.text} ${view.text}`.trim(), 12000);
        omitted += view.omittedElements ?? 0;
        for (const el of view.elements) {
          if (data.elements.length >= maxTotal) {
            omitted++;
            continue;
          }
          const mark = data.elements.length + 1;
          const ref = `${version}:${mark}`;
          this.refs.set(ref, {
            tab,
            frame,
            docSeq,
            attrValue: el.attrValue,
            commandControl: commandText(el.name ?? ''),
          });
          data.elements.push({
            ref,
            role: el.role,
            name: el.name ?? '',
            mark,
            ...(el.options ? { options: el.options } : {}),
          });
        }
      } catch (error) {
        if (signal.aborted || frame === mainFrame) throw error;
      }
    }
    if (!unchanged()) throw conflict('page_changed');
    tab.title = data.title;
    const truncated =
      omitted > 0 || (mode !== 'interactive' && textOffset + data.text.length < textTotal);
    if (truncated || omitted > 0 || textOffset > 0) {
      data.truncated = truncated;
      if (omitted > 0) data.omitted_elements = omitted;
      if (mode !== 'interactive') {
        data.text_offset = textOffset;
        data.text_total = textTotal;
      }
    }
    if (opt.screenshot === true && !screenshotBlocked) {
      const fp = () =>
        tab.page
          .evaluate(
            (sel) => ({
              len: document.body?.innerHTML.length ?? 0,
              kids: document.body?.childElementCount ?? 0,
              redacted: document.querySelectorAll(sel).length,
              challenge:
                /(?:recaptcha|hcaptcha|turnstile|captcha|verify (?:you are|that you are) human)/i.test(
                  document.body?.textContent?.slice(0, 900) ?? '',
                ),
            }),
            redactSelector,
          )
          .catch(() => null);
      const before = await fp();
      const redactedCount = before?.redacted ?? 0;
      const screenshotMask =
        redactedCount > 0
          ? { mask: redactLocators.map((s) => tab.page.locator(s)), maskColor: '#000000' }
          : {};
      let captured;
      if (before && !before.challenge) {
        const png = await raceSignal(
          tab.page.screenshot({
            type: 'png',
            fullPage: false,
            ...screenshotMask,
            timeout: 5000,
          }),
          signal,
        );
        if (png.byteLength <= maxModelImageBytes)
          captured = { data: png.toString('base64'), mediaType: 'image/png' };
        else {
          const jpg = await raceSignal(
            tab.page.screenshot({
              type: 'jpeg',
              quality: 80,
              fullPage: false,
              ...screenshotMask,
              timeout: 5000,
            }),
            signal,
          );
          if (jpg.byteLength <= maxModelImageBytes)
            captured = { data: jpg.toString('base64'), mediaType: 'image/jpeg' };
        }
      }
      const after = captured ? await fp() : null;
      if (!unchanged()) throw conflict('page_changed');
      if (
        captured &&
        after &&
        !after.challenge &&
        before.len === after.len &&
        before.kids === after.kids &&
        !tab.privateView
      ) {
        data.screenshot = captured.data;
        data.screenshot_media_type = captured.mediaType;
        if (redactedCount > 0) data.screenshot_redacted = true;
      }
    }
    return data;
  }

  async executeDomStep(tab, action, ref) {
    const wheel = (dir) => [
      dir === 'right' ? 500 : dir === 'left' ? -500 : 0,
      dir === 'down' ? 500 : dir === 'up' ? -500 : 0,
    ];
    if (action.type === 'scroll' && !ref) {
      await tab.page.mouse.move(viewport.width / 2, viewport.height / 2);
      await tab.page.mouse.wheel(...wheel(action.direction));
      return;
    }
    if (
      ref?.commandControl &&
      (action.type === 'click' ||
        (action.type === 'press' && ['Enter', 'Space'].includes(action.key)))
    )
      this.operation.commandControl = true;
    if (!ref && action.type === 'press') {
      await tab.page.keyboard.press(action.key);
      return;
    }
    if (!ref || ref.tab !== tab || ref.docSeq !== tab.docSeq) throw conflict('stale_element');
    const locator = ref.frame.locator(`[data-along-ref="${ref.attrValue}"]`);
    try {
      if (action.type === 'click') await locator.click({ timeout: 5000, noWaitAfter: true });
      else if (action.type === 'hover') await locator.hover({ timeout: 5000 });
      else if (action.type === 'select')
        await locator.selectOption(action.value, { timeout: 5000 });
      else if (action.type === 'press') await locator.press(action.key, { timeout: 5000 });
      else if (action.type === 'fill') {
        const ok = await locator.evaluate(
          (el) =>
            !el.matches(
              'input[type=password i],input[type=file i],input[autocomplete*=password i],input[autocomplete=one-time-code i],:disabled,[aria-disabled=true]',
            ) &&
            (el.isContentEditable ||
              (!el.matches(':read-only') &&
                el.matches(
                  'textarea,input:not([type]),input[type=text i],input[type=search i],input[type=url i],input[type=email i],input[type=tel i],input[type=number i]',
                ))),
        );
        if (!ok) throw conflict('stale_element');
        await locator.fill(action.value, { timeout: 5000 });
      } else if (action.type === 'scroll') {
        await locator.scrollIntoViewIfNeeded({ timeout: 5000 });
        const box = await locator.boundingBox();
        if (!box) throw conflict('stale_element');
        await tab.page.mouse.move(box.x + box.width / 2, box.y + box.height / 2);
        await tab.page.mouse.wheel(...wheel(action.direction));
      }
    } catch (error) {
      if (error instanceof HttpError || this.ended.signal.aborted) throw error;
      if (this.pending || this.dialog) return;
      throw conflict('stale_element');
    }
  }

  async waitForCondition(tab, action, signal) {
    const deadline = Date.now() + Math.min(Math.max(100, action.timeout_ms ?? 5000), 10_000);
    const targetRef = action.ref_gone ? this.refs.get(action.ref_gone) : undefined;
    for (;;) {
      signal.throwIfAborted();
      if (this.pending || this.dialog || this.privateDocument(tab) || this.active !== tab)
        return this.state({
          result: {
            kind: 'action',
            matched: false,
            ...(this.dialog ? { dialog: this.dialogView() } : {}),
          },
        });
      let matched = true;
      if (action.ref_gone !== undefined && targetRef?.tab === tab) {
        try {
          if (
            await targetRef.frame.locator(`[data-along-ref="${targetRef.attrValue}"]`).isVisible()
          )
            matched = false;
        } catch {}
      }
      if (matched && action.text !== undefined) {
        matched = await tab.page
          .evaluate((needle) => {
            const priv =
              'input,textarea,select,[contenteditable]:not([contenteditable=false]),iframe,frame';
            const w = document.createTreeWalker(document.body, NodeFilter.SHOW_TEXT);
            for (let n; (n = w.nextNode());) {
              const p = n.parentElement;
              if (
                p &&
                !p.closest(priv) &&
                !p.closest('[hidden],[inert],[aria-hidden=true]') &&
                p.getClientRects().length &&
                String(n.textContent ?? '').includes(needle)
              )
                return true;
            }
            return false;
          }, action.text)
          .catch(() => false);
      }
      if (matched) return this.state({ result: { kind: 'action', matched: true } });
      const remaining = deadline - Date.now();
      if (remaining <= 0) return this.state({ result: { kind: 'action', matched: false } });
      await this.waitActivity(signal, Math.min(150, remaining));
    }
  }

  async executeBatch(tab, steps, signal) {
    const startDocSeq = tab.docSeq;
    const startUrl = tab.page.url();
    let completed = 0;
    let stoppedReason;
    const checkStop = () =>
      this.pending
        ? 'pending'
        : this.dialog
          ? 'dialog'
          : this.privateDocument(tab)
            ? 'private_document'
            : this.active !== tab || tab.docSeq !== startDocSeq || tab.page.url() !== startUrl
              ? 'navigation'
              : this.blockedOrigin
                ? 'blocked_origin'
                : undefined;
    try {
      for (const step of steps) {
        signal.throwIfAborted();
        if ((stoppedReason = checkStop())) break;
        const ref = step.ref !== undefined ? this.refs.get(step.ref) : undefined;
        if (step.ref !== undefined && (!ref || ref.tab !== tab || ref.docSeq !== tab.docSeq)) {
          stoppedReason = 'stale_element';
          break;
        }
        try {
          await this.perform(tab, () => this.executeDomStep(tab, step, ref), signal);
        } catch (error) {
          if (signal.aborted || this.ended.signal.aborted) throw error;
          stoppedReason =
            error instanceof HttpError && error.message === 'stale_element'
              ? 'stale_element'
              : 'error';
          break;
        }
        completed++;
        if ((stoppedReason = checkStop())) break;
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
            const p = this.privateDocument(item);
            return {
              tab: item.id,
              url: (p ? this.origin(item) : visibleUrl(item.page.url())) ?? 'about:blank',
              title: p ? '' : item.title,
              active: item === tab,
            };
          }),
        },
      });
    }
    if (action.type === 'new_tab') {
      const url = action.url === undefined ? undefined : publicUrl(action.url);
      tab = await this.newTab(signal);
      return this.perform(tab, () => url && this.navigate(tab, url), signal);
    }
    if (action.type === 'switch_tab' || action.type === 'close_tab') {
      const selected = this.tabs.get(action.tab);
      if (!selected) throw conflict('tab_not_found');
      this.invalidate();
      if (action.type === 'switch_tab') {
        this.active = selected;
        this.blockedResources.clear();
        await selected.page.bringToFront();
      } else {
        await selected.page.close();
        this.detachPage(selected);
      }
      return this.state({ result: { kind: 'action' } });
    }
    if (!tab) throw conflict('tab_not_found');
    if (action.type === 'navigate') {
      this.dismissDialogSync();
      this.invalidate();
      const nextUrl = publicUrl(action.url);
      if (this.sites.get(nextUrl.origin) === 'site') this.blockedResources.clear();
      return this.perform(tab, () => this.navigate(tab, nextUrl), signal);
    }
    if (this.privateDocument(tab)) throw conflict('private_view_active');
    if (action.type === 'dialog') {
      const current = this.dialog;
      if (!current) throw conflict('no_dialog');
      this.dialog = undefined;
      return this.perform(
        tab,
        () =>
          action.accept ? current.dialog.accept(action.prompt_text) : current.dialog.dismiss(),
        signal,
      );
    }
    if (action.type === 'back' || action.type === 'forward') {
      this.dismissDialogSync();
      this.invalidate();
      this.blockedResources.clear();
      return this.perform(
        tab,
        async () => {
          const res =
            action.type === 'back'
              ? await tab.page.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 })
              : await tab.page.goForward({ waitUntil: 'domcontentloaded', timeout: 8000 });
          if (res === null && !this.blockedOrigin) throw conflict('no_history');
        },
        signal,
      );
    }
    if (!this.origin(tab)) throw denied();
    if (action.type === 'reload') {
      this.dismissDialogSync();
      this.invalidate();
      this.blockedResources.clear();
      return this.perform(tab, () => this.navigate(tab, publicUrl(tab.page.url())), signal);
    }
    if (action.type === 'observe') {
      const snapshot = await this.snapshot(tab, action, signal);
      this.modelSeenReturn = this.humanReturned;
      return this.state({ result: snapshot });
    }
    if (this.dialog) return this.state({ result: { kind: 'action', dialog: this.dialogView() } });
    if (action.type === 'wait_for') return this.waitForCondition(tab, action, signal);
    if (action.type === 'extract') {
      const extracted = await raceSignal(
        tab.page.evaluate(extractFrameDom, { kind: action.kind, limit: action.limit ?? null }),
        signal,
      );
      return this.state({
        result: { kind: 'extract', url: visibleUrl(tab.page.url()), ...extracted },
      });
    }
    if (action.type === 'batch') return this.executeBatch(tab, action.actions, signal);
    const ref = action.ref && this.refs.get(action.ref);
    if (action.ref !== undefined && (!ref || ref.tab !== tab)) throw conflict('stale_element');
    this.invalidate();
    return this.perform(tab, () => this.executeDomStep(tab, action, ref), signal);
  }

  async human(input, origin, signal) {
    const tab = this.active;
    const docSeq = tab.docSeq;
    const guard = () => {
      if (this.active !== tab || this.origin(tab) !== origin) throw conflict('stale_human_origin');
      if (tab.docSeq !== docSeq) throw conflict('page_changed');
      this.markPrivate(tab);
    };
    await this.perform(
      tab,
      async () => {
        if (input.type === 'click') {
          const x = input.x * (viewport.width - 1);
          const y = input.y * (viewport.height - 1);
          const ok = await tab.page.evaluate(
            ([cx, cy]) => {
              const el = document.elementFromPoint(cx, cy);
              if (!el?.matches('iframe,frame')) return true;
              try {
                return el.contentDocument?.location?.origin === location.origin;
              } catch {
                return false;
              }
            },
            [x, y],
          );
          if (!ok) throw denied();
          guard();
          await tab.page.mouse.click(x, y);
          return;
        }
        if (input.type === 'text' || input.type === 'key') {
          const ok = await tab.page.evaluate(() => {
            let n = document.activeElement;
            for (let i = 0; i < 8 && n?.matches('iframe,frame'); i++) {
              if (!n.contentDocument || n.contentDocument.location.origin !== location.origin)
                return false;
              n = n.contentDocument.activeElement;
            }
            return !n?.matches('iframe,frame');
          });
          if (!ok) throw denied();
          guard();
          if (input.type === 'text') await tab.page.keyboard.insertText(input.text);
          else await tab.page.keyboard.press(input.key);
          return;
        }
        guard();
        await tab.page.mouse.move(viewport.width / 2, viewport.height / 2);
        await tab.page.mouse.wheel(0, input.delta);
      },
      signal,
    );
    return this.withImage(signal);
  }
}
