// Notifications owns intake writes and receipt evidence queries.
import { and, asc, desc, eq, gt, isNotNull, sql } from 'drizzle-orm';
import type { PoolClient } from 'pg';
import { drizzleClient, toPgDate } from '../../db/drizzle.js';
import { notifications } from '../../platform/db/schema/commitments.js';

export interface NoticeActivityRow {
  id: string;
  taskId: string;
  idempotencyKey: string;
  status: 'pending' | 'sent' | 'failed';
  recordedAt: Date;
  fireAtUtc: Date | null;
  expectedStateVersion: number | null;
}

/** Caller has authorized the owner in this read snapshot. No notification content leaves this port. */
export async function listNoticeActivity(
  client: PoolClient,
  ownerId: string,
  limit: number,
): Promise<NoticeActivityRow[]> {
  const db = drizzleClient(client);
  const recordedAt = sql<Date>`coalesce(${notifications.sentAt}, ${notifications.createdAt})`;
  const rows = await db
    .select({
      id: notifications.id,
      taskId: notifications.taskId,
      idempotencyKey: notifications.idempotencyKey,
      status: notifications.status,
      recordedAt,
      fireAtUtc: notifications.fireAtUtc,
      expectedStateVersion: notifications.expectedStateVersion,
    })
    .from(notifications)
    .where(eq(notifications.ownerId, ownerId))
    .orderBy(desc(recordedAt), asc(notifications.id))
    .limit(limit);
  return rows.map((row) => ({
    ...row,
    status: row.status as NoticeActivityRow['status'],
    recordedAt: toPgDate(row.recordedAt)!,
    fireAtUtc: toPgDate(row.fireAtUtc),
  }));
}

export interface ReceivedNoticeRow {
  id: string;
  title: string;
  body: string;
  fireAtUtc: Date;
  expectedStateVersion: number;
}

export async function findReceivedNotice(
  client: PoolClient,
  ownerId: string,
  taskId: string,
  idempotencyKey: string,
): Promise<ReceivedNoticeRow | null> {
  const db = drizzleClient(client);
  const [row] = await db
    .select({
      id: notifications.id,
      title: notifications.title,
      body: notifications.body,
      fireAtUtc: notifications.fireAtUtc,
      expectedStateVersion: notifications.expectedStateVersion,
    })
    .from(notifications)
    .where(
      and(
        eq(notifications.ownerId, ownerId),
        eq(notifications.taskId, taskId),
        eq(notifications.idempotencyKey, idempotencyKey),
        eq(notifications.channel, 'inapp'),
        eq(notifications.status, 'sent'),
        isNotNull(notifications.sentAt),
        isNotNull(notifications.fireAtUtc),
        gt(notifications.expectedStateVersion, 0),
      ),
    );
  if (!row) return null;
  return {
    id: row.id,
    title: row.title,
    body: row.body,
    fireAtUtc: toPgDate(row.fireAtUtc)!,
    expectedStateVersion: row.expectedStateVersion!,
  };
}

export interface ReceivedNoticeInput {
  ownerId: string;
  taskId: string;
  idempotencyKey: string;
  fireAtUtc: string;
  expectedStateVersion: number;
  title: string;
  body: string;
}

/** A conflicting key is reusable only as the exact same committed intake. */
export async function insertReceivedNotice(
  client: PoolClient,
  input: ReceivedNoticeInput,
): Promise<string | null> {
  const db = drizzleClient(client);
  const [inserted] = await db
    .insert(notifications)
    .values({
      id: sql`gen_random_uuid()`,
      ownerId: input.ownerId,
      taskId: input.taskId,
      channel: 'inapp',
      title: input.title,
      body: input.body,
      idempotencyKey: input.idempotencyKey,
      status: 'sent',
      sentAt: sql`now()`,
      fireAtUtc: input.fireAtUtc,
      expectedStateVersion: input.expectedStateVersion,
    })
    .onConflictDoNothing({ target: notifications.idempotencyKey })
    .returning({ id: notifications.id });
  if (inserted) return inserted.id;

  const [existing] = await db
    .select({ id: notifications.id })
    .from(notifications)
    .where(
      and(
        eq(notifications.ownerId, input.ownerId),
        eq(notifications.taskId, input.taskId),
        eq(notifications.idempotencyKey, input.idempotencyKey),
        sql`${notifications.fireAtUtc} = ${input.fireAtUtc}::timestamptz`,
        eq(notifications.expectedStateVersion, input.expectedStateVersion),
        eq(notifications.channel, 'inapp'),
        eq(notifications.status, 'sent'),
        isNotNull(notifications.sentAt),
      ),
    );
  return existing?.id ?? null;
}

export interface TaskNoticeRow {
  id: string;
  title: string;
  body: string;
  status: 'pending' | 'sent' | 'failed';
  sent_at: Date | null;
}

export async function listTaskNotices(
  client: PoolClient,
  ownerId: string,
  taskId: string,
): Promise<TaskNoticeRow[]> {
  const db = drizzleClient(client);
  const rows = await db
    .select({
      id: notifications.id,
      title: notifications.title,
      body: notifications.body,
      status: notifications.status,
      sentAt: notifications.sentAt,
    })
    .from(notifications)
    .where(and(eq(notifications.ownerId, ownerId), eq(notifications.taskId, taskId)))
    .orderBy(asc(notifications.createdAt), asc(notifications.id));
  return rows.map((row) => ({
    id: row.id,
    title: row.title,
    body: row.body,
    status: row.status as TaskNoticeRow['status'],
    sent_at: toPgDate(row.sentAt),
  }));
}
