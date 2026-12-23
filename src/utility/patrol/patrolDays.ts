/** UTC day helpers for the daily patrol totals (used by the weekly leaderboard). */

const DAY_MS = 24 * 60 * 60 * 1000;

export type DaySegment = { day: Date; ms: number };

export function startOfUtcDay(date: Date): Date {
  return new Date(Date.UTC(date.getUTCFullYear(), date.getUTCMonth(), date.getUTCDate()));
}

/** Monday 00:00 UTC of the week that contains `date`. */
export function startOfUtcWeek(date: Date): Date {
  const day = startOfUtcDay(date);
  const sinceMonday = (day.getUTCDay() + 6) % 7;
  return new Date(day.getTime() - sinceMonday * DAY_MS);
}

/** Splits [startedAt, endedAt) at every UTC midnight. Empty when the range is empty. */
export function splitByUtcDay(startedAt: Date, endedAt: Date): DaySegment[] {
  const segments: DaySegment[] = [];
  const end = endedAt.getTime();
  let current = startedAt.getTime();
  while (current < end) {
    const day = startOfUtcDay(new Date(current));
    const next = Math.min(end, day.getTime() + DAY_MS);
    segments.push({ day, ms: next - current });
    current = next;
  }
  return segments;
}
