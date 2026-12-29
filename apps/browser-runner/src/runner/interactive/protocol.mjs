import { HttpError } from '../../shared/http.mjs';
import { publicUrl } from '../../egress/public-page.mjs';
import { safeMethods } from '../../egress/interactive.mjs';

export const viewport = { width: 1280, height: 800 };
export const leaseMs = 10 * 60_000;
export const maxProcesses = 32;
export const maxMemoryKiB = 512 * 1024;
export const maxTabs = 4;
export const maxSites = 24;
export const maxResourceUrls = 192;
export const maxBlockedResources = 64;
export const maxFrames = 6;
export const maxRequests = 600;
export const maxActions = 180;
export const maxTransfer = 64 * 1024 * 1024;
export const maxOutbound = 12;
export const maxOutboundQueue = 24;
export const maxModelImageBytes = 800 * 1024;
export const maxHumanImageBytes = 1024 * 1024;

export const allowedModelKeys = new Set(
  'Enter Tab Escape Space ArrowDown ArrowUp ArrowLeft ArrowRight Backspace Delete Home End PageUp PageDown Control+a Meta+a Shift+Tab'.split(
    ' ',
  ),
);

export const resourceTypes = Object.freeze({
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

export const redactLocators = [
  'input:not([type="button"]):not([type="submit"]):not([type="reset"]):not([type="image"]):not([type="checkbox"]):not([type="radio"]):not([type="hidden"])',
  'textarea',
  'select',
  '[contenteditable]:not([contenteditable="false"])',
  'iframe',
  'frame',
];
export const redactSelector = redactLocators.join(',');
export const secretKey =
  /(?:password|passcode|passwd|credential|csrf|xsrf|otp|token|secret|signature|api.?key|auth|session)/iu;
export const uuid = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/iu;

const telemetryTypes = new Set(['Ping', 'CSPViolationReport']);
const telemetryHost =
  /(?:^|\.)(?:google-analytics\.com|googletagmanager\.com|doubleclick\.net|googlesyndication\.com|googleadservices\.com|clarity\.ms|hotjar\.io|nr-data\.net|browser-intake(?:-us5)?-datadoghq\.(?:com|eu)|ingest(?:\.[a-z0-9-]+)?\.sentry\.io)$|^(?:analytics\.google\.com|api\.segment\.io|cdn\.segment\.com|api2?\.amplitude\.com|api(?:-js)?\.mixpanel\.com|hm\.baidu\.com|bat\.bing\.com|analytics\.tiktok\.com|connect\.facebook\.net)$/iu;
const telemetryPath =
  /(?:^|\/)(?:telemetry|beacon|csp-report|report-uri|cdn-cgi\/rum|_vercel\/(?:insights|speed-insights)\/)(?:\/|$|\.)/iu;

export const clip = (v, n) => String(v ?? '').slice(0, n);
export const invalid = () => new HttpError(400, 'invalid_request');
export const lost = () => new HttpError(410, 'browser_session_lost');
export const conflict = (code) => new HttpError(409, code);
export const denied = () => new HttpError(403, 'site_not_authorized');

export const isObject = (v) => Boolean(v && typeof v === 'object' && !Array.isArray(v));
export const isText = (v, max, min = 0) =>
  typeof v === 'string' && v.length >= min && v.length <= max;
export const isInt = (v, min, max) => Number.isSafeInteger(v) && v >= min && v <= max;

export const isTelemetryRequest = (url, type, method) =>
  telemetryTypes.has(type) ||
  (type !== 'Document' &&
    (telemetryHost.test(url.hostname) ||
      (!safeMethods.has(method) && telemetryPath.test(url.pathname))));

export function visibleUrl(value, effect = false) {
  try {
    const url = publicUrl(value);
    if (!effect) url.search = '';
    else if ([...url.searchParams.keys()].some((k) => secretKey.test(k))) return null;
    return url.href;
  } catch {
    return value === 'about:blank' ? value : null;
  }
}

export function toPlaywrightHeaders(list) {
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

export function raceSignal(promise, signal) {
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

export function parseOperation(input) {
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
