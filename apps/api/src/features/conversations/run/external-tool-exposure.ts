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
    'SELECT 1 FROM agent_runs WHERE id = $1 AND owner_id = $2 AND external_tool_exposed_at IS NOT NULL',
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
    `UPDATE agent_runs
        SET external_tool_exposed_at = COALESCE(external_tool_exposed_at, now())
      WHERE id = $1 AND owner_id = $2 AND external_tool_exposed_at IS NULL`,
    [binding.runId, binding.ownerId],
  );
}
