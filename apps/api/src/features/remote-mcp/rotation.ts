import type { Pool } from 'pg';
import type { McpServerAuthKind } from '@along/contracts';
import { rotateCredentialTable, type RotationOptions } from '../../platform/crypto/rotation.js';
import { openMcpCredential, sealMcpCredential } from './crypto.js';

/**
 * Re-wraps stored MCP server credentials under the active keyring key without
 * altering `revision` or `grant_revision`. Uses composite `(owner_id, id)` locking
 * and updates only `credential_ciphertext`, matching `along_worker` column grants.
 */
export function rotateMcpServerCredentials(pool: Pool, options: RotationOptions) {
  return rotateCredentialTable<{
    owner_id: string;
    id: string;
    endpoint_url: string;
    auth_kind: McpServerAuthKind;
    auth_header_name: string | null;
    credential_ciphertext: string | null;
  }>(pool, options, {
    table: 'mcp_servers',
    keyColumns: ['owner_id', 'id'],
    projection: 'owner_id,id,endpoint_url,auth_kind,auth_header_name,credential_ciphertext',
    resourceType: 'mcp_server',
    resourceId: (row) => row.id,
    rewrite(row, field) {
      const binding = {
        ownerId: row.owner_id,
        serverId: row.id,
        endpointUrl: row.endpoint_url,
        authKind: row.auth_kind,
        authHeaderName: row.auth_header_name,
      };
      field('credential_ciphertext', {
        open: (ciphertext) => openMcpCredential(binding, ciphertext),
        seal: (plaintext) => sealMcpCredential(binding, plaintext),
      });
    },
  });
}
