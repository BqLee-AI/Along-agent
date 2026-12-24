import {
  ALLOWED_CDP_KEYS,
  buildEvaluateExpression,
  pageApplyScreenshotOverlay,
  pageCheckWaitCondition,
  pageExtractData,
  pageFinishScreenshotOverlay,
  pageOperateElement,
  pageScanDocument,
  resolveCdpKeyDescriptor,
} from './dom-core.mjs';
import { HttpError } from './http.mjs';

export const viewport = { width: 1280, height: 800 };
export const clip = (value, size) => String(value ?? '').slice(0, size);
const invalid = () => new HttpError(400, 'invalid_request');
const stale = () => new HttpError(409, 'stale_element');

// Cloud runner model press intentionally excludes Control+Enter / Meta+Enter submit combos.
export const allowedModelKeys = new Set(
  [...ALLOWED_CDP_KEYS].filter((key) => key !== 'Control+Enter' && key !== 'Meta+Enter'),
);

export async function press(send, key) {
  if (!allowedModelKeys.has(key)) throw invalid();
  const desc = resolveCdpKeyDescriptor(key);
  if (!desc) throw invalid();
  const args = {
    key: desc.key,
    code: desc.code,
    windowsVirtualKeyCode: desc.windowsVirtualKeyCode,
    modifiers: desc.modifiers,
  };
  await send('Input.dispatchKeyEvent', {
    ...args,
    type: desc.text ? 'keyDown' : 'rawKeyDown',
    ...(desc.text ? { text: desc.text, unmodifiedText: desc.text } : {}),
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

export async function hover(send, x, y) {
  await send('Input.dispatchMouseEvent', {
    type: 'mouseMoved',
    x,
    y,
  });
}

export async function scroll(send, deltaY, deltaX = 0, point = null) {
  await send('Input.dispatchMouseEvent', {
    type: 'mouseWheel',
    x: point ? point.x : viewport.width / 2,
    y: point ? point.y : viewport.height / 2,
    deltaX,
    deltaY,
  });
}

export async function evaluate(send, contextId, fn, args) {
  const { result, exceptionDetails } = await send('Runtime.evaluate', {
    expression: buildEvaluateExpression(fn, args),
    contextId,
    returnByValue: true,
    userGesture: true,
  });
  if (exceptionDetails) throw stale();
  return result.value;
}

export function snapshotFrame(send, contextId, version, options = {}) {
  return evaluate(send, contextId, pageScanDocument, [version, options]);
}

export function mountScreenshotOverlay(send, contextId, version, extraRects, markItems) {
  return evaluate(send, contextId, pageApplyScreenshotOverlay, [version, extraRects, markItems]);
}

export function finishScreenshot(send, contextId, version) {
  return evaluate(send, contextId, pageFinishScreenshotOverlay, [version]);
}

export function checkWait(send, contextId, version, text, refId) {
  return evaluate(send, contextId, pageCheckWaitCondition, [version, text ?? null, refId ?? null]);
}

export function extractFrame(send, contextId, kind, limit) {
  return evaluate(send, contextId, pageExtractData, [kind, limit ?? null]);
}

export async function resolveElement(send, ref, action) {
  const result = await evaluate(send, ref.contextId, pageOperateElement, [
    ref.version,
    ref.id,
    action.type,
    action.value ?? null,
  ]);
  if (!result) throw stale();
  return result;
}
