import { createHmac, randomBytes, timingSafeEqual } from 'node:crypto';

// Identity crypto (issue #27): HMAC session tokens, CSRF derivation, opaque
// auth_email handles. Secrets never leave this module; only hashes persist.

function requireSecret(): string {
  const secret = process.env.BETTER_AUTH_SECRET;
  if (!secret) throw new Error('BETTER_AUTH_SECRET is required');
  return secret;
}

function verificationSecrets(secret?: string): string[] {
  if (secret !== undefined) return [secret];
  const active = requireSecret();
  const previous = process.env.BETTER_AUTH_PREVIOUS_SECRETS;
  if (!previous) return [active];
  return [
    ...new Set([
      active,
      ...previous
        .split(',')
        .map((key) => key.trim())
        .filter(Boolean),
    ]),
  ];
}

function lookupSecret(secret?: string): string {
  return secret ?? (process.env.AUTH_EMAIL_LOOKUP_SECRET || requireSecret());
}

// Session token presented to the client (cookie value). Stored as
// sha256 HMAC in sessions.token_hash; never persisted in plaintext.
export function newSessionToken(): string {
  return randomBytes(32).toString('base64url');
}

export function hashSessionToken(token: string, secret?: string): string {
  const key = secret ?? requireSecret();
  return createHmac('sha256', key).update(`session:${token}`, 'utf8').digest('hex');
}

// Lookup may resolve a session persisted before rotation; writes always hash
// with the active secret (the persisted HMAC cannot itself be re-keyed).
export function hashSessionTokenCandidates(token: string, secret?: string): string[] {
  return verificationSecrets(secret).map((key) => hashSessionToken(token, key));
}

// Opaque auth_email handle: keep the original lookup secret stable across
// rotations because the plaintext login identifier is never stored.
export function deriveAuthEmail(identifier: string, secret?: string): string {
  const key = lookupSecret(secret);
  const normalized = identifier.trim().toLowerCase();
  const digest = createHmac('sha256', key).update(`email:${normalized}`, 'utf8').digest('hex');
  return `${digest}@local.invalid`;
}

export function deriveEmailHash(identifier: string, secret?: string): string | null {
  const normalized = identifier.trim();
  if (!/^[^\s@]+@[^\s@]+\.[^\s@]+$/.test(normalized)) return null;
  const key = lookupSecret(secret);
  return createHmac('sha256', key)
    .update(`email:${normalized.toLowerCase()}`, 'utf8')
    .digest('hex');
}

// CSRF token bound to the session id: HMAC(sessionId), verified
// timing-safe. Stateless: no extra column.
export function deriveCsrfToken(sessionId: string, secret?: string): string {
  const key = secret ?? requireSecret();
  return createHmac('sha256', key).update(`csrf:${sessionId}`, 'utf8').digest('hex');
}

export function verifyCsrfToken(sessionId: string, presented: string, secret?: string): boolean {
  const actual = Buffer.from(presented, 'utf8');
  if (actual.length !== 64) return false;
  return verificationSecrets(secret).some((key) =>
    timingSafeEqual(Buffer.from(deriveCsrfToken(sessionId, key), 'utf8'), actual),
  );
}

// Signed session cookie value (issue #27): Better Auth signs the session
// cookie as `<token>.<base64 HMAC-SHA256(secret, token)>` (see better-call
// serializeSignedCookie/getSignedCookie). The seed CLI mints the same shape
// so the resolver and `auth.api.getSession` share one chain; the resolver
// verifies the signature before hashing the token for the DB lookup.
export function signSessionCookieValue(token: string, secret?: string): string {
  const key = secret ?? requireSecret();
  const signature = createHmac('sha256', key).update(token, 'utf8').digest('base64');
  return `${token}.${signature}`;
}

export function verifySignedCookieValue(signed: string, secret?: string): string | null {
  const dot = signed.lastIndexOf('.');
  if (dot < 1) return null;
  const token = signed.slice(0, dot);
  const signature = signed.slice(dot + 1);
  if (signature.length !== 44 || !signature.endsWith('=')) return null;
  const actual = Buffer.from(signature, 'utf8');
  if (actual.length !== 44) return null;
  const valid = verificationSecrets(secret).some((key) =>
    timingSafeEqual(
      Buffer.from(createHmac('sha256', key).update(token, 'utf8').digest('base64'), 'utf8'),
      actual,
    ),
  );
  return valid ? token : null;
}
