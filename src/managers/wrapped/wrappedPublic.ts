import {
  formatHours,
  hourEquivalents,
  MONTH_LONG,
  type WrappedSummary,
} from "./wrappedStats.js";

/**
 * Public-safe projection of a Wrapped for the shareable web page.
 * Leaves out other members' identities (partners) and leave-of-absence details.
 */
export type WrappedPublicView = {
  year: number;
  agent: { name: string; avatarUrl: string | null };
  org: string;
  /** Holiday theme on the web page. */
  festive: boolean;
  hasActivity: boolean;
  hours: {
    total: number;
    label: string;
    equivalents: string[];
    yoyPercent: number | null;
    monthly: number[];
    bestMonth: string | null;
    bestMonthLabel: string | null;
    activeMonths: number;
    longestStreak: number;
  };
  rank: { position: number; of: number; topPercent: number } | null;
  events: {
    attended: number;
    favoriteSquad: { name: string; count: number } | null;
    distinctSquads: number;
    leads: number;
    busiestMonth: string | null;
    onTimePercent: number | null;
    partnerCount: number;
  };
  hosting: {
    hosted: number;
    cohosted: number;
    staffed: number;
    planned: { label: string; count: number }[];
  };
  milestones: { ranks: string[]; yearsOnLogs: number | null };
  persona: { key: string; title: string; blurb: string };
};

/** Strip Discord markdown so the web page shows plain text. */
function plain(text: string): string {
  return text.replace(/\*\*/g, "");
}

export function buildWrappedPublicView(
  s: WrappedSummary,
  input: {
    agentName: string;
    avatarUrl: string | null;
    org: string;
    roleNames: string[];
    partnerCount: number;
    festive?: boolean;
  },
): WrappedPublicView {
  const onTimePercent =
    s.eventsAttended >= 3
      ? Math.round(
          ((s.eventsAttended - Math.min(s.lateCount, s.eventsAttended)) / s.eventsAttended) * 100,
        )
      : null;

  return {
    year: s.year,
    agent: { name: input.agentName, avatarUrl: input.avatarUrl },
    org: input.org,
    festive: input.festive ?? false,
    hasActivity: s.hasActivity,
    hours: {
      total: Math.round(s.totalHours * 10) / 10,
      label: formatHours(s.totalMs),
      equivalents: hourEquivalents(s.totalMs).map(plain),
      yoyPercent: s.yoyPercent,
      monthly: s.monthlyMs.map((ms) => Math.round((ms / 3_600_000) * 10) / 10),
      bestMonth: s.bestMonth ? MONTH_LONG[s.bestMonth.index] : null,
      bestMonthLabel: s.bestMonth ? formatHours(s.bestMonth.ms) : null,
      activeMonths: s.activeMonths,
      longestStreak: s.longestStreak,
    },
    rank:
      s.rank !== null && s.topPercent !== null
        ? { position: s.rank, of: s.patrollerCount, topPercent: s.topPercent }
        : null,
    events: {
      attended: s.eventsAttended,
      favoriteSquad: s.favoriteSquad,
      distinctSquads: s.distinctSquads,
      leads: s.leadCount,
      busiestMonth:
        s.busiestEventMonth && s.busiestEventMonth.count > 1
          ? MONTH_LONG[s.busiestEventMonth.index]
          : null,
      onTimePercent,
      partnerCount: input.partnerCount,
    },
    hosting: {
      hosted: s.hosted,
      cohosted: s.cohosted,
      staffed: s.staffed,
      planned: s.plannedByType,
    },
    milestones: { ranks: input.roleNames, yearsOnLogs: s.veteranYears !== null ? s.veteranYears + 1 : null },
    persona: s.persona,
  };
}

/** One-line description for link previews (Open Graph). */
export function wrappedPreviewDescription(v: WrappedPublicView): string {
  if (!v.hasActivity) {
    return `${v.agent.name}'s S.H.I.E.L.D. Wrapped ${v.year}.`;
  }
  const parts = [`${v.hours.label} on patrol`];
  if (v.rank) {parts.push(`Top ${v.rank.topPercent}%`);}
  if (v.events.attended > 0) {parts.push(`${v.events.attended} operations`);}
  return `${parts.join(" · ")} · ${v.persona.title}`;
}
