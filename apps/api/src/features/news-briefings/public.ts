import type { Pool, PoolClient } from 'pg';
import { withOwnerRead } from '../../db/transaction.js';
import { notFound } from '../../platform/errors.js';
import type { collectNews } from './content.js';

export { sendWechat, type WechatSendResult } from './wechat-provider.js';
export { rotateWechatCredentials } from './rotation.js';

export async function readActiveWechatBindingId(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
) {
  const { rows } = await client.query<{ id: string }>(
    'SELECT id FROM news_wechat_bindings WHERE owner_id=$1 AND revoked_at IS NULL',
    [ownerId],
  );
  return rows[0]?.id ?? null;
}

export async function lockActiveWechatBinding(
  client: PoolClient,
  ownerId: string,
  bindingId: string,
) {
  const { rows } = await client.query<{ platform_user_id: string; credential_ciphertext: string }>(
    `SELECT platform_user_id,credential_ciphertext FROM news_wechat_bindings
     WHERE owner_id=$1 AND id=$2 AND revoked_at IS NULL FOR SHARE`,
    [ownerId, bindingId],
  );
  return rows[0] ?? null;
}

/**
 * Transitional mirror hooks called by features/channels inside its existing
 * owner transaction while the four legacy WeChat senders still read
 * news_wechat_bindings. Callers MUST hold channel-binding:<owner> before calling
 * lockLegacyWechatOwner so the lock order stays strictly acyclic.
 */
export async function lockLegacyWechatOwner(client: PoolClient, ownerId: string): Promise<void> {
  await client.query("SELECT pg_advisory_xact_lock(hashtextextended('news-wechat:' || $1, 0))", [
    ownerId,
  ]);
}

export async function revokeLegacyWechatBindingsInTx(
  client: PoolClient,
  ownerId: string,
  revokedAt?: Date,
): Promise<string | undefined> {
  const { rows } = await client.query<{ id: string }>(
    `UPDATE news_wechat_bindings
     SET revoked_at = COALESCE($2::timestamptz, clock_timestamp())
     WHERE owner_id = $1 AND revoked_at IS NULL
     RETURNING id`,
    [ownerId, revokedAt ?? null],
  );
  return rows[0]?.id;
}

export async function mirrorWechatBindingInTx(
  client: PoolClient,
  input: {
    ownerId: string;
    id: string;
    platformUserId: string;
    credentialCiphertext: string;
  },
): Promise<void> {
  await client.query(
    `UPDATE news_wechat_bindings
     SET revoked_at = clock_timestamp()
     WHERE owner_id = $1 AND revoked_at IS NULL AND id <> $2`,
    [input.ownerId, input.id],
  );
  await client.query(
    `INSERT INTO news_wechat_bindings (owner_id, id, platform_user_id, credential_ciphertext)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (id) DO NOTHING`,
    [input.ownerId, input.id, input.platformUserId, input.credentialCiphertext],
  );
}

type Items = Awaited<ReturnType<typeof collectNews>>['items'];

export async function readEdition(db: Pool | PoolClient, owner: string, id: string) {
  const query = (client: PoolClient) =>
    client.query<{
      id: string;
      local_date: string;
      coverage: 'complete' | 'partial' | 'failed';
      delivery: 'pending' | 'sending' | 'accepted' | 'failed' | 'unknown' | 'skipped';
      items: Items;
    }>(
      `SELECT e.id,e.local_date::text,e.coverage,e.items,COALESCE(d.status,'pending') AS delivery
      FROM news_editions e LEFT JOIN news_deliveries d ON d.edition_id=e.id
      WHERE e.owner_id=$1 AND e.id=$2 AND e.coverage IS NOT NULL`,
      [owner, id],
    );
  const {
    rows: [row],
  } = await ('release' in db ? query(db) : withOwnerRead(db, owner, query));
  if (!row) throw notFound('news edition not found');
  return row;
}
