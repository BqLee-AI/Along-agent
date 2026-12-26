/**
 * Pure string formatters for frozen wall-time and UTC ISO strings.
 * D2-compliant: zero `Date` or `Intl` usage, never converts across timezones.
 */
export function formatFrozenWallTime(wallTime: string): string {
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?/u.exec(wallTime.trim());
  if (!match) return wallTime;
  const [, date, hm, sec] = match;
  return sec && sec !== '00' ? `${date} ${hm}:${sec}` : `${date} ${hm}`;
}

export function formatFrozenUtc(iso: string): string {
  const trimmed = iso.trim();
  const match = /^(\d{4}-\d{2}-\d{2})T(\d{2}:\d{2})(?::(\d{2}))?/u.exec(trimmed);
  if (!match) return trimmed;
  const [, date, hm] = match;
  return `${date} ${hm} UTC`;
}

export function formatUtcOffset(offsetSeconds: number): string {
  const sign = offsetSeconds >= 0 ? '+' : '-';
  const abs = Math.abs(offsetSeconds);
  const hours = String(Math.floor(abs / 3600)).padStart(2, '0');
  const minutes = String(Math.floor((abs % 3600) / 60)).padStart(2, '0');
  return `UTC${sign}${hours}:${minutes}`;
}
