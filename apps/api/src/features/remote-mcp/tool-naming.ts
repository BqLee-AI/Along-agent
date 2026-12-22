import { createHash } from 'node:crypto';

export const MAX_MCP_MODEL_TOOL_NAME_LENGTH = 64;

const MODEL_NAME_PATTERN = /^mcp__[a-z0-9](?:[a-z0-9_-]{0,30}[a-z0-9])?__[a-z0-9_-]+$/;

export function isMcpModelToolName(name: string): boolean {
  return name.length <= MAX_MCP_MODEL_TOOL_NAME_LENGTH && MODEL_NAME_PATTERN.test(name);
}

function stableFingerprint(serverId: string, originalName: string): string {
  return createHash('sha256')
    .update(`${serverId}\0${originalName}`, 'utf8')
    .digest('hex')
    .slice(0, 8);
}

/**
 * Deterministically assigns `mcp__<server_slug>__<sanitized_tool_name>` model tool
 * names for a server snapshot. Disambiguates empty, truncated, or colliding sanitized
 * names with a stable hash of `(serverId, originalName)` so discovery order never
 * affects the resulting mapping. Unresolvable entries return `null`.
 */
export function assignMcpModelNames(
  serverId: string,
  serverSlug: string,
  originalNames: readonly string[],
): Map<string, string | null> {
  const prefix = `mcp__${serverSlug}__`;
  const sanitizedEntries = originalNames.map((originalName) => ({
    originalName,
    sanitized: originalName.toLowerCase().replace(/[^a-z0-9_-]/g, '_'),
  }));

  // Count collisions across the whole catalog before assigning so order never matters.
  const baseCounts = new Map<string, number>();
  for (const { sanitized } of sanitizedEntries) {
    baseCounts.set(sanitized, (baseCounts.get(sanitized) ?? 0) + 1);
  }

  const candidates = new Map<string, string | null>();
  const finalCounts = new Map<string, number>();

  for (const { originalName, sanitized } of sanitizedEntries) {
    const needsDisambiguation =
      sanitized.length === 0 ||
      prefix.length + sanitized.length > MAX_MCP_MODEL_TOOL_NAME_LENGTH ||
      (baseCounts.get(sanitized) ?? 0) > 1;

    let candidate: string;
    if (!needsDisambiguation) {
      candidate = `${prefix}${sanitized}`;
    } else {
      const fingerprint = stableFingerprint(serverId, originalName);
      const suffix = `_${fingerprint}`;
      const maxStem = MAX_MCP_MODEL_TOOL_NAME_LENGTH - prefix.length - suffix.length;
      if (maxStem < 0) {
        candidates.set(originalName, null);
        continue;
      }
      const stem = sanitized.slice(0, maxStem);
      candidate = stem.length > 0 ? `${prefix}${stem}${suffix}` : `${prefix}${fingerprint}`;
    }

    if (candidate.length > MAX_MCP_MODEL_TOOL_NAME_LENGTH || !MODEL_NAME_PATTERN.test(candidate)) {
      candidates.set(originalName, null);
      continue;
    }

    candidates.set(originalName, candidate);
    finalCounts.set(candidate, (finalCounts.get(candidate) ?? 0) + 1);
  }

  // If any collision somehow remains after disambiguation, mark all conflicting entries non-bindable.
  const result = new Map<string, string | null>();
  for (const [originalName, candidate] of candidates) {
    if (candidate !== null && (finalCounts.get(candidate) ?? 0) === 1) {
      result.set(originalName, candidate);
    } else {
      result.set(originalName, null);
    }
  }
  return result;
}
