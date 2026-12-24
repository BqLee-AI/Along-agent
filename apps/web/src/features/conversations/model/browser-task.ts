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
