// Persistence & owner-scoped queries for immutable message_attachments (#399 Phase 1).
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import {
  AttachmentExtractedMetaSchema,
  type AttachmentExtractedMeta,
  type AttachmentKind,
  type AttachmentParseStatus,
  type MessageAttachmentView,
  type R3HistoryAttachment,
  type R3InputAttachment,
} from '@along/contracts';

export interface MessageAttachmentRow {
  id: string;
  owner_id: string;
  conversation_id: string;
  message_id: string;
  object_id: string;
  position: number;
  filename: string;
  content_type: string;
  byte_size: number;
  sha256: string;
  kind: AttachmentKind;
  parse_status: AttachmentParseStatus;
  extracted_meta: AttachmentExtractedMeta;
}

export interface NewMessageAttachment {
  objectId: string;
  position: number;
  filename: string;
  contentType: string;
  byteSize: number;
  sha256: string;
  kind: AttachmentKind;
  parseStatus: AttachmentParseStatus;
  extractedMeta: AttachmentExtractedMeta;
}

function parseMeta(raw: unknown): AttachmentExtractedMeta {
  const parsed = AttachmentExtractedMetaSchema.safeParse(raw);
  return parsed.success ? parsed.data : {};
}

export function toAttachmentView(row: MessageAttachmentRow): MessageAttachmentView {
  const meta = row.extracted_meta;
  return {
    attachment_id: row.id,
    filename: row.filename,
    content_type: row.content_type,
    byte_size: row.byte_size,
    sha256: row.sha256,
    kind: row.kind,
    parse_status: row.parse_status,
    ...(meta.width !== undefined ? { width: meta.width } : {}),
    ...(meta.height !== undefined ? { height: meta.height } : {}),
    ...(meta.page_count !== undefined ? { page_count: meta.page_count } : {}),
    ...(meta.sheet_count !== undefined || meta.sheets?.length
      ? { sheet_count: meta.sheet_count ?? meta.sheets!.length }
      : {}),
    ...(meta.sheets?.length ? { sheet_names: meta.sheets.map((s) => s.name) } : {}),
    ...(meta.row_count !== undefined ? { row_count: meta.row_count } : {}),
    ...(meta.truncated !== undefined ? { truncated: meta.truncated } : {}),
    ...(meta.error_code ? { error_code: meta.error_code } : {}),
  };
}

export function toR3InputAttachment(row: MessageAttachmentRow): R3InputAttachment {
  return {
    attachment_id: row.id,
    object_id: row.object_id,
    filename: row.filename,
    content_type: row.content_type,
    byte_size: row.byte_size,
    sha256: row.sha256,
    kind: row.kind,
    parse_status: row.parse_status,
    extracted_meta: row.extracted_meta,
  };
}

export function toR3HistoryAttachment(row: MessageAttachmentRow): R3HistoryAttachment {
  return {
    attachment_id: row.id,
    filename: row.filename,
    content_type: row.content_type,
    byte_size: row.byte_size,
    sha256: row.sha256,
    kind: row.kind,
    parse_status: row.parse_status,
  };
}

export async function insertMessageAttachments(
  client: Pick<PoolClient, 'query'>,
  args: {
    ownerId: string;
    conversationId: string;
    messageId: string;
    attachments: readonly NewMessageAttachment[];
  },
): Promise<MessageAttachmentRow[]> {
  const inserted: MessageAttachmentRow[] = [];
  for (const item of args.attachments) {
    const id = randomUUID();
    const meta = AttachmentExtractedMetaSchema.parse(item.extractedMeta);
    await client.query(
      `INSERT INTO message_attachments
         (id, owner_id, conversation_id, message_id, object_id, position, filename,
          content_type, byte_size, sha256, kind, parse_status, extracted_meta)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11,$12,$13::jsonb)`,
      [
        id,
        args.ownerId,
        args.conversationId,
        args.messageId,
        item.objectId,
        item.position,
        item.filename,
        item.contentType,
        item.byteSize,
        item.sha256,
        item.kind,
        item.parseStatus,
        JSON.stringify(meta),
      ],
    );
    inserted.push({
      id,
      owner_id: args.ownerId,
      conversation_id: args.conversationId,
      message_id: args.messageId,
      object_id: item.objectId,
      position: item.position,
      filename: item.filename,
      content_type: item.contentType,
      byte_size: item.byteSize,
      sha256: item.sha256,
      kind: item.kind,
      parse_status: item.parseStatus,
      extracted_meta: meta,
    });
  }
  return inserted;
}

export async function listAttachmentsByMessageIds(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  conversationId: string,
  messageIds: readonly string[],
): Promise<Map<string, MessageAttachmentRow[]>> {
  const grouped = new Map<string, MessageAttachmentRow[]>();
  if (!messageIds.length) return grouped;
  const { rows } = await client.query<{
    id: string;
    owner_id: string;
    conversation_id: string;
    message_id: string;
    object_id: string;
    position: number;
    filename: string;
    content_type: string;
    byte_size: string;
    sha256: string;
    kind: AttachmentKind;
    parse_status: AttachmentParseStatus;
    extracted_meta: unknown;
  }>(
    `SELECT id, owner_id, conversation_id, message_id, object_id, position, filename,
            content_type, byte_size, sha256, kind, parse_status, extracted_meta
     FROM message_attachments
     WHERE owner_id = $1 AND conversation_id = $2 AND message_id = ANY($3::uuid[])
     ORDER BY message_id, position ASC`,
    [ownerId, conversationId, messageIds],
  );
  for (const row of rows) {
    const item: MessageAttachmentRow = {
      ...row,
      byte_size: Number(row.byte_size),
      extracted_meta: parseMeta(row.extracted_meta),
    };
    const list = grouped.get(row.message_id);
    if (list) list.push(item);
    else grouped.set(row.message_id, [item]);
  }
  return grouped;
}

export interface BoundAttachmentStorageRow extends MessageAttachmentRow {
  storage_key: string;
  object_status: 'pending' | 'committed' | 'deleted';
  object_byte_size: string;
  object_sha256: string;
}

/** Verify owner + conversation + message + attachment binding and return storage metadata. */
export async function findBoundMessageAttachment(
  client: Pick<PoolClient, 'query'>,
  args: {
    ownerId: string;
    conversationId: string;
    messageId: string;
    attachmentId: string;
  },
): Promise<BoundAttachmentStorageRow | null> {
  const { rows } = await client.query<{
    id: string;
    owner_id: string;
    conversation_id: string;
    message_id: string;
    object_id: string;
    position: number;
    filename: string;
    content_type: string;
    byte_size: string;
    sha256: string;
    kind: AttachmentKind;
    parse_status: AttachmentParseStatus;
    extracted_meta: unknown;
    storage_key: string;
    object_status: 'pending' | 'committed' | 'deleted';
    object_byte_size: string;
    object_sha256: string;
  }>(
    `SELECT a.id, a.owner_id, a.conversation_id, a.message_id, a.object_id, a.position,
            a.filename, a.content_type, a.byte_size, a.sha256, a.kind, a.parse_status,
            a.extracted_meta, o.storage_key, o.status AS object_status,
            o.byte_size AS object_byte_size, o.sha256 AS object_sha256
     FROM message_attachments a
     JOIN conversations c ON c.id = a.conversation_id AND c.owner_id = a.owner_id
     JOIN messages m ON m.id = a.message_id AND m.owner_id = a.owner_id AND m.conversation_id = a.conversation_id
     JOIN stored_objects o ON o.id = a.object_id AND o.owner_id = a.owner_id
     WHERE a.owner_id = $1 AND a.conversation_id = $2 AND a.message_id = $3 AND a.id = $4`,
    [args.ownerId, args.conversationId, args.messageId, args.attachmentId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    byte_size: Number(row.byte_size),
    extracted_meta: parseMeta(row.extracted_meta),
  };
}

/** Verify that an attachment belongs strictly to the current Run's frozen input message. */
export async function findRunBoundAttachment(
  client: Pick<PoolClient, 'query'>,
  args: {
    ownerId: string;
    conversationId: string;
    runId: string;
    attachmentId: string;
  },
): Promise<BoundAttachmentStorageRow | null> {
  const { rows } = await client.query<{
    id: string;
    owner_id: string;
    conversation_id: string;
    message_id: string;
    object_id: string;
    position: number;
    filename: string;
    content_type: string;
    byte_size: string;
    sha256: string;
    kind: AttachmentKind;
    parse_status: AttachmentParseStatus;
    extracted_meta: unknown;
    storage_key: string;
    object_status: 'pending' | 'committed' | 'deleted';
    object_byte_size: string;
    object_sha256: string;
  }>(
    `SELECT a.id, a.owner_id, a.conversation_id, a.message_id, a.object_id, a.position,
            a.filename, a.content_type, a.byte_size, a.sha256, a.kind, a.parse_status,
            a.extracted_meta, o.storage_key, o.status AS object_status,
            o.byte_size AS object_byte_size, o.sha256 AS object_sha256
     FROM agent_runs r
     JOIN message_attachments a
       ON a.owner_id = r.owner_id
      AND a.conversation_id = r.conversation_id
      AND a.message_id = r.input_message_id
     JOIN stored_objects o ON o.id = a.object_id AND o.owner_id = a.owner_id
     WHERE r.owner_id = $1 AND r.conversation_id = $2 AND r.id = $3 AND a.id = $4`,
    [args.ownerId, args.conversationId, args.runId, args.attachmentId],
  );
  const row = rows[0];
  if (!row) return null;
  return {
    ...row,
    byte_size: Number(row.byte_size),
    extracted_meta: parseMeta(row.extracted_meta),
  };
}
