const SHANGHAI_OFFSET_MS = 8 * 60 * 60 * 1000;

export interface FutureShanghaiTarget {
  year: number;
  month: number;
  day: number;
  wallDate: string;
  wallTime: string;
  wallIso: string;
  chineseDate: string;
  fireAtUtcIso: string;
  fireAtUtcSecond: string;
}

/**
 * Derive a short-horizon future Asia/Shanghai wall target from `now` so tests
 * satisfy both the real PostgreSQL future-time gate and fixture-v1 tzdb coverage
 * (2026-01-01 through 2028-01-01) across year boundaries such as 2026-12-31 / 2027-01-01.
 */
export function futureShanghaiWallTarget(
  now: Date,
  daysAhead: number,
  hour: number,
  minute: number,
): FutureShanghaiTarget {
  const shanghaiNow = new Date(now.getTime() + SHANGHAI_OFFSET_MS);
  const target = new Date(
    Date.UTC(
      shanghaiNow.getUTCFullYear(),
      shanghaiNow.getUTCMonth(),
      shanghaiNow.getUTCDate() + daysAhead,
      hour,
      minute,
      0,
      0,
    ),
  );
  const year = target.getUTCFullYear();
  const month = target.getUTCMonth() + 1;
  const day = target.getUTCDate();
  const pad = (n: number) => String(n).padStart(2, '0');
  const wallDate = `${year}-${pad(month)}-${pad(day)}`;
  const hhmm = `${pad(hour)}:${pad(minute)}`;
  const wallTime = `${wallDate} ${hhmm}`;
  const wallIso = `${wallDate}T${hhmm}:00`;
  const utcDate = new Date(target.getTime() - SHANGHAI_OFFSET_MS);
  const fireAtUtcIso = utcDate.toISOString();
  const fireAtUtcSecond = fireAtUtcIso.replace('.000Z', 'Z');
  return {
    year,
    month,
    day,
    wallDate,
    wallTime,
    wallIso,
    chineseDate: `${year}年${month}月${day}日`,
    fireAtUtcIso,
    fireAtUtcSecond,
  };
}
