/**
 * S.H.I.E.L.D. Wrapped — pure stat computation (no Discord / Prisma access).
 * All periods are UTC calendar years, matching VoicePatrolMonthlyTime.
 */

export const MONTH_SHORT = [
  "Jan", "Feb", "Mar", "Apr", "May", "Jun",
  "Jul", "Aug", "Sep", "Oct", "Nov", "Dec",
] as const;

export const MONTH_LONG = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
] as const;

const HOUR_MS = 3_600_000;

export type WrappedAttendance = {
  eventId: number;
  date: Date;
  squadName: string;
  isLead: boolean;
  isLate: boolean;
  hasLeft: boolean;
};

export type WrappedRaw = {
  year: number;
  userId: string;
  /** 12 entries, index 0 = January (UTC). */
  monthlyMs: number[];
  previousYearMs: number;
  /** Year totals for every patroller in the guild (including this user). */
  guildYearTotals: { userId: string; totalMs: number }[];
  attendance: WrappedAttendance[];
  /** Discord ID → number of shared squads this year. */
  squadmateCounts: Map<string, number>;
  attendanceHosted: number;
  attendanceCohosted: number;
  attendanceStaffed: number;
  /** Event type labels of approved planned events hosted this year. */
  plannedHostedTypes: string[];
  plannedCohosted: number;
  /** Role IDs of ranks obtained this year (oldest first). */
  ranksEarned: string[];
  loaCount: number;
  loaDays: number;
  /** Earliest year with any patrol time on record, or null. */
  firstPatrolYear: number | null;
};

export type WrappedPersona = {
  key: string;
  title: string;
  blurb: string;
};

export type WrappedSummary = {
  year: number;
  userId: string;
  totalMs: number;
  totalHours: number;
  monthlyMs: number[];
  bestMonth: { index: number; ms: number } | null;
  activeMonths: number;
  longestStreak: number;
  yoyPercent: number | null;
  rank: number | null;
  patrollerCount: number;
  topPercent: number | null;
  eventsAttended: number;
  leadCount: number;
  lateCount: number;
  favoriteSquad: { name: string; count: number } | null;
  distinctSquads: number;
  busiestEventMonth: { index: number; count: number } | null;
  topPartners: { userId: string; count: number }[];
  hosted: number;
  cohosted: number;
  staffed: number;
  plannedByType: { label: string; count: number }[];
  ranksEarned: string[];
  loaCount: number;
  loaDays: number;
  veteranYears: number | null;
  persona: WrappedPersona;
  hasActivity: boolean;
};

export function msToHours(ms: number): number {
  return ms / HOUR_MS;
}

export function formatHours(ms: number): string {
  const h = msToHours(ms);
  if (h >= 100) {return `${Math.round(h).toLocaleString("en-US")}h`;}
  if (h >= 10) {return `${h.toFixed(1)}h`;}
  if (h > 0 && h < 1) {return `${Math.round(ms / 60_000)}m`;}
  return `${h.toFixed(1)}h`;
}

function argmax(values: number[]): number {
  let best = -1;
  let bestVal = 0;
  values.forEach((v, i) => {
    if (v > bestVal) {
      best = i;
      bestVal = v;
    }
  });
  return best;
}

export function longestActiveStreak(monthlyMs: number[]): number {
  let best = 0;
  let current = 0;
  for (const ms of monthlyMs) {
    current = ms > 0 ? current + 1 : 0;
    best = Math.max(best, current);
  }
  return best;
}

/** 1-based competition rank (ties share the better position). Null if the user has no time. */
export function computeRank(
  totals: { userId: string; totalMs: number }[],
  userId: string,
): { rank: number | null; patrollerCount: number } {
  const active = totals.filter((t) => t.totalMs > 0);
  const mine = active.find((t) => t.userId === userId);
  if (!mine) {return { rank: null, patrollerCount: active.length };}
  const ahead = active.filter((t) => t.totalMs > mine.totalMs).length;
  return { rank: ahead + 1, patrollerCount: active.length };
}

export function topPercentFor(rank: number, count: number): number {
  if (count <= 0) {return 100;}
  return Math.max(1, Math.ceil((rank / count) * 100));
}

export function pickPersona(s: Omit<WrappedSummary, "persona">): WrappedPersona {
  const hours = msToHours(s.totalMs);
  const bestShare = s.bestMonth && s.totalMs > 0 ? s.bestMonth.ms / s.totalMs : 0;

  if (!s.hasActivity) {
    return {
      key: "recruit",
      title: "The Quiet Recruit",
      blurb: "Your file is mostly blank. Next year is a fresh mission.",
    };
  }
  if (s.topPercent !== null && s.topPercent <= 5 && hours >= 50) {
    return {
      key: "sentinel",
      title: "The Sentinel",
      blurb: "Always on watch. Few agents logged more time than you.",
    };
  }
  const plannedTotal = s.plannedByType.reduce((a, b) => a + b.count, 0);
  // Planned events usually become attendance events too, so take the larger count rather than summing.
  if (Math.max(s.hosted, plannedTotal) + s.cohosted >= 5) {
    return {
      key: "organizer",
      title: "The Organizer",
      blurb: "You didn't just show up to operations, you ran them.",
    };
  }
  if (s.leadCount >= 5) {
    return {
      key: "leader",
      title: "The Squad Leader",
      blurb: "When a squad needed someone in front, it was you.",
    };
  }
  if (s.longestStreak >= 6) {
    return {
      key: "steady",
      title: "The Steady Hand",
      blurb: `${s.longestStreak} months in a row on patrol. Reliability is a superpower.`,
    };
  }
  if (s.eventsAttended >= 10 && s.topPartners.length >= 3) {
    return {
      key: "teamplayer",
      title: "The Team Player",
      blurb: "Many squads, many partners. You make every team better.",
    };
  }
  if (bestShare >= 0.5 && hours >= 5) {
    return {
      key: "surge",
      title: "The Surge",
      blurb: "When you deploy, you deploy hard: most of your year came in one month.",
    };
  }
  return {
    key: "field",
    title: "The Field Agent",
    blurb: "Boots on the ground. Every hour counts toward a safer VRChat.",
  };
}

export function computeWrapped(raw: WrappedRaw): WrappedSummary {
  const monthlyMs = Array.from({ length: 12 }, (_, i) => Math.max(0, raw.monthlyMs[i] ?? 0));
  const totalMs = monthlyMs.reduce((a, b) => a + b, 0);
  const bestIdx = argmax(monthlyMs);

  const yoyPercent =
    raw.previousYearMs > 0
      ? Math.round(((totalMs - raw.previousYearMs) / raw.previousYearMs) * 100)
      : null;

  const { rank, patrollerCount } = computeRank(raw.guildYearTotals, raw.userId);

  // Attendance: one row per squad membership; dedupe events.
  const eventIds = new Set<number>();
  const squadCounts = new Map<string, number>();
  const eventsPerMonth = new Array<number>(12).fill(0);
  const seenEventMonth = new Set<number>();
  let leadCount = 0;
  let lateCount = 0;
  for (const a of raw.attendance) {
    eventIds.add(a.eventId);
    const name = a.squadName.trim();
    if (name) {squadCounts.set(name, (squadCounts.get(name) ?? 0) + 1);}
    if (a.isLead) {leadCount++;}
    if (a.isLate) {lateCount++;}
    if (!seenEventMonth.has(a.eventId)) {
      seenEventMonth.add(a.eventId);
      eventsPerMonth[a.date.getUTCMonth()]++;
    }
  }
  const favorite = [...squadCounts.entries()].sort(
    (a, b) => b[1] - a[1] || a[0].localeCompare(b[0]),
  )[0];
  const busiestIdx = argmax(eventsPerMonth);

  const topPartners = [...raw.squadmateCounts.entries()]
    .filter(([id, c]) => id !== raw.userId && c > 0)
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .slice(0, 3)
    .map(([userId, count]) => ({ userId, count }));

  const typeCounts = new Map<string, number>();
  for (const t of raw.plannedHostedTypes) {
    typeCounts.set(t, (typeCounts.get(t) ?? 0) + 1);
  }
  const plannedByType = [...typeCounts.entries()]
    .sort((a, b) => b[1] - a[1] || a[0].localeCompare(b[0]))
    .map(([label, count]) => ({ label, count }));

  const hosted = raw.attendanceHosted;
  const hasActivity =
    totalMs > 0 ||
    eventIds.size > 0 ||
    hosted + raw.attendanceCohosted + raw.plannedHostedTypes.length > 0;

  const base: Omit<WrappedSummary, "persona"> = {
    year: raw.year,
    userId: raw.userId,
    totalMs,
    totalHours: msToHours(totalMs),
    monthlyMs,
    bestMonth: bestIdx >= 0 ? { index: bestIdx, ms: monthlyMs[bestIdx] } : null,
    activeMonths: monthlyMs.filter((m) => m > 0).length,
    longestStreak: longestActiveStreak(monthlyMs),
    yoyPercent,
    rank,
    patrollerCount,
    topPercent: rank !== null ? topPercentFor(rank, patrollerCount) : null,
    eventsAttended: eventIds.size,
    leadCount,
    lateCount,
    favoriteSquad: favorite ? { name: favorite[0], count: favorite[1] } : null,
    distinctSquads: squadCounts.size,
    busiestEventMonth:
      busiestIdx >= 0 ? { index: busiestIdx, count: eventsPerMonth[busiestIdx] } : null,
    topPartners,
    hosted,
    cohosted: Math.max(raw.attendanceCohosted, raw.plannedCohosted),
    staffed: raw.attendanceStaffed,
    plannedByType,
    ranksEarned: raw.ranksEarned,
    loaCount: raw.loaCount,
    loaDays: raw.loaDays,
    veteranYears:
      raw.firstPatrolYear !== null && raw.firstPatrolYear < raw.year
        ? raw.year - raw.firstPatrolYear
        : null,
    hasActivity,
  };

  return { ...base, persona: pickPersona(base) };
}

/** Text bar chart for embeds: one row per month. */
export function monthlyBarChart(monthlyMs: number[], width = 14): string {
  const max = Math.max(...monthlyMs, 0);
  return monthlyMs
    .map((ms, i) => {
      const filled = max > 0 ? Math.round((ms / max) * width) : 0;
      const bar = "█".repeat(filled) + "░".repeat(width - filled);
      return `${MONTH_SHORT[i]} ${bar} ${ms > 0 ? formatHours(ms) : "—"}`;
    })
    .join("\n");
}

/** Fun equivalents for a duration. */
export function hourEquivalents(ms: number): string[] {
  const hours = msToHours(ms);
  const out: string[] = [];
  if (hours >= 24) {out.push(`**${(hours / 24).toFixed(1)}** full days on duty`);}
  const films = Math.floor(hours / 2);
  if (films >= 1) {out.push(`enough to watch **${films}** feature films`);}
  const shifts = Math.floor(hours / 8);
  if (shifts >= 1) {out.push(`**${shifts}** eight-hour shifts`);}
  return out;
}

const SNOWFLAKE_RE = /^\d{17,20}$/;

/**
 * Squads created by autofill are named after their voice channel ID.
 * Turn those into the channel's name; keep hand-typed names as they are.
 */
export function resolveSquadName(
  name: string,
  channelName: (id: string) => string | null | undefined,
): string {
  const trimmed = name.trim();
  if (!SNOWFLAKE_RE.test(trimmed)) {
    return trimmed;
  }
  return channelName(trimmed)?.trim() || "Retired squad channel";
}

/** Holiday theming runs through December and the first week of January. */
export function isFestiveSeason(now: Date = new Date()): boolean {
  const month = now.getUTCMonth();
  return month === 11 || (month === 0 && now.getUTCDate() <= 7);
}
