const localTime = new Intl.DateTimeFormat('zh-CN', { dateStyle: 'medium', timeStyle: 'short' });

/** Display a recorded instant in the device time zone, not a scheduling rule. */
export function formatLocalTime(value: string): string | null {
  const instant = Date.parse(value);
  return Number.isFinite(instant) ? localTime.format(instant) : null;
}
