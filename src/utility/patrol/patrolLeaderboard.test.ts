import { describe, expect, it } from "vitest";
import { splitByUtcDay, startOfUtcWeek } from "./patrolDays.js";
import { buildLeaderboard, weekLabel } from "./leaderboardPayload.js";

const at = (iso: string) => new Date(iso);
const HOUR = 3_600_000;

describe("splitByUtcDay", () => {
  it("keeps a session within one day whole", () => {
    expect(splitByUtcDay(at("2026-12-23T10:00:00Z"), at("2026-12-23T12:30:00Z"))).toEqual([
      { day: at("2026-12-23T00:00:00Z"), ms: 2.5 * HOUR },
    ]);
  });

  it("splits at midnight, also over New Year, without losing time", () => {
    const start = at("2026-12-30T23:00:00Z");
    const end = at("2027-01-01T02:00:00Z");
    const parts = splitByUtcDay(start, end);
    expect(parts.map((p) => p.day.toISOString().slice(0, 10))).toEqual(["2026-12-30", "2026-12-31", "2027-01-01"]);
    expect(parts.map((p) => p.ms / HOUR)).toEqual([1, 24, 2]);
    expect(parts.reduce((sum, p) => sum + p.ms, 0)).toBe(end.getTime() - start.getTime());
  });

  it("gives nothing for an empty or reversed range", () => {
    const t = at("2026-12-23T10:00:00Z");
    expect(splitByUtcDay(t, t)).toEqual([]);
    expect(splitByUtcDay(t, at("2026-12-23T09:00:00Z"))).toEqual([]);
  });
});

describe("startOfUtcWeek", () => {
  it.each([
    ["2026-12-21T00:00:00Z", "2026-12-21"], // Monday itself
    ["2026-12-23T15:00:00Z", "2026-12-21"],
    ["2026-12-27T23:59:59Z", "2026-12-21"], // Sunday still belongs to it
    ["2027-01-01T12:00:00Z", "2026-12-28"], // week that crosses the year
  ])("%s -> %s", (date, monday) => {
    expect(startOfUtcWeek(at(date)).toISOString().slice(0, 10)).toBe(monday);
  });
});

describe("buildLeaderboard", () => {
  const now = at("2026-12-23T15:00:00Z");
  const names = new Map([["1", "Alpha"], ["2", "x".repeat(50)], ["3", " \n "]]);

  it("labels the periods", () => {
    const board = buildLeaderboard(now, { week: [], month: [], year: [] }, names);
    expect([board.week.label, board.month.label, board.year.label]).toEqual(["21 Dec - 27 Dec", "December 2026", "2026"]);
    expect(weekLabel(at("2027-01-01T12:00:00Z"))).toBe("28 Dec - 3 Jan");
  });

  it("shows names and whole minutes, never Discord ids", () => {
    const rows = [
      { userId: "1", totalMs: BigInt(90 * 60_000 + 59_000) },
      { userId: "2", totalMs: 60_000 },
      { userId: "3", totalMs: 60_000 },
      { userId: "123456789012345678", totalMs: 60_000 },
      { userId: "1", totalMs: 59_000 }, // under a minute: left out
    ];
    const board = buildLeaderboard(now, { week: rows, month: [], year: [] }, names);
    expect(board.week.rows).toEqual([
      { n: "Alpha", m: 90 },
      { n: "x".repeat(32), m: 1 },
      { n: "Name unknown", m: 1 },
      { n: "Name unknown", m: 1 },
    ]);
    expect(JSON.stringify(board)).not.toContain("123456789012345678");
  });

  it("stops at ten", () => {
    const rows = Array.from({ length: 14 }, (_, i) => ({ userId: "1", totalMs: (20 - i) * 60_000 }));
    expect(buildLeaderboard(now, { week: [], month: rows, year: [] }, names).month.rows).toHaveLength(10);
  });
});
