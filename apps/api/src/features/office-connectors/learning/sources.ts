import { z } from 'zod';
import { digest, FeishuError, type FeishuClient } from './feishu.js';

export type RootKind = 'wiki' | 'drive' | 'calendar';
export type OfficeKind = 'document' | 'calendar';
export type Paragraph = { id: string; text: string };
export type OfficeEvent = { startsAt: string; endsAt: string; allDay?: boolean };
export type EvidenceRef = { sourceId: string; version: string; permissionVersion: string };
export type EvidenceEligibility = 'eligible' | 'ineligible' | 'unavailable';
export interface OfficeEvidence extends EvidenceRef {
  kind: OfficeKind;
  title: string;
  url: string | null;
  observedAt: string;
  modifiedAt: string | null;
  paragraphs: Paragraph[];
  event?: OfficeEvent;
}

const id = z.string().regex(/^[A-Za-z0-9._@-]{1,300}$/);
const opaque = z.string().min(1);
const wikiSpace = z.object({ space_id: id, name: z.string() });
const wikiNode = z.object({
  node_token: id,
  obj_token: id,
  obj_type: opaque,
  title: z.string(),
  has_child: z.boolean(),
  node_type: z.enum(['origin', 'shortcut']),
  obj_edit_time: z.string().optional(),
});
const driveFile = z.object({
  token: id,
  type: opaque,
  name: z.string(),
  url: z.string().optional(),
  modified_time: z.string().optional(),
});
const maxCursorBytes = 4096;
const maxDocumentPages = 120;
const maxParagraphBytes = 240_000;
const pageable = z.object({
  has_more: z.boolean(),
  page_token: z.string().optional(),
  next_page_token: z.string().optional(),
});

export type Candidate = { id: string; title: string };
export interface Entry {
  id: string;
  object: string;
  title: string;
  url: string | null;
  format: string;
  modifiedAt: string | null;
  descend: boolean;
  record: boolean;
  event?: OfficeEvent;
  paragraphs?: Paragraph[];
}

function continuation(page: z.infer<typeof pageable>, previous: string | undefined) {
  const next = page.page_token || page.next_page_token;
  if (!page.has_more) return null;
  if (!next || next === previous) throw new FeishuError('temporary_failure');
  if (Buffer.byteLength(JSON.stringify(next)) > maxCursorBytes) throw new FeishuError('too_large');
  return next;
}

export function paragraphsFit(paragraphs: readonly Paragraph[]) {
  return Buffer.byteLength(JSON.stringify(paragraphs)) <= maxParagraphBytes;
}

function dateTime(value?: string): string | null {
  if (!value || !/^\d+$/u.test(value)) return null;
  const date = new Date(Number(value) * 1_000);
  return Number.isFinite(date.getTime()) ? date.toISOString() : null;
}

export function safeFeishuLink(value?: string) {
  if (!value) return null;
  const url = URL.parse(value);
  return url?.protocol === 'https:' &&
    !url.username &&
    !url.password &&
    !url.port &&
    /(?:^|\.)feishu\.cn$|(?:^|\.)larkoffice\.com$/u.test(url.hostname)
    ? url.href
    : null;
}

const metadata = z.object({
  document: z.object({ document_id: id, revision_id: z.number().int(), title: z.string() }),
});
const blocks = pageable.extend({
  items: z
    .array(z.object({ block_id: id }).passthrough())
    .max(100)
    .optional(),
});
const richText = z.object({
  elements: z.array(z.object({ text_run: z.object({ content: z.string() }).optional() })),
});
const primary = z.object({
  calendars: z.array(
    z.object({
      calendar: z.object({
        calendar_id: id,
        summary: z.string().optional(),
        is_deleted: z.boolean().optional(),
        type: z.string().optional(),
      }),
    }),
  ),
});
const eventTime = z.object({ timestamp: z.string().optional(), date: z.string().optional() });
const eventSchema = z.object({
  event_id: opaque,
  summary: z.string().optional(),
  description: z.string().optional(),
  start_time: eventTime.optional(),
  end_time: eventTime.optional(),
  app_link: z.string().optional(),
  status: z.string().optional(),
  self_rsvp_status: z.string().optional(),
});
const calendarWindowDays = 14;
const oneDayMs = 86_400_000;
export const officeCoverage = {
  supported: ['docx_plain_text', 'calendar_primary_14_days'],
  unsupported: [
    'doc',
    'sheet',
    'bitable',
    'slides',
    'mindnote',
    'file',
    'shortcut',
    'docx_embedded_resources',
  ],
};

export function calendarWindow(now: number) {
  const start = Math.floor(now / oneDayMs) * oneDayMs;
  return { start, end: start + calendarWindowDays * oneDayMs };
}

function eventEntry(row: z.infer<typeof eventSchema>): Entry | null {
  const title = row.summary?.trim() || '（无标题日程）';
  const startsAt = dateTime(row.start_time?.timestamp);
  const endsAt = dateTime(row.end_time?.timestamp);
  const allDay =
    !startsAt &&
    !endsAt &&
    /^\d{4}-\d{2}-\d{2}$/u.test(row.start_time?.date ?? '') &&
    /^\d{4}-\d{2}-\d{2}$/u.test(row.end_time?.date ?? '');
  const event =
    startsAt && endsAt
      ? { startsAt, endsAt }
      : allDay
        ? {
            startsAt: row.start_time!.date!,
            endsAt: row.end_time!.date!,
            allDay: true,
          }
        : null;
  if (!event) return null;
  // Recurrent instances can share an event ID. The instance's start is part of
  // the source identity; a reschedule removes that instance rather than mutating it.
  const key = `${row.event_id}:${event.startsAt}`;
  const paragraphs = [{ id: 'summary', text: title }];
  if (row.description?.trim()) paragraphs.push({ id: 'description', text: row.description });
  return {
    id: key,
    object: key,
    title,
    format: 'calendar',
    url: safeFeishuLink(row.app_link),
    modifiedAt: null,
    descend: false,
    record: true,
    event,
    paragraphs: paragraphsFit(paragraphs) ? paragraphs : undefined,
  };
}

export interface LearningSources {
  withGuard(check: () => Promise<void>, signal?: AbortSignal): LearningSources;
  wikiPicker(token: string, page?: string): Promise<{ items: Candidate[]; next: string | null }>;
  drivePicker(
    token: string,
    folder: string,
    page?: string,
  ): Promise<{ items: Candidate[]; next: string | null }>;
  page(
    token: string,
    kind: 'wiki' | 'drive',
    root: string,
    parent: string | undefined,
    page?: string,
    pageSize?: string,
  ): Promise<{ items: Entry[]; next: string | null }>;
  primary(token: string): Promise<Candidate>;
  assertCalendarEventsAccess(
    token: string,
    calendarId: string,
    start: number,
    end: number,
  ): Promise<void>;
  calendar(
    token: string,
    calendarId: string,
    start: number,
    end: number,
    requireComplete?: boolean,
  ): Promise<Entry[]>;
  revision(token: string, document: string): Promise<{ version: string; title: string }>;
  blocks(token: string, document: string): Promise<Paragraph[]>;
  documentLink(token: string, entry: Entry, kind: 'wiki' | 'drive'): Promise<string | null>;
}

export function sources(
  client: FeishuClient,
  check?: () => Promise<void>,
  signal?: AbortSignal,
): LearningSources {
  async function api<T>(
    token: string,
    path: string,
    schema: z.ZodType<T>,
    params?: Record<string, string>,
    data?: unknown,
  ) {
    // Revocation between pages or rate-limit retries must stop further reads immediately,
    // even while an upstream request that began before the revocation is still completing.
    if (check) await check();
    return client.api(token, path, schema, params, data, signal, check);
  }
  const calendarInstances = <T>(
    token: string,
    calendarId: string,
    start: number,
    end: number,
    schema: z.ZodType<T>,
  ) =>
    api(
      token,
      `calendar/v4/calendars/${encodeURIComponent(calendarId)}/events/instance_view`,
      schema,
      { start_time: String(Math.floor(start / 1_000)), end_time: String(Math.ceil(end / 1_000)) },
    );
  const drivePage = (token: string, folder: string, page?: string, size = '50') =>
    api(
      token,
      'drive/v1/files',
      pageable.extend({
        // Feishu Drive can return up to 200 entries even when a smaller page_size is requested.
        files: z
          .array(driveFile)
          .max(Math.max(Number(size), 200))
          .optional(),
      }),
      {
        folder_token: folder,
        page_size: size,
        ...(page ? { page_token: page } : {}),
      },
    );
  return {
    withGuard: (guard, signal) => sources(client, guard, signal),
    async wikiPicker(token: string, page?: string) {
      const data = await api(
        token,
        'wiki/v2/spaces',
        pageable.extend({ items: z.array(wikiSpace).optional() }),
        { page_size: '50', ...(page ? { page_token: page } : {}) },
      );
      return {
        items: (data.items ?? []).map((space) => ({ id: space.space_id, title: space.name })),
        next: continuation(data, page),
      };
    },
    async drivePicker(token: string, folder: string, page?: string) {
      const data = await drivePage(token, folder, page, '200');
      return {
        items: (data.files ?? [])
          .filter((file) => file.type === 'folder')
          .map((file) => ({ id: file.token, title: file.name })),
        next: continuation(data, page),
      };
    },
    async page(
      token: string,
      kind: 'wiki' | 'drive',
      root: string,
      parent: string | undefined,
      page?: string,
      pageSize = '8',
    ) {
      if (kind === 'drive') {
        const data = await drivePage(token, parent ?? root, page, pageSize);
        return {
          items: (data.files ?? []).map((file): Entry => ({
            id: file.token,
            object: file.token,
            title: file.name,
            url: safeFeishuLink(file.url),
            format: file.type,
            modifiedAt: dateTime(file.modified_time),
            descend: file.type === 'folder',
            record: file.type !== 'folder',
          })),
          next: continuation(data, page),
        };
      }
      const data = await api(
        token,
        `wiki/v2/spaces/${encodeURIComponent(root)}/nodes`,
        pageable.extend({ items: z.array(wikiNode).max(Number(pageSize)).optional() }),
        {
          page_size: pageSize,
          ...(parent ? { parent_node_token: parent } : {}),
          ...(page ? { page_token: page } : {}),
        },
      );
      return {
        items: (data.items ?? []).map((node): Entry => ({
          id: node.node_token,
          object: node.obj_token,
          title: node.title,
          url: null,
          format: node.node_type === 'shortcut' ? 'shortcut' : node.obj_type,
          modifiedAt: dateTime(node.obj_edit_time),
          descend: node.node_type !== 'shortcut' && node.has_child,
          record: true,
        })),
        next: continuation(data, page),
      };
    },
    async primary(token: string): Promise<Candidate> {
      const { calendars } = await api(
        token,
        'calendar/v4/calendars/primary',
        primary,
        undefined,
        {},
      );
      const result = calendars.find(
        ({ calendar }) => !calendar.is_deleted && calendar.type === 'primary',
      )?.calendar;
      if (!result) throw new FeishuError('permission_denied');
      return { id: result.calendar_id, title: result.summary?.trim() || '飞书主日历' };
    },
    async assertCalendarEventsAccess(token, calendarId, start, end) {
      await calendarInstances(token, calendarId, start, end, z.object({}));
    },
    async calendar(
      token: string,
      calendarId: string,
      start: number,
      end: number,
      requireComplete = false,
    ) {
      const data = await calendarInstances(
        token,
        calendarId,
        start,
        end,
        z.object({ items: z.array(eventSchema).optional(), has_more: z.boolean().optional() }),
      );
      if (requireComplete && data.has_more) throw new FeishuError('temporary_failure');
      return (data.items ?? []).flatMap((event) => {
        if (event.status === 'cancelled' || event.self_rsvp_status === 'decline') return [];
        const entry = eventEntry(event);
        if (!entry && requireComplete) throw new FeishuError('temporary_failure');
        return entry ?? [];
      });
    },
    async revision(token: string, document: string) {
      const result = await api(
        token,
        `docx/v1/documents/${encodeURIComponent(document)}`,
        metadata,
      );
      if (result.document.document_id !== document) throw new FeishuError('temporary_failure');
      return { version: String(result.document.revision_id), title: result.document.title };
    },
    async blocks(token: string, document: string) {
      const paragraphs: Paragraph[] = [];
      const seen = new Set<string>();
      let page: string | undefined;
      let size = 2; // The array brackets are part of the serialized UTF-8 budget.
      for (let index = 0; index < maxDocumentPages; index++) {
        // The historical revision parameter requires editing permissions. Use
        // read-only latest pages, bracketed by equal provider revisions by caller.
        const data = await api(
          token,
          `docx/v1/documents/${encodeURIComponent(document)}/blocks`,
          blocks,
          { page_size: '100', document_revision_id: '-1', ...(page ? { page_token: page } : {}) },
        );
        for (const block of data.items ?? []) {
          for (const field of [
            'text',
            'heading1',
            'heading2',
            'heading3',
            'heading4',
            'heading5',
            'heading6',
            'heading7',
            'heading8',
            'heading9',
            'bullet',
            'ordered',
            'code',
            'quote',
            'todo',
          ]) {
            if (!(field in block)) continue;
            const rich = richText.safeParse(block[field]);
            if (!rich.success) throw new FeishuError('temporary_failure');
            const text = rich.data.elements
              .map((element) => element.text_run?.content ?? '')
              .join('')
              .trim();
            if (text) {
              const paragraph = { id: block.block_id, text };
              size += Buffer.byteLength(JSON.stringify(paragraph)) + (paragraphs.length ? 1 : 0);
              if (size > maxParagraphBytes) throw new FeishuError('too_large');
              paragraphs.push(paragraph);
            }
            break;
          }
        }
        const next = continuation(data, page);
        if (!next) return paragraphs;
        if (seen.has(next)) throw new FeishuError('temporary_failure');
        seen.add(next);
        page = next;
      }
      throw new FeishuError('too_large');
    },
    async documentLink(token: string, entry: Entry, kind: 'wiki' | 'drive') {
      if (entry.url) return entry.url;
      const data = await api(
        token,
        'drive/v1/metas/batch_query',
        z.object({
          metas: z.array(z.object({ doc_token: id, url: z.string().optional() })).optional(),
        }),
        undefined,
        {
          request_docs: [
            {
              doc_token: kind === 'wiki' ? entry.id : entry.object,
              doc_type: kind === 'wiki' ? 'wiki' : 'docx',
            },
          ],
          with_url: true,
        },
      );
      const match = data.metas?.find(
        (meta) => meta.doc_token === (kind === 'wiki' ? entry.id : entry.object),
      );
      return safeFeishuLink(match?.url);
    },
  };
}

export function eventVersion(entry: Entry) {
  return digest(JSON.stringify([entry.event, entry.paragraphs, entry.url]));
}
