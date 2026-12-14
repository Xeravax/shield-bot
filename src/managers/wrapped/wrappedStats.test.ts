import { describe, expect, it } from "vitest";
import { buildWrappedCardSvg, svgText } from "./wrappedCard.js";
import { wrappedSlideOrder } from "./wrappedSlides.js";
import {
  computeRank,
  computeWrapped,
  formatHours,
  longestActiveStreak,
  monthlyBarChart,
  topPercentFor,
  type WrappedRaw,
} from "./wrappedStats.js";

const H = 3_600_000;

function raw(overrides: Partial<WrappedRaw> = {}): WrappedRaw {
  return {
    year: 2026,
    userId: "1",
    monthlyMs: new Array(12).fill(0),
    previousYearMs: 0,
    guildYearTotals: [],
    attendance: [],
    squadmateCounts: new Map(),
    attendanceHosted: 0,
    attendanceCohosted: 0,
    attendanceStaffed: 0,
    plannedHostedTypes: [],
    plannedCohosted: 0,
    ranksEarned: [],
    loaCount: 0,
    loaDays: 0,
    firstPatrolYear: null,
    ...overrides,
  };
}

describe("wrapped stats helpers", () => {
  it("computes longest consecutive active streak", () => {
    expect(longestActiveStreak([1, 1, 0, 1, 1, 1, 0, 0, 0, 0, 0, 1])).toBe(3);
    expect(longestActiveStreak(new Array(12).fill(0))).toBe(0);
  });

  it("ranks with ties sharing the better position", () => {
    const totals = [
      { userId: "a", totalMs: 10 },
      { userId: "b", totalMs: 10 },
      { userId: "c", totalMs: 5 },
      { userId: "d", totalMs: 0 },
    ];
    expect(computeRank(totals, "b")).toEqual({ rank: 1, patrollerCount: 3 });
    expect(computeRank(totals, "c")).toEqual({ rank: 3, patrollerCount: 3 });
    expect(computeRank(totals, "d").rank).toBeNull();
  });

  it("clamps top percent to at least 1", () => {
    expect(topPercentFor(1, 500)).toBe(1);
    expect(topPercentFor(5, 10)).toBe(50);
  });

  it("formats hours", () => {
    expect(formatHours(30 * 60_000)).toBe("30m");
    expect(formatHours(12.34 * H)).toBe("12.3h");
    expect(formatHours(1234.6 * H)).toBe("1,235h");
  });

  it("renders a 12-row bar chart", () => {
    const chart = monthlyBarChart([H, 0, 2 * H, 0, 0, 0, 0, 0, 0, 0, 0, 0]);
    expect(chart.split("\n")).toHaveLength(12);
    expect(chart).toContain("Feb ░");
  });
});

describe("computeWrapped", () => {
  it("summarises a busy year", () => {
    const monthlyMs = [10, 20, 30, 0, 5, 5, 5, 5, 5, 5, 5, 5].map((h) => h * H);
    const s = computeWrapped(
      raw({
        monthlyMs,
        previousYearMs: 50 * H,
        guildYearTotals: [
          { userId: "1", totalMs: 100 * H },
          { userId: "2", totalMs: 200 * H },
          { userId: "3", totalMs: 10 * H },
        ],
        attendance: [
          { eventId: 1, date: new Date(Date.UTC(2026, 0, 3)), squadName: "Alpha", isLead: true, isLate: false, hasLeft: false },
          { eventId: 1, date: new Date(Date.UTC(2026, 0, 3)), squadName: "Bravo", isLead: false, isLate: false, hasLeft: false },
          { eventId: 2, date: new Date(Date.UTC(2026, 0, 10)), squadName: "Alpha", isLead: false, isLate: true, hasLeft: false },
          { eventId: 3, date: new Date(Date.UTC(2026, 4, 1)), squadName: "Alpha", isLead: false, isLate: false, hasLeft: false },
        ],
        squadmateCounts: new Map([["9", 3], ["8", 5], ["7", 1], ["6", 2], ["1", 9]]),
        attendanceHosted: 2,
        attendanceCohosted: 1,
        plannedHostedTypes: ["Patrol", "Game", "Patrol"],
        plannedCohosted: 3,
        firstPatrolYear: 2025,
      }),
    );

    expect(s.totalHours).toBe(100);
    expect(s.bestMonth).toEqual({ index: 2, ms: 30 * H });
    expect(s.activeMonths).toBe(11);
    expect(s.longestStreak).toBe(8);
    expect(s.yoyPercent).toBe(100);
    expect(s.rank).toBe(2);
    expect(s.topPercent).toBe(67);
    expect(s.eventsAttended).toBe(3);
    expect(s.favoriteSquad).toEqual({ name: "Alpha", count: 3 });
    expect(s.busiestEventMonth).toEqual({ index: 0, count: 2 });
    expect(s.topPartners.map((p) => p.userId)).toEqual(["8", "9", "6"]);
    expect(s.plannedByType[0]).toEqual({ label: "Patrol", count: 2 });
    expect(s.cohosted).toBe(3);
    expect(s.veteranYears).toBe(1);
    expect(s.persona.key).toBe("organizer");
    expect(s.hasActivity).toBe(true);
  });

  it("handles an empty year", () => {
    const s = computeWrapped(raw());
    expect(s.hasActivity).toBe(false);
    expect(s.bestMonth).toBeNull();
    expect(s.rank).toBeNull();
    expect(s.persona.key).toBe("recruit");
    expect(wrappedSlideOrder(s)).toEqual(["intro", "persona"]);
  });

  it("only includes slides with content", () => {
    const s = computeWrapped(
      raw({ monthlyMs: [5 * H, ...new Array(11).fill(0)], guildYearTotals: [{ userId: "1", totalMs: 5 * H }] }),
    );
    expect(wrappedSlideOrder(s)).toEqual(["intro", "hours", "months", "rank", "persona"]);
  });
});

describe("wrapped card", () => {
  it("escapes and strips emoji from text", () => {
    expect(svgText("<Agent & 🛡️ Co>")).toBe("&lt;Agent &amp; Co&gt;");
    expect(svgText("abcdefghij", 5)).toBe("abcd…");
  });

  it("builds well-formed svg with user text escaped", () => {
    const s = computeWrapped(raw({ monthlyMs: [3 * H, ...new Array(11).fill(0)] }));
    const svg = buildWrappedCardSvg(s, "<script>", "Guild & Co");
    expect(svg.startsWith("<svg")).toBe(true);
    expect(svg).not.toContain("<script>");
    expect(svg).toContain("Guild &amp; Co");
    expect(svg).toContain("2026");
  });
});
