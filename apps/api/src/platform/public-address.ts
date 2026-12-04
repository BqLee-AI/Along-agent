import { isIP } from 'node:net';

/** Conservative public-unicast allowlist; mapped, reserved and transition IPv6 are denied. */
export function isPublicAddress(address: string): boolean {
  const family = isIP(address);
  if (family === 4) {
    const [a, b, c] = address.split('.').map(Number) as [number, number, number];
    return !(
      a === 0 ||
      a === 10 ||
      a === 127 ||
      a >= 224 ||
      (a === 100 && b >= 64 && b <= 127) ||
      (a === 169 && b === 254) ||
      (a === 172 && b >= 16 && b <= 31) ||
      (a === 192 && (b === 168 || b === 0 || (b === 88 && c === 99))) ||
      (a === 198 && (b === 18 || b === 19 || (b === 51 && c === 100))) ||
      (a === 203 && b === 0 && c === 113)
    );
  }
  if (family !== 6 || address.includes('%') || address.includes('.')) return false;
  // Exclude non-global, documentation, protocol-assignment and transition ranges.
  const canonical = new URL(`http://[${address}]/`).hostname.slice(1, -1).toLowerCase();
  const parts = canonical.split(':');
  const first = parseInt(parts[0] || '0', 16);
  const second = parseInt(parts[1] || '0', 16);
  return (
    first >= 0x2000 &&
    first < 0x3fff &&
    first !== 0x2002 &&
    !(first === 0x2001 && (second <= 0x1ff || second === 0xdb8))
  );
}
