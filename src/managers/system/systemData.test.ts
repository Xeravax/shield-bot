import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import { GuildScheduledEventStatus as Status, PermissionFlagsBits } from "discord.js";

const mocks = vi.hoisted(() => ({
  guilds: new Map<string, unknown>(),
  month: vi.fn(),
  total: vi.fn(),
  board: vi.fn(),
  users: vi.fn(),
  enrolled: vi.fn(),
  settings: vi.fn(),
  posterState: vi.fn(),
  posters: vi.fn(),
  gallery: vi.fn(),
  planned: vi.fn(),
}));
vi.mock("../../main.js", () => ({
  bot: { guilds: { cache: mocks.guilds } },
  patrolTimer: { getTopByMonth: mocks.month, getTop: mocks.total },
  prisma: {
    // Two questions about users: who the members are, and who is on the phantom compiler.
    user: {
      findMany: (query: { where: { discordId?: unknown } }) => (query.where.discordId ? mocks.users : mocks.enrolled)(query),
    },
    guildSettings: { findUnique: mocks.settings },
    whitelistRole: { findMany: async () => [{ discordRoleId: "media" }] },
    communityPosterState: { findUnique: mocks.posterState },
    plannedEvent: { findMany: mocks.planned },
  },
}));
vi.mock("../../config/env.js", () => ({ getEnv: () => ({ BOT_OWNER_ID: "owner" }) }));
vi.mock("../../utility/guildMemberCache.js", () => ({ ensureGuildMembersFetched: async () => undefined }));
vi.mock("../../utility/permissionNodes.js", () => ({
  getRoleIdsWithNode: async () => ["member"],
  getRoleIdsWithAnyNode: async () => ["member", "staff"],
}));
vi.mock("../patrol/patrolLeaderboard.js", () => ({ getPatrolLeaderboard: mocks.board }));
vi.mock("../posters/posterManager.js", () => ({ posterManager: { getManifest: mocks.posters } }));
vi.mock("../events/eventUserDisplay.js", () => ({
  resolveEventMemberDisplayName: async (_guild: unknown, id: string) => `name of ${id}`,
}));
vi.mock("../gallery/galleryManager.js", () => ({ galleryManager: { getManifest: mocks.gallery } }));

import { loadLeaderboard, loadSystemParts, PAGES_DELAY_MS } from "./systemData.js";

/** As much of discord.js as the loader uses: a Map with filter(). */
class Cache<T> extends Map<string, T> {
  filter(test: (value: T) => boolean) {
    return new Cache([...this].filter(([, value]) => test(value)));
  }
}
const role = (id: string, position: number, change = {}) => ({
  id, name: id.toUpperCase(), position, hoist: false, managed: false, hexColor: `#00000${position}`,
  comparePositionTo: (other: { position: number }) => position - other.position,
  ...change,
});
const member = (id: string, roles: string[], change: { bot?: boolean; admin?: boolean } = {}): [string, unknown] => [
  id,
  {
    id,
    user: { bot: change.bot ?? false },
    roles: { cache: new Map(roles.map((r) => [r, {}])) },
    permissions: { has: (bit: bigint) => bit === PermissionFlagsBits.Administrator && (change.admin ?? false) },
  },
];
const user = (discordId: string, name: string, isPublic: boolean | null) => ({
  discordId,
  userPreferences: isPublic === null ? null : { memberCardPublic: isPublic },
  vrchatAccounts: [{ vrchatUsername: name, vrcUserId: `usr_${discordId}`, accountType: "MAIN" }],
});
const board = (generatedAt: number, m = 5) => {
  const period = { label: "December 2026", rows: [{ n: "A", m }] };
  return { v: 1, generatedAt, month: period, year: period, total: period };
};

/** `seenBy`: the roles that can see its channel. Without a channel everyone can see it. */
const event = (id: string, status: Status, startsIn: number, change: { seenBy?: string[]; endsIn?: number } = {}) => ({
  id, name: `Host - Title of ${id}`,
  isScheduled: () => status === Status.Scheduled,
  isActive: () => status === Status.Active,
  scheduledStartTimestamp: Date.now() + startsIn,
  scheduledEndTimestamp: change.endsIn ? Date.now() + change.endsIn : null,
  channelId: change.seenBy ? "channel" : null,
  channel: change.seenBy ? { permissionsFor: (role: string) => ({ has: () => change.seenBy!.includes(role) }) } : null,
});

describe("loadSystemParts", () => {
  // The loader keeps things per server, so every test has its own.
  let gid = "";
  let count = 0;

  beforeEach(() => {
    vi.useFakeTimers({ toFake: ["Date"], now: new Date("2026-12-27T12:00:00Z") });
    gid = `server${++count}`;
    mocks.guilds.clear();
    mocks.guilds.set(gid, {
      id: gid,
      roles: {
        cache: new Map([
          role("member", 1), role("media", 3), role("staff", 9), role("rank", 5), role("division", 4, { hoist: true }),
          role("leave", 8, { hoist: true }), role("booster", 7, { hoist: true, managed: true }), role("pings", 2), role(gid, 0),
        ].map((r) => [r.id, r])),
      },
      members: {
        cache: new Cache([
          member("1", ["member", "staff", "leave", "pings", "booster"]),
          member("2", ["member", "rank", "media", "division"]),
          member("3", ["pings"]),
          member("4", ["member"], { bot: true }),
          member("5", [], { admin: true }),
        ]),
      },
      scheduledEvents: { cache: new Map() },
    });
    mocks.planned.mockResolvedValue([]);
    mocks.settings.mockResolvedValue({
      promotionRules: [{ currentRankRoleId: "rank", nextRankRoleId: "staff", requiredHours: 1 }],
      loaRoleId: "leave",
    });
    mocks.users.mockImplementation(async ({ where }: { where: { discordId: { in: string[] } } }) =>
      [user("1", "Staffer", true), user("2", "Private", false), user("3", "Visitor", true), user("5", "Admin", null)]
        .filter((u) => where.discordId.in.includes(u.discordId)));
    mocks.enrolled.mockResolvedValue([]);
    mocks.month.mockResolvedValue([{ userId: "1", totalMs: 120n * 60_000n }, { userId: "2", totalMs: 60_000n }]);
    mocks.total.mockResolvedValue([{ userId: "1", totalMs: 6000n * 60_000n }]);
    mocks.board.mockResolvedValue(board(100));
    mocks.posterState.mockResolvedValue({ guildId: gid });
    mocks.posters.mockResolvedValue({ version: 1, updatedAt: "2026-12-01T00:00:00.000Z", slotCount: 0, posters: [] });
    mocks.gallery.mockResolvedValue({ v: 1, items: [] });
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.clearAllMocks();
  });
  const later = (ms: number) => vi.setSystemTime(Date.now() + ms);

  it("lists members with the roles that matter, and hours only of those who share them", async () => {
    const { members } = await loadSystemParts(gid, "api");
    expect(members).toEqual({
      month: "December 2026",
      roles: ["STAFF", "RANK", "DIVISION", "MEDIA", "MEMBER"],
      colors: ["#000009", "#000005", "#000004", "#000003", "#000001"],
      // No visitors and no bots. Administrators count as members everywhere in the bot.
      list: { Admin: { r: [] }, Private: { r: [1, 2, 3, 4] }, Staffer: { r: [0, 4], m: 120, t: 6000 } },
    });
  });

  it("shows a changed setting at once, but new hours only after a while", async () => {
    await loadSystemParts(gid, "api");
    mocks.month.mockResolvedValue([{ userId: "1", totalMs: 180n * 60_000n }]);
    mocks.users.mockResolvedValue([user("1", "Staffer", false), user("2", "Private", true)]);
    later(60_000);
    expect((await loadSystemParts(gid, "api")).members?.list).toEqual({
      Staffer: { r: [0, 4] },
      Private: { r: [1, 2, 3, 4], m: 1, t: 0 },
    });
    mocks.users.mockResolvedValue([user("1", "Staffer", true)]);
    later(10 * 60_000);
    expect((await loadSystemParts(gid, "api")).members?.list.Staffer).toMatchObject({ m: 180 });
  });

  it("uses fresher hours for everything after a request for them", async () => {
    await loadSystemParts(gid, "api");
    mocks.month.mockResolvedValue([{ userId: "1", totalMs: 180n * 60_000n }]);
    later(2 * 60_000);
    await loadLeaderboard(gid);
    expect((await loadSystemParts(gid, "github")).members?.list.Staffer).toMatchObject({ m: 120 });
    await loadLeaderboard(gid, 60_000);
    expect((await loadSystemParts(gid, "github")).members?.list.Staffer).toMatchObject({ m: 180 });
  });

  it("does not wait long for a slow part, and has it the next time", async () => {
    vi.useFakeTimers();
    let answer = (_users: unknown[]) => {};
    mocks.users.mockImplementationOnce(() => new Promise((resolve) => (answer = resolve)));
    const first = loadSystemParts(gid, "api");
    await vi.advanceTimersByTimeAsync(5_000);
    const parts = await first;
    expect(parts.members).toBeUndefined();
    expect(parts.posters?.version).toBe(1);
    answer([user("1", "Staffer", true)]);
    await vi.advanceTimersByTimeAsync(0);
    mocks.users.mockImplementation(() => new Promise(() => {}));
    const second = loadSystemParts(gid, "api");
    await vi.advanceTimersByTimeAsync(5_000);
    expect((await second).members?.list).toHaveProperty("Staffer");
  });

  it("does not see a new time on the same leaderboard as a change", async () => {
    await loadSystemParts(gid, "api");
    mocks.board.mockResolvedValue(board(200));
    later(11 * 60_000);
    expect((await loadSystemParts(gid, "api")).leaderboard?.generatedAt).toBe(100);
    mocks.board.mockResolvedValue(board(300, 6));
    later(11 * 60_000);
    expect((await loadSystemParts(gid, "api")).leaderboard?.generatedAt).toBe(300);
  });

  it("waits on the API until the pictures of new posters are online, but not in a commit", async () => {
    expect((await loadSystemParts(gid, "api")).posters?.version).toBe(1);
    mocks.posters.mockResolvedValue({ version: 2, updatedAt: new Date().toISOString(), slotCount: 0, posters: [] });
    expect((await loadSystemParts(gid, "github")).posters?.version).toBe(2);
    expect((await loadSystemParts(gid, "api")).posters?.version).toBe(1);
    later(PAGES_DELAY_MS);
    expect((await loadSystemParts(gid, "api")).posters?.version).toBe(2);
  });

  it("does the same for the gallery, and uses the list that a commit is about to publish", async () => {
    await loadSystemParts(gid, "api");
    expect(mocks.gallery).toHaveBeenLastCalledWith(gid, new Date(Date.now() - PAGES_DELAY_MS));
    await loadSystemParts(gid, "github");
    expect(mocks.gallery).toHaveBeenLastCalledWith(gid, undefined);
    const next = { v: 1 as const, items: [] };
    expect((await loadSystemParts(gid, "github", { gallery: next })).gallery).toBe(next);
  });

  it("lists the events that Discord shows, with what was planned and not what somebody is still editing", async () => {
    const { cache } = (mocks.guilds.get(gid) as { scheduledEvents: { cache: Map<string, unknown> } }).scheduledEvents;
    const HOUR = 3_600_000;
    for (const e of [
      event("edited", Status.Scheduled, 5 * HOUR, { endsIn: 6 * HOUR }),
      event("planned", Status.Active, -HOUR, { endsIn: HOUR }),
      event("by hand", Status.Scheduled, 9 * HOUR, { seenBy: ["member"] }),
      event("cancelled", Status.Canceled, HOUR, { endsIn: 2 * HOUR }),
      event("ended early", Status.Completed, -HOUR, { endsIn: HOUR }),
      event("staff only", Status.Scheduled, HOUR, { seenBy: ["staff"] }),
    ]) {cache.set(e.id, e);}
    const plan = { title: "Patrol Event", hostId: "1", coHostId: "2", duty: "ON_DUTY", editSnapshot: null };
    const published = {
      title: "Game Event", hostId: "3", coHostId: null, duty: "OFF_DUTY",
      startTime: "2026-12-27T17:00:00.000Z", coHostOpen: false, eventType: null, durationMinutes: 60, forceOverride: false,
    };
    mocks.planned.mockResolvedValue([
      { ...plan, discordEventId: "planned" },
      { ...plan, title: "Not saved", discordEventId: "edited", editSnapshot: published },
    ]);
    const now = Date.now() / 1000;
    const { events } = await loadSystemParts(gid, "api");
    expect(mocks.planned).toHaveBeenCalledWith({ where: { discordEventId: { in: ["edited", "planned", "by hand"] } } });
    expect(JSON.parse(JSON.stringify(events))).toEqual({
      list: [
        { n: "Patrol Event", s: now - 3600, e: now + 3600, h: "name of 1", c: "name of 2", d: 1 },
        { n: "Game Event", s: now + 5 * 3600, e: now + 6 * 3600, h: "name of 3", d: 0 },
        { n: "Host - Title of by hand", s: now + 9 * 3600, e: now + 11 * 3600 },
      ],
    });
  });

  it("lists everyone in the server who is on the phantom compiler, visitors and alts too, and never why", async () => {
    const enrolled = (discordId: string, ...names: string[]) => ({
      discordId,
      vrchatAccounts: names.map((vrchatUsername, i) => ({ vrchatUsername, vrcUserId: `usr_${discordId}${i}` })),
    });
    mocks.enrolled.mockResolvedValue([enrolled("3", "Visitor", "Visitor on Quest"), enrolled("1", "Staffer", "usr_11"), enrolled("9", "Left")]);
    const { phantom } = await loadSystemParts(gid, "api");
    expect(phantom).toEqual({ list: { Staffer: 1, Visitor: 1, "Visitor on Quest": 1 } });
    expect(JSON.stringify(mocks.enrolled.mock.calls[0][0].select)).not.toContain("phantomCompilerReason");
    mocks.enrolled.mockRejectedValue(new Error("no database"));
    expect((await loadSystemParts(gid, "api")).phantom).toBe(phantom);
  });

  it("has an empty list, not none, when nothing is planned", async () => {
    expect((await loadSystemParts(gid, "api")).events).toEqual({ list: [] });
  });

  it("keeps the last contents of a part that fails, without losing the others", async () => {
    await loadSystemParts(gid, "api");
    mocks.gallery.mockRejectedValue(new Error("no GitHub settings"));
    mocks.posters.mockRejectedValue(new Error("no database"));
    mocks.users.mockRejectedValue(new Error("no database"));
    const parts = await loadSystemParts(gid, "api");
    expect(parts.gallery).toEqual({ v: 1, items: [] });
    expect(parts.posters?.version).toBe(1);
    expect(parts.members?.list).toHaveProperty("Staffer");
    expect(parts.leaderboard).toBeDefined();
  });

  it("leaves out what never worked, and makes no posters for a server without any", async () => {
    mocks.gallery.mockRejectedValue(new Error("no GitHub settings"));
    mocks.posterState.mockResolvedValue(null);
    const parts = await loadSystemParts(gid, "api");
    expect(JSON.parse(JSON.stringify(parts))).not.toHaveProperty("gallery");
    expect(JSON.parse(JSON.stringify(parts))).not.toHaveProperty("posters");
    expect(mocks.posters).not.toHaveBeenCalled();
  });

  it("has nothing for a server the bot is not in", async () => {
    expect(await loadSystemParts("elsewhere", "api")).toEqual({});
  });
});
