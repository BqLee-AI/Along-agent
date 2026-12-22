const units = ['B', 'KiB', 'MiB', 'GiB', 'TiB', 'PiB'] as const;
const sizeFormat = new Intl.NumberFormat('zh-CN', { maximumFractionDigits: 2 });

/** Format a byte count using binary IEC units (or `不限` for unlimited quotas). */
export function formatBytes(bytes: number | null): string {
  if (bytes === null) return '不限';
  let value = Math.max(0, bytes);
  let unit = 0;
  while (value >= 1024 && unit < units.length - 1) {
    value /= 1024;
    unit++;
  }
  return `${sizeFormat.format(value)} ${units[unit]}`;
}

export function quotaPercent(used: number, limit: number | null): number {
  if (limit === null) return 0;
  if (limit === 0) return used > 0 ? 100 : 0;
  return Math.min(100, (used / limit) * 100);
}
