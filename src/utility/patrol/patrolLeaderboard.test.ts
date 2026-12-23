import { describe, expect, it } from "vitest";
import { buildLeaderboard, sameLeaderboard } from "./leaderboardPayload.js";

const at = (iso: string) => new Date(iso);

describe("buildLeaderboard", () => {
  const now = at("2026-12-23T15:00:00Z");
  const names = new Map([["1", "Alpha"], ["2", "x".repeat(50)], ["3", " \n "]]);

  it("labels the periods", () => {
    const board = buildLeaderboard(now, { month: [], year: [], total: [] }, names);
    expect([board.month.label, board.year.label, board.total.label]).toEqual(["December 2026", "2026", "All time"]);
  });

  it("shows names and whole minutes, never Discord ids", () => {
    const rows = [
      { userId: "1", totalMs: BigInt(90 * 60_000 + 59_000) },
      { userId: "2", totalMs: 60_000 },
      { userId: "3", totalMs: 60_000 },
      { userId: "123456789012345678", totalMs: 60_000 },
      { userId: "1", totalMs: 59_000 }, // under a minute: left out
    ];
    const board = buildLeaderboard(now, { month: [], year: [], total: rows }, names);
    expect(board.total.rows).toEqual([
      { n: "Alpha", m: 90 },
      { n: "x".repeat(32), m: 1 },
      { n: "Name unknown", m: 1 },
      { n: "Name unknown", m: 1 },
    ]);
    expect(JSON.stringify(board)).not.toContain("123456789012345678");
  });

  it("stops at ten", () => {
    const rows = Array.from({ length: 14 }, (_, i) => ({ userId: "1", totalMs: (20 - i) * 60_000 }));
    expect(buildLeaderboard(now, { month: rows, year: [], total: [] }, names).month.rows).toHaveLength(10);
  });
});

describe("sameLeaderboard", () => {
  const names = new Map([["1", "Alpha"]]);
  const board = (iso: string, minutes: number) =>
    buildLeaderboard(at(iso), { month: [{ userId: "1", totalMs: minutes * 60_000 }], year: [], total: [] }, names);

  it("ignores only the time it was made", () => {
    const published = JSON.stringify(board("2026-12-23T15:00:00Z", 5));
    expect(sameLeaderboard(published, board("2026-12-23T16:00:00Z", 5))).toBe(true);
    expect(sameLeaderboard(published, board("2026-12-23T16:00:00Z", 6))).toBe(false);
    expect(sameLeaderboard(published, board("2027-01-01T00:00:00Z", 5))).toBe(false); // new month label
    expect(sameLeaderboard("not json", board("2026-12-23T16:00:00Z", 5))).toBe(false);
  });
});
