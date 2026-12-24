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
// Extension-only page-side serialized functions evaluated via CDP `Runtime.evaluate`.
// Shared DOM scan/overlay/operate/wait/extract scripts live in
// `apps/browser-runner/dom-core.mjs`.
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
