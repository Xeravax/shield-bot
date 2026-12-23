import { startOfUtcWeek } from "./patrolDays.js";

export const LEADERBOARD_SIZE = 10;
const NAME_LENGTH = 32;

type Row = { userId: string; totalMs: bigint | number };

export type LeaderboardPeriod = {
  label: string;
  /** n = name, m = whole minutes. Discord ids are never part of this. */
  rows: Array<{ n: string; m: number }>;
};

export type LeaderboardPayload = {
  v: 1;
  generatedAt: number;
  week: LeaderboardPeriod;
  month: LeaderboardPeriod;
  year: LeaderboardPeriod;
};

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

export function weekLabel(now: Date): string {
  const start = startOfUtcWeek(now);
  const end = new Date(start.getTime() + 6 * 24 * 60 * 60 * 1000);
  const short = (d: Date) => `${d.getUTCDate()} ${(MONTHS[d.getUTCMonth()] ?? "").slice(0, 3)}`;
  return `${short(start)} - ${short(end)}`;
}

function cleanName(name: string | undefined): string {
  // eslint-disable-next-line no-control-regex
  const clean = (name ?? "").replace(/[\u0000-\u001f\u007f]/g, " ").trim();
  return [...clean].slice(0, NAME_LENGTH).join("") || "Name unknown";
}

function toRows(rows: Row[], names: Map<string, string>): LeaderboardPeriod["rows"] {
  return rows
    .map((row) => ({ n: cleanName(names.get(row.userId)), m: Math.floor(Number(row.totalMs) / 60_000) }))
    .filter((row) => row.m > 0)
    .slice(0, LEADERBOARD_SIZE);
}

export function buildLeaderboard(
  now: Date,
  tops: { week: Row[]; month: Row[]; year: Row[] },
  names: Map<string, string>,
): LeaderboardPayload {
  const year = now.getUTCFullYear();
  return {
    v: 1,
    generatedAt: Math.floor(now.getTime() / 1000),
    week: { label: weekLabel(now), rows: toRows(tops.week, names) },
    month: { label: `${MONTHS[now.getUTCMonth()]} ${year}`, rows: toRows(tops.month, names) },
    year: { label: String(year), rows: toRows(tops.year, names) },
  };
}
