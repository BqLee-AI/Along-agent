import { closeSync, fstatSync, openSync, readSync } from 'node:fs';
import { z } from 'zod';

export interface CredentialKeyring {
  active: string;
  keys: Readonly<Record<string, Buffer>>;
}

const maxBytes = 65536;
const keyId = z.string().regex(/^[A-Za-z0-9_-]{1,64}$/);
const schema = z
  .object({ version: z.literal(1).optional(), active: keyId, keys: z.record(keyId, z.string()) })
  .strict();

export function parseBase64Key32(value: unknown): Buffer | null {
  if (typeof value !== 'string' || value.length !== 44) return null;
  const key = Buffer.from(value, 'base64');
  return key.length === 32 && key.toString('base64') === value ? key : null;
}

function invalid(): never {
  // JSON, filesystem and schema errors can include key material or local paths.
  throw new Error('credential keyring unavailable');
}

export function parseCredentialKeyring(value: unknown): CredentialKeyring {
  const parsed = schema.safeParse(value);
  if (!parsed.success) return invalid();
  const { active, keys: source } = parsed.data;
  const entries = Object.entries(source);
  if (!Object.hasOwn(source, active) || entries.length > 8) return invalid();
  // Distinct IDs must select distinct key material: the version header selects
  // the key, while the authenticated data binds the caller's domain and scope.
  const keys: Record<string, Buffer> = Object.create(null);
  const seen = new Set<string>();
  for (const [id, encoded] of entries) {
    const key = parseBase64Key32(encoded);
    if (!key || seen.has(encoded)) return invalid();
    seen.add(encoded);
    keys[id] = key;
  }
  return { active, keys };
}

/** Reject group/other permissions on POSIX; credential rings additionally require exact 0600. */
export function readPrivateKeyFile(path: string, requiredMode?: 0o600): string {
  const fd = openSync(path, 'r');
  try {
    const stat = fstatSync(fd);
    if (
      !stat.isFile() ||
      stat.size > maxBytes ||
      (process.platform !== 'win32' &&
        (requiredMode === undefined
          ? (stat.mode & 0o077) !== 0
          : (stat.mode & 0o7777) !== requiredMode))
    )
      throw new Error('invalid private keyfile');
    // One extra byte detects growth after fstat without reading an unbounded file.
    const bytes = Buffer.allocUnsafe(stat.size + 1);
    let length = 0;
    while (length < bytes.length) {
      const count = readSync(fd, bytes, length, bytes.length - length, null);
      if (!count) break;
      length += count;
    }
    if (length !== stat.size) throw new Error('private keyfile changed during read');
    return bytes.toString('utf8', 0, length);
  } finally {
    closeSync(fd);
  }
}

/** Only absence opts into legacy writes. Never downgrade a broken keyring. */
export function loadCredentialKeyring(
  env: NodeJS.ProcessEnv = process.env,
): CredentialKeyring | null {
  const { APP_CREDENTIAL_KEYRING_FILE: path, APP_CREDENTIAL_KEYRING_JSON: json } = env;
  if (path === undefined && json === undefined) return null;
  try {
    const text = path !== undefined ? readPrivateKeyFile(path, 0o600) : json!;
    if (Buffer.byteLength(text) > maxBytes) return invalid();
    return parseCredentialKeyring(JSON.parse(text));
  } catch {
    return invalid();
  }
}

export function activeCredentialKey(env: NodeJS.ProcessEnv = process.env): Buffer | null {
  const ring = loadCredentialKeyring(env);
  return ring ? ring.keys[ring.active]! : null;
}
