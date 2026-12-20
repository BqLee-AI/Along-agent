import { createCipheriv, createDecipheriv, randomBytes } from 'node:crypto';
import { loadCredentialKeyring, type CredentialKeyring } from './keyring.js';

export const MAX_ENVELOPE_PREFIX = 68; // v1: + 64-character key ID + colon
const header = /^v1:([A-Za-z0-9_-]{1,64}):/;
type Parts = readonly string[];
interface LegacyFormat {
  key: Buffer;
  // Only the model-provider helper predates domain-prefixed AAD. Historical
  // Feishu receipts and snapshots put the tag last and already bind a domain.
  layout: 'credential' | 'trailing-tag';
}

export function needsReencryption(payload: string, activeKeyId: string): boolean {
  return !payload.startsWith(`v1:${activeKeyId}:`);
}

function aad(domain: string, parts: Parts, legacy?: LegacyFormat) {
  return Buffer.from(JSON.stringify(legacy?.layout === 'credential' ? parts : [domain, ...parts]));
}

export function sealEnvelope(
  domain: string,
  parts: Parts,
  plaintext: string,
  legacy: LegacyFormat,
  ring: CredentialKeyring | null = loadCredentialKeyring(),
): string {
  const key = ring ? ring.keys[ring.active]! : legacy.key;
  if (key.length !== 32) throw new Error('invalid credential encryption key');
  const iv = randomBytes(12);
  const cipher = createCipheriv('aes-256-gcm', key, iv);
  cipher.setAAD(aad(domain, parts, ring ? undefined : legacy));
  const data = cipher.update(plaintext, 'utf8');
  const tail = cipher.final();
  const tag = cipher.getAuthTag();
  const bytes = Buffer.concat(
    !ring && legacy.layout === 'trailing-tag' ? [iv, data, tail, tag] : [iv, tag, data, tail],
  );
  return (ring ? `v1:${ring.active}:` : '') + bytes.toString('base64');
}

export function openEnvelope(
  domain: string,
  parts: Parts,
  payload: string,
  legacy: LegacyFormat,
  ring: CredentialKeyring | null = loadCredentialKeyring(),
): string {
  const versioned = payload.startsWith('v1:');
  let encoded = payload;
  let key = legacy.key;
  if (versioned) {
    const match = header.exec(payload);
    if (!match || !ring || !Object.hasOwn(ring.keys, match[1]!))
      throw new Error('unknown credential key id');
    key = ring.keys[match[1]!]!;
    encoded = payload.slice(match[0].length);
  }
  const bytes = Buffer.from(encoded, 'base64');
  if (bytes.length < 28 || bytes.toString('base64') !== encoded)
    throw new Error('invalid credential ciphertext');
  const trailing = !versioned && legacy.layout === 'trailing-tag';
  const decipher = createDecipheriv('aes-256-gcm', key, bytes.subarray(0, 12));
  decipher.setAAD(aad(domain, parts, versioned ? undefined : legacy));
  decipher.setAuthTag(trailing ? bytes.subarray(-16) : bytes.subarray(12, 28));
  return (
    decipher.update(trailing ? bytes.subarray(12, -16) : bytes.subarray(28), undefined, 'utf8') +
    decipher.final('utf8')
  );
}
