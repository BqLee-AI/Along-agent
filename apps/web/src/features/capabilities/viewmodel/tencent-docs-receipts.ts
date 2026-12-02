import { z } from 'zod';

type StoredReceipt = z.infer<typeof entries>[number][1];
type Receipt = StoredReceipt | { kind: 'pending'; title: string };
type Receipts = ReadonlyMap<string, Receipt>;
type Snapshot = { raw: string | null; receipts: Receipts };

const empty: Receipts = new Map();
const snapshots = new WeakMap<Window, Map<string, Snapshot>>();
const listeners = new Set<() => void>();
const entries = z.array(
  z.tuple([
    z.string().min(1),
    z.discriminatedUnion('kind', [
      z.object({ kind: z.literal('indeterminate'), title: z.string().min(1) }),
      z.object({
        kind: z.literal('created'),
        title: z.string().min(1),
        url: z.string().refine((value) => {
          const url = URL.parse(value);
          return (
            url?.protocol === 'https:' &&
            url.origin === 'https://docs.qq.com' &&
            !url.username &&
            !url.password
          );
        }),
      }),
    ]),
  ]),
);

export const receiptsUnavailable = '无法保存防止重复创建的回执。请允许此页面使用会话存储后再创建。';

function key(revision: string) {
  return `tencent-docs-receipts:${revision}`;
}

function snapshotsFor(tab: Window) {
  let current = snapshots.get(tab);
  if (!current) {
    current = new Map();
    snapshots.set(tab, current);
  }
  return current;
}

function read(tab: Window, revision: string, useCachedOnFailure = true): Snapshot | null {
  const current = snapshotsFor(tab);
  const cached = current.get(revision);
  let raw: string | null;
  try {
    raw = tab.sessionStorage.getItem(key(revision));
  } catch {
    return useCachedOnFailure ? (cached ?? null) : null;
  }
  if (cached && cached.raw === raw) return cached;
  try {
    const snapshot = {
      raw,
      receipts: raw === null ? empty : new Map(entries.parse(JSON.parse(raw))),
    };
    current.set(revision, snapshot);
    return snapshot;
  } catch {
    return null;
  }
}

function write(tab: Window, revision: string, receipts: Receipts) {
  // Only this document knows a request is still running. A fresh document must reconcile it.
  const raw = receipts.size
    ? JSON.stringify(
        Array.from(receipts, ([id, receipt]) => [
          id,
          receipt.kind === 'pending' ? { kind: 'indeterminate', title: receipt.title } : receipt,
        ]),
      )
    : null;
  if (raw === null) tab.sessionStorage.removeItem(key(revision));
  else tab.sessionStorage.setItem(key(revision), raw);
  snapshotsFor(tab).set(revision, { raw, receipts });
}

function notify() {
  for (const listener of listeners) listener();
}

export function subscribeToReceipts(listener: () => void) {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
}

export function getReceipts(revision: string | null): Receipts | null {
  return revision ? (read(window, revision)?.receipts ?? null) : empty;
}

export function clearUncreatedReceipt(revision: string, sourceId: string) {
  const current = read(window, revision, false);
  if (!current) return 'unavailable';
  if (current.receipts.get(sourceId)?.kind !== 'indeterminate') return 'unchanged';
  const next = new Map(current.receipts);
  next.delete(sourceId);
  try {
    write(window, revision, next);
  } catch {
    return 'unavailable';
  }
  notify();
  return 'cleared';
}

export function reserveReceipt(revision: string, sourceId: string, title: string) {
  const tab = window;
  const before = read(tab, revision, false);
  if (!before) return 'unavailable';
  if (before.receipts.has(sourceId)) return null;
  const pending = { kind: 'pending', title } as const;
  try {
    write(tab, revision, new Map(before.receipts).set(sourceId, pending));
  } catch {
    return 'unavailable';
  }
  notify();

  return (url?: string | null) => {
    const current = read(tab, revision);
    if (current?.receipts.get(sourceId) !== pending) return;
    const next = new Map(current.receipts);
    if (url === undefined) next.delete(sourceId);
    else if (url === null) next.set(sourceId, { kind: 'indeterminate', title });
    else next.set(sourceId, { kind: 'created', title, url });
    try {
      write(tab, revision, next);
    } catch {
      // Keep the outcome for this page. Storage still has the earlier uncertainty marker.
      snapshotsFor(tab).set(revision, { raw: current.raw, receipts: next });
    }
    notify();
  };
}
