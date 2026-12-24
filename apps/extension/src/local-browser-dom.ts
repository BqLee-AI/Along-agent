import {
  extractLocalBrowserOrigin,
  isAllowedLocalBrowserUrl,
  LOCAL_BROWSER_MAX_TAB_TITLE_LENGTH,
  type LocalBrowserApprovalMode,
} from '@along/contracts';
import type { ChromeTab } from './chrome-types.js';
import { explainDisallowedUrl, truncateCodePointsSafe } from './page-context.js';

export interface LocalBrowserDialog {
  type: 'alert' | 'confirm' | 'prompt' | 'beforeunload';
  message: string;
}

/**
 * High-impact action keywords matched against an interactive control's accessible name
 * before dispatching a real click on the user's local browser tab.
 */
export const HIGH_IMPACT_LABEL_PATTERN =
  /(?:提交|发送|发布|确认|支付|付款|下单|购买|转账|删除|注销|退出|授权|同意|\b(?:submit|send|publish|confirm|pay|purchase|order|checkout|transfer|delete|remove|authorize)\b)/iu;

export const ALLOWED_CDP_KEYS = new Set<string>([
  'Enter',
  'Tab',
  'Escape',
  'Space',
  'Backspace',
  'Delete',
  'ArrowLeft',
  'ArrowUp',
  'ArrowRight',
  'ArrowDown',
  'Home',
  'End',
  'PageUp',
  'PageDown',
  'Control+a',
  'Meta+a',
  'Shift+Tab',
  'Control+Enter',
  'Meta+Enter',
]);

export interface CdpKeyDescriptor {
  key: string;
  code: string;
  windowsVirtualKeyCode: number;
  modifiers: number;
  text?: string;
}

const BASE_KEY_TABLE: Record<string, [number, string, string?, string?]> = {
  Enter: [13, 'Enter', '\r', 'Enter'],
  Tab: [9, 'Tab', undefined, 'Tab'],
  Escape: [27, 'Escape', undefined, 'Escape'],
  Space: [32, 'Space', ' ', ' '],
  Backspace: [8, 'Backspace', undefined, 'Backspace'],
  Delete: [46, 'Delete', undefined, 'Delete'],
  ArrowLeft: [37, 'ArrowLeft', undefined, 'ArrowLeft'],
  ArrowUp: [38, 'ArrowUp', undefined, 'ArrowUp'],
  ArrowRight: [39, 'ArrowRight', undefined, 'ArrowRight'],
  ArrowDown: [40, 'ArrowDown', undefined, 'ArrowDown'],
  Home: [36, 'Home', undefined, 'Home'],
  End: [35, 'End', undefined, 'End'],
  PageUp: [33, 'PageUp', undefined, 'PageUp'],
  PageDown: [34, 'PageDown', undefined, 'PageDown'],
};

export function resolveCdpKeyDescriptor(key: string): CdpKeyDescriptor | null {
  const direct = BASE_KEY_TABLE[key];
  if (direct) {
    return {
      windowsVirtualKeyCode: direct[0],
      code: direct[1],
      text: direct[2],
      key: direct[3] ?? direct[1],
      modifiers: 0,
    };
  }
  if (key === 'Control+a') {
    return { windowsVirtualKeyCode: 65, code: 'KeyA', key: 'a', modifiers: 2 };
  }
  if (key === 'Meta+a') {
    return { windowsVirtualKeyCode: 65, code: 'KeyA', key: 'a', modifiers: 4 };
  }
  if (key === 'Shift+Tab') {
    return { windowsVirtualKeyCode: 9, code: 'Tab', key: 'Tab', modifiers: 8 };
  }
  if (key === 'Control+Enter') {
    return { windowsVirtualKeyCode: 13, code: 'Enter', key: 'Enter', modifiers: 2, text: '\r' };
  }
  if (key === 'Meta+Enter') {
    return { windowsVirtualKeyCode: 13, code: 'Enter', key: 'Enter', modifiers: 4, text: '\r' };
  }
  return null;
}

/**
 * Strips ASCII control characters and unpaired UTF-16 surrogates, then safely truncates
 * without splitting surrogate pairs so every string satisfies `@along/contracts` strict schemas.
 */
export function sanitizeSafeText(raw: string | undefined | null, maxLen: number): string {
  const input = String(raw ?? '');
  let cleaned = '';
  for (let i = 0; i < input.length; i++) {
    const code = input.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) {
      if (code === 0x09 || code === 0x0a || code === 0x0d) cleaned += ' ';
      continue;
    }
    // Drop lone high or low UTF-16 surrogates.
    if (code >= 0xd800 && code <= 0xdbff) {
      const next = i + 1 < input.length ? input.charCodeAt(i + 1) : 0;
      if (next >= 0xdc00 && next <= 0xdfff) {
        cleaned += input[i]! + input[i + 1]!;
        i++;
      }
      continue;
    }
    if (code >= 0xdc00 && code <= 0xdfff) continue;
    cleaned += input[i]!;
  }
  const collapsed = cleaned.replace(/\s+/gu, ' ').trim();
  return truncateCodePointsSafe(collapsed, maxLen).text;
}

export type LocalControlTabValidation =
  | { ok: true; tabId: number; url: string; origin: string; title: string }
  | { ok: false; errorCode: 'RESTRICTED_PAGE' | 'TAB_CLOSED'; reason: string };

/**
 * Strict single-tab eligibility check before requesting `debugger` permission or attaching CDP.
 * Rejects incognito tabs and all non-http(s) / privileged schemes (`chrome://`, `edge://`,
 * `chrome-extension://`, `file://`, `about:`, `javascript:`, `data:`, userinfo URLs).
 */
export function validateLocalControlTab(tab: ChromeTab | undefined): LocalControlTabValidation {
  if (!tab || typeof tab.id !== 'number') {
    return {
      ok: false,
      errorCode: 'TAB_CLOSED',
      reason: '未找到当前活动标签页，请切换到要接管的普通网页后重试。',
    };
  }
  if (tab.incognito === true) {
    return {
      ok: false,
      errorCode: 'RESTRICTED_PAGE',
      reason: '无痕/隐私模式标签页受安全策略保护，不支持 AI 接管。',
    };
  }
  const url = (tab.url ?? '').trim();
  if (!isAllowedLocalBrowserUrl(url)) {
    return {
      ok: false,
      errorCode: 'RESTRICTED_PAGE',
      reason: explainDisallowedUrl(url),
    };
  }
  const origin = extractLocalBrowserOrigin(url);
  if (!origin) {
    return {
      ok: false,
      errorCode: 'RESTRICTED_PAGE',
      reason: '无法解析当前标签页的有效站点来源（仅支持标准 http:// 或 https:// 网页）。',
    };
  }
  const title = sanitizeSafeText(tab.title || origin, LOCAL_BROWSER_MAX_TAB_TITLE_LENGTH);
  return { ok: true, tabId: tab.id, url, origin, title };
}

export interface ObservedElementRiskMeta {
  tag: string;
  role: string;
  type: string;
  name: string;
  inForm: boolean;
  isSubmit: boolean;
}

export interface PressFocusContext {
  inForm: boolean;
  isEditable: boolean;
  tag: string;
  role: string;
  label: string;
}

export interface LocalActionRiskInput {
  approvalMode: LocalBrowserApprovalMode;
  action:
    | { type: 'click'; ref: string }
    | { type: 'fill'; ref: string }
    | { type: 'select'; ref: string }
    | { type: 'press'; key: string; ref?: string }
    | {
        type: 'dialog';
        accept: boolean;
        dialogType?: LocalBrowserDialog['type'];
        dialogMessage?: string;
      };
  target?: ObservedElementRiskMeta;
  focusContext?: PressFocusContext | null;
}

export interface LocalActionRiskDecision {
  requiresApproval: boolean;
  riskReason: string;
  targetLabel: string;
  summary: string;
}

/**
 * Pure risk classifier invoked BEFORE any interactive CDP event is dispatched.
 * Never skips approval when `approvalMode === 'every_action'` or when a `high_impact`
 * submit/irreversible button, form Enter press, or native confirm/prompt accept is targeted.
 */
export function classifyLocalActionRisk(input: LocalActionRiskInput): LocalActionRiskDecision {
  const { approvalMode, action, target, focusContext } = input;
  const fallbackTargetLabel =
    action.type === 'dialog'
      ? sanitizeSafeText(
          action.dialogMessage || `浏览器${action.dialogType ?? 'confirm'}弹窗`,
          256,
        ) || '浏览器弹窗'
      : sanitizeSafeText(
          target?.name ||
            focusContext?.label ||
            target?.role ||
            target?.tag ||
            ('ref' in action && action.ref ? action.ref : '当前页面焦点'),
          256,
        ) || '页面元素';

  const actionLabel =
    action.type === 'click'
      ? `点击「${fallbackTargetLabel}」`
      : action.type === 'fill'
        ? `在「${fallbackTargetLabel}」填写内容`
        : action.type === 'select'
          ? `在「${fallbackTargetLabel}」选择选项`
          : action.type === 'press'
            ? `按下 ${action.key}（目标：${fallbackTargetLabel}）`
            : action.accept
              ? `确认浏览器弹窗（${fallbackTargetLabel}）`
              : `取消浏览器弹窗（${fallbackTargetLabel}）`;

  if (approvalMode === 'every_action') {
    return {
      requiresApproval: true,
      riskReason: '当前处于「每步操作都确认」模式，执行页面交互前需要你确认。',
      targetLabel: fallbackTargetLabel,
      summary: sanitizeSafeText(actionLabel, 512),
    };
  }

  if (action.type === 'click') {
    if (target?.type === 'submit' || target?.isSubmit) {
      return {
        requiresApproval: true,
        riskReason: '目标控件是表单提交按钮，点击可能直接提交或变更数据。',
        targetLabel: fallbackTargetLabel,
        summary: sanitizeSafeText(`即将点击表单提交按钮「${fallbackTargetLabel}」`, 512),
      };
    }
    if (target?.name && HIGH_IMPACT_LABEL_PATTERN.test(target.name)) {
      return {
        requiresApproval: true,
        riskReason: '目标控件名称命中高影响/不可逆操作关键词，点击前需本人确认。',
        targetLabel: fallbackTargetLabel,
        summary: sanitizeSafeText(`即将点击高风险按钮「${fallbackTargetLabel}」`, 512),
      };
    }
  }

  if (action.type === 'press') {
    const isSubmitEnter =
      action.key === 'Enter' || action.key === 'Control+Enter' || action.key === 'Meta+Enter';
    const inFormOrInput = Boolean(
      target?.inForm || target?.isSubmit || focusContext?.inForm || focusContext?.isEditable,
    );
    if (isSubmitEnter && inFormOrInput) {
      return {
        requiresApproval: true,
        riskReason: '在表单或输入框内按下回车键可能直接提交当前表单。',
        targetLabel: fallbackTargetLabel,
        summary: sanitizeSafeText(
          `即将在表单/输入框「${fallbackTargetLabel}」内按下 ${action.key}`,
          512,
        ),
      };
    }
  }

  if (action.type === 'dialog') {
    const isConfirmLike =
      action.dialogType === 'confirm' ||
      action.dialogType === 'prompt' ||
      action.dialogType === 'beforeunload';
    if (action.accept && isConfirmLike) {
      return {
        requiresApproval: true,
        riskReason: `确认浏览器原生 ${action.dialogType} 弹窗可能执行不可逆操作。`,
        targetLabel: fallbackTargetLabel,
        summary: sanitizeSafeText(`即将确认页面弹窗：「${fallbackTargetLabel}」`, 512),
      };
    }
  }

  return {
    requiresApproval: false,
    riskReason: '',
    targetLabel: fallbackTargetLabel,
    summary: sanitizeSafeText(actionLabel, 512),
  };
}

export interface PendingActionDigestInput {
  leaseId: string;
  targetUrl: string;
  actionType: string;
  ref?: string;
  key?: string;
  accept?: boolean;
  valueHash?: string;
  promptTextHash?: string;
  targetTag?: string;
  targetRole?: string;
  targetType?: string;
  targetLabel: string;
}

const utf8Encoder = new TextEncoder();

export async function sha256Hex(raw: string): Promise<string> {
  const bytes = utf8Encoder.encode(raw);
  const hashBuffer = await crypto.subtle.digest('SHA-256', bytes);
  const view = new Uint8Array(hashBuffer);
  let hex = '';
  for (let i = 0; i < view.length; i++) {
    hex += view[i]!.toString(16).padStart(2, '0');
  }
  return hex;
}

/**
 * Produces a deterministic 64-char lowercase SHA-256 digest binding the lease, URL,
 * action parameters, and frozen target element identity so approvals cannot be replayed
 * or substituted onto another target.
 */
export async function computePendingActionDigest(input: PendingActionDigestInput): Promise<string> {
  const canonical = JSON.stringify({
    v: 1,
    lease_id: input.leaseId,
    target_url: input.targetUrl,
    action_type: input.actionType,
    ref: input.ref ?? null,
    key: input.key ?? null,
    accept: input.accept ?? null,
    value_hash: input.valueHash ?? null,
    prompt_text_hash: input.promptTextHash ?? null,
    target_tag: input.targetTag ?? null,
    target_role: input.targetRole ?? null,
    target_type: input.targetType ?? null,
    target_label: input.targetLabel,
  });
  return sha256Hex(canonical);
}

// ---------------------------------------------------------------------------
// Page-side serialized functions evaluated via CDP `Runtime.evaluate`.
// Every function below MUST remain 100% self-contained (zero outer closures or
// imported bindings) so `Function.prototype.toString()` works reliably after bundling.
// Zero-credential invariant: NEVER read input/textarea/select/contenteditable `.value`,
// `document.cookie`, `localStorage`, or `sessionStorage`.
// ---------------------------------------------------------------------------

export interface PageLocationSnapshot {
  url: string;
  origin: string;
  title: string;
  viewportWidth: number;
  viewportHeight: number;
}

export interface PageScanElement {
  id: number;
  tag: string;
  role: string;
  type: string;
  name: string;
  inForm: boolean;
  isSubmit: boolean;
  options?: string[];
}

export interface PageScanResult {
  url: string;
  title: string;
  text: string;
  textTotal: number;
  elements: PageScanElement[];
  omittedElements: number;
  privateView: boolean;
  screenshotBlocked: boolean;
  iframeCount: number;
}

export interface PageOverlayMountResult {
  ok: boolean;
  redactedCount: number;
  somCount: number;
  unreliableRect: boolean;
}

export interface PageRect {
  left: number;
  top: number;
  width: number;
  height: number;
}

export interface PageExtractResult {
  extract_kind: 'tables' | 'links' | 'lists';
  title: string;
  tables?: Array<{ headers?: string[]; rows: string[][] }>;
  links?: Array<{ text: string; href: string }>;
  lists?: string[][];
  truncated: boolean;
  total: number;
}

export function buildEvaluateExpression(
  fn: (...args: never[]) => unknown,
  args: unknown[],
): string {
  return `(${fn.toString()})(${args.map((arg) => JSON.stringify(arg)).join(',')})`;
}

export function pageReadLocationAndTitle(): PageLocationSnapshot {
  return {
    url: String(location.href ?? ''),
    origin: String(location.origin ?? ''),
    title: String(document.title ?? ''),
    viewportWidth: Number(globalThis.innerWidth || 1280),
    viewportHeight: Number(globalThis.innerHeight || 800),
  };
}

export function pageInspectFocusForPress(): PressFocusContext {
  const maxShadowDepth = 6;
  const editableSelector =
    'input:not([type=button i]):not([type=submit i]):not([type=reset i]):not([type=image i]):not([type=checkbox i]):not([type=radio i]):not([type=hidden i]),textarea,select,[contenteditable]:not([contenteditable=false])';
  const parentInComposed = (node: Node | null): Element | null => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode?.();
    return root && 'host' in root ? ((root as ShadowRoot).host ?? null) : null;
  };
  const closestInComposed = (el: Element | null, selector: string): Element | null => {
    let cur = el;
    for (let i = 0; cur && i < 64; i++) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      cur = parentInComposed(cur);
    }
    return null;
  };

  let active: Element | null = document.activeElement;
  for (let d = 0; d < maxShadowDepth && active?.shadowRoot?.activeElement; d++) {
    active = active.shadowRoot.activeElement;
  }
  if (!active || active === document.body || active === document.documentElement) {
    return { inForm: false, isEditable: false, tag: '', role: '', label: '' };
  }
  const tag = active.tagName ?? '';
  const role = active.getAttribute?.('role') ?? '';
  const inForm = Boolean(closestInComposed(active, 'form'));
  const isEditable = Boolean(
    active.matches?.(editableSelector) || (active as HTMLElement).isContentEditable,
  );
  // Never read `.value` of editable controls; only inspect non-sensitive labeling attributes.
  const label = String(
    active.getAttribute?.('aria-label') ||
      active.getAttribute?.('placeholder') ||
      active.getAttribute?.('title') ||
      active.getAttribute?.('name') ||
      '',
  )
    .replace(/\s+/gu, ' ')
    .trim()
    .slice(0, 120);
  return { inForm, isEditable, tag, role, label };
}

export function pageScanScript(
  version: string,
  options: { mode?: string; maxElements?: number; textOffset?: number; textLimit?: number },
): PageScanResult {
  const mode = options?.mode ?? 'full';
  const maxElements = Math.min(Math.max(1, options?.maxElements ?? 120), 140);
  const textOffset = Math.max(0, options?.textOffset ?? 0);
  const textLimit = Math.min(Math.max(0, options?.textLimit ?? 12000), 12000);
  const maxShadowDepth = 6;
  const maxVisitedNodes = 15000;
  const maxBufferChars = 60000;
  const editable = '[contenteditable]:not([contenteditable=false])';
  const privateControl = `input,textarea,select,${editable},iframe,frame`;
  const redactControl = `input:not([type=button i]):not([type=submit i]):not([type=reset i]):not([type=image i]):not([type=checkbox i]):not([type=radio i]):not([type=hidden i]),textarea,select,${editable},iframe,frame`;
  const challenge =
    /(?:recaptcha|hcaptcha|turnstile|captcha|verify (?:you are|that you are) human)/i;
  const text = (value: unknown, limit: number): string =>
    String(value ?? '')
      .slice(0, limit * 2)
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, limit);
  const parentInComposed = (node: Node | null): Element | null => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode?.();
    return root && 'host' in root ? ((root as ShadowRoot).host ?? null) : null;
  };
  const closestInComposed = (el: Element | null, selector: string): Element | null => {
    let cur = el;
    for (let i = 0; cur && i < 64; i++) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      cur = parentInComposed(cur);
    }
    return null;
  };
  const isInsidePrivate = (node: Node | null): boolean => {
    const start = node?.nodeType === 1 ? (node as Element) : parentInComposed(node);
    return Boolean(closestInComposed(start, privateControl));
  };
  const visible = (element: Element | null): boolean => {
    if (!element || !element.getClientRects?.().length) return false;
    if (closestInComposed(element, '[hidden],[inert],[aria-hidden=true]')) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0';
  };
  const skipTag = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|FRAME|SVG)$/u;
  const containerTags = new Set([
    'BODY',
    'HTML',
    'MAIN',
    'HEADER',
    'FOOTER',
    'NAV',
    'SECTION',
    'ARTICLE',
    'ASIDE',
    'FORM',
    'UL',
    'OL',
    'TABLE',
    'TBODY',
    'THEAD',
    'TFOOT',
    'TR',
    'DIALOG',
  ]);
  const roles: Record<string, string> = {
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
  const knownRoles = new Set([
    'button',
    'link',
    'textbox',
    'checkbox',
    'radio',
    'combobox',
    'option',
    'tab',
    'switch',
    'menuitem',
    'menuitemcheckbox',
    'menuitemradio',
    'slider',
    'spinbutton',
    'searchbox',
    'heading',
  ]);

  const title = text(document.title, 160);
  let hasChallengeControl = false;
  const detectChallenge = (root: Document | ShadowRoot | Element | null, depth: number) => {
    if (!root || hasChallengeControl || depth > maxShadowDepth) return;
    if (
      'querySelector' in root &&
      root.querySelector?.(
        'iframe[src*="captcha" i],iframe[src*="turnstile" i],input[autocomplete="one-time-code" i]',
      )
    ) {
      hasChallengeControl = true;
      return;
    }
    const children = root.children ?? [];
    for (let i = 0; i < children.length && !hasChallengeControl; i++) {
      const child = children[i] as Element | undefined;
      if (child?.shadowRoot) detectChallenge(child.shadowRoot, depth + 1);
    }
  };
  detectChallenge(document, 0);
  const privateView =
    challenge.test(`${title} ${text(document.body?.textContent, 900)}`) || hasChallengeControl;

  const win = globalThis as unknown as {
    __alongLocalElements?: {
      version: string;
      nodes: Map<
        number,
        {
          node: Element;
          tag: string;
          role: string;
          type: string;
          name: string;
          inForm: boolean;
          isSubmit: boolean;
        }
      >;
      redactNodes: Element[];
      cleanup?: () => void;
      observer?: MutationObserver;
      overlayRoot?: HTMLElement;
      changed?: boolean;
    };
  };
  win.__alongLocalElements?.cleanup?.();
  const stored = { version, nodes: new Map(), redactNodes: [] as Element[] };
  win.__alongLocalElements = stored;

  const result: PageScanResult = {
    url: String(location.href ?? ''),
    title: privateView ? '' : title,
    text: '',
    textTotal: 0,
    elements: [],
    omittedElements: 0,
    privateView,
    screenshotBlocked: privateView,
    iframeCount: 0,
  };
  if (privateView || !document.body) return result;

  const nameText = (root: Node | null, depth = 0): string => {
    if (!root || depth > maxShadowDepth || isInsidePrivate(root)) return '';
    let value = '';
    let steps = 0;
    const walkName = (node: Node | null, d: number) => {
      if (!node || steps >= 250 || value.length >= 240) return;
      steps++;
      if (node.nodeType === 3) {
        value += String((node as Text).data ?? '').slice(0, 240 - value.length);
        return;
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) return;
      if (node.nodeType === 1) {
        const el = node as Element;
        if (el.matches?.(privateControl) || skipTag.test(el.tagName)) return;
        if (
          el.hasAttribute?.('hidden') ||
          el.hasAttribute?.('inert') ||
          el.getAttribute?.('aria-hidden') === 'true'
        )
          return;
        if (el.shadowRoot && d < maxShadowDepth) walkName(el.shadowRoot, d + 1);
      }
      const list = node.childNodes ?? [];
      for (let i = 0; i < list.length && steps < 250 && value.length < 240; i++) {
        walkName(list[i] ?? null, d);
      }
    };
    walkName(root, depth);
    return value;
  };

  const computeName = (node: Element, role: string): string => {
    const rootDoc = (node.getRootNode?.() as Document | ShadowRoot | null) ?? document;
    const resolveIdRefs = (attrName: string) =>
      node
        .getAttribute?.(attrName)
        ?.slice(0, 240)
        .split(/\s+/u)
        .slice(0, 5)
        .map((id) => {
          const target =
            ('getElementById' in rootDoc ? rootDoc.getElementById(id) : null) ??
            document.getElementById(id);
          return nameText(target);
        })
        .join(' ')
        .trim();
    const labelledBy = resolveIdRefs('aria-labelledby');
    const labels = (node as HTMLInputElement).labels;
    const labelText = Array.from(labels ?? [])
      .slice(0, 3)
      .map((label) => nameText(label))
      .join(' ')
      .trim();
    const imgAlt =
      !labelText && node.querySelector ? node.querySelector('img[alt]')?.getAttribute('alt') : null;
    const svgTitle =
      !labelText && node.querySelector ? node.querySelector('svg title')?.textContent : null;
    const describedBy = resolveIdRefs('aria-describedby');
    // For `<input type="button|submit|reset">`, the HTML `value` attribute is the visible label.
    // Editable text/password/select inputs never have their value read.
    const buttonAttrValue =
      node.tagName === 'INPUT' && role === 'button' ? node.getAttribute('value') : null;
    return text(
      node.getAttribute?.('aria-label') ||
        labelledBy ||
        labelText ||
        buttonAttrValue ||
        node.getAttribute?.('placeholder') ||
        node.getAttribute?.('title') ||
        nameText(node) ||
        imgAlt ||
        svgTitle ||
        node.getAttribute?.('aria-description') ||
        describedBy,
      120,
    );
  };

  const collectedNodes = new Set<Element>();
  const words: string[] = [];
  let bufferSize = 0;
  let visited = 0;

  const visit = (node: Node | null, shadowDepth: number) => {
    if (!node || visited >= maxVisitedNodes) return;
    visited++;
    if (node.nodeType === 3) {
      if (mode !== 'interactive' && bufferSize < maxBufferChars) {
        const parent = parentInComposed(node);
        if (parent && !isInsidePrivate(parent) && visible(parent)) {
          const word = text(node.textContent, Math.min(1000, maxBufferChars - bufferSize));
          if (word) {
            words.push(word);
            bufferSize += word.length + 1;
          }
        }
      }
      return;
    }
    if (node.nodeType !== 1 && node.nodeType !== 11) return;
    if (node.nodeType === 1) {
      const el = node as HTMLElement;
      if (el.getAttribute?.('data-along-overlay') === '1') return;
      if (
        el.hasAttribute?.('hidden') ||
        el.hasAttribute?.('inert') ||
        el.getAttribute?.('aria-hidden') === 'true'
      )
        return;
      if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') {
        if (visible(el)) {
          result.iframeCount++;
          stored.redactNodes.push(el);
        }
        return;
      }
      if (skipTag.test(el.tagName)) return;
      if (el.matches?.(redactControl) && visible(el)) {
        stored.redactNodes.push(el);
      }

      if (mode !== 'text' && visible(el)) {
        const parent = parentInComposed(el);
        if (!closestInComposed(parent, editable)) {
          const type = el.getAttribute?.('type')?.toLowerCase() ?? '';
          const autocomplete = el.getAttribute?.('autocomplete')?.toLowerCase() ?? '';
          const skipSecret =
            el.tagName === 'INPUT' &&
            (['hidden', 'password', 'file'].includes(type) ||
              autocomplete.includes('password') ||
              autocomplete === 'one-time-code');
          const skipBareAnchor = el.tagName === 'A' && !el.hasAttribute?.('href');
          if (!skipSecret && !skipBareAnchor) {
            let role =
              el.getAttribute?.('role') ||
              roles[el.tagName] ||
              (el.isContentEditable ? 'textbox' : '');
            if (el.tagName === 'INPUT' && ['button', 'submit', 'reset', 'image'].includes(type)) {
              role = 'button';
            }
            if (el.tagName === 'INPUT' && ['checkbox', 'radio'].includes(type)) {
              role = type;
            }
            let inferred = false;
            if (!knownRoles.has(role)) {
              role = '';
              if (!containerTags.has(el.tagName) && !el.matches?.(privateControl)) {
                const hasTab =
                  el.hasAttribute?.('tabindex') && Number.isFinite(el.tabIndex) && el.tabIndex >= 0;
                const hasOnclick = el.hasAttribute?.('onclick') || typeof el.onclick === 'function';
                const style = getComputedStyle(el);
                const isPointer = style.cursor === 'pointer';
                if (hasTab || hasOnclick || isPointer) {
                  const rect = el.getBoundingClientRect?.();
                  const vw = globalThis.innerWidth || 1280;
                  const vh = globalThis.innerHeight || 800;
                  const area = rect ? rect.width * rect.height : 0;
                  const reasonableSize =
                    Boolean(rect) &&
                    rect.width >= 8 &&
                    rect.height >= 8 &&
                    area <= vw * vh * 0.45 &&
                    !(rect.width > 720 && rect.height > 500);
                  const wrapsNativeControl =
                    !hasOnclick &&
                    !el.hasAttribute?.('aria-label') &&
                    Boolean(el.querySelector?.('a[href],button,input,select,textarea'));
                  let ancestorCollected = false;
                  for (let p = parent; p; p = parentInComposed(p)) {
                    if (collectedNodes.has(p)) {
                      ancestorCollected = true;
                      break;
                    }
                  }
                  if (reasonableSize && !wrapsNativeControl && !ancestorCollected) {
                    role = 'generic_clickable';
                    inferred = true;
                  }
                }
              }
            }
            if (role) {
              const name = computeName(el, role);
              if (!inferred || (name.length > 0 && name.length <= 160)) {
                if (result.elements.length < maxElements) {
                  const id = result.elements.length + 1;
                  const inForm = Boolean(closestInComposed(el, 'form'));
                  const isSubmit = Boolean(
                    (el.tagName === 'INPUT' && type === 'submit') ||
                    (el.tagName === 'BUTTON' && (type === 'submit' || (type === '' && inForm))),
                  );
                  collectedNodes.add(el);
                  stored.nodes.set(id, {
                    node: el,
                    tag: el.tagName,
                    role,
                    type,
                    name,
                    inForm,
                    isSubmit,
                  });
                  const optionsList =
                    typeof HTMLSelectElement !== 'undefined' && el instanceof HTMLSelectElement
                      ? Array.from(el.options)
                          .filter(
                            (option) => !option.disabled && !option.closest('optgroup:disabled'),
                          )
                          .slice(0, 24)
                          .map((option) => text(option.label, 120))
                      : undefined;
                  result.elements.push({
                    id,
                    tag: el.tagName,
                    role,
                    type,
                    name,
                    inForm,
                    isSubmit,
                    ...(optionsList ? { options: optionsList } : {}),
                  });
                } else if (result.omittedElements < 500) {
                  result.omittedElements++;
                }
              }
            }
          }
        }
      }
      if (el.shadowRoot && shadowDepth < maxShadowDepth) {
        visit(el.shadowRoot, shadowDepth + 1);
      }
    }
    const children = node.childNodes ?? [];
    for (let i = 0; i < children.length && visited < maxVisitedNodes; i++) {
      visit(children[i] ?? null, shadowDepth);
    }
  };

  visit(document.body, 0);

  if (mode !== 'interactive') {
    const fullText = words.join(' ');
    result.textTotal = fullText.length;
    result.text = fullText.slice(textOffset, textOffset + textLimit);
  }
  return result;
}

/**
 * Mounts deterministic solid black redaction masks (`z-index: 2147483647`) over all visible
 * input/editable controls and iframes (including open Shadow DOM depth <= 6) and Set-of-Mark
 * badges (`z-index: 2147483646`) strictly underneath redaction masks. Registers MutationObserver
 * + focusin/input/scroll race detectors so any DOM mutation during capture drops the screenshot.
 */
export function pageApplyScreenshotOverlay(
  version: string,
  extraRects: PageRect[],
  markItems: Array<{ id: number; mark: number }>,
): PageOverlayMountResult {
  const win = globalThis as unknown as {
    __alongLocalElements?: {
      version: string;
      nodes: Map<number, { node: Element }>;
      redactNodes: Element[];
      cleanup?: () => void;
      observer?: MutationObserver;
      overlayRoot?: HTMLElement;
      changed?: boolean;
    };
  };
  const stored = win.__alongLocalElements;
  if (!stored || stored.version !== version) {
    return { ok: false, redactedCount: 0, somCount: 0, unreliableRect: false };
  }
  const vw = globalThis.innerWidth || 1280;
  const vh = globalThis.innerHeight || 800;
  const maxShadowDepth = 6;
  const editable = '[contenteditable]:not([contenteditable=false])';
  const redactControl = `input:not([type=button i]):not([type=submit i]):not([type=reset i]):not([type=image i]):not([type=checkbox i]):not([type=radio i]):not([type=hidden i]),textarea,select,${editable},iframe,frame`;
  const parentInComposed = (n: Node | null): Element | null => {
    if (!n) return null;
    if (n.parentElement) return n.parentElement;
    const root = n.getRootNode?.();
    return root && 'host' in root ? ((root as ShadowRoot).host ?? null) : null;
  };
  const closestInComposed = (el: Element | null, selector: string): Element | null => {
    let cur = el;
    for (let i = 0; cur && i < 64; i++) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      cur = parentInComposed(cur);
    }
    return null;
  };
  const isVisible = (el: Element | null): boolean => {
    if (!el || !el.getClientRects?.().length) return false;
    if (closestInComposed(el, '[hidden],[inert],[aria-hidden=true]')) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0';
  };
  const clampRect = (r: { left: number; top: number; width: number; height: number } | null) => {
    if (
      !r ||
      !Number.isFinite(r.left) ||
      !Number.isFinite(r.top) ||
      !Number.isFinite(r.width) ||
      !Number.isFinite(r.height)
    ) {
      return { valid: false as const, box: null };
    }
    const left = Math.max(0, Math.floor(r.left - 2));
    const top = Math.max(0, Math.floor(r.top - 2));
    const right = Math.min(vw, Math.ceil(r.left + r.width + 2));
    const bottom = Math.min(vh, Math.ceil(r.top + r.height + 2));
    const width = right - left;
    const height = bottom - top;
    return {
      valid: true as const,
      box: width > 0 && height > 0 ? { left, top, width, height } : null,
    };
  };

  const redactRects: PageRect[] = [];
  const seenRedact = new Set<Element>();
  let unreliableRect = false;

  const addRedactNode = (node: Element | null) => {
    if (!node?.isConnected || seenRedact.has(node) || !isVisible(node)) return;
    seenRedact.add(node);
    let rawRect: DOMRect | null = null;
    try {
      rawRect = node.getBoundingClientRect();
    } catch {
      unreliableRect = true;
      return;
    }
    const clamped = clampRect(rawRect);
    if (!clamped.valid) {
      unreliableRect = true;
      return;
    }
    if (clamped.box) redactRects.push(clamped.box);
  };

  let visited = 0;
  const collectLiveRedactions = (node: Node | null, depth: number) => {
    if (!node || visited >= 15000) return;
    visited++;
    if (node.nodeType === 1) {
      const el = node as Element;
      if (el.getAttribute?.('data-along-overlay') === '1') return;
      if (el.matches?.(redactControl)) {
        addRedactNode(el);
        if (el.tagName === 'IFRAME' || el.tagName === 'FRAME') return;
      }
      if (el.shadowRoot && depth < maxShadowDepth) {
        collectLiveRedactions(el.shadowRoot, depth + 1);
      }
    }
    const children = node.childNodes ?? [];
    for (let i = 0; i < children.length && visited < 15000; i++) {
      collectLiveRedactions(children[i] ?? null, depth);
    }
  };

  if (document.body) collectLiveRedactions(document.body, 0);
  for (const node of stored.redactNodes ?? []) addRedactNode(node);
  for (const extra of extraRects ?? []) {
    const clamped = clampRect(extra);
    if (!clamped.valid) {
      unreliableRect = true;
    } else if (clamped.box) {
      redactRects.push(clamped.box);
    }
  }
  if (unreliableRect) {
    return { ok: false, redactedCount: redactRects.length, somCount: 0, unreliableRect: true };
  }

  const root = document.createElement('div');
  root.setAttribute('data-along-overlay', '1');
  root.style.cssText =
    'position:fixed;inset:0;pointer-events:none;z-index:2147483647;margin:0;padding:0;border:0;background:transparent;';

  let somCount = 0;
  const intersectsRedact = (x: number, y: number) =>
    redactRects.some(
      (r) => x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height,
    );

  // Render Set-of-Mark badges underneath solid black redaction boxes.
  for (const item of markItems ?? []) {
    const entry = stored.nodes.get(item.id);
    const node = entry?.node;
    if (!node?.isConnected) continue;
    const rect = node.getBoundingClientRect?.();
    if (!rect || rect.width <= 0 || rect.height <= 0) continue;
    if (rect.bottom <= 0 || rect.right <= 0 || rect.top >= vh || rect.left >= vw) continue;
    const bx = Math.max(0, Math.min(vw - 24, Math.round(rect.left)));
    const by = Math.max(0, Math.min(vh - 16, Math.round(rect.top)));
    if (intersectsRedact(bx + 6, by + 6)) continue;
    const badge = document.createElement('div');
    badge.setAttribute('data-along-overlay', '1');
    badge.textContent = String(item.mark);
    badge.style.cssText =
      `position:fixed;left:${bx}px;top:${by}px;background:#111;color:#ffeb3b;border:1px solid #fff;` +
      'font:bold 11px/13px monospace;padding:1px 3px;border-radius:2px;pointer-events:none;z-index:2147483646;';
    root.appendChild(badge);
    somCount++;
  }

  for (const r of redactRects) {
    const mask = document.createElement('div');
    mask.setAttribute('data-along-overlay', '1');
    mask.style.cssText =
      `position:fixed;left:${r.left}px;top:${r.top}px;width:${r.width}px;height:${r.height}px;` +
      'background:#000 !important;opacity:1 !important;pointer-events:none;z-index:2147483647;';
    root.appendChild(mask);
  }

  (document.documentElement || document.body).appendChild(root);
  stored.overlayRoot = root;
  stored.changed = false;

  const isOverlayNode = (n: Node | null) => {
    for (let cur = n; cur; cur = cur.parentNode) {
      if (cur === root) return true;
    }
    return false;
  };
  const onEvent = () => {
    stored.changed = true;
  };
  const observer = new MutationObserver((records) => {
    for (const rec of records) {
      if (!isOverlayNode(rec.target)) {
        stored.changed = true;
        break;
      }
    }
  });
  observer.observe(document, {
    subtree: true,
    attributes: true,
    childList: true,
    characterData: true,
  });
  document.addEventListener?.('focusin', onEvent, true);
  document.addEventListener?.('input', onEvent, true);
  document.addEventListener?.('scroll', onEvent, true);
  stored.observer = observer;
  stored.cleanup = () => {
    try {
      observer.disconnect();
    } catch {}
    try {
      document.removeEventListener?.('focusin', onEvent, true);
      document.removeEventListener?.('input', onEvent, true);
      document.removeEventListener?.('scroll', onEvent, true);
    } catch {}
    try {
      root.remove();
    } catch {}
    stored.observer = undefined;
    stored.overlayRoot = undefined;
    stored.cleanup = undefined;
  };
  return { ok: true, redactedCount: redactRects.length, somCount, unreliableRect: false };
}

export function pageFinishScreenshotOverlay(version: string): boolean {
  const win = globalThis as unknown as {
    __alongLocalElements?: {
      version: string;
      cleanup?: () => void;
      observer?: MutationObserver;
      overlayRoot?: HTMLElement;
      changed?: boolean;
    };
  };
  const stored = win.__alongLocalElements;
  if (!stored || stored.version !== version || !stored.observer) {
    stored?.cleanup?.();
    return false;
  }
  const root = stored.overlayRoot;
  const isOverlayNode = (n: Node | null) => {
    for (let cur = n; cur; cur = cur.parentNode) {
      if (cur === root) return true;
    }
    return false;
  };
  const records = stored.observer.takeRecords().filter((rec) => !isOverlayNode(rec.target));
  const unchanged = !stored.changed && records.length === 0 && Boolean(root?.isConnected);
  stored.cleanup?.();
  return unchanged;
}

export function pageCleanupScreenshotOverlay(): boolean {
  const win = globalThis as unknown as {
    __alongLocalElements?: { cleanup?: () => void };
  };
  try {
    win.__alongLocalElements?.cleanup?.();
  } catch {}
  try {
    document.querySelectorAll?.('[data-along-overlay="1"]').forEach((el) => el.remove());
  } catch {}
  return true;
}

export function pageOperateElement(
  version: string,
  id: number,
  type: string,
  value: string | null,
): boolean | { x: number; y: number } | undefined {
  const win = globalThis as unknown as {
    __alongLocalElements?: {
      version: string;
      nodes: Map<number, { node: HTMLElement; tag: string; type: string }>;
    };
  };
  const refs = win.__alongLocalElements;
  const entry = refs?.version === version ? refs.nodes.get(id) : undefined;
  const node = entry?.node;
  const parentInComposed = (n: Node | null): Element | null => {
    if (!n) return null;
    if (n.parentElement) return n.parentElement;
    const root = n.getRootNode?.();
    return root && 'host' in root ? ((root as ShadowRoot).host ?? null) : null;
  };
  const closestInComposed = (el: Element | null, selector: string): Element | null => {
    let cur = el;
    for (let i = 0; cur && i < 64; i++) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      cur = parentInComposed(cur);
    }
    return null;
  };
  const composedContains = (ancestor: Node, descendant: Node | null): boolean => {
    for (let cur = descendant, i = 0; cur && i < 64; i++) {
      if (cur === ancestor) return true;
      cur = cur.parentNode || ('host' in cur ? (cur as ShadowRoot).host : null);
    }
    return false;
  };
  const deepElementFromPoint = (x: number, y: number): Element | null => {
    let hit = document.elementFromPoint(x, y);
    for (let i = 0; i < 8 && hit?.shadowRoot?.elementFromPoint; i++) {
      const inner = hit.shadowRoot.elementFromPoint(x, y);
      if (!inner || inner === hit) break;
      hit = inner;
    }
    return hit;
  };
  if (
    !node?.isConnected ||
    node.ownerDocument !== document ||
    (entry?.tag && node.tagName !== entry.tag) ||
    (entry?.type !== undefined &&
      (node.getAttribute?.('type')?.toLowerCase() ?? '') !== entry.type) ||
    !node.getClientRects?.().length ||
    closestInComposed(node, '[hidden],[inert],[aria-hidden=true],:disabled,[aria-disabled=true]') ||
    getComputedStyle(node).visibility !== 'visible' ||
    getComputedStyle(node).opacity === '0'
  ) {
    return undefined;
  }
  const secret = node.matches?.(
    'input[type=password i],input[type=file i],input[autocomplete*=password i],input[autocomplete=one-time-code i]',
  );
  if (secret) return undefined;

  if (type === 'select') {
    if (typeof HTMLSelectElement !== 'undefined' && !(node instanceof HTMLSelectElement)) {
      return undefined;
    }
    const selectEl = node as HTMLSelectElement;
    const option = Array.from(selectEl.options ?? []).find(
      (item) =>
        !item.disabled &&
        !item.closest?.('optgroup:disabled') &&
        (item.value === value || item.label === value),
    );
    if (!option) return undefined;
    selectEl.selectedIndex = option.index;
    selectEl.dispatchEvent(new Event('input', { bubbles: true }));
    selectEl.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  if (type === 'fill') {
    if (node.matches?.(':read-only') && !node.isContentEditable) return undefined;
    if (
      !node.matches?.(
        'textarea,input:not([type]),input[type=text i],input[type=search i],input[type=url i],input[type=email i],input[type=tel i],input[type=number i]',
      ) &&
      !node.isContentEditable
    ) {
      return undefined;
    }
    node.focus();
    if (node.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = getSelection();
      selection?.removeAllRanges();
      selection?.addRange(range);
    } else {
      (node as HTMLInputElement).select?.();
    }
    return document.activeElement === node || composedContains(node, document.activeElement);
  }
  if (type === 'press') {
    node.focus();
    return document.activeElement === node || composedContains(node, document.activeElement);
  }
  node.scrollIntoView?.({ block: 'center', inline: 'center', behavior: 'instant' });
  const { left, top, width, height } = node.getBoundingClientRect();
  const vw = globalThis.innerWidth || 1280;
  const vh = globalThis.innerHeight || 800;
  const x = Math.min(vw - 1, Math.max(0, left + width / 2));
  const y = Math.min(vh - 1, Math.max(0, top + height / 2));
  if (type === 'scroll') return { x, y };
  const hit = deepElementFromPoint(x, y);
  if (!hit || !composedContains(node, hit)) return undefined;
  return { x, y };
}

export function pageCheckWaitCondition(
  version: string | null,
  needleText: string | null,
  refId: number | null,
): boolean {
  const maxShadowDepth = 6;
  const editable = '[contenteditable]:not([contenteditable=false])';
  const privateControl = `input,textarea,select,${editable},iframe,frame`;
  const parentInComposed = (n: Node | null): Element | null => {
    if (!n) return null;
    if (n.parentElement) return n.parentElement;
    const root = n.getRootNode?.();
    return root && 'host' in root ? ((root as ShadowRoot).host ?? null) : null;
  };
  const closestInComposed = (el: Element | null, selector: string): Element | null => {
    let cur = el;
    for (let i = 0; cur && i < 64; i++) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      cur = parentInComposed(cur);
    }
    return null;
  };
  const visible = (element: Element | null): boolean => {
    if (!element || !element.getClientRects?.().length) return false;
    if (closestInComposed(element, '[hidden],[inert],[aria-hidden=true]')) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0';
  };

  if (refId !== null && refId !== undefined) {
    const win = globalThis as unknown as {
      __alongLocalElements?: { version: string; nodes: Map<number, { node: Element }> };
    };
    const refs = win.__alongLocalElements;
    const entry = refs?.version === version ? refs.nodes.get(refId) : undefined;
    const node = entry?.node;
    if (node?.isConnected && node.ownerDocument === document && visible(node)) return false;
  }
  if (typeof needleText === 'string' && needleText.length > 0) {
    const skipTag = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|FRAME|SVG)$/u;
    let found = false;
    let visited = 0;
    const walk = (node: Node | null, depth: number) => {
      if (!node || found || visited >= 12000) return;
      visited++;
      if (node.nodeType === 3) {
        const parent = parentInComposed(node);
        if (parent && !closestInComposed(parent, privateControl) && visible(parent)) {
          if (String(node.textContent ?? '').includes(needleText)) found = true;
        }
        return;
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) return;
      if (node.nodeType === 1) {
        const el = node as Element;
        if (
          skipTag.test(el.tagName) ||
          el.matches?.(privateControl) ||
          el.hasAttribute?.('hidden') ||
          el.hasAttribute?.('inert') ||
          el.getAttribute?.('aria-hidden') === 'true'
        )
          return;
        if (el.shadowRoot && depth < maxShadowDepth) walk(el.shadowRoot, depth + 1);
      }
      for (const child of Array.from(node.childNodes ?? [])) walk(child, depth);
    };
    walk(document.body, 0);
    if (!found) return false;
  }
  return true;
}

export function pageExtractData(
  kind: 'tables' | 'links' | 'lists',
  limit: number | null,
): PageExtractResult {
  const maxShadowDepth = 6;
  const editable = '[contenteditable]:not([contenteditable=false])';
  const privateControl = `input,textarea,select,${editable},iframe,frame`;
  const skipTag = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|FRAME|SVG)$/u;
  const secretParam =
    /(?:password|passcode|passwd|credential|csrf|xsrf|otp|token|secret|signature|api.?key|auth|session)/iu;
  const clean = (value: unknown, max: number): string =>
    String(value ?? '')
      .slice(0, max * 2)
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, max);
  const parentInComposed = (n: Node | null): Element | null => {
    if (!n) return null;
    if (n.parentElement) return n.parentElement;
    const root = n.getRootNode?.();
    return root && 'host' in root ? ((root as ShadowRoot).host ?? null) : null;
  };
  const closestInComposed = (el: Element | null, selector: string): Element | null => {
    let cur = el;
    for (let i = 0; cur && i < 64; i++) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      cur = parentInComposed(cur);
    }
    return null;
  };
  const visible = (element: Element | null): boolean => {
    if (!element || !element.getClientRects?.().length) return false;
    if (closestInComposed(element, '[hidden],[inert],[aria-hidden=true]')) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0';
  };
  const safeText = (root: Element | null, max: number): string => {
    if (!root || closestInComposed(root, privateControl)) return '';
    let out = '';
    let steps = 0;
    const walk = (n: Node | null, d: number) => {
      if (!n || steps >= 300 || out.length >= max * 2) return;
      steps++;
      if (n.nodeType === 3) {
        out += String((n as Text).data ?? '');
        return;
      }
      if (n.nodeType !== 1 && n.nodeType !== 11) return;
      if (n.nodeType === 1) {
        const el = n as Element;
        if (skipTag.test(el.tagName) || el.matches?.(privateControl)) return;
        if (el.shadowRoot && d < maxShadowDepth) walk(el.shadowRoot, d + 1);
      }
      for (const child of Array.from(n.childNodes ?? [])) walk(child, d);
    };
    walk(root, 0);
    return clean(out, max);
  };
  const collectElements = (tagSet: Set<string>): Element[] => {
    const out: Element[] = [];
    let visited = 0;
    const walk = (n: Node | null, d: number) => {
      if (!n || visited >= 15000) return;
      visited++;
      if (n.nodeType === 1) {
        const el = n as Element;
        if (
          skipTag.test(el.tagName) ||
          el.matches?.(privateControl) ||
          el.hasAttribute?.('hidden') ||
          el.hasAttribute?.('inert') ||
          el.getAttribute?.('aria-hidden') === 'true'
        )
          return;
        if (tagSet.has(el.tagName) && visible(el)) out.push(el);
        if (el.shadowRoot && d < maxShadowDepth) walk(el.shadowRoot, d + 1);
      }
      for (const child of Array.from(n.childNodes ?? [])) walk(child, d);
    };
    walk(document.body, 0);
    return out;
  };

  const title = clean(document.title, 160);
  if (!document.body) {
    return { extract_kind: kind, title, truncated: false, total: 0 };
  }
  if (kind === 'tables') {
    const cap = Math.min(Math.max(1, limit ?? 10), 12);
    const nodes = collectElements(new Set(['TABLE']));
    const tables: Array<{ headers?: string[]; rows: string[][] }> = [];
    let truncated = nodes.length > cap;
    for (const table of nodes.slice(0, cap)) {
      const trs = Array.from(table.querySelectorAll?.('tr') ?? []).filter(visible);
      let headers: string[] | undefined;
      const rows: string[][] = [];
      for (const tr of trs) {
        const children = Array.from(tr.children ?? []);
        const ths = children.filter((c) => c.tagName === 'TH');
        const tds = children.filter((c) => c.tagName === 'TD');
        if (!headers && ths.length > 0 && tds.length === 0) {
          headers = ths.slice(0, 32).map((c) => safeText(c, 256));
          continue;
        }
        if (rows.length >= 60) {
          truncated = true;
          break;
        }
        const cells = children
          .filter((c) => c.tagName === 'TD' || c.tagName === 'TH')
          .slice(0, 32)
          .map((c) => safeText(c, 512));
        if (cells.length) rows.push(cells);
      }
      tables.push({ ...(headers ? { headers } : {}), rows });
    }
    return { extract_kind: 'tables', title, tables, truncated, total: nodes.length };
  }
  if (kind === 'links') {
    const cap = Math.min(Math.max(1, limit ?? 50), 100);
    const nodes = collectElements(new Set(['A']));
    const links: Array<{ text: string; href: string }> = [];
    let total = 0;
    for (const node of nodes) {
      const a = node as HTMLAnchorElement;
      const rawHref = a.href || a.getAttribute?.('href');
      if (!rawHref) continue;
      let parsed: URL;
      try {
        parsed = new URL(rawHref, location.href);
      } catch {
        continue;
      }
      if (parsed.protocol !== 'https:' && parsed.protocol !== 'http:') continue;
      if ([...parsed.searchParams.keys()].some((k) => secretParam.test(k))) parsed.search = '';
      total++;
      if (links.length < cap) {
        links.push({ text: safeText(a, 256), href: parsed.href.slice(0, 2048) });
      }
    }
    return { extract_kind: 'links', title, links, truncated: total > links.length, total };
  }
  const cap = Math.min(Math.max(1, limit ?? 15), 20);
  const nodes = collectElements(new Set(['UL', 'OL']));
  const lists: string[][] = [];
  let truncated = nodes.length > cap;
  for (const list of nodes.slice(0, cap)) {
    const items = Array.from(list.children ?? [])
      .filter((c) => c.tagName === 'LI' && visible(c))
      .map((li) => safeText(li, 512))
      .filter(Boolean);
    if (items.length > 60) truncated = true;
    lists.push(items.slice(0, 60));
  }
  return { extract_kind: 'lists', title, lists, truncated, total: nodes.length };
}
