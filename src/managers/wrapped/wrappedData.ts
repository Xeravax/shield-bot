import { LeaveOfAbsenceStatus, PlannedEventStatus } from "../../generated/prisma/client.js";
import { bot, prisma } from "../../main.js";
import { eventTypeLabel, resolveEventType } from "../events/eventType.js";
import {
  computeWrapped,
  resolveSquadName,
  type WrappedRaw,
  type WrappedSummary,
} from "./wrappedStats.js";

const DAY_MS = 86_400_000;

/** Earliest year a Wrapped can be requested for (patrol tracking began 2025). */
export const WRAPPED_MIN_YEAR = 2025;

export function yearBounds(year: number): { start: Date; end: Date } {
  return {
    start: new Date(Date.UTC(year, 0, 1)),
    end: new Date(Date.UTC(year + 1, 0, 1)),
  };
}

const LOA_TAKEN_STATUSES: LeaveOfAbsenceStatus[] = [
  LeaveOfAbsenceStatus.APPROVED,
  LeaveOfAbsenceStatus.ACTIVE,
  LeaveOfAbsenceStatus.ENDED_EARLY,
  LeaveOfAbsenceStatus.EXPIRED,
];

/** Load everything the bot knows about one member's year in one guild. */
export async function loadWrappedRaw(
  guildId: string,
  userId: string,
  year: number,
): Promise<WrappedRaw> {
  const { start, end } = yearBounds(year);
  const inYear = { gte: start, lt: end };

  const [
    monthlyRows,
    prevYearAgg,
    guildTotals,
    memberships,
    attendanceHosted,
    attendanceCohosted,
    attendanceStaffed,
    plannedHosted,
    plannedCohosted,
    ranks,
    loas,
    firstRow,
  ] = await Promise.all([
    prisma.voicePatrolMonthlyTime.findMany({
      where: { guildId, userId, year },
      select: { month: true, totalMs: true },
    }),
    prisma.voicePatrolMonthlyTime.aggregate({
      where: { guildId, userId, year: year - 1 },
      _sum: { totalMs: true },
    }),
    prisma.voicePatrolMonthlyTime.groupBy({
      by: ["userId"],
      where: { guildId, year },
      _sum: { totalMs: true },
    }),
    prisma.squadMember.findMany({
      where: { user: { discordId: userId }, squad: { event: { date: inYear } } },
      select: {
        squadId: true,
        isLead: true,
        isLate: true,
        hasLeft: true,
        squad: { select: { name: true, eventId: true, event: { select: { date: true } } } },
      },
    }),
    prisma.attendanceEvent.count({ where: { host: { discordId: userId }, date: inYear } }),
    prisma.attendanceEvent.count({ where: { cohost: { discordId: userId }, date: inYear } }),
    prisma.attendanceStaff.count({
      where: { user: { discordId: userId }, event: { date: inYear } },
    }),
    prisma.plannedEvent.findMany({
      where: {
        guildId,
        hostId: userId,
        status: PlannedEventStatus.APPROVED,
        startTime: inYear,
      },
      select: { title: true, duty: true, eventType: true },
    }),
    prisma.plannedEvent.count({
      where: {
        guildId,
        coHostId: userId,
        status: PlannedEventStatus.APPROVED,
        startTime: inYear,
      },
    }),
    prisma.voicePatrolRoleObtainedAt.findMany({
      where: { guildId, userId, obtainedAt: inYear },
      orderBy: { obtainedAt: "asc" },
      select: { roleId: true },
    }),
    prisma.leaveOfAbsence.findMany({
      where: {
        guildId,
        user: { discordId: userId },
        status: { in: LOA_TAKEN_STATUSES },
        startDate: { lt: end },
        endDate: { gte: start },
      },
      select: { startDate: true, endDate: true, endedEarlyAt: true },
    }),
    prisma.voicePatrolMonthlyTime.findFirst({
      where: { guildId, userId, totalMs: { gt: 0 } },
      orderBy: [{ year: "asc" }, { month: "asc" }],
      select: { year: true },
    }),
  ]);

  const monthlyMs = new Array<number>(12).fill(0);
  for (const row of monthlyRows) {
    if (row.month >= 1 && row.month <= 12) {
      monthlyMs[row.month - 1] += Number(row.totalMs);
    }
  }

  // Squadmates: everyone else who shared a squad with this user this year.
  const squadIds = [...new Set(memberships.map((m) => m.squadId))];
  const squadmateCounts = new Map<string, number>();
  if (squadIds.length > 0) {
    const mates = await prisma.squadMember.findMany({
      where: { squadId: { in: squadIds }, user: { discordId: { not: userId } } },
      select: { squadId: true, user: { select: { discordId: true } } },
    });
    const seen = new Set<string>();
    for (const mate of mates) {
      const key = `${mate.squadId}:${mate.user.discordId}`;
      if (seen.has(key)) {continue;}
      seen.add(key);
      squadmateCounts.set(mate.user.discordId, (squadmateCounts.get(mate.user.discordId) ?? 0) + 1);
    }
  }

  let loaDays = 0;
  for (const loa of loas) {
    const s = Math.max(loa.startDate.getTime(), start.getTime());
    const actualEnd = loa.endedEarlyAt && loa.endedEarlyAt < loa.endDate ? loa.endedEarlyAt : loa.endDate;
    const e = Math.min(actualEnd.getTime(), end.getTime());
    if (e > s) {loaDays += Math.ceil((e - s) / DAY_MS);}
  }

  return {
    year,
    userId,
    monthlyMs,
    previousYearMs: Number(prevYearAgg._sum.totalMs ?? 0),
    guildYearTotals: guildTotals.map((g) => ({
      userId: g.userId,
      totalMs: Number(g._sum.totalMs ?? 0),
    })),
    attendance: memberships.map((m) => ({
      eventId: m.squad.eventId,
      date: m.squad.event.date,
      squadName: resolveSquadName(m.squad.name, (id) => {
        const channel = bot.channels.cache.get(id);
        return channel && "name" in channel ? channel.name : null;
      }),
      isLead: m.isLead,
      isLate: m.isLate,
      hasLeft: m.hasLeft,
    })),
    squadmateCounts,
    attendanceHosted,
    attendanceCohosted,
    attendanceStaffed,
    plannedHostedTypes: plannedHosted.map((e) => eventTypeLabel(resolveEventType(e))),
    plannedCohosted,
    ranksEarned: ranks.map((r) => r.roleId),
    loaCount: loas.length,
    loaDays,
    firstPatrolYear: firstRow?.year ?? null,
  };
}

export async function loadWrapped(
  guildId: string,
  userId: string,
  year: number,
): Promise<WrappedSummary> {
  return computeWrapped(await loadWrappedRaw(guildId, userId, year));
}
