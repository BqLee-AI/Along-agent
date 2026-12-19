import type { Pool } from 'pg';
import { withOwnerTransaction } from '../../db/transaction.js';
import { forbidden, notFound, stateConflict } from '../../platform/errors.js';
import { isActiveOwner } from '../identity/public.js';
import { createOfficeLearning } from '../office-connectors/public.js';
import { eligibleLocalEvidence, evidenceVerifier } from './account-evidence.js';
import { currentRows } from './account-recall.js';
import {
  currentRevision,
  readSettings,
  revisionProjection,
  type MemoryRow,
} from './account-store.js';

export async function readAccountMemoryDetail(
  pool: Pool,
  ownerId: string,
  id: string,
  office = createOfficeLearning(pool),
) {
  const snapshot = await withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    const { rows } = await client.query<MemoryRow>(
      `SELECT ${revisionProjection} FROM account_memory_items m JOIN account_memory_revisions r
       ON (r.owner_id,r.item_id)=(m.owner_id,m.id) WHERE m.owner_id=$1 AND m.id=$2 AND NOT m.forgotten
       ORDER BY r.revision DESC LIMIT 20 FOR SHARE OF m`,
      [ownerId, id],
    );
    if (!rows.length) throw notFound('memory not found');
    const eligible = await eligibleLocalEvidence(
      client,
      ownerId,
      rows.flatMap((row) => row.evidence),
      await readSettings(client, ownerId),
      office,
    );
    return { rows, eligible };
  });
  const verify = evidenceVerifier(ownerId, office);
  const checked = await Promise.all(
    snapshot.rows.map((row) =>
      verify(row.evidence.filter((source) => snapshot.eligible.has(source))),
    ),
  );
  return withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    const current = snapshot.rows[0]!;
    if (!(await currentRows(client, ownerId, [current]))[0])
      throw stateConflict('memory revision changed');
    const eligible = await eligibleLocalEvidence(
      client,
      ownerId,
      checked.flatMap((check) => check.sources),
      await readSettings(client, ownerId),
      office,
    );
    const revisions = snapshot.rows.map((row, index) => {
      const check = checked[index]!;
      const evidence = check.sources.filter((source) => eligible.has(source));
      const available = !row.evidence.length || evidence.length > 0;
      return {
        revision: row.revision,
        createdAt: row.created_at.toISOString(),
        status: available
          ? ('available' as const)
          : check.unavailable.length
            ? ('unavailable' as const)
            : ('withdrawn' as const),
        disclosureScope: row.disclosure_scope,
        fields: available
          ? { category: row.category, title: row.title, summary: row.summary, scope: row.scope }
          : null,
        evidence: evidence.map((source) =>
          source.kind === 'chat'
            ? {
                kind: 'chat' as const,
                conversationId: source.conversationId,
                messageId: source.messageId,
                observedAt: source.observedAt,
              }
            : source.kind === 'webpage'
              ? {
                  kind: 'webpage' as const,
                  title: source.title,
                  url: source.url,
                  observedAt: source.observedAt,
                }
              : {
                  kind: 'office' as const,
                  sourceId: source.sourceId,
                  version: source.version,
                  paragraphIds: source.paragraphIds ?? [],
                  observedAt: source.observedAt,
                  document: source.document ?? null,
                },
        ),
      };
    });
    return { id, revision: current.revision, revisions };
  });
}

export async function listAccountMemory(
  pool: Pool,
  ownerId: string,
  cursor: string | null,
  office = createOfficeLearning(pool),
) {
  const limit = 12;
  const { rows, page, eligible } = await withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    const { rows } = await client.query<MemoryRow>(
      `SELECT ${revisionProjection} ${currentRevision}
       WHERE m.owner_id=$1 AND NOT m.forgotten AND ($2::uuid IS NULL OR m.id>$2)
       ORDER BY m.id LIMIT $3`,
      [ownerId, cursor, limit + 1],
    );
    const page = rows.slice(0, limit);
    const eligible = await eligibleLocalEvidence(
      client,
      ownerId,
      page.flatMap((row) => row.evidence),
      await readSettings(client, ownerId),
      office,
    );
    return { rows, page, eligible };
  });
  const verify = evidenceVerifier(ownerId, office);
  // Verify sequentially (reusing the operation-scoped directory cache) instead of bursting
  // 12 concurrent Feishu OpenAPI calls at once, which triggers upstream HTTP 429 rate limits.
  const checks: Awaited<ReturnType<typeof verify>>[] = [];
  for (const row of page) {
    checks.push(await verify(row.evidence.filter((source) => eligible.has(source))));
  }
  const items = await withOwnerTransaction(pool, ownerId, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    const current = await currentRows(client, ownerId, page);
    const eligible = await eligibleLocalEvidence(
      client,
      ownerId,
      checks.flatMap((check) => check.sources),
      await readSettings(client, ownerId),
      office,
    );
    return current.flatMap((row, index) => {
      if (!row) return [];
      const { sources, unavailable } = checks[index]!;
      const available = !row.evidence.length || sources.some((source) => eligible.has(source));
      return [
        {
          id: row.id,
          revision: row.revision,
          status: available
            ? ('available' as const)
            : unavailable.length
              ? ('unavailable' as const)
              : ('withdrawn' as const),
          topic: available ? { title: row.title, category: row.category } : null,
        },
      ];
    });
  });
  return { items, nextCursor: rows.length > limit ? page.at(-1)!.id : null };
}
