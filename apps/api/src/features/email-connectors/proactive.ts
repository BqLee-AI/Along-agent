import { createHash } from 'node:crypto';
import type { Pool, PoolClient } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { ApplicationError } from '../../platform/errors.js';
import { lockOwner } from '../model-providers/public.js';
import { backgroundPauseGate } from '../oversight/public.js';
import type { EmailSearchReadResult, StandingEmailAccess } from './standing.js';

export interface ProactiveEmailRef {
  sourceId: string;
  version: string;
  permissionVersion: string;
  kind: 'email';
  connectionId: string;
  folderId: string;
  folderName: string;
  connectionGrantRevision: string;
  folderGrantRevision: string;
  uidValidity: number | null;
}

export interface ProactiveEmailEvidence {
  sourceId: string;
  version: string;
  permissionVersion: string;
  kind: 'email';
  title: string;
  url: null;
  event: null;
  observedAt: string;
  modifiedAt: string | null;
  paragraphs: Array<{ id: string; text: string }>;
  ref: ProactiveEmailRef;
}

export interface EmailProactiveAccess {
  readSourceStamp(ownerId: string, guard?: () => Promise<void>): Promise<string>;
  /** Pure active read-grant revision hash for `verifyLocalSourceStamp` (P1-05). */
  readGrantStamp(ownerId: string): Promise<string>;
  listEvidence(
    ownerId: string,
    guard?: () => Promise<void>,
  ): Promise<{ evidence: ProactiveEmailEvidence[]; truncated: boolean }>;
  verifyLocalEvidence(
    client: PoolClient,
    ownerId: string,
    refs: readonly ProactiveEmailRef[],
  ): Promise<boolean>;
  verifyLocalSourceStamp(
    client: PoolClient,
    ownerId: string,
    expectedStamp: string,
  ): Promise<boolean>;
  verifyEvidence(
    ownerId: string,
    ref: ProactiveEmailRef,
    guard?: () => Promise<void>,
  ): Promise<'eligible' | 'ineligible' | 'unavailable'>;
}

const sha256 = (value: string) => createHash('sha256').update(value).digest('hex');

async function activeGrantStamp(client: PoolClient, ownerId: string): Promise<string> {
  const { rows } = await client.query<{
    connection_id: string;
    connection_grant_revision: string;
    folder_id: string;
    folder_grant_revision: string;
    folder_name: string;
  }>(
    `SELECT c.id AS connection_id,
            c.grant_revision AS connection_grant_revision,
            f.id AS folder_id,
            f.grant_revision AS folder_grant_revision,
            f.folder_name
     FROM email_connection_folders f
     JOIN email_connections c ON (c.owner_id, c.id) = (f.owner_id, f.connection_id)
     WHERE f.owner_id = $1
       AND f.status = 'active'
       AND c.status = 'connected'
       AND c.credential_ciphertext IS NOT NULL
     ORDER BY c.id, f.id`,
    [ownerId],
  );
  return sha256(JSON.stringify(rows));
}

/**
 * Read-only email source adapter for proactive-service.
 * Strictly zero SMTP capability, respects background pause gate, and distinguishes
 * read failures (thrown NOT_READY) from empty matches or truncations.
 */
export function createEmailProactiveAccess(
  pool: Pool,
  standing: StandingEmailAccess,
  clock: () => Date = () => new Date(),
): EmailProactiveAccess {
  return {
    async readSourceStamp(ownerId, guard) {
      await guard?.();
      const local = await withOwnerTransaction(pool, ownerId, async (client) => {
        await lockOwner(client, ownerId);
        if (await backgroundPauseGate.isBackgroundPaused(client, ownerId)) {
          return 'paused';
        }
        return activeGrantStamp(client, ownerId);
      });
      if (local === 'paused') return 'paused';
      // Include a bounded live mailbox digest (uidValidity + totalMatched + message UIDs/flags)
      // so newly arrived emails ALWAYS change the stamp instead of staying `quiet` forever (P1-05).
      const result: EmailSearchReadResult = await standing.searchRead({
        ownerId,
        lookbackDays: 7,
        maxMessages: 20,
        assertPermitted: async () => {
          await guard?.();
          await withOwnerTransaction(pool, ownerId, async (client) => {
            await lockOwner(client, ownerId);
            if (await backgroundPauseGate.isBackgroundPaused(client, ownerId)) {
              throw new ApplicationError(403, 'FORBIDDEN', '后台已暂停，停止邮箱读取。');
            }
          });
        },
      });
      // If coverage is truncated, include a fresh nonce so `scan_stamp` never falsely marks
      // an incomplete mailbox view as fully scanned and settled (P1-05).
      const folderDigest = result.folders.map((folder) => ({
        connectionId: folder.connectionId,
        folderId: folder.folderId,
        connectionGrantRevision: folder.connectionGrantRevision,
        folderGrantRevision: folder.folderGrantRevision,
        uidValidity: folder.uidValidity,
        totalMatched: folder.totalMatched,
        truncated: folder.truncatedByLimit,
      }));
      const messageDigest = result.messages.map((m) => [
        m.connectionId,
        m.folderId,
        m.uidValidity,
        m.uid,
        m.messageId,
        m.unread,
        m.starred,
      ]);
      return sha256(
        JSON.stringify({
          local,
          folders: folderDigest,
          messages: messageDigest,
          ...(result.truncatedByLimit ? { incomplete: true, at: clock().toISOString() } : {}),
        }),
      );
    },

    async readGrantStamp(ownerId) {
      return withOwnerTransaction(pool, ownerId, async (client) => {
        await lockOwner(client, ownerId);
        return activeGrantStamp(client, ownerId);
      });
    },

    async listEvidence(ownerId, guard) {
      await guard?.();
      const result: EmailSearchReadResult = await standing.searchRead({
        ownerId,
        lookbackDays: 7,
        maxMessages: 20,
        assertPermitted: async () => {
          await guard?.();
          await withOwnerTransaction(pool, ownerId, async (client) => {
            await lockOwner(client, ownerId);
            if (await backgroundPauseGate.isBackgroundPaused(client, ownerId)) {
              throw new ApplicationError(403, 'FORBIDDEN', '后台已暂停，停止邮箱读取。');
            }
          });
        },
      });
      const observedAt = clock().toISOString();
      const byFolder = new Map<string, typeof result.messages>();
      for (const msg of result.messages) {
        const list = byFolder.get(msg.folderId);
        if (list) list.push(msg);
        else byFolder.set(msg.folderId, [msg]);
      }
      const evidence: ProactiveEmailEvidence[] = result.folders.map((folder) => {
        const msgs = byFolder.get(folder.folderId) ?? [];
        const sourceId = `email:${folder.connectionId}:${folder.folderId}`;
        const permissionVersion = `${folder.connectionGrantRevision}:${folder.folderGrantRevision}`;
        const version = sha256(
          JSON.stringify({
            uidValidity: folder.uidValidity,
            messages: msgs.map((m) => [m.uid, m.messageId, m.date, m.subject]),
          }),
        );
        const ref: ProactiveEmailRef = {
          sourceId,
          version,
          permissionVersion,
          kind: 'email',
          connectionId: folder.connectionId,
          folderId: folder.folderId,
          folderName: folder.folderName,
          connectionGrantRevision: folder.connectionGrantRevision,
          folderGrantRevision: folder.folderGrantRevision,
          uidValidity: folder.uidValidity,
        };
        return {
          sourceId,
          version,
          permissionVersion,
          kind: 'email',
          title: `个人邮箱：${folder.emailAddressNormalized} · ${folder.displayName}`,
          url: null,
          event: null,
          observedAt,
          modifiedAt: msgs[0]?.date ?? null,
          paragraphs:
            msgs.length === 0
              ? [
                  {
                    id: 'empty',
                    text: folder.truncatedByLimit
                      ? '本轮配额已达上限，文件夹未完整拉取。'
                      : '该时间窗口内无匹配邮件。',
                  },
                ]
              : msgs.map((m) => ({
                  id: `uid:${m.uid}`,
                  text: [
                    `发件人：${m.from}`,
                    `主题：${m.subject}`,
                    `时间：${m.date ?? '未知'}`,
                    m.textExcerpt || '(无纯文本正文)',
                  ].join('\n'),
                })),
          ref,
        };
      });
      return { evidence, truncated: result.truncatedByLimit };
    },

    async verifyLocalEvidence(client, ownerId, refs) {
      for (const ref of refs) {
        const ok = await standing.lockLocalFolderGrant(client, ownerId, {
          connectionId: ref.connectionId,
          connectionGrantRevision: ref.connectionGrantRevision,
          folderId: ref.folderId,
          folderGrantRevision: ref.folderGrantRevision,
          folderName: ref.folderName,
        });
        if (!ok) return false;
      }
      return true;
    },

    async verifyLocalSourceStamp(client, ownerId, expectedStamp) {
      return (await activeGrantStamp(client, ownerId)) === expectedStamp;
    },

    async verifyEvidence(ownerId, ref, guard) {
      try {
        await standing.verifyFolderGrantOnline(
          ownerId,
          {
            connectionId: ref.connectionId,
            connectionGrantRevision: ref.connectionGrantRevision,
            folderId: ref.folderId,
            folderGrantRevision: ref.folderGrantRevision,
            folderName: ref.folderName,
            uidValidity: ref.uidValidity,
          },
          guard,
        );
        return 'eligible';
      } catch (error) {
        if (error instanceof ApplicationError) {
          if (['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT'].includes(error.errorCode)) {
            return 'ineligible';
          }
          if (error.errorCode === 'NOT_READY') {
            return 'unavailable';
          }
        }
        return 'unavailable';
      }
    },
  };
}
