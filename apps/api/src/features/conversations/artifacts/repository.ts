// Persistence & owner-scoped queries for immutable `run_artifacts` and `run_chart_inspections` (#399 Phase 2).
import { randomUUID } from 'node:crypto';
import type { PoolClient } from 'pg';
import type {
  SandboxAllowedArtifactMime,
  SandboxArtifactKind,
  SandboxArtifactView,
} from '@along/contracts';

export interface RunArtifactRow {
  id: string;
  owner_id: string;
  conversation_id: string;
  run_id: string;
  invocation_id: string;
  object_id: string;
  filename: string;
  content_type: SandboxAllowedArtifactMime;
  byte_size: number;
  sha256: string;
  kind: SandboxArtifactKind;
  created_at: Date;
}

export interface NewRunArtifact {
  objectId: string;
  filename: string;
  contentType: SandboxAllowedArtifactMime;
  byteSize: number;
  sha256: string;
  kind: SandboxArtifactKind;
}

export function toRunArtifactView(row: RunArtifactRow): SandboxArtifactView {
  return {
    artifact_id: row.id,
    invocation_id: row.invocation_id,
    filename: row.filename,
    content_type: row.content_type,
    byte_size: Number(row.byte_size),
    sha256: row.sha256,
    kind: row.kind,
    created_at:
      row.created_at instanceof Date ? row.created_at.toISOString() : String(row.created_at),
  };
}

export async function insertRunArtifacts(
  client: Pick<PoolClient, 'query'>,
  args: {
    ownerId: string;
    conversationId: string;
    runId: string;
    invocationId: string;
    artifacts: readonly NewRunArtifact[];
  },
): Promise<RunArtifactRow[]> {
  const inserted: RunArtifactRow[] = [];
  for (const item of args.artifacts) {
    const id = randomUUID();
    const { rows } = await client.query<{ created_at: Date }>(
      `INSERT INTO run_artifacts
         (id, owner_id, conversation_id, run_id, invocation_id, object_id,
          filename, content_type, byte_size, sha256, kind)
       VALUES ($1,$2,$3,$4,$5,$6,$7,$8,$9,$10,$11)
       RETURNING created_at`,
      [
        id,
        args.ownerId,
        args.conversationId,
        args.runId,
        args.invocationId,
        item.objectId,
        item.filename,
        item.contentType,
        item.byteSize,
        item.sha256,
        item.kind,
      ],
    );
    inserted.push({
      id,
      owner_id: args.ownerId,
      conversation_id: args.conversationId,
      run_id: args.runId,
      invocation_id: args.invocationId,
      object_id: item.objectId,
      filename: item.filename,
      content_type: item.contentType,
      byte_size: item.byteSize,
      sha256: item.sha256,
      kind: item.kind,
      created_at: rows[0]!.created_at,
    });
  }
  return inserted;
}

export async function listRunArtifactsByRunIds(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  conversationId: string,
  runIds: readonly string[],
): Promise<Map<string, RunArtifactRow[]>> {
  const grouped = new Map<string, RunArtifactRow[]>();
  if (!runIds.length) return grouped;
  const { rows } = await client.query<RunArtifactRow>(
    `SELECT id, owner_id, conversation_id, run_id, invocation_id, object_id,
            filename, content_type, byte_size, sha256, kind, created_at
     FROM run_artifacts
     WHERE owner_id=$1 AND conversation_id=$2 AND run_id=ANY($3::uuid[])
     ORDER BY created_at, id`,
    [ownerId, conversationId, runIds],
  );
  for (const row of rows) {
    const normalized: RunArtifactRow = { ...row, byte_size: Number(row.byte_size) };
    const list = grouped.get(row.run_id);
    if (list) list.push(normalized);
    else grouped.set(row.run_id, [normalized]);
  }
  return grouped;
}

export async function findRunArtifactWithObject(
  client: Pick<PoolClient, 'query'>,
  args: { ownerId: string; runId: string; artifactId: string },
): Promise<
  | (RunArtifactRow & {
      storage_key: string;
      object_status: 'pending' | 'committed' | 'deleted';
      object_sha256: string;
      object_byte_size: string;
    })
  | null
> {
  const { rows } = await client.query(
    `SELECT ra.id, ra.owner_id, ra.conversation_id, ra.run_id, ra.invocation_id, ra.object_id,
            ra.filename, ra.content_type, ra.byte_size, ra.sha256, ra.kind, ra.created_at,
            so.storage_key, so.status AS object_status, so.sha256 AS object_sha256,
            so.byte_size AS object_byte_size
     FROM run_artifacts ra
     JOIN stored_objects so ON so.owner_id = ra.owner_id AND so.id = ra.object_id
     WHERE ra.owner_id=$1 AND ra.run_id=$2 AND ra.id=$3`,
    [args.ownerId, args.runId, args.artifactId],
  );
  const row = rows[0];
  if (!row) return null;
  return { ...row, byte_size: Number(row.byte_size) };
}

export async function listInspectedChartArtifactIds(
  client: Pick<PoolClient, 'query'>,
  ownerId: string,
  runId: string,
): Promise<Set<string>> {
  const { rows } = await client.query<{ artifact_id: string }>(
    `SELECT artifact_id FROM run_chart_inspections WHERE owner_id=$1 AND run_id=$2`,
    [ownerId, runId],
  );
  return new Set(rows.map((r) => r.artifact_id));
}

export async function recordChartInspection(
  client: Pick<PoolClient, 'query'>,
  args: { ownerId: string; runId: string; artifactId: string; invocationId: string },
): Promise<boolean> {
  const { rowCount } = await client.query(
    `INSERT INTO run_chart_inspections (owner_id, run_id, artifact_id, invocation_id)
     VALUES ($1, $2, $3, $4)
     ON CONFLICT (owner_id, run_id, artifact_id) DO NOTHING
     RETURNING artifact_id`,
    [args.ownerId, args.runId, args.artifactId, args.invocationId],
  );
  return (rowCount ?? 0) > 0;
}
