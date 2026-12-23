import { createHash } from 'node:crypto';
import { canonicalJson as serializeCanonicalJson } from '../../../platform/canonical-json.js';

const HASH_DOMAIN = 'along/tool-args/v1\0';

export const canonicalJson = (value: unknown) =>
  serializeCanonicalJson(value, 'tool arguments must be JSON');

// JSON identity is computed before tool schemas supply defaults. Nothing here
// trims strings, normalizes Unicode, or persists the original arguments.
export function digestInvocationArgs(args: unknown): { argsHash: string; argsBytes: number } {
  const canonical = canonicalJson(args);
  return {
    argsHash: createHash('sha256').update(HASH_DOMAIN).update(canonical).digest('hex'),
    argsBytes: Buffer.byteLength(canonical, 'utf8'),
  };
}
