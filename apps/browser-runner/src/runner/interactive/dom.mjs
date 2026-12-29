// Page-side read-only DOM helpers evaluated inside Chromium frames.
// Never reads .value on editable controls; skips private/hidden/challenge subtrees.

export function scanFrameDom({ version, mode, maxElements, textOffset, textLimit }) {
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
    for (let c = el; c; c = parentOf(c)) if (c.nodeType === 1 && c.matches?.(sel)) return c;
    return null;
  };
  const vis = (el) => {
    if (!el || el.nodeType !== 1 || !el.getClientRects?.().length) return false;
    if (closestOf(el, '[hidden],[inert],[aria-hidden=true]')) return false;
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
      if (n.nodeType === 3) return void (out += String(n.data ?? ''));
      if (n.nodeType === 1) {
        if (skip.test(n.tagName) || n.matches?.(priv)) return;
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

export function extractFrameDom({ kind, limit }) {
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
