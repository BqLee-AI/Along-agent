import { randomUUID } from 'node:crypto';
import { HttpError } from '../../shared/http.mjs';
import { publicUrl } from '../../egress/public-page.mjs';
import { commandText } from '../../egress/interactive.mjs';
import { extractFrameDom, scanFrameDom } from './dom.mjs';
import {
  clip,
  conflict,
  denied,
  maxFrames,
  maxModelImageBytes,
  raceSignal,
  redactLocators,
  redactSelector,
  viewport,
  visibleUrl,
} from './protocol.mjs';

export async function snapshotSession(session, tab, options, signal) {
  if (!session.origin(tab)) throw denied();
  const opt = typeof options === 'boolean' ? { screenshot: options } : (options ?? {});
  const mode = opt.mode ?? 'full';
  const maxTotal = Math.min(Math.max(1, opt.max_elements ?? 140), 140);
  const textOffset = Math.max(0, opt.text_offset ?? 0);
  const navigatedUrl = tab.page.url();
  const docSeq = tab.docSeq;
  const url = visibleUrl(navigatedUrl);
  if (session.dialog)
    return {
      kind: 'snapshot',
      url,
      title: tab.title ?? '',
      text: '',
      elements: [],
      dialog: session.dialogView(),
    };
  session.invalidate();
  const version = randomUUID();
  const unchanged = () =>
    session.active === tab &&
    navigatedUrl === tab.page.url() &&
    docSeq === tab.docSeq &&
    !session.privateDocument(tab) &&
    !session.dialog;
  const data = { kind: 'snapshot', url, title: '', text: '', elements: [] };
  let screenshotBlocked = Boolean(tab.privateView || session.privateDocument(tab));
  let omitted = 0;
  let textTotal = 0;
  const mainFrame = tab.page.mainFrame();

  for (const frame of tab.page.frames().slice(0, maxFrames)) {
    try {
      if (session.sites.get(publicUrl(frame.url()).origin) !== 'site') continue;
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
        session.refs.set(ref, {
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
    const checkPage = () =>
      tab.page
        .evaluate(
          (sel) => ({
            redacted: document.querySelectorAll(sel).length,
            challenge:
              /(?:recaptcha|hcaptcha|turnstile|captcha|verify (?:you are|that you are) human)/i.test(
                document.body?.textContent?.slice(0, 900) ?? '',
              ),
          }),
          redactSelector,
        )
        .catch(() => null);
    const before = await checkPage();
    const redactedCount = before?.redacted ?? 0;
    const screenshotMask =
      redactedCount > 0
        ? { mask: redactLocators.map((s) => tab.page.locator(s)), maskColor: '#000000' }
        : {};
    let captured;
    if (before && !before.challenge) {
      const png = await raceSignal(
        tab.page.screenshot({ type: 'png', fullPage: false, ...screenshotMask, timeout: 5000 }),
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
    const after = captured ? await checkPage() : null;
    if (!unchanged()) throw conflict('page_changed');
    if (
      captured &&
      after &&
      !after.challenge &&
      after.redacted <= before.redacted &&
      !tab.privateView
    ) {
      data.screenshot = captured.data;
      data.screenshot_media_type = captured.mediaType;
      if (redactedCount > 0) data.screenshot_redacted = true;
    }
  }
  return data;
}

async function executeDomStep(session, tab, action, ref) {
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
    session.operation.commandControl = true;
  if (!ref && action.type === 'press') {
    await tab.page.keyboard.press(action.key);
    return;
  }
  if (!ref || ref.tab !== tab || ref.docSeq !== tab.docSeq) throw conflict('stale_element');
  const locator = ref.frame.locator(`[data-along-ref="${ref.attrValue}"]`);
  try {
    if (action.type === 'click') await locator.click({ timeout: 5000, noWaitAfter: true });
    else if (action.type === 'hover') await locator.hover({ timeout: 5000 });
    else if (action.type === 'select') await locator.selectOption(action.value, { timeout: 5000 });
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
    if (error instanceof HttpError || session.ended.signal.aborted) throw error;
    if (session.pending || session.dialog) return;
    throw conflict('stale_element');
  }
}

async function waitForCondition(session, tab, action, signal) {
  const deadline = Date.now() + Math.min(Math.max(100, action.timeout_ms ?? 5000), 10_000);
  const targetRef = action.ref_gone ? session.refs.get(action.ref_gone) : undefined;
  for (;;) {
    signal.throwIfAborted();
    if (session.pending || session.dialog || session.privateDocument(tab) || session.active !== tab)
      return session.state({
        result: {
          kind: 'action',
          matched: false,
          ...(session.dialog ? { dialog: session.dialogView() } : {}),
        },
      });
    let matched = true;
    if (action.ref_gone !== undefined && targetRef?.tab === tab) {
      try {
        if (await targetRef.frame.locator(`[data-along-ref="${targetRef.attrValue}"]`).isVisible())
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
    if (matched) return session.state({ result: { kind: 'action', matched: true } });
    const remaining = deadline - Date.now();
    if (remaining <= 0) return session.state({ result: { kind: 'action', matched: false } });
    await session.waitActivity(signal, Math.min(150, remaining));
  }
}

async function executeBatch(session, tab, steps, signal) {
  const startDocSeq = tab.docSeq;
  const startUrl = tab.page.url();
  let completed = 0;
  let stoppedReason;
  const checkStop = () =>
    session.pending
      ? 'pending'
      : session.dialog
        ? 'dialog'
        : session.privateDocument(tab)
          ? 'private_document'
          : session.active !== tab || tab.docSeq !== startDocSeq || tab.page.url() !== startUrl
            ? 'navigation'
            : session.blockedOrigin
              ? 'blocked_origin'
              : undefined;
  try {
    for (const step of steps) {
      signal.throwIfAborted();
      if ((stoppedReason = checkStop())) break;
      const ref = step.ref !== undefined ? session.refs.get(step.ref) : undefined;
      if (step.ref !== undefined && (!ref || ref.tab !== tab || ref.docSeq !== tab.docSeq)) {
        stoppedReason = 'stale_element';
        break;
      }
      try {
        await session.perform(tab, () => executeDomStep(session, tab, step, ref), signal);
      } catch (error) {
        if (signal.aborted || session.ended.signal.aborted) throw error;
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
    session.invalidate();
  }
  return session.state({
    result: {
      kind: 'batch',
      completed,
      total: steps.length,
      ...(stoppedReason ? { stopped_reason: stoppedReason } : {}),
      ...(session.dialog ? { dialog: session.dialogView() } : {}),
    },
  });
}

export async function runSessionAction(session, action, signal) {
  let tab = session.active;
  if (action.type === 'tabs') {
    return session.state({
      result: {
        kind: 'tabs',
        tabs: [...session.tabs.values()].map((item) => {
          const p = session.privateDocument(item);
          return {
            tab: item.id,
            url: (p ? session.origin(item) : visibleUrl(item.page.url())) ?? 'about:blank',
            title: p ? '' : item.title,
            active: item === tab,
          };
        }),
      },
    });
  }
  if (action.type === 'new_tab') {
    const url = action.url === undefined ? undefined : publicUrl(action.url);
    tab = await session.newTab(signal);
    return session.perform(tab, () => url && session.navigate(tab, url), signal);
  }
  if (action.type === 'switch_tab' || action.type === 'close_tab') {
    const selected = session.tabs.get(action.tab);
    if (!selected) throw conflict('tab_not_found');
    session.invalidate();
    if (action.type === 'switch_tab') {
      session.active = selected;
      session.blockedResources.clear();
      await selected.page.bringToFront();
    } else {
      await selected.page.close();
      session.detachPage(selected);
    }
    return session.state({ result: { kind: 'action' } });
  }
  if (!tab) throw conflict('tab_not_found');
  if (action.type === 'navigate') {
    session.dismissDialogSync();
    session.invalidate();
    const nextUrl = publicUrl(action.url);
    if (session.sites.get(nextUrl.origin) === 'site') session.blockedResources.clear();
    return session.perform(tab, () => session.navigate(tab, nextUrl), signal);
  }
  if (session.privateDocument(tab)) throw conflict('private_view_active');
  if (action.type === 'dialog') {
    const current = session.dialog;
    if (!current) throw conflict('no_dialog');
    session.dialog = undefined;
    return session.perform(
      tab,
      () => (action.accept ? current.dialog.accept(action.prompt_text) : current.dialog.dismiss()),
      signal,
    );
  }
  if (action.type === 'back' || action.type === 'forward') {
    session.dismissDialogSync();
    session.invalidate();
    session.blockedResources.clear();
    return session.perform(
      tab,
      async () => {
        const res =
          action.type === 'back'
            ? await tab.page.goBack({ waitUntil: 'domcontentloaded', timeout: 8000 })
            : await tab.page.goForward({ waitUntil: 'domcontentloaded', timeout: 8000 });
        if (res === null && !session.blockedOrigin) throw conflict('no_history');
      },
      signal,
    );
  }
  if (!session.origin(tab)) throw denied();
  if (action.type === 'reload') {
    session.dismissDialogSync();
    session.invalidate();
    session.blockedResources.clear();
    return session.perform(tab, () => session.navigate(tab, publicUrl(tab.page.url())), signal);
  }
  if (action.type === 'observe') {
    const snapshot = await snapshotSession(session, tab, action, signal);
    session.modelSeenReturn = session.humanReturned;
    return session.state({ result: snapshot });
  }
  if (session.dialog)
    return session.state({ result: { kind: 'action', dialog: session.dialogView() } });
  if (action.type === 'wait_for') return waitForCondition(session, tab, action, signal);
  if (action.type === 'extract') {
    const extracted = await raceSignal(
      tab.page.evaluate(extractFrameDom, { kind: action.kind, limit: action.limit ?? null }),
      signal,
    );
    return session.state({
      result: { kind: 'extract', url: visibleUrl(tab.page.url()), ...extracted },
    });
  }
  if (action.type === 'batch') return executeBatch(session, tab, action.actions, signal);
  const ref = action.ref && session.refs.get(action.ref);
  if (action.ref !== undefined && (!ref || ref.tab !== tab)) throw conflict('stale_element');
  session.invalidate();
  return session.perform(tab, () => executeDomStep(session, tab, action, ref), signal);
}

export async function runHumanInput(session, input, origin, signal) {
  const tab = session.active;
  const docSeq = tab.docSeq;
  const guard = () => {
    if (session.active !== tab || session.origin(tab) !== origin)
      throw conflict('stale_human_origin');
    if (tab.docSeq !== docSeq) throw conflict('page_changed');
    session.markPrivate(tab);
  };
  await session.perform(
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
  return session.withImage(signal);
}
