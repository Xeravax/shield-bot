import { describe, expect, it } from "vitest";
import {
  buildWrappedShareUrl,
  createWrappedShareToken,
  verifyWrappedShareToken,
} from "../../utility/wrappedShareToken.js";
import { buildCardTiles, buildWrappedCardSvg, fitFontSize } from "./wrappedCard.js";
import { buildWrappedPublicView, wrappedPreviewDescription } from "./wrappedPublic.js";
import { computeWrapped, isFestiveSeason, resolveSquadName, type WrappedRaw } from "./wrappedStats.js";

const SECRET = "test-secret";
const USER = "123456789012345678";
const GUILD = "876543210987654321";
const H = 3_600_000;

function raw(overrides: Partial<WrappedRaw> = {}): WrappedRaw {
  return {
    year: 2026,
    userId: USER,
    monthlyMs: [10 * H, ...new Array(11).fill(0)],
    previousYearMs: 0,
    guildYearTotals: [{ userId: USER, totalMs: 10 * H }],
    attendance: [],
    squadmateCounts: new Map([["999999999999999999", 4]]),
    attendanceHosted: 0,
    attendanceCohosted: 0,
    attendanceStaffed: 0,
    plannedHostedTypes: [],
    plannedCohosted: 0,
    ranksEarned: [],
    loaCount: 2,
    loaDays: 14,
    firstPatrolYear: 2026,
    ...overrides,
  };
}

describe("wrapped share token", () => {
  const claims = { discordId: USER, guildId: GUILD, year: 2026 };

  it("round-trips", () => {
    const token = createWrappedShareToken(claims, SECRET);
    expect(verifyWrappedShareToken(token, SECRET)).toEqual(claims);
  });

  it("rejects tampering, other secrets and junk", () => {
    const token = createWrappedShareToken(claims, SECRET);
    expect(verifyWrappedShareToken(token.replace(".2026.", ".2025."), SECRET)).toBeNull();
    expect(verifyWrappedShareToken(token.replace(USER, "123456789012345679"), SECRET)).toBeNull();
    expect(verifyWrappedShareToken(token, "other")).toBeNull();
    expect(verifyWrappedShareToken("nope", SECRET)).toBeNull();
    expect(verifyWrappedShareToken(undefined, SECRET)).toBeNull();
  });

  it("builds the page url", () => {
    expect(buildWrappedShareUrl("https://bot.example/", "a.b")).toBe("https://bot.example/wrapped?t=a.b");
  });
});

describe("squad names and season", () => {
  it("resolves channel-id squads to channel names", () => {
    const lookup = (id: string) => (id === "850458906697924000" ? "Patrol Alpha" : null);
    expect(resolveSquadName("850458906697924000", lookup)).toBe("Patrol Alpha");
    expect(resolveSquadName("850458906697924001", lookup)).toBe("Retired squad channel");
    expect(resolveSquadName(" Bravo ", lookup)).toBe("Bravo");
  });

  it("is festive through December and the first week of January", () => {
    expect(isFestiveSeason(new Date(Date.UTC(2026, 11, 15)))).toBe(true);
    expect(isFestiveSeason(new Date(Date.UTC(2027, 0, 5)))).toBe(true);
    expect(isFestiveSeason(new Date(Date.UTC(2027, 0, 10)))).toBe(false);
    expect(isFestiveSeason(new Date(Date.UTC(2026, 6, 1)))).toBe(false);
  });
});

describe("public view", () => {
  it("leaves out partner identities and leave details", () => {
    const s = computeWrapped(raw());
    const view = buildWrappedPublicView(s, {
      agentName: "Xeravax",
      avatarUrl: null,
      org: "S.H.I.E.L.D.",
      roleNames: [],
      partnerCount: s.topPartners.length,
      festive: true,
    });
    const json = JSON.stringify(view);
    expect(json).not.toContain("999999999999999999");
    expect(json).not.toMatch(/loa/i);
    expect(view.events.partnerCount).toBe(1);
    expect(view.festive).toBe(true);
    expect(wrappedPreviewDescription(view)).toContain("10.0h on patrol");
  });
});

describe("card layout", () => {
  it("shrinks long values to fit", () => {
    expect(fitFontSize("Top 1%", 250, 44)).toBe(44);
    expect(fitFontSize("Patrol Squad Alpha-Lima Extended", 250, 44)).toBeLessThan(44);
  });

  it("always has six tiles", () => {
    expect(buildCardTiles(computeWrapped(raw()))).toHaveLength(6);
  });

  it("adds holiday decorations and the logo only when asked", () => {
    const s = computeWrapped(raw());
    const plain = buildWrappedCardSvg(s, "A", "G");
    const festive = buildWrappedCardSvg(s, "A", "G", { festive: true, logoDataUri: "data:image/png;base64,AAAA" });
    expect(plain).not.toContain("SEASON'S GREETINGS");
    expect(plain).not.toContain("<image");
    expect(festive).toContain("SEASON'S GREETINGS");
    expect(festive).toContain("<image");
  });
});
