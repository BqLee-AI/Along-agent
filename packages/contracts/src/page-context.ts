import { z } from 'zod';

export const PAGE_CONTEXT_TITLE_MAX_CHARS = 300;
export const PAGE_CONTEXT_URL_MAX_CHARS = 2048;
export const PAGE_CONTEXT_CONTENT_MAX_CHARS = 16_000;
export const PAGE_CONTEXT_CONTENT_MAX_BYTES = 32_768;

const utf8Encoder = new TextEncoder();
const unpairedSurrogate = /[\uD800-\uDFFF]/u;

/**
 * Only standard web pages (`http:` / `https:`) are permitted as browser extension
 * page context. Privileged browser schemes (`chrome:`, `edge:`, `about:`, `file:`,
 * `javascript:`, `data:`, extension pages) and control characters are rejected.
 */
export function isAllowedPageContextUrl(raw: string): boolean {
  if (!raw || raw.length > PAGE_CONTEXT_URL_MAX_CHARS) return false;
  for (let i = 0; i < raw.length; i++) {
    const code = raw.charCodeAt(i);
    if (code < 0x20 || code === 0x7f) return false;
  }
  try {
    const parsed = new URL(raw);
    return (
      (parsed.protocol === 'http:' || parsed.protocol === 'https:') &&
      Boolean(parsed.hostname) &&
      !parsed.username &&
      !parsed.password
    );
  } catch {
    return false;
  }
}

export const PageContextModeSchema = z.enum(['page', 'selection']);

export const PageContextSchema = z
  .object({
    mode: PageContextModeSchema,
    title: z
      .string()
      .trim()
      .min(1)
      .max(PAGE_CONTEXT_TITLE_MAX_CHARS)
      .refine((value) => !value.includes('\0') && !unpairedSurrogate.test(value), {
        message: 'invalid page title',
      }),
    url: z.string().trim().min(1).max(PAGE_CONTEXT_URL_MAX_CHARS).refine(isAllowedPageContextUrl, {
      message: 'only http and https URLs are allowed',
    }),
    content: z
      .string()
      .min(1)
      .max(PAGE_CONTEXT_CONTENT_MAX_CHARS)
      .refine(
        (value) =>
          !value.includes('\0') &&
          !unpairedSurrogate.test(value) &&
          Boolean(value.trim()) &&
          utf8Encoder.encode(value).byteLength <= PAGE_CONTEXT_CONTENT_MAX_BYTES,
        {
          message: 'page context content exceeds safe limit',
        },
      ),
    truncated: z.boolean(),
  })
  .strict();

/** Read-only source metadata returned in conversation history for Along Web. */
export const MessagePageContextSchema = z
  .object({
    mode: PageContextModeSchema,
    title: z.string().min(1).max(PAGE_CONTEXT_TITLE_MAX_CHARS),
    url: z.string().min(1).max(PAGE_CONTEXT_URL_MAX_CHARS).refine(isAllowedPageContextUrl, {
      message: 'only http and https URLs are allowed',
    }),
    truncated: z.boolean(),
  })
  .strict();

export type PageContextMode = z.infer<typeof PageContextModeSchema>;
export type PageContext = z.infer<typeof PageContextSchema>;
export type MessagePageContext = z.infer<typeof MessagePageContextSchema>;
