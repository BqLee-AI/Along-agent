import { HttpError } from './http.mjs';

export const viewport = { width: 960, height: 640 };
export const clip = (value, size) => String(value ?? '').slice(0, size);
const invalid = () => new HttpError(400, 'invalid_request');
const stale = () => new HttpError(409, 'stale_element');
const keyNames = new Map([
  ['Enter', [13, 'Enter', '\r']],
  ['Tab', [9, 'Tab']],
  ['Escape', [27, 'Escape']],
  ['Space', [32, 'Space', ' ']],
  ['Backspace', [8, 'Backspace']],
  ['Delete', [46, 'Delete']],
  ['ArrowLeft', [37, 'ArrowLeft']],
  ['ArrowUp', [38, 'ArrowUp']],
  ['ArrowRight', [39, 'ArrowRight']],
  ['ArrowDown', [40, 'ArrowDown']],
  ['Home', [36, 'Home']],
  ['End', [35, 'End']],
  ['PageUp', [33, 'PageUp']],
  ['PageDown', [34, 'PageDown']],
]);

export async function press(send, key, human = false) {
  let event = keyNames.get(key);
  let modifiers = 0;
  if (!event && human && ['Control+a', 'Meta+a', 'Shift+Tab'].includes(key)) {
    modifiers = key.startsWith('Control') ? 2 : key.startsWith('Meta') ? 4 : 8;
    event = modifiers === 8 ? keyNames.get('Tab') : [65, 'KeyA', undefined, 'a'];
  }
  if (!event) throw invalid();
  const [windowsVirtualKeyCode, code, text, actualKey = key === 'Space' ? ' ' : code] = event;
  const args = { key: actualKey, code, windowsVirtualKeyCode, modifiers };
  await send('Input.dispatchKeyEvent', {
    ...args,
    type: text ? 'keyDown' : 'rawKeyDown',
    ...(text ? { text, unmodifiedText: text } : {}),
  });
  await send('Input.dispatchKeyEvent', { ...args, type: 'keyUp' });
}

export async function click(send, x, y) {
  await send('Input.dispatchMouseEvent', {
    type: 'mousePressed',
    x,
    y,
    button: 'left',
    buttons: 1,
    clickCount: 1,
  });
  await send('Input.dispatchMouseEvent', {
    type: 'mouseReleased',
    x,
    y,
    button: 'left',
    buttons: 0,
    clickCount: 1,
  });
}

export async function scroll(send, deltaY) {
  await send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: viewport.width / 2,
    y: viewport.height / 2,
    deltaX: 0,
    deltaY,
  });
}

// Serialized only from fixed runner-owned code, never a caller-supplied script or selector.
function scan(version, watchScreenshot) {
  const editable = '[contenteditable]:not([contenteditable=false])';
  const privateControl = `input,textarea,select,${editable},iframe,frame`;
  const challenge =
    /(?:recaptcha|hcaptcha|turnstile|captcha|verify (?:you are|that you are) human)/i;
  const text = (value, limit) =>
    String(value ?? '')
      .slice(0, limit * 2)
      .replace(/\s+/gu, ' ')
      .trim()
      .slice(0, limit);
  const visible = (element) => {
    if (!element.getClientRects().length || element.closest('[hidden],[inert],[aria-hidden=true]'))
      return false;
    const style = getComputedStyle(element);
    return style.display !== 'none' && style.visibility === 'visible' && style.opacity !== '0';
  };
  const title = text(document.title, 160);
  const privateView =
    challenge.test(`${title} ${text(document.body?.textContent, 900)}`) ||
    !!document.querySelector(
      'iframe[src*="captcha" i],iframe[src*="turnstile" i],input[autocomplete="one-time-code" i]',
    );
  const result = {
    title: privateView ? '' : title,
    text: '',
    elements: [],
    screenshotBlocked: privateView || !!document.querySelector(privateControl),
  };
  globalThis.__alongElements?.observer?.disconnect();
  const stored = { version, nodes: new Map() };
  globalThis.__alongElements = stored;
  if (privateView || !document.body) return result;
  if (watchScreenshot && !result.screenshotBlocked) {
    stored.observer = new MutationObserver(() => {
      stored.changed = true;
    });
    stored.observer.observe(document, {
      subtree: true,
      attributes: true,
      childList: true,
      characterData: true,
    });
  }
  const nameText = (root) => {
    if (!root || root.closest(privateControl)) return '';
    const tree = document.createTreeWalker(root, NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT, {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        return node.matches(privateControl) ? NodeFilter.FILTER_REJECT : NodeFilter.FILTER_SKIP;
      },
    });
    let value = '';
    for (let i = 0, part; i < 250 && value.length < 240 && (part = tree.nextNode()); i++)
      value += part.data.slice(0, 240 - value.length);
    return value;
  };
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
  const walker = document.createTreeWalker(
    document.body,
    NodeFilter.SHOW_ELEMENT | NodeFilter.SHOW_TEXT,
    {
      acceptNode(node) {
        if (node.nodeType === Node.TEXT_NODE) return NodeFilter.FILTER_ACCEPT;
        if (
          /^(SCRIPT|STYLE|NOSCRIPT|TEMPLATE|IFRAME|FRAME|SVG)$/u.test(node.tagName) ||
          node.hasAttribute('hidden') ||
          node.hasAttribute('inert') ||
          node.getAttribute('aria-hidden') === 'true'
        )
          return NodeFilter.FILTER_REJECT;
        return NodeFilter.FILTER_ACCEPT;
      },
    },
  );
  const words = [];
  let size = 0;
  for (let i = 0, node; i < 4500 && (node = walker.nextNode()); i++) {
    if (node.nodeType === Node.TEXT_NODE) {
      if (
        size < 4500 &&
        !node.parentElement.closest(privateControl) &&
        visible(node.parentElement)
      ) {
        const word = text(node.textContent, Math.min(1000, 4500 - size));
        if (word) {
          words.push(word);
          size += word.length + 1;
        }
      }
      continue;
    }
    if (result.elements.length >= 55 || node.parentElement?.closest(editable) || !visible(node))
      continue;
    const type = node.getAttribute('type')?.toLowerCase();
    if (node.tagName === 'INPUT' && ['hidden', 'password', 'file'].includes(type)) continue;
    if (node.tagName === 'A' && !node.hasAttribute('href')) continue;
    let role =
      node.getAttribute('role') || roles[node.tagName] || (node.isContentEditable ? 'textbox' : '');
    if (node.tagName === 'INPUT' && ['button', 'submit', 'reset', 'image'].includes(type))
      role = 'button';
    if (node.tagName === 'INPUT' && ['checkbox', 'radio'].includes(type)) role = type;
    if (!knownRoles.has(role)) continue;
    const accessibleDescription = node
      .getAttribute('aria-labelledby')
      ?.slice(0, 240)
      .split(/\s+/u)
      .slice(0, 5)
      .map((id) => nameText(document.getElementById(id)))
      .join(' ')
      .trim();
    const name = text(
      node.getAttribute('aria-label') ||
        accessibleDescription ||
        Array.from(node.labels ?? [])
          .slice(0, 3)
          .map(nameText)
          .join(' ')
          .trim() ||
        (node.tagName === 'INPUT' && role === 'button' ? node.getAttribute('value') : null) ||
        node.getAttribute('placeholder') ||
        node.getAttribute('title') ||
        nameText(node),
      120,
    );
    const id = result.elements.length + 1;
    stored.nodes.set(id, node);
    // Native option nodes are not visible in the collapsed menu. Publish labels
    // without the stored value or selection so an agent need not guess.
    const options =
      node instanceof HTMLSelectElement
        ? Array.from(node.options)
            .filter((option) => !option.disabled && !option.closest('optgroup:disabled'))
            .slice(0, 24)
            .map((option) => text(option.label, 120))
        : undefined;
    result.elements.push({ id, role, name, ...(options ? { options } : {}) });
  }
  result.text = words.join(' ');
  return result;
}

function screenshotUnchanged(version) {
  const stored = globalThis.__alongElements;
  if (stored?.version !== version || !stored.observer) return false;
  const unchanged = !stored.changed && stored.observer.takeRecords().length === 0;
  stored.observer.disconnect();
  stored.observer = undefined;
  return unchanged;
}

function operate(version, id, type, value) {
  const refs = globalThis.__alongElements;
  const node = refs?.version === version ? refs.nodes.get(id) : undefined;
  if (
    !node?.isConnected ||
    node.ownerDocument !== document ||
    !node.getClientRects().length ||
    node.closest('[hidden],[inert],[aria-hidden=true],:disabled,[aria-disabled=true]') ||
    getComputedStyle(node).visibility !== 'visible' ||
    getComputedStyle(node).opacity === '0'
  )
    return;
  const secret = node.matches(
    'input[type=password i],input[type=file i],input[autocomplete*=password i],input[autocomplete=one-time-code i]',
  );
  if (secret) return;
  if (type === 'select') {
    if (!(node instanceof HTMLSelectElement)) return;
    const option = Array.from(node.options).find(
      (item) =>
        !item.disabled &&
        !item.closest('optgroup:disabled') &&
        (item.value === value || item.label === value),
    );
    if (!option) return;
    node.selectedIndex = option.index;
    node.dispatchEvent(new Event('input', { bubbles: true }));
    node.dispatchEvent(new Event('change', { bubbles: true }));
    return true;
  }
  if (type === 'fill') {
    if (node.matches(':read-only') && !node.isContentEditable) return;
    if (
      !node.matches(
        'textarea,input:not([type]),input[type=text i],input[type=search i],input[type=url i],input[type=email i],input[type=tel i],input[type=number i]',
      ) &&
      !node.isContentEditable
    )
      return;
    node.focus();
    if (node.isContentEditable) {
      const range = document.createRange();
      range.selectNodeContents(node);
      const selection = getSelection();
      selection.removeAllRanges();
      selection.addRange(range);
    } else node.select();
    return document.activeElement === node;
  }
  if (type === 'press') {
    node.focus();
    return document.activeElement === node;
  }
  node.scrollIntoView({ block: 'center', inline: 'center', behavior: 'instant' });
  const { left, top, width, height } = node.getBoundingClientRect();
  const x = Math.min(innerWidth - 1, Math.max(0, left + width / 2));
  const y = Math.min(innerHeight - 1, Math.max(0, top + height / 2));
  const hit = document.elementFromPoint(x, y);
  if (!hit || !node.contains(hit)) return;
  return { x, y };
}

export async function evaluate(send, contextId, fn, args) {
  const { result, exceptionDetails } = await send('Runtime.evaluate', {
    expression: `(${fn})(${args.map((arg) => JSON.stringify(arg)).join(',')})`,
    contextId,
    returnByValue: true,
    userGesture: true,
  });
  if (exceptionDetails) throw stale();
  return result.value;
}

export function snapshotFrame(send, contextId, version, watchScreenshot) {
  return evaluate(send, contextId, scan, [version, watchScreenshot]);
}

export function finishScreenshot(send, contextId, version) {
  return evaluate(send, contextId, screenshotUnchanged, [version]);
}

export async function resolveElement(send, ref, action) {
  const result = await evaluate(send, ref.contextId, operate, [
    ref.version,
    ref.id,
    action.type,
    action.value ?? null,
  ]);
  if (!result) throw stale();
  return result;
}
