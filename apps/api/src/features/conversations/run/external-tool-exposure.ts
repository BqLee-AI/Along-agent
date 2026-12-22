import type { PoolClient } from 'pg';

type RunIdentity = { ownerId: string; runId: string };

/**
 * Checks whether this Run has durably recorded external MCP tool definition exposure.
 * Once recorded, the row is append-only and never cleared across pauses, compacts, or attempts.
 */
export async function hasRunExternalToolExposure(
  client: Pick<PoolClient, 'query'>,
  binding: RunIdentity,
): Promise<boolean> {
  const { rowCount } = await client.query(
    'SELECT 1 FROM run_external_tool_exposures WHERE run_id = $1 AND owner_id = $2',
    [binding.runId, binding.ownerId],
  );
  return Boolean(rowCount);
}

/**
 * Persists monotonic external MCP tool definition exposure inside the caller's Run-locked
 * transaction BEFORE submitting the first model request that includes any `mcp__*` definition.
 */
export async function recordRunExternalToolExposure(
  client: Pick<PoolClient, 'query'>,
  binding: RunIdentity,
): Promise<void> {
  await client.query(
    `INSERT INTO run_external_tool_exposures (run_id, owner_id)
     VALUES ($1, $2)
     ON CONFLICT (run_id) DO NOTHING`,
    [binding.runId, binding.ownerId],
  );
}
