// Zero-dependency shared browser DOM core consumed by both `apps/browser-runner`
// (Node.js / Docker isolated world) and `apps/extension` (Chrome MV3 bundled via Bun.build).
//
// Invariants:
// 1. Zero outgoing imports (enforced by `.dependency-cruiser.cjs` `browser-dom-core-zero-deps`).
// 2. Every `page*` function MUST remain 100% self-contained (zero outer closures or module
//    bindings) so `Function.prototype.toString()` executes safely via CDP `Runtime.evaluate`
//    even after bundling.
// 3. Zero-credential invariant: NEVER read `.value` of editable inputs/textareas/selects or
//    touch browser storage/cookies.

const BASE_KEY_TABLE = {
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

const COMBO_KEY_TABLE = {
  'Control+a': { windowsVirtualKeyCode: 65, code: 'KeyA', key: 'a', modifiers: 2 },
  'Meta+a': { windowsVirtualKeyCode: 65, code: 'KeyA', key: 'a', modifiers: 4 },
  'Shift+Tab': { windowsVirtualKeyCode: 9, code: 'Tab', key: 'Tab', modifiers: 8 },
  'Control+Enter': {
    windowsVirtualKeyCode: 13,
    code: 'Enter',
    key: 'Enter',
    modifiers: 2,
    text: '\r',
  },
  'Meta+Enter': {
    windowsVirtualKeyCode: 13,
    code: 'Enter',
    key: 'Enter',
    modifiers: 4,
    text: '\r',
  },
};

export const ALLOWED_CDP_KEYS = new Set([
  ...Object.keys(BASE_KEY_TABLE),
  ...Object.keys(COMBO_KEY_TABLE),
]);

export function resolveCdpKeyDescriptor(key) {
  const direct = Object.hasOwn(BASE_KEY_TABLE, key) ? BASE_KEY_TABLE[key] : undefined;
  if (direct) {
    return {
      windowsVirtualKeyCode: direct[0],
      code: direct[1],
      text: direct[2],
      key: direct[3] ?? direct[1],
      modifiers: 0,
    };
  }
  const combo = Object.hasOwn(COMBO_KEY_TABLE, key) ? COMBO_KEY_TABLE[key] : undefined;
  return combo ? { ...combo } : null;
}

export function buildEvaluateExpression(fn, args = []) {
  return `(${fn.toString()})(${args.map((arg) => JSON.stringify(arg)).join(',')})`;
}

// Serialized only from fixed runner/extension-owned code, never a caller-supplied script or selector.
// Traverses open Shadow DOM (depth <= 6), infers non-semantic clickables with anti-noise bounds,
// respects observe mode/pagination, and never reads input/textarea/select/contenteditable values.
export function pageScanDocument(version, options) {
  const storeKey = options?.storeKey ?? '__alongElements';
  const includeRiskMeta = Boolean(options?.includeRiskMeta);
  const mode = options?.mode ?? 'full';
  const maxElementsCap = options?.maxElementsCap ?? 120;
  const maxElements = Math.min(Math.max(1, options?.maxElements ?? 120), maxElementsCap);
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
  const text = (value, limit) =>
    String(value ?? '')
      .slice(0, limit * 2)
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, limit);
  const parentInComposed = (node) => {
    if (!node) return null;
    if (node.parentElement) return node.parentElement;
    const root = node.getRootNode?.();
    return root && root.host ? root.host : null;
  };
  const closestInComposed = (el, selector) => {
    let cur = el;
    for (let i = 0; cur && i < 64; i++) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      cur = parentInComposed(cur);
    }
    return null;
  };
  const isInsidePrivate = (node) => {
    const start = node?.nodeType === 1 ? node : parentInComposed(node);
    return Boolean(closestInComposed(start, privateControl));
  };
  const visible = (element) => {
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
  const roles = Object.freeze({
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
  });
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
  // Check both light DOM and open shadow trees for challenge/OTP indicators.
  let hasChallengeControl = false;
  const detectChallenge = (root, depth) => {
    if (!root || hasChallengeControl || depth > maxShadowDepth) return;
    if (
      root.querySelector?.(
        'iframe[src*="captcha" i],iframe[src*="turnstile" i],input[autocomplete="one-time-code" i]',
      )
    ) {
      hasChallengeControl = true;
      return;
    }
    const children = root.children ?? [];
    for (let i = 0; i < children.length && !hasChallengeControl; i++) {
      const child = children[i];
      if (child?.shadowRoot) detectChallenge(child.shadowRoot, depth + 1);
    }
  };
  detectChallenge(document, 0);
  const privateView =
    challenge.test(`${title} ${text(document.body?.textContent, 900)}`) || hasChallengeControl;

  // Clean up any leftover overlay/observer from a prior scan.
  globalThis[storeKey]?.cleanup?.();
  const stored = { version, nodes: new Map(), redactNodes: [] };
  globalThis[storeKey] = stored;

  const result = {
    ...(includeRiskMeta ? { url: String(location.href ?? '') } : {}),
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

  const nameText = (root, depth = 0) => {
    if (!root || depth > maxShadowDepth || isInsidePrivate(root)) return '';
    let value = '';
    let steps = 0;
    const walkName = (node, d) => {
      if (!node || steps >= 250 || value.length >= 240) return;
      steps++;
      if (node.nodeType === 3) {
        value += String(node.data ?? '').slice(0, 240 - value.length);
        return;
      }
      if (node.nodeType !== 1 && node.nodeType !== 11) return;
      if (node.nodeType === 1) {
        if (node.matches?.(privateControl) || skipTag.test(node.tagName)) return;
        if (
          node.hasAttribute?.('hidden') ||
          node.hasAttribute?.('inert') ||
          node.getAttribute?.('aria-hidden') === 'true'
        )
          return;
        if (node.shadowRoot && d < maxShadowDepth) walkName(node.shadowRoot, d + 1);
      }
      const list = node.childNodes ?? [];
      for (let i = 0; i < list.length && steps < 250 && value.length < 240; i++) {
        walkName(list[i], d);
      }
    };
    walkName(root, depth);
    return value;
  };

  const computeName = (node, role) => {
    const rootDoc = node.getRootNode?.() ?? document;
    const resolveIdRefs = (attrName) =>
      node
        .getAttribute?.(attrName)
        ?.slice(0, 240)
        .split(/\s+/u)
        .slice(0, 5)
        .map((id) => {
          const target = rootDoc.getElementById?.(id) ?? document.getElementById(id);
          return nameText(target);
        })
        .join(' ')
        .trim();
    const labelledBy = resolveIdRefs('aria-labelledby');
    const labelText = Array.from(node.labels ?? [])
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

  const collectedNodes = new Set();
  const words = [];
  let bufferSize = 0;
  let visited = 0;

  const visit = (node, shadowDepth) => {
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
      if (node.getAttribute?.('data-along-overlay') === '1') return;
      if (
        node.hasAttribute?.('hidden') ||
        node.hasAttribute?.('inert') ||
        node.getAttribute?.('aria-hidden') === 'true'
      )
        return;
      if (node.tagName === 'IFRAME' || node.tagName === 'FRAME') {
        if (visible(node)) {
          result.iframeCount++;
          stored.redactNodes.push(node);
        }
        return;
      }
      if (skipTag.test(node.tagName)) return;
      if (node.matches?.(redactControl) && visible(node)) {
        stored.redactNodes.push(node);
      }

      if (mode !== 'text' && visible(node)) {
        const parent = parentInComposed(node);
        if (!closestInComposed(parent, editable)) {
          const type = node.getAttribute?.('type')?.toLowerCase() ?? '';
          const autocomplete = node.getAttribute?.('autocomplete')?.toLowerCase() ?? '';
          const skipSecret =
            node.tagName === 'INPUT' &&
            (['hidden', 'password', 'file'].includes(type) ||
              autocomplete.includes('password') ||
              autocomplete === 'one-time-code');
          const skipBareAnchor = node.tagName === 'A' && !node.hasAttribute?.('href');
          if (!skipSecret && !skipBareAnchor) {
            let role =
              node.getAttribute?.('role') ||
              roles[node.tagName] ||
              (node.isContentEditable ? 'textbox' : '');
            if (node.tagName === 'INPUT' && ['button', 'submit', 'reset', 'image'].includes(type))
              role = 'button';
            if (node.tagName === 'INPUT' && ['checkbox', 'radio'].includes(type)) role = type;
            let inferred = false;
            if (!knownRoles.has(role)) {
              role = '';
              if (!containerTags.has(node.tagName) && !node.matches?.(privateControl)) {
                const hasTab =
                  node.hasAttribute?.('tabindex') &&
                  Number.isFinite(node.tabIndex) &&
                  node.tabIndex >= 0;
                const hasOnclick =
                  node.hasAttribute?.('onclick') || typeof node.onclick === 'function';
                const style = getComputedStyle(node);
                const isPointer = style.cursor === 'pointer';
                if (hasTab || hasOnclick || isPointer) {
                  const rect = node.getBoundingClientRect?.();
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
                    !node.hasAttribute?.('aria-label') &&
                    Boolean(node.querySelector?.('a[href],button,input,select,textarea'));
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
              const name = computeName(node, role);
              if (!inferred || (name.length > 0 && name.length <= 160)) {
                if (result.elements.length < maxElements) {
                  const id = result.elements.length + 1;
                  const riskMeta = includeRiskMeta
                    ? (() => {
                        const inForm = Boolean(closestInComposed(node, 'form'));
                        const isSubmit = Boolean(
                          (node.tagName === 'INPUT' && type === 'submit') ||
                          (node.tagName === 'BUTTON' &&
                            (type === 'submit' || (type === '' && inForm))),
                        );
                        return { tag: node.tagName, type, inForm, isSubmit };
                      })()
                    : null;
                  collectedNodes.add(node);
                  stored.nodes.set(id, {
                    node,
                    tag: node.tagName,
                    role,
                    type,
                    name,
                    ...(riskMeta ? { inForm: riskMeta.inForm, isSubmit: riskMeta.isSubmit } : {}),
                  });
                  // Native option nodes are not visible in the collapsed menu. Publish labels
                  // without the stored value or selection so an agent need not guess.
                  const optionsList =
                    typeof HTMLSelectElement !== 'undefined' && node instanceof HTMLSelectElement
                      ? Array.from(node.options)
                          .filter(
                            (option) => !option.disabled && !option.closest('optgroup:disabled'),
                          )
                          .slice(0, 24)
                          .map((option) => text(option.label, 120))
                      : undefined;
                  result.elements.push({
                    id,
                    ...(riskMeta ? { tag: riskMeta.tag } : {}),
                    role,
                    ...(riskMeta ? { type: riskMeta.type } : {}),
                    name,
                    ...(riskMeta ? { inForm: riskMeta.inForm, isSubmit: riskMeta.isSubmit } : {}),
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
      if (node.shadowRoot && shadowDepth < maxShadowDepth) {
        visit(node.shadowRoot, shadowDepth + 1);
      }
    }
    const children = node.childNodes ?? [];
    for (let i = 0; i < children.length && visited < maxVisitedNodes; i++) {
      visit(children[i], shadowDepth);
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

// Mounts deterministic solid black redaction masks (`z-index: 2147483647`) over all visible
// protected controls/iframes (re-scanning live light + open Shadow DOM depth <= 6) and
// Set-of-Mark badges (`z-index: 2147483646`) strictly underneath masks, then registers
// MutationObserver + focusin/input/scroll race detectors. Fails closed on unreliable rects.
export function pageApplyScreenshotOverlay(
  version,
  extraRects,
  markItems,
  storeKey = '__alongElements',
) {
  const stored = globalThis[storeKey];
  if (!stored || stored.version !== version) {
    return { ok: false, redactedCount: 0, somCount: 0, unreliableRect: false };
  }
  const vw = globalThis.innerWidth || 1280;
  const vh = globalThis.innerHeight || 800;
  const maxShadowDepth = 6;
  const editable = '[contenteditable]:not([contenteditable=false])';
  const redactControl = `input:not([type=button i]):not([type=submit i]):not([type=reset i]):not([type=image i]):not([type=checkbox i]):not([type=radio i]):not([type=hidden i]),textarea,select,${editable},iframe,frame`;
  const parentInComposed = (n) => {
    if (!n) return null;
    if (n.parentElement) return n.parentElement;
    const root = n.getRootNode?.();
    return root && root.host ? root.host : null;
  };
  const closestInComposed = (el, selector) => {
    let cur = el;
    for (let i = 0; cur && i < 64; i++) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      cur = parentInComposed(cur);
    }
    return null;
  };
  const isVisible = (el) => {
    if (!el || !el.getClientRects?.().length) return false;
    if (closestInComposed(el, '[hidden],[inert],[aria-hidden=true]')) return false;
    const style = getComputedStyle(el);
    return style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0';
  };
  const clampRect = (r) => {
    if (
      !r ||
      !Number.isFinite(r.left) ||
      !Number.isFinite(r.top) ||
      !Number.isFinite(r.width) ||
      !Number.isFinite(r.height)
    ) {
      return { valid: false, box: null };
    }
    const left = Math.max(0, Math.floor(r.left - 2));
    const top = Math.max(0, Math.floor(r.top - 2));
    const right = Math.min(vw, Math.ceil(r.left + r.width + 2));
    const bottom = Math.min(vh, Math.ceil(r.top + r.height + 2));
    const width = right - left;
    const height = bottom - top;
    return { valid: true, box: width > 0 && height > 0 ? { left, top, width, height } : null };
  };

  // Re-scan live document (including open Shadow DOM) at overlay mount time so any
  // input/iframe dynamically inserted between scan() and captureScreenshot is redacted.
  const redactRects = [];
  const seenRedact = new Set();
  let unreliableRect = false;

  const addRedactNode = (node) => {
    if (!node?.isConnected || seenRedact.has(node) || !isVisible(node)) return;
    seenRedact.add(node);
    let rawRect = null;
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
  const collectLiveRedactions = (node, depth) => {
    if (!node || visited >= 15000) return;
    visited++;
    if (node.nodeType === 1) {
      if (node.getAttribute?.('data-along-overlay') === '1') return;
      if (node.matches?.(redactControl)) {
        addRedactNode(node);
        if (node.tagName === 'IFRAME' || node.tagName === 'FRAME') return;
      }
      if (node.shadowRoot && depth < maxShadowDepth) {
        collectLiveRedactions(node.shadowRoot, depth + 1);
      }
    }
    const children = node.childNodes ?? [];
    for (let i = 0; i < children.length && visited < 15000; i++) {
      collectLiveRedactions(children[i], depth);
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

  // Render Set-of-Mark badges first (lower z-index) so solid black redaction boxes always stay on top.
  let somCount = 0;
  const intersectsRedact = (x, y) =>
    redactRects.some(
      (r) => x >= r.left && x <= r.left + r.width && y >= r.top && y <= r.top + r.height,
    );
  for (const item of markItems ?? []) {
    const entry = stored.nodes.get(item.id);
    const node = entry?.node ?? entry;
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

  const isOverlayNode = (n) => {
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

export function pageFinishScreenshotOverlay(version, storeKey = '__alongElements') {
  const stored = globalThis[storeKey];
  if (!stored || stored.version !== version || !stored.observer) {
    stored?.cleanup?.();
    return false;
  }
  const root = stored.overlayRoot;
  const isOverlayNode = (n) => {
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

export function pageCleanupScreenshotOverlay(storeKey = '__alongElements') {
  try {
    globalThis[storeKey]?.cleanup?.();
  } catch {}
  try {
    document.querySelectorAll?.('[data-along-overlay="1"]').forEach((el) => el.remove());
  } catch {}
  return true;
}

// Resolves a previously observed element with strict identity verification (connectedness,
// same document, tag/type unchanged, visible, enabled, non-secret, Shadow-DOM-aware hit test).
export function pageOperateElement(version, id, type, value, storeKey = '__alongElements') {
  const refs = globalThis[storeKey];
  const entry = refs?.version === version ? refs.nodes.get(id) : undefined;
  const node = entry?.node ?? entry;
  const parentInComposed = (n) => {
    if (!n) return null;
    if (n.parentElement) return n.parentElement;
    const root = n.getRootNode?.();
    return root && root.host ? root.host : null;
  };
  const closestInComposed = (el, selector) => {
    let cur = el;
    for (let i = 0; cur && i < 64; i++) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      cur = parentInComposed(cur);
    }
    return null;
  };
  const composedContains = (ancestor, descendant) => {
    for (let cur = descendant, i = 0; cur && i < 64; i++) {
      if (cur === ancestor) return true;
      cur = cur.parentNode || cur.host || null;
    }
    return false;
  };
  const deepElementFromPoint = (x, y) => {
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
    const option = Array.from(node.options ?? []).find(
      (item) =>
        !item.disabled &&
        !item.closest?.('optgroup:disabled') &&
        (item.value === value || item.label === value),
    );
    if (!option) return undefined;
    node.selectedIndex = option.index;
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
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
      node.select?.();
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

export function pageCheckWaitCondition(version, needleText, refId, storeKey = '__alongElements') {
  const maxShadowDepth = 6;
  const editable = '[contenteditable]:not([contenteditable=false])';
  const privateControl = `input,textarea,select,${editable},iframe,frame`;
  const parentInComposed = (n) => {
    if (!n) return null;
    if (n.parentElement) return n.parentElement;
    const root = n.getRootNode?.();
    return root && root.host ? root.host : null;
  };
  const closestInComposed = (el, selector) => {
    let cur = el;
    for (let i = 0; cur && i < 64; i++) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      cur = parentInComposed(cur);
    }
    return null;
  };
  const visible = (element) => {
    if (!element || !element.getClientRects?.().length) return false;
    if (closestInComposed(element, '[hidden],[inert],[aria-hidden=true]')) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0';
  };

  if (refId !== null && refId !== undefined) {
    const refs = globalThis[storeKey];
    const entry = refs?.version === version ? refs.nodes.get(refId) : undefined;
    const node = entry?.node ?? entry;
    if (node?.isConnected && node.ownerDocument === document && visible(node)) return false;
  }
  if (typeof needleText === 'string' && needleText.length > 0) {
    const skipTag = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|FRAME|SVG)$/u;
    let found = false;
    let visited = 0;
    const walk = (node, depth) => {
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
        if (
          skipTag.test(node.tagName) ||
          node.matches?.(privateControl) ||
          node.hasAttribute?.('hidden') ||
          node.hasAttribute?.('inert') ||
          node.getAttribute?.('aria-hidden') === 'true'
        )
          return;
        if (node.shadowRoot && depth < maxShadowDepth) walk(node.shadowRoot, depth + 1);
      }
      for (const child of node.childNodes ?? []) walk(child, depth);
    };
    walk(document.body, 0);
    if (!found) return false;
  }
  return true;
}

// Bounded structured extraction in the isolated/page world (no caller JS/selectors, no input values).
export function pageExtractData(kind, limit) {
  const maxShadowDepth = 6;
  const editable = '[contenteditable]:not([contenteditable=false])';
  const privateControl = `input,textarea,select,${editable},iframe,frame`;
  const skipTag = /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|FRAME|SVG)$/u;
  const secretParam =
    /(?:password|passcode|passwd|credential|csrf|xsrf|otp|token|secret|signature|api.?key|auth|session)/iu;
  const clean = (value, max) =>
    String(value ?? '')
      .slice(0, max * 2)
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, max);
  const parentInComposed = (n) => {
    if (!n) return null;
    if (n.parentElement) return n.parentElement;
    const root = n.getRootNode?.();
    return root && root.host ? root.host : null;
  };
  const closestInComposed = (el, selector) => {
    let cur = el;
    for (let i = 0; cur && i < 64; i++) {
      if (cur.nodeType === 1 && cur.matches?.(selector)) return cur;
      cur = parentInComposed(cur);
    }
    return null;
  };
  const visible = (element) => {
    if (!element || !element.getClientRects?.().length) return false;
    if (closestInComposed(element, '[hidden],[inert],[aria-hidden=true]')) return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0';
  };
  const safeText = (root, max) => {
    if (!root || closestInComposed(root, privateControl)) return '';
    let out = '';
    let steps = 0;
    const walk = (n, d) => {
      if (!n || steps >= 300 || out.length >= max * 2) return;
      steps++;
      if (n.nodeType === 3) {
        out += String(n.data ?? '');
        return;
      }
      if (n.nodeType !== 1 && n.nodeType !== 11) return;
      if (n.nodeType === 1) {
        if (skipTag.test(n.tagName) || n.matches?.(privateControl)) return;
        if (n.shadowRoot && d < maxShadowDepth) walk(n.shadowRoot, d + 1);
      }
      for (const child of n.childNodes ?? []) walk(child, d);
    };
    walk(root, 0);
    return clean(out, max);
  };
  const collectElements = (tagSet) => {
    const out = [];
    let visited = 0;
    const walk = (n, d) => {
      if (!n || visited >= 15000) return;
      visited++;
      if (n.nodeType === 1) {
        if (
          skipTag.test(n.tagName) ||
          n.matches?.(privateControl) ||
          n.hasAttribute?.('hidden') ||
          n.hasAttribute?.('inert') ||
          n.getAttribute?.('aria-hidden') === 'true'
        )
          return;
        if (tagSet.has(n.tagName) && visible(n)) out.push(n);
        if (n.shadowRoot && d < maxShadowDepth) walk(n.shadowRoot, d + 1);
      }
      for (const child of n.childNodes ?? []) walk(child, d);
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
    const tables = [];
    let truncated = nodes.length > cap;
    for (const table of nodes.slice(0, cap)) {
      const trs = Array.from(table.querySelectorAll?.('tr') ?? []).filter(visible);
      let headers;
      const rows = [];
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
    const links = [];
    let total = 0;
    for (const a of nodes) {
      const rawHref = a.href || a.getAttribute?.('href');
      if (!rawHref) continue;
      let parsed;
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
  const lists = [];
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
