import type { Pool, PoolClient } from 'pg';
import { withTransaction } from '../../db/transaction.js';
import {
  ApplicationError,
  forbidden,
  notFound,
  notReady,
  stateConflict,
} from '../../platform/errors.js';
import { isActiveOwner } from '../identity/public.js';
import {
  lockOwner,
  resolveSelection,
  type AccountInferenceBinding,
} from '../model-providers/public.js';
import {
  createOfficeLearning,
  verifyLocalOfficeEvidence,
  type OfficeLearning,
} from '../office-connectors/public.js';
import {
  currentRevision,
  destinationOf,
  qualifiedBot,
  readChatSource,
  readSettings,
  revisionProjection,
  sameBinding,
  type AccountMemoryRef,
  type MemoryEvidence,
  type MemoryRow,
  type Settings,
} from './account-store.js';

export type SharedMemoryScope = {
  ownerId: string;
  botId: string;
  binding: AccountInferenceBinding | null;
};
export type SharedMemoryStatus = 'available' | 'partial';
type LocalOffice = Pick<OfficeLearning, 'verifyLocalEvidence'>;
const localOffice: LocalOffice = { verifyLocalEvidence: verifyLocalOfficeEvidence };
const inaccessible = (error: unknown) =>
  error instanceof ApplicationError &&
  ['FORBIDDEN', 'NOT_FOUND', 'STATE_CONFLICT'].includes(error.errorCode);
const selectionLimit = 4;
const candidateLimit = 24;
const overviewLimit = 20;

async function botScope(client: PoolClient, input: SharedMemoryScope) {
  if (!(await isActiveOwner(client, input.ownerId, { lock: 'share' }))) throw forbidden();
  let destinationAllowed = true;
  if (input.binding) {
    await lockOwner(client, input.ownerId);
    try {
      const selected = await resolveSelection(client, input.ownerId, input.binding);
      destinationAllowed = sameBinding(selected, input.binding);
    } catch (error) {
      if (!inaccessible(error)) throw error;
      destinationAllowed = false;
    }
  }
  const bot = await qualifiedBot(client, input.ownerId, input.botId);
  const settings = await readSettings(client, input.ownerId);
  return {
    bot,
    settings,
    allowed:
      destinationAllowed &&
      (!input.binding || sameBinding(input.binding, settings?.binding ?? null)),
  };
}

function localHypothesis(evidence: MemoryEvidence, settings: Settings | null) {
  return (
    evidence.epoch === (evidence.kind === 'chat' ? settings?.chat_epoch : settings?.office_epoch)
  );
}

async function localEvidence(
  client: PoolClient,
  ownerId: string,
  evidence: MemoryEvidence,
  settings: Settings | null,
  office: LocalOffice,
) {
  if (!localHypothesis(evidence, settings)) return false;
  if (evidence.kind === 'office') return office.verifyLocalEvidence(client, ownerId, [evidence]);
  try {
    await readChatSource(client, ownerId, evidence);
    return true;
  } catch (error) {
    if (inaccessible(error)) return false;
    throw error;
  }
}

async function rowAvailable(
  client: PoolClient,
  ownerId: string,
  row: MemoryRow,
  settings: Settings | null,
  office: LocalOffice,
) {
  if (!row.evidence.length) return true;
  for (const source of row.evidence)
    if (await localEvidence(client, ownerId, source, settings, office)) return true;
  return false;
}

function terms(value: string) {
  const result = new Set<string>();
  for (const term of value
    .slice(0, 1200)
    .normalize('NFKC')
    .toLowerCase()
    .match(/[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+|[\p{L}\p{N}_-]+/gu) ?? []) {
    if (/^[\p{Script=Han}\p{Script=Hiragana}\p{Script=Katakana}]+$/u.test(term)) {
      const characters = Array.from(term);
      for (let i = 1; i < characters.length; i++) result.add(characters[i - 1]! + characters[i]!);
    } else if (term.length > 2) result.add(term);
  }
  return [...result].slice(0, 40);
}

// In the matched stage, only then expand details. Literal fragments are data, not
// regex/query syntax. Narrow titles/scope take precedence over incidental body matches.
const ranked = `CROSS JOIN LATERAL (
  SELECT sum(CASE WHEN strpos(lower(r.title || ' ' || r.scope), term)>0 THEN 3
                  WHEN strpos(lower(r.summary),term)>0 THEN 1 ELSE 0 END)::integer AS score
  FROM unnest($2::text[]) term
) rank`;
const candidatesSql = `SELECT ${revisionProjection} ${currentRevision} ${ranked}
  WHERE m.owner_id=$1 AND NOT m.forgotten AND rank.score>0
  ORDER BY rank.score DESC,r.created_at DESC,m.id LIMIT ${candidateLimit}`;

async function candidates(client: PoolClient, input: SharedMemoryScope, query?: string) {
  const { bot, settings, allowed } = await botScope(client, input);
  if (!allowed) return { rows: [], settings, allowed };
  const rows =
    query === undefined
      ? (
          await client.query<MemoryRow>(
            `SELECT ${revisionProjection} ${currentRevision} WHERE m.owner_id=$1 AND NOT m.forgotten
         ORDER BY r.created_at DESC,m.id LIMIT ${candidateLimit}`,
            [input.ownerId],
          )
        ).rows
      : (
          await client.query<MemoryRow>(candidatesSql, [
            input.ownerId,
            terms(`${query} ${bot.config.role} ${bot.config.introduction} ${bot.config.name}`),
          ])
        ).rows;
  return { rows, settings, allowed };
}

async function currentRows(client: PoolClient, ownerId: string, refs: readonly AccountMemoryRef[]) {
  const { rows } = await client.query<MemoryRow>(
    `SELECT ${revisionProjection} ${currentRevision}
     WHERE m.owner_id=$1 AND NOT m.forgotten AND m.id=ANY($2::uuid[])
     ORDER BY m.id FOR SHARE OF m`,
    [ownerId, refs.map(({ id }) => id)],
  );
  const byId = new Map(rows.map((row) => [row.id, row]));
  return refs.map((ref) => {
    const row = byId.get(ref.id);
    return row?.revision === ref.revision ? row : undefined;
  });
}

// Remote reads are deliberately outside the transaction. Preserve verified
// source identities and recheck them (not another source) locally before release.
async function liveEvidence(
  ownerId: string,
  row: MemoryRow,
  settings: Settings | null,
  office: OfficeLearning,
) {
  let partial = false;
  const sources: MemoryEvidence[] = [];
  for (const source of row.evidence) {
    if (!localHypothesis(source, settings)) continue;
    if (source.kind === 'chat') sources.push(source);
    else {
      const eligibility = await office.verifyEvidence(ownerId, source);
      if (eligibility === 'eligible') sources.push(source);
      else if (eligibility === 'unavailable') partial = true;
    }
  }
  return { sources, partial };
}

async function readShared(
  pool: Pool,
  input: SharedMemoryScope,
  query: string | undefined,
  office: OfficeLearning,
) {
  const { rows, settings, allowed } = await withTransaction(pool, (client) =>
    candidates(client, input, query),
  );
  if (!allowed) return { rows: [], status: 'available' as const };
  let status: SharedMemoryStatus = 'available';
  const verified = new Map<string, MemoryEvidence[]>();
  const selected: MemoryRow[] = [];
  for (const row of rows) {
    const check = await liveEvidence(input.ownerId, row, settings, office);
    if (check.partial) status = 'partial';
    if (!row.evidence.length || check.sources.length) {
      verified.set(row.id, check.sources);
      selected.push(row);
    }
    if (selected.length === (query === undefined ? overviewLimit : selectionLimit)) break;
  }
  if (!selected.length) return { rows: selected, status };
  return withTransaction(pool, async (client) => {
    const { settings: currentSettings, allowed: currentlyAllowed } = await botScope(client, input);
    if (!currentlyAllowed) return { rows: [], status };
    const available: MemoryRow[] = [];
    for (const row of await currentRows(client, input.ownerId, selected)) {
      if (!row) continue;
      const sources = verified.get(row.id)!;
      if (
        await rowAvailable(
          client,
          input.ownerId,
          { ...row, evidence: sources },
          currentSettings,
          office,
        )
      )
        available.push(row);
    }
    return { rows: available, status };
  });
}

export async function readSharedMemoryOverview(
  pool: Pool,
  input: SharedMemoryScope,
  office = createOfficeLearning(pool),
) {
  const { rows, status } = await readShared(pool, input, undefined, office);
  return {
    status,
    topics: rows.map(({ id, revision, category, title }) => ({ id, revision, category, title })),
  };
}

export async function readSharedMemory(
  pool: Pool,
  input: SharedMemoryScope & { query: string },
  office = createOfficeLearning(pool),
) {
  const { rows, status } = await readShared(pool, input, input.query, office);
  return {
    status,
    entries: rows.map(({ id, revision, category, title, summary, scope }) => ({
      id,
      revision,
      category,
      title,
      summary,
      scope,
    })),
  };
}

export async function assertSharedMemory(
  client: PoolClient,
  input: SharedMemoryScope & { refs: readonly AccountMemoryRef[] },
  office: LocalOffice = localOffice,
) {
  if (!input.refs.length) return;
  await assertRows(client, input, office);
}

async function assertRows(
  client: PoolClient,
  input: SharedMemoryScope & { refs: readonly AccountMemoryRef[]; bindingEpoch?: string },
  office: LocalOffice,
  verified?: Map<string, MemoryEvidence[]>,
) {
  const { settings, allowed } = await botScope(client, input);
  if (!allowed || (input.bindingEpoch && input.bindingEpoch !== settings?.binding_epoch))
    throw stateConflict('shared memory destination changed');
  const result: MemoryRow[] = [];
  for (const row of await currentRows(client, input.ownerId, input.refs)) {
    if (!row) throw stateConflict('shared memory revision unavailable');
    if (row.evidence.length) {
      const evidence = verified ? (verified.get(row.id) ?? []) : row.evidence;
      if (
        !evidence.length ||
        !(await rowAvailable(client, input.ownerId, { ...row, evidence }, settings, office))
      )
        throw stateConflict('shared memory source unavailable');
    }
    result.push(row);
  }
  return result;
}

type RunAddress = { ownerId: string; runId: string };
type FrozenMemory = {
  botId: string;
  binding: AccountInferenceBinding;
  bindingEpoch: string;
  refs: AccountMemoryRef[];
};

export async function freezeAccountMemoryForRun(
  client: PoolClient,
  input: RunAddress & SharedMemoryScope & { query: string },
  office: LocalOffice = localOffice,
) {
  if (!input.binding) return;
  const { rows, settings, allowed } = await candidates(client, input, input.query);
  if (!allowed || !settings?.binding_epoch) return;
  const refs: AccountMemoryRef[] = [];
  for (const row of rows) {
    if (await rowAvailable(client, input.ownerId, row, settings, office))
      refs.push({ id: row.id, revision: row.revision });
    if (refs.length === selectionLimit) break;
  }
  if (!refs.length) return;
  const frozen: FrozenMemory = {
    botId: input.botId,
    binding: destinationOf(input.binding),
    bindingEpoch: settings.binding_epoch,
    refs,
  };
  await client.query(
    `INSERT INTO account_memory_run_context(run_id,owner_id,refs) VALUES($1,$2,$3) ON CONFLICT DO NOTHING`,
    [input.runId, input.ownerId, frozen],
  );
}

async function readFrozen(client: PoolClient, { ownerId, runId }: RunAddress) {
  const { rows } = await client.query<{ refs: FrozenMemory }>(
    'SELECT refs FROM account_memory_run_context WHERE run_id=$1 AND owner_id=$2',
    [runId, ownerId],
  );
  return rows[0]?.refs ?? null;
}

export async function hasAccountMemoryForRun(client: PoolClient, { ownerId, runId }: RunAddress) {
  const { rowCount } = await client.query(
    'SELECT 1 FROM account_memory_run_context WHERE run_id=$1 AND owner_id=$2',
    [runId, ownerId],
  );
  return rowCount === 1;
}

export async function assertAccountMemoryForRun(
  client: PoolClient,
  address: RunAddress,
  office: LocalOffice = localOffice,
) {
  const frozen = await readFrozen(client, address);
  if (!frozen) return false;
  await assertRows(client, { ownerId: address.ownerId, ...frozen }, office);
  return true;
}

/** Verify exact references. NOT_READY means the source could not be checked; other
 * authorization errors mean the requested use is no longer currently eligible. */
export async function verifySharedMemory(
  pool: Pool,
  input: SharedMemoryScope & { refs: readonly AccountMemoryRef[] },
  office = createOfficeLearning(pool),
) {
  if (!input.refs.length) return;
  const { rows, settings } = await withTransaction(pool, async (client) => ({
    rows: await assertRows(client, input, office),
    settings: await readSettings(client, input.ownerId),
  }));
  const verified = await verifyRows(input.ownerId, rows, settings, office);
  await withTransaction(pool, (client) => assertRows(client, input, office, verified));
}

async function verifyRows(
  ownerId: string,
  rows: MemoryRow[],
  settings: Settings | null,
  office: OfficeLearning,
) {
  const verified = new Map<string, MemoryEvidence[]>();
  for (const row of rows) {
    if (!row.evidence.length) continue;
    const { sources, partial } = await liveEvidence(ownerId, row, settings, office);
    if (!sources.length) {
      if (partial) throw notReady('shared memory source verification temporarily unavailable');
      throw stateConflict('shared memory source unavailable');
    }
    verified.set(row.id, sources);
  }
  return verified;
}

async function verifiedRunRows(
  pool: Pool,
  address: RunAddress,
  office = createOfficeLearning(pool),
) {
  const snapshot = await withTransaction(pool, async (client) => {
    const frozen = await readFrozen(client, address);
    if (!frozen) return null;
    const rows = await assertRows(client, { ownerId: address.ownerId, ...frozen }, office);
    return { frozen, rows, settings: await readSettings(client, address.ownerId) };
  });
  if (!snapshot) return null;
  const live = await verifyRows(address.ownerId, snapshot.rows, snapshot.settings, office);
  const rows = await withTransaction(pool, (client) =>
    assertRows(client, { ownerId: address.ownerId, ...snapshot.frozen }, office, live),
  );
  return { rows, refs: snapshot.frozen.refs };
}

/** Used before first delivery; the caller repeats the local checks under its handoff locks. */
export async function verifyAccountMemoryForRun(pool: Pool, address: RunAddress) {
  return (await verifiedRunRows(pool, address)) !== null;
}

export async function readAccountMemoryForRun(
  pool: Pool,
  address: RunAddress,
  office = createOfficeLearning(pool),
) {
  const verified = await verifiedRunRows(pool, address, office);
  if (!verified) return null;
  const { rows, refs } = verified;
  return {
    text: JSON.stringify(
      rows.map(({ category, title, summary, scope }) => ({ category, title, summary, scope })),
    ),
    refs,
  };
}

export async function readAccountMemoryDetail(
  pool: Pool,
  ownerId: string,
  id: string,
  office = createOfficeLearning(pool),
) {
  const snapshot = await withTransaction(pool, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    const result = await client.query<MemoryRow>(
      `SELECT ${revisionProjection} FROM account_memory_items m JOIN account_memory_revisions r
       ON (r.owner_id,r.item_id)=(m.owner_id,m.id) WHERE m.owner_id=$1 AND m.id=$2 AND NOT m.forgotten
       ORDER BY r.revision DESC LIMIT 20 FOR SHARE OF m`,
      [ownerId, id],
    );
    if (!result.rows.length) throw notFound('memory not found');
    return { rows: result.rows, settings: await readSettings(client, ownerId) };
  });
  const checked = await Promise.all(
    snapshot.rows.map((row) => liveEvidence(ownerId, row, snapshot.settings, office)),
  );
  return withTransaction(pool, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    const settings = await readSettings(client, ownerId);
    const current = snapshot.rows[0]!;
    if (!(await currentRows(client, ownerId, [current]))[0])
      throw stateConflict('memory revision changed');
    const revisions = [];
    for (let i = 0; i < snapshot.rows.length; i++) {
      const row = snapshot.rows[i]!;
      const check = checked[i]!;
      const evidence: MemoryEvidence[] = [];
      for (const source of check.sources) {
        if (await localEvidence(client, ownerId, source, settings, office)) evidence.push(source);
      }
      const available = !row.evidence.length || evidence.length > 0;
      revisions.push({
        revision: row.revision,
        createdAt: row.created_at.toISOString(),
        status: available
          ? ('available' as const)
          : check.partial
            ? ('unavailable' as const)
            : ('withdrawn' as const),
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
            : {
                kind: 'office' as const,
                sourceId: source.sourceId,
                version: source.version,
                paragraphIds: source.paragraphIds ?? [],
                observedAt: source.observedAt,
                document: source.document ?? null,
              },
        ),
      });
    }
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
  const { rows, settings } = await withTransaction(pool, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    const settings = await readSettings(client, ownerId);
    const { rows } = await client.query<MemoryRow>(
      `SELECT ${revisionProjection} ${currentRevision}
       WHERE m.owner_id=$1 AND NOT m.forgotten AND ($2::uuid IS NULL OR m.id>$2)
       ORDER BY m.id LIMIT $3`,
      [ownerId, cursor, limit + 1],
    );
    return { rows, settings };
  });
  const page = rows.slice(0, limit);
  const checks = await Promise.all(page.map((row) => liveEvidence(ownerId, row, settings, office)));
  const items = await withTransaction(pool, async (client) => {
    if (!(await isActiveOwner(client, ownerId, { lock: 'share' }))) throw forbidden();
    const currentSettings = await readSettings(client, ownerId);
    const result = [];
    const current = await currentRows(client, ownerId, page);
    for (let i = 0; i < current.length; i++) {
      const row = current[i];
      if (!row) continue;
      const { sources, partial } = checks[i]!;
      const available =
        !row.evidence.length ||
        (sources.length > 0 &&
          (await rowAvailable(
            client,
            ownerId,
            { ...row, evidence: sources },
            currentSettings,
            office,
          )));
      result.push({
        id: row.id,
        revision: row.revision,
        status: available
          ? ('available' as const)
          : partial
            ? ('unavailable' as const)
            : ('withdrawn' as const),
        topic: available ? { title: row.title, category: row.category } : null,
      });
    }
    return result;
  });
  return { items, nextCursor: rows.length > limit ? page.at(-1)!.id : null };
}
