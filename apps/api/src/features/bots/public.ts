import type { FrozenMcpTool } from '@along/contracts';
import type { Pool, PoolClient } from 'pg';
import { assertWritableHistory } from '../../db/legacy-history.js';
import { withOwnerRead, withOwnerTransaction } from '../../db/transaction.js';
import { notifyBotChanged } from '../../db/signal-hub.js';
import {
  forbidden,
  notFound,
  notReady,
  stateConflict,
  unauthorized,
} from '../../platform/errors.js';
import { createFirstBotConversation } from '../conversations/first-conversation.js';
import { assertWithinResourceQuota } from '../entitlements/public.js';
import { isActiveOwner, lockViewerAccess, type Actor } from '../identity/public.js';
import { lockOwner, resolveSelection } from '../model-providers/public.js';
import { validateBotMcpBindingsInTx } from '../remote-mcp/public.js';
import { listAssignedSkills, validateAssignedSkills } from '../skills/public.js';
import { resolveAvailableWorkspaceGrants, WorkspaceDeniedError } from '../workspaces/public.js';
import type { PersonalBot, PersonalBotConfig } from './schemas.js';

export type { PersonalBot, PersonalBotConfig } from './schemas.js';

/** Injected by upper app assembly to enforce tool catalog count and 512 KiB JSON limits without importing `agent/`. */
export type BotToolCatalogBudgetValidator = (input: {
  config: PersonalBotConfig;
  mcpTools: readonly FrozenMcpTool[];
}) => void;

type BotRow = Omit<PersonalBot, 'read_only'> & { read_only: boolean };

export async function countPersonalBots(client: PoolClient, ownerId: string): Promise<number> {
  const { rows } = await client.query<{ count: number }>(
    'SELECT count(*)::int AS count FROM personal_bots WHERE owner_id=$1',
    [ownerId],
  );
  return rows[0]!.count;
}

function botView({ read_only, ...bot }: BotRow): PersonalBot {
  return read_only ? { ...bot, read_only: true } : bot;
}

/** Hold the complete revision against config changes through the caller's transaction. */
export async function lockPersonalBot(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  botId: string,
): Promise<PersonalBot | null> {
  const { rows } = await client.query<BotRow>(
    `SELECT b.id,b.revision,b.config,h.bot_id IS NOT NULL AS read_only
     FROM personal_bots b LEFT JOIN legacy_history_bots h ON (h.owner_id,h.bot_id)=(b.owner_id,b.id)
     WHERE b.owner_id=$1 AND b.id=$2 FOR SHARE OF b`,
    [ownerId, botId],
  );
  return rows[0] ? botView(rows[0]) : null;
}

// A legacy request can store 128 KiB of config while retaining a hidden 64 KiB
// avatar. Five such rows still leave room for metadata in the 1 MiB Host reply.
const botPageSize = 5;

export async function listPersonalBots(
  pool: Pool,
  ownerId: string,
  page?: { cursor: string | undefined },
) {
  return withOwnerRead(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId))) throw forbidden('owner authorization revoked');
    if (!page) {
      const { rows } = await client.query<BotRow>(
        `SELECT b.id, b.revision, b.config - 'avatar' AS config, h.bot_id IS NOT NULL AS read_only
         FROM personal_bots b
         LEFT JOIN legacy_history_bots h ON h.owner_id=b.owner_id AND h.bot_id=b.id
         WHERE b.owner_id=$1 ORDER BY b.id`,
        [ownerId],
      );
      return { items: rows.map(botView) };
    }
    const { rows } = await client.query<BotRow>(
      `SELECT b.id, b.revision, b.config, h.bot_id IS NOT NULL AS read_only
       FROM personal_bots b
       LEFT JOIN legacy_history_bots h ON h.owner_id=b.owner_id AND h.bot_id=b.id
       WHERE b.owner_id=$1 AND ($2::uuid IS NULL OR b.id>$2::uuid)
       ORDER BY b.id LIMIT $3`,
      [ownerId, page.cursor ?? null, botPageSize + 1],
    );
    const hasMore = rows.length > botPageSize;
    if (hasMore) rows.pop();
    return {
      items: rows.map(botView),
      ...(hasMore ? { next_cursor: rows[rows.length - 1]!.id } : {}),
    };
  });
}

export async function getPersonalBot(
  pool: Pool,
  ownerId: string,
  botId: string,
): Promise<PersonalBot> {
  return withOwnerRead(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId))) throw forbidden('owner authorization revoked');
    const { rows } = await client.query<BotRow>(
      `SELECT b.id, b.revision, b.config, h.bot_id IS NOT NULL AS read_only
       FROM personal_bots b
       LEFT JOIN legacy_history_bots h ON h.owner_id=b.owner_id AND h.bot_id=b.id
       WHERE b.owner_id=$1 AND b.id=$2`,
      [ownerId, botId],
    );
    if (!rows[0]) throw notFound('Bot not found');
    return botView(rows[0]);
  });
}

export async function getPersonalBotSkills(pool: Pool, ownerId: string, botId: string) {
  return withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId))) throw forbidden('owner authorization revoked');
    const bot = await lockPersonalBot(client, ownerId, botId);
    if (!bot) throw notFound('Bot not found');
    return listAssignedSkills(client, ownerId, bot.config.skill_ids ?? []);
  });
}

export async function requirePersonalBot(
  db: Pick<PoolClient, 'query'>,
  ownerId: string,
  botId: string,
): Promise<void> {
  const result = await db.query('SELECT 1 FROM personal_bots WHERE owner_id=$1 AND id=$2', [
    ownerId,
    botId,
  ]);
  if (!result.rowCount) throw notFound('Bot not found');
}

export async function assertWritableBot(
  db: Pick<PoolClient, 'query'>,
  ownerId: string,
  botId: string,
): Promise<void> {
  const result = await db.query(
    'SELECT 1 FROM legacy_history_bots WHERE owner_id=$1 AND bot_id=$2',
    [ownerId, botId],
  );
  assertWritableHistory(!!result.rowCount);
}

async function validateConfigGrants(
  client: PoolClient,
  ownerId: string,
  config: PersonalBotConfig,
) {
  try {
    if (config.workspace_ids.length)
      await resolveAvailableWorkspaceGrants(client, ownerId, config.workspace_ids);
  } catch (error) {
    if (error instanceof WorkspaceDeniedError) throw forbidden('workspace unavailable');
    throw error;
  }
  if (config.model_selection) await resolveSelection(client, ownerId, config.model_selection);
}

export async function createPersonalBot(
  pool: Pool,
  actor: Actor,
  config: PersonalBotConfig,
  key: string | null = null,
  validateToolCatalogBudget?: BotToolCatalogBudgetValidator,
) {
  // Reject non-empty MCP bindings from extension tokens before any idempotency replay or DB resource read.
  if (
    actor.authKind === 'extension_token' &&
    config.mcp_bindings &&
    config.mcp_bindings.length > 0
  ) {
    throw forbidden('extension tokens can only create zero-privilege personal Bots');
  }
  const { ownerId } = actor;
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    if (
      !(await lockViewerAccess(
        client,
        ownerId,
        actor.sessionId,
        actor.extensionTokenId,
        actor.authKind,
      ))
    ) {
      throw actor.authKind === 'extension_token'
        ? unauthorized('extension pairing token revoked or expired')
        : forbidden('owner authorization revoked');
    }
    let hash: Buffer | null = null;
    if (key !== null) {
      await client.query('SELECT pg_advisory_xact_lock(hashtextextended($1, 0))', [
        `bot-creation:${ownerId}:${key.toLowerCase()}`,
      ]);
      const {
        rows: [replay],
      } = await client.query<
        PersonalBot & { opening_conversation_id: string | null; hash: Buffer; same: boolean }
      >(
        `SELECT b.id,b.revision,b.config,o.conversation_id AS opening_conversation_id,
                fingerprint.hash, o.creation_hash=fingerprint.hash AS same
         FROM (SELECT sha256(convert_to($3::jsonb::text, 'UTF8')) AS hash) fingerprint
         LEFT JOIN bot_openings o ON o.owner_id=$1 AND o.creation_key=$2
         LEFT JOIN personal_bots b ON b.owner_id=o.owner_id AND b.id=o.bot_id`,
        [ownerId, key, config],
      );
      if (replay!.opening_conversation_id !== null) {
        if (!replay!.same)
          throw stateConflict('idempotency key reused for a different Bot creation');
        const { id, revision, config: saved, opening_conversation_id } = replay!;
        return { id, revision, config: saved, opening_conversation_id };
      }
      hash = replay!.hash;
    }
    await assertWithinResourceQuota(client, ownerId, 'maxPersonalBots', countPersonalBots);
    await validateConfigGrants(client, ownerId, config);
    await validateAssignedSkills(client, ownerId, config.skill_ids ?? []);
    const mcpTools = await validateBotMcpBindingsInTx(client, ownerId, config.mcp_bindings ?? []);
    if (validateToolCatalogBudget) {
      validateToolCatalogBudget({ config, mcpTools });
    } else if (mcpTools.length > 0) {
      throw notReady('bot tool catalog budget validator unavailable');
    }
    const { rows } = await client.query<PersonalBot>(
      'INSERT INTO personal_bots (owner_id, config) VALUES ($1,$2) RETURNING id, revision, config',
      [ownerId, config],
    );
    const bot = rows[0]!;
    const opening_conversation_id = await createFirstBotConversation(
      client,
      ownerId,
      bot.id,
      key,
      hash,
    );
    return { ...bot, opening_conversation_id };
  });
}

export async function updatePersonalBot(
  pool: Pool,
  actor: Actor,
  botId: string,
  revision: number,
  config: PersonalBotConfig,
  preserveAvatar = false,
  validateToolCatalogBudget?: BotToolCatalogBudgetValidator,
) {
  return withOwnerTransaction(pool, actor.ownerId, async (client) => {
    if (!(await lockViewerAccess(client, actor.ownerId, actor.sessionId)))
      throw forbidden('owner authorization revoked');
    // Match message admission: identity, model owner, then Bot, then mcp_servers (sorted by id).
    await lockOwner(client, actor.ownerId);
    const current = await client.query<Pick<PersonalBot, 'revision' | 'config'>>(
      'SELECT revision, config FROM personal_bots WHERE owner_id=$1 AND id=$2 FOR UPDATE',
      [actor.ownerId, botId],
    );
    if (!current.rows[0]) throw notFound('Bot not found');
    await assertWritableBot(client, actor.ownerId, botId);
    if (current.rows[0].revision !== revision) throw stateConflict('Bot revision is stale');
    await validateConfigGrants(client, actor.ownerId, config);
    await validateAssignedSkills(
      client,
      actor.ownerId,
      config.skill_ids ?? [],
      current.rows[0].config.skill_ids ?? [],
    );
    const mcpTools = await validateBotMcpBindingsInTx(
      client,
      actor.ownerId,
      config.mcp_bindings ?? [],
    );
    if (validateToolCatalogBudget) {
      validateToolCatalogBudget({ config, mcpTools });
    } else if (mcpTools.length > 0) {
      throw notReady('bot tool catalog budget validator unavailable');
    }
    const avatar = current.rows[0].config.avatar;
    if (preserveAvatar && avatar !== undefined) config = { ...config, avatar };
    const { rows } = await client.query<PersonalBot>(
      `UPDATE personal_bots SET revision=revision+1, config=$3 WHERE owner_id=$1 AND id=$2
       RETURNING id, revision, config`,
      [actor.ownerId, botId, config],
    );
    // Wake in-flight sandbox jobs on any instance after COMMIT so revoked tools abort promptly.
    await notifyBotChanged(client, actor.ownerId, botId);
    return rows[0]!;
  });
}

export { botScopeAllows, lockRunBotScope, type BotScope } from './run-scope.js';
