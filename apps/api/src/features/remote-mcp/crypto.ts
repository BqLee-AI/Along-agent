import {
  loadCredentialKeyring,
  openEnvelope,
  parseBase64Key32,
  sealEnvelope,
  type CredentialKeyring,
} from '../../platform/crypto/index.js';
import type { McpServerAuthKind } from '@along/contracts';

// Dedicated encryption domain isolated from model providers and other connectors.
const MCP_CREDENTIAL_DOMAIN = 'mcp-server-credential/1';

export interface McpCredentialBinding {
  ownerId: string;
  serverId: string;
  endpointUrl: string;
  authKind: McpServerAuthKind;
  authHeaderName: string | null;
}

function aadParts(binding: McpCredentialBinding): readonly string[] {
  return [
    binding.ownerId,
    binding.serverId,
    binding.endpointUrl,
    binding.authKind,
    binding.authHeaderName ?? '',
  ];
}

function loadEncryptionMaterial(env: NodeJS.ProcessEnv = process.env): {
  ring: CredentialKeyring | null;
  fallbackKey: Buffer;
} {
  // Always load the keyring first so a broken keyring fails closed and never downgrades.
  const ring = loadCredentialKeyring(env);
  const legacyKey = parseBase64Key32(env.MODEL_PROVIDER_ENCRYPTION_KEY);
  const fallbackKey = legacyKey ?? (ring ? ring.keys[ring.active]! : null);
  if (!fallbackKey) {
    throw new Error('mcp credential encryption key unavailable');
  }
  return { ring, fallbackKey };
}

/**
 * Encrypts an MCP server credential bound via AES-256-GCM AAD to owner, server ID,
 * canonical endpoint URL, auth kind, and normalized auth header name.
 * Fails closed when no encryption key is configured; never stores plaintext.
 */
export function sealMcpCredential(
  binding: McpCredentialBinding,
  secret: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!secret || binding.authKind === 'none') {
    throw new Error('cannot seal empty or anonymous mcp credential');
  }
  const { ring, fallbackKey } = loadEncryptionMaterial(env);
  // Using 'trailing-tag' for legacy fallback ensures domain-prefixed AAD even when unversioned.
  return sealEnvelope(
    MCP_CREDENTIAL_DOMAIN,
    aadParts(binding),
    secret,
    { key: fallbackKey, layout: 'trailing-tag' },
    ring,
  );
}

/**
 * Decrypts and authenticates an MCP server credential against the exact current binding.
 * Any change to owner, server ID, endpoint URL, auth kind, or header name fails authentication.
 */
export function openMcpCredential(
  binding: McpCredentialBinding,
  ciphertext: string,
  env: NodeJS.ProcessEnv = process.env,
): string {
  if (!ciphertext || binding.authKind === 'none') {
    throw new Error('cannot open empty or anonymous mcp credential');
  }
  const { ring, fallbackKey } = loadEncryptionMaterial(env);
  return openEnvelope(
    MCP_CREDENTIAL_DOMAIN,
    aadParts(binding),
    ciphertext,
    { key: fallbackKey, layout: 'trailing-tag' },
    ring,
  );
}
