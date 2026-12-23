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
  month: LeaderboardPeriod;
  year: LeaderboardPeriod;
  /** Everything the bot ever counted. */
  total: LeaderboardPeriod;
};

const MONTHS = [
  "January", "February", "March", "April", "May", "June",
  "July", "August", "September", "October", "November", "December",
];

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
  tops: { month: Row[]; year: Row[]; total: Row[] },
  names: Map<string, string>,
): LeaderboardPayload {
  const year = now.getUTCFullYear();
  return {
    v: 1,
    generatedAt: Math.floor(now.getTime() / 1000),
    month: { label: `${MONTHS[now.getUTCMonth()]} ${year}`, rows: toRows(tops.month, names) },
    year: { label: String(year), rows: toRows(tops.year, names) },
    total: { label: "All time", rows: toRows(tops.total, names) },
  };
}

/** Where the leaderboard is published in the GitHub Pages repository. The world has this path in its fallback address. */
export function leaderboardFilePath(guildId: string): string {
  return `station/leaderboard/${guildId}.json`;
}

/** True when the published text shows the same lists; the time it was made does not count. */
export function sameLeaderboard(published: string, next: LeaderboardPayload): boolean {
  try {
    const old = JSON.parse(published) as LeaderboardPayload;
    return JSON.stringify({ ...old, generatedAt: 0 }) === JSON.stringify({ ...next, generatedAt: 0 });
  } catch {
    return false;
  }
}
