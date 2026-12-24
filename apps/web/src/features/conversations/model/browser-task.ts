import { z } from 'zod';
import {
  BrowserBlockedResourceSchema,
  BrowserOriginSchema,
  BrowserUseUrlSchema,
  type BrowserBlockedResource,
  type BrowserResourceGrantItem,
} from '@along/contracts';
import { readEnvelope } from '@/shared/http/client';
import { writeOptions } from '@/shared/http/eden';

export type { BrowserBlockedResource, BrowserResourceGrantItem };

export const browserToolId = 'browser_use';

/** Syntax check only; the runner verifies the public destination at connection time. */
export function browserStartUrl(value: string): string | null {
  const parsed = BrowserUseUrlSchema.safeParse(value.trim());
  return parsed.success ? parsed.data : null;
}

const browserFile = z.object({ id: z.string().uuid(), name: z.string().min(1).max(255) });
const trustedOrigin = BrowserOriginSchema;
const browserState = z.object({
  state: z.enum(['model', 'human', 'unavailable']),
  origin: trustedOrigin.nullable(),
  generation: z.number().int().positive().optional(),
  image: z
    .string()
    .max(4 * Math.ceil((1024 * 1024) / 3))
    .regex(/^iVBORw0KGgo[A-Za-z0-9+/]+={0,2}$/u)
    .optional(),
  blockedOrigin: trustedOrigin.optional(),
  blockedResources: z.array(BrowserBlockedResourceSchema).max(64).optional(),
  pending: z
    .object({
      requestId: z.string().uuid(),
      digest: z.string().regex(/^[0-9a-f]{64}$/u),
      method: z.enum(['GET', 'HEAD', 'POST', 'PUT', 'PATCH', 'DELETE']),
      url: BrowserUseUrlSchema,
      body: z.string().max(16 * 1024),
      status: z.enum(['pending', 'approved', 'rejected']).optional(),
    })
    .optional(),
  files: z.array(browserFile),
});
export type BrowserTaskState = z.infer<typeof browserState>;
export type BrowserPendingRequest = NonNullable<BrowserTaskState['pending']>;
export interface BrowserPendingField {
  key: string;
  value: string;
  truncated: boolean;
}
export interface BrowserPendingSummary {
  title: string;
  host: string;
  method: BrowserPendingRequest['method'];
  path: string;
  bodyKind: 'form' | 'json' | 'query' | 'text' | 'empty';
  fields: BrowserPendingField[];
  omittedFields: number;
  textPreview: string | null;
  truncated: boolean;
}

// Strip C0/C1 controls (\p{Cc}) and bidi override marks so frozen payloads cannot spoof layout.
const UNSAFE_DISPLAY_CHARS = /[\p{Cc}\u061c\u200e\u200f\u2028-\u202e\u2066-\u2069]/gu;
const MAX_SUMMARY_PATH_CHARS = 80;
const MAX_SUMMARY_KEY_CHARS = 64;
const MAX_SUMMARY_VALUE_CHARS = 160;
const MAX_SUMMARY_TEXT_CHARS = 240;
const MAX_SUMMARY_FIELDS = 12;

function sanitizeDisplay(raw: string, maxChars: number): { text: string; truncated: boolean } {
  const cleaned = raw.replace(UNSAFE_DISPLAY_CHARS, ' ').replace(/\s+/gu, ' ').trim();
  const chars = [...cleaned];
  if (chars.length <= maxChars) return { text: cleaned, truncated: false };
  return { text: `${chars.slice(0, maxChars).join('')}…`, truncated: true };
}

function formatSummaryField(rawKey: string, rawValue: string): BrowserPendingField {
  const key = sanitizeDisplay(rawKey, MAX_SUMMARY_KEY_CHARS);
  const value = sanitizeDisplay(rawValue, MAX_SUMMARY_VALUE_CHARS);
  return {
    key: key.text || '(空字段名)',
    value: value.text || '(空)',
    truncated: key.truncated || value.truncated,
  };
}

function formatJsonFieldValue(value: unknown): string {
  if (value === null) return 'null';
  if (typeof value === 'string') return value;
  if (typeof value === 'number' || typeof value === 'boolean') return String(value);
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

/**
 * Deterministic human-readable summary derived strictly from the frozen request
 * (`method`, `url`, `body`), never trusting webpage copy or model narration.
 */
export function summarizePendingBrowserRequest(
  pending: Pick<BrowserPendingRequest, 'method' | 'url' | 'body'>,
): BrowserPendingSummary {
  const parsedUrl = URL.parse(pending.url);
  const host = sanitizeDisplay(parsedUrl?.host ?? pending.url, 128).text || pending.url;
  const path = sanitizeDisplay(parsedUrl?.pathname || '/', MAX_SUMMARY_PATH_CHARS).text || '/';
  const title =
    pending.method === 'POST'
      ? `向 ${host} 提交数据（POST ${path}）`
      : pending.method === 'PUT' || pending.method === 'PATCH'
        ? `向 ${host} 更新数据（${pending.method} ${path}）`
        : pending.method === 'DELETE'
          ? `向 ${host} 发起删除请求（DELETE ${path}）`
          : `在 ${host} 执行敏感操作（${pending.method} ${path}）`;

  const rawBody = pending.body.trim();
  if (!rawBody) {
    if ((pending.method === 'GET' || pending.method === 'HEAD') && parsedUrl?.search) {
      const params = [...parsedUrl.searchParams.entries()];
      if (params.length > 0) {
        const fields = params
          .slice(0, MAX_SUMMARY_FIELDS)
          .map(([k, v]) => formatSummaryField(k, v));
        const omittedFields = Math.max(0, params.length - MAX_SUMMARY_FIELDS);
        return {
          title,
          host,
          method: pending.method,
          path,
          bodyKind: 'query',
          fields,
          omittedFields,
          textPreview: null,
          truncated: omittedFields > 0 || fields.some((item) => item.truncated),
        };
      }
    }
    return {
      title,
      host,
      method: pending.method,
      path,
      bodyKind: 'empty',
      fields: [],
      omittedFields: 0,
      textPreview: null,
      truncated: false,
    };
  }

  let parsedBody: unknown;
  let parsedAsJson = false;
  try {
    parsedBody = JSON.parse(rawBody);
    parsedAsJson = true;
  } catch {
    parsedAsJson = false;
  }

  if (parsedAsJson) {
    if (
      Array.isArray(parsedBody) &&
      parsedBody.every(
        (entry): entry is [string, string] =>
          Array.isArray(entry) &&
          entry.length === 2 &&
          typeof entry[0] === 'string' &&
          typeof entry[1] === 'string',
      )
    ) {
      const fields = parsedBody
        .slice(0, MAX_SUMMARY_FIELDS)
        .map(([k, v]) => formatSummaryField(k, v));
      const omittedFields = Math.max(0, parsedBody.length - MAX_SUMMARY_FIELDS);
      return {
        title,
        host,
        method: pending.method,
        path,
        bodyKind: 'form',
        fields,
        omittedFields,
        textPreview: null,
        truncated: omittedFields > 0 || fields.some((item) => item.truncated),
      };
    }
    if (parsedBody !== null && typeof parsedBody === 'object' && !Array.isArray(parsedBody)) {
      const entries = Object.entries(parsedBody as Record<string, unknown>);
      const fields = entries
        .slice(0, MAX_SUMMARY_FIELDS)
        .map(([k, v]) => formatSummaryField(k, formatJsonFieldValue(v)));
      const omittedFields = Math.max(0, entries.length - MAX_SUMMARY_FIELDS);
      return {
        title,
        host,
        method: pending.method,
        path,
        bodyKind: 'json',
        fields,
        omittedFields,
        textPreview: null,
        truncated: omittedFields > 0 || fields.some((item) => item.truncated),
      };
    }
  }

  const preview = sanitizeDisplay(pending.body, MAX_SUMMARY_TEXT_CHARS);
  return {
    title,
    host,
    method: pending.method,
    path,
    bodyKind: 'text',
    fields: [],
    omittedFields: 0,
    textPreview: preview.text || null,
    truncated: preview.truncated,
  };
}
export type BrowserInput =
  | { type: 'click'; x: number; y: number }
  | { type: 'key'; key: string }
  | { type: 'text'; text: string }
  | { type: 'scroll'; delta: number };
export type BrowserCommand =
  | { op: 'takeover' }
  | { op: 'return'; generation: number }
  | { op: 'grant'; origin: string; scope: 'site' }
  | { op: 'grant'; origin: string; scope: 'resource'; resourceUrl: string }
  | { op: 'grant'; scope: 'resources'; resources: BrowserResourceGrantItem[] }
  | { op: 'human'; generation: number; origin: string; input: BrowserInput }
  | { op: 'decide'; requestId: string; digest: string; decision: 'approve' | 'deny' };

function browserPath(runId: string): string {
  return `/api/v1/conversations/runs/${encodeURIComponent(runId)}/browser`;
}

export function browserFileHref(runId: string, fileId: string): string {
  return `${browserPath(runId)}/files/${encodeURIComponent(fileId)}`;
}

export async function readBrowserTask(
  runId: string,
  signal: AbortSignal,
): Promise<BrowserTaskState> {
  return browserState.parse(
    await readEnvelope(
      await fetch(browserPath(runId), {
        cache: 'no-store',
        credentials: 'same-origin',
        signal,
      }),
    ),
  );
}

export async function postBrowserTask(
  runId: string,
  action: BrowserCommand,
  csrf: string | null,
  signal: AbortSignal,
): Promise<BrowserTaskState> {
  return browserState.parse(
    await readEnvelope(
      await fetch(browserPath(runId), {
        method: 'POST',
        cache: 'no-store',
        credentials: 'same-origin',
        headers: { 'content-type': 'application/json', ...writeOptions(csrf).headers },
        body: JSON.stringify(action),
        signal,
      }),
    ),
  );
}
