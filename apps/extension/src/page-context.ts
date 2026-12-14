import './chrome-types.js';
import {
  isAllowedPageContextUrl,
  PAGE_CONTEXT_CONTENT_MAX_BYTES,
  PAGE_CONTEXT_CONTENT_MAX_CHARS,
  PAGE_CONTEXT_TITLE_MAX_CHARS,
  type PageContext,
  type PageContextMode,
} from '@along/contracts';

const utf8Encoder = new TextEncoder();

export type PageCaptureResult =
  | { ok: true; pageContext: PageContext }
  | { ok: false; reason: string };

export interface RawTabSnapshot {
  title: string;
  url: string;
  text: string;
}

export function explainDisallowedUrl(rawUrl: string | undefined): string {
  const value = (rawUrl ?? '').trim();
  if (!value) {
    return '无法读取当前标签页地址，请先切换到普通网页后重试。';
  }
  const lower = value.toLowerCase();
  if (lower.startsWith('chrome://') || lower.startsWith('edge://')) {
    return '浏览器系统页面（chrome:// / edge://）受安全策略保护，不能附加为网页上下文；您仍可直接发起普通对话。';
  }
  if (lower.startsWith('about:')) {
    return '内置页面（about:）不包含可读取的网页正文，不能附加为上下文。';
  }
  if (lower.startsWith('file://')) {
    return '本地文件页面（file://）默认禁止扩展读取，不能附加为网页上下文。';
  }
  if (
    lower.startsWith('chrome-extension://') ||
    lower.startsWith('edge-extension://') ||
    lower.startsWith('moz-extension://')
  ) {
    return '当前活动标签页是扩展页面本身，无法读取正文。请切换到普通网页，并点击浏览器右上角 Along 图标打开原生侧栏后再点击「当前页」。';
  }
  if (lower.startsWith('javascript:') || lower.startsWith('data:')) {
    return '非标准网页协议不允许附加为网页上下文。';
  }
  return '当前页面协议或地址不支持读取（仅支持 http:// 或 https:// 网页）。';
}

/**
 * Truncates text strictly within UTF-16 code-unit length and optional UTF-8 byte limits
 * without ever splitting a Unicode surrogate pair (e.g. emoji or CJK Extension B).
 */
export function truncateCodePointsSafe(
  raw: string,
  maxChars: number,
  maxBytes?: number,
): { text: string; truncated: boolean } {
  const withinBytes = maxBytes === undefined || utf8Encoder.encode(raw).byteLength <= maxBytes;
  if (raw.length <= maxChars && withinBytes) {
    return { text: raw, truncated: false };
  }
  let out = '';
  let chars = 0;
  let bytes = 0;
  for (const ch of raw) {
    const chLen = ch.length;
    const chBytes = maxBytes === undefined ? 0 : utf8Encoder.encode(ch).byteLength;
    if (chars + chLen > maxChars || (maxBytes !== undefined && bytes + chBytes > maxBytes)) {
      return { text: out.trimEnd(), truncated: true };
    }
    out += ch;
    chars += chLen;
    bytes += chBytes;
  }
  return { text: out, truncated: false };
}

const PAIRING_TOKEN_PATTERN = /\balong_ext_[A-Za-z0-9_-]{16,}\b/g;

/**
 * Redacts Along extension pairing tokens from captured webpage/selection text
 * so an open onboarding modal can never accidentally leak a bearer token to a model or history.
 */
export function redactSensitivePageText(raw: string): string {
  return raw.replace(PAIRING_TOKEN_PATTERN, '[已脱敏的配对码]');
}

/**
 * Truncates text strictly within both UTF-16 character and UTF-8 byte limits
 * without splitting surrogate pairs.
 */
export function truncatePageText(
  raw: string,
  maxChars = PAGE_CONTEXT_CONTENT_MAX_CHARS,
  maxBytes = PAGE_CONTEXT_CONTENT_MAX_BYTES,
): { content: string; truncated: boolean } {
  const normalized = redactSensitivePageText(raw)
    .replace(/\0/g, '')
    .replace(/\r\n/g, '\n')
    .replace(/\n{3,}/g, '\n\n')
    .trim();
  const { text, truncated } = truncateCodePointsSafe(normalized, maxChars, maxBytes);
  return { content: text, truncated };
}

export function buildPageContextSnapshot(
  mode: PageContextMode,
  snapshot: RawTabSnapshot,
): PageCaptureResult {
  const url = snapshot.url.trim();
  if (!isAllowedPageContextUrl(url)) {
    return { ok: false, reason: explainDisallowedUrl(url) };
  }
  const { content, truncated } = truncatePageText(snapshot.text);
  if (!content) {
    return {
      ok: false,
      reason:
        mode === 'selection'
          ? '当前页面没有有效选中内容，请先划选文本后再点击「带上选中内容」。'
          : '当前页面没有可提取的可见正文。',
    };
  }
  const normalizedTitle = (snapshot.title || url).replace(/\0/g, '').replace(/\s+/g, ' ').trim();
  const cleanTitle = truncateCodePointsSafe(normalizedTitle, PAGE_CONTEXT_TITLE_MAX_CHARS).text;
  const fallbackTitle = truncateCodePointsSafe(url, PAGE_CONTEXT_TITLE_MAX_CHARS).text;
  return {
    ok: true,
    pageContext: {
      mode,
      title: cleanTitle || fallbackTitle,
      url,
      content,
      truncated,
    },
  };
}

const ON_DEMAND_WEB_ORIGINS = ['http://*/*', 'https://*/*'];

function isPrivilegedPageError(message: string): boolean {
  return /chrome:\/\/|edge:\/\/|about:|file:\/\/|chrome-extension:\/\/|edge-extension:\/\/|extensions gallery|chrome web store|microsoftedge\.microsoft\.com\/addons/i.test(
    message,
  );
}

function isMissingHostPermissionError(message: string): boolean {
  if (isPrivilegedPageError(message)) return false;
  return /must request permission|cannot access contents of url|cannot access contents of the page|host permission/i.test(
    message,
  );
}

async function runTabCaptureScript(
  tabId: number,
  mode: PageContextMode,
): Promise<PageCaptureResult> {
  const results = await chrome!.scripting!.executeScript({
    target: { tabId },
    args: [mode],
    func: (captureMode: PageContextMode): RawTabSnapshot => {
      const text =
        captureMode === 'selection'
          ? (window.getSelection()?.toString() ?? '')
          : (document.body?.innerText ?? '');
      return {
        title: document.title || window.location.href,
        url: window.location.href,
        text,
      };
    },
  });
  const raw = results[0]?.result;
  if (!raw) {
    return { ok: false, reason: '当前页面拒绝了内容读取或无可用正文。' };
  }
  return buildPageContextSnapshot(mode, raw);
}

/**
 * One-shot active tab extraction invoked ONLY from an explicit user button click.
 * Never called on panel open, tab switch, page load, or selection change.
 * When `activeTab` is not active for a newly switched tab in a persistent Side Panel,
 * requests optional http(s) host permission inside the user's click gesture and retries once.
 */
export async function captureActiveTabContext(mode: PageContextMode): Promise<PageCaptureResult> {
  if (!chrome?.tabs?.query || !chrome?.scripting?.executeScript) {
    return { ok: false, reason: '当前环境不支持读取活动标签页。' };
  }
  const tabs = await chrome.tabs.query({ active: true, currentWindow: true });
  const tab = tabs[0];
  if (!tab?.id) {
    return { ok: false, reason: '未找到当前活动标签页。' };
  }
  if (tab.url && !isAllowedPageContextUrl(tab.url)) {
    return { ok: false, reason: explainDisallowedUrl(tab.url) };
  }
  try {
    return await runTabCaptureScript(tab.id, mode);
  } catch (error) {
    const message = error instanceof Error ? error.message : '';
    if (isPrivilegedPageError(message)) {
      return {
        ok: false,
        reason:
          '该页面受浏览器安全策略保护（如 chrome://、edge://、file:// 或扩展商店页），无法读取；你仍可直接发起普通对话。',
      };
    }
    if (isMissingHostPermissionError(message) && chrome.permissions?.request) {
      let granted = false;
      try {
        granted = await chrome.permissions.request({ origins: ON_DEMAND_WEB_ORIGINS });
      } catch {
        granted = false;
      }
      if (!granted) {
        return {
          ok: false,
          reason: '你未授予网页读取权限，因此未读取任何内容；需要时可再次点击「当前页」授权。',
        };
      }
      try {
        const refreshedTabs = await chrome.tabs.query({ active: true, currentWindow: true });
        const refreshed = refreshedTabs[0];
        // Bind strictly to the tab originally clicked by the user so switching tabs
        // during the permission dialog can never silently read an unintended page.
        if (!refreshed?.id || refreshed.id !== tab.id) {
          return {
            ok: false,
            reason: '授权期间活动标签页已切换，未读取新页面；请切回目标网页后重新点击「当前页」。',
          };
        }
        if (refreshed.url && !isAllowedPageContextUrl(refreshed.url)) {
          return { ok: false, reason: explainDisallowedUrl(refreshed.url) };
        }
        return await runTabCaptureScript(tab.id, mode);
      } catch (retryError) {
        const retryMsg = retryError instanceof Error ? retryError.message : '';
        if (isPrivilegedPageError(retryMsg)) {
          return {
            ok: false,
            reason:
              '该页面受浏览器安全策略保护（如 chrome://、edge://、file:// 或扩展商店页），无法读取；你仍可直接发起普通对话。',
          };
        }
        return {
          ok: false,
          reason: '已获取网页权限，但当前页面暂不可读取，请切换到普通网页后重试。',
        };
      }
    }
    return {
      ok: false,
      reason:
        '未能取得当前标签页的读取授权。请确认当前为普通网页（http/https），或在扩展管理页允许按需访问网页后重试。',
    };
  }
}
