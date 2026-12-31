import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const MAIN = "813926536457224212";
const OTHER = "999999999999999999";
type Entry = { name: string; permissions: string; guildId?: string };
const mocks = vi.hoisted(() => ({
  entries: [] as Array<{ name: string; permissions: string; guildId?: string }>,
  roles: [] as Array<{ guildId: string; permissions: string }>,
  databaseDown: false,
}));
vi.mock("../../config/env.js", () => ({ getEnv: () => ({ ENV: "production", DASHBOARD_GUILD_ID: "813926536457224212" }) }));
vi.mock("../../main.js", () => ({
  bot: { guilds: { cache: new Map() } },
  prisma: {
    guildSettings: { findUnique: async () => null },
    announcement: { findMany: async () => [{ content: "Cheers!" }, { content: "VIP is open" }] },
    spinTheBottleResponse: { findMany: async () => [] },
    whitelistEntry: {
      findMany: async ({ where }: { where: { guildId: string } }) => {
        if (mocks.databaseDown) {throw new Error("database is down");}
        return mocks.entries
          .filter((entry) => (entry.guildId ?? "813926536457224212") === where.guildId)
          .map(({ name, permissions }) => ({
            user: { vrchatAccounts: [{ vrchatUsername: name, accountType: "MAIN" }] },
            roleAssignments: [{ role: { permissions } }],
          }));
      },
    },
    whitelistRole: {
      findMany: async ({ where }: { where: { guildId: string | { in: string[] } } }) =>
        mocks.roles.filter(({ guildId }) =>
          typeof where.guildId === "string" ? where.guildId === guildId : where.guildId.in.includes(guildId)),
    },
  },
}));
vi.mock("../system/systemData.js", () => ({ loadSystemParts: vi.fn(), loadLeaderboard: vi.fn() }));

import { FakeGitHub } from "../../utility/github/fakeGitHub.js";
import { WhitelistManager } from "./whitelistManager.js";

describe("publishing the rooftop files after a whitelist change", () => {
  let github: FakeGitHub;
  let manager: WhitelistManager;
  const bob: Entry = { name: "Bob", permissions: "rooftop_staff,rooftop_announce" };

  beforeEach(() => {
    vi.useFakeTimers();
    mocks.entries = [bob, { name: "Eve", permissions: "rooftop_bouncer" }];
    mocks.roles = [{ guildId: MAIN, permissions: "staff, rooftop_staff" }, { guildId: OTHER, permissions: "staff" }];
    mocks.databaseDown = false;
    github = new FakeGitHub();
    manager = new WhitelistManager();
    vi.spyOn(manager, "publishWhitelist").mockResolvedValue({ updated: false });
    vi.stubEnv("GITHUB_TOKEN", "t");
    vi.stubEnv("GITHUB_REPO_OWNER", "o");
    vi.stubEnv("GITHUB_REPO_NAME", "r");
    vi.stubEnv("GITHUB_REPO_BRANCH", "main");
    vi.stubEnv("CLOUDFLARE_ZONE_ID", "");
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => github.handle(url, init));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
    vi.restoreAllMocks();
  });

  const change = async (guildId = MAIN) => {
    manager.queueBatchedUpdate("d1", "change", guildId);
    await vi.runAllTimersAsync();
  };
  const roles = () => JSON.parse(github.read("rooftop/permissions.json")!.toString());

  it("publishes the roles, who may announce, and the announcements", async () => {
    await change();
    expect(roles()).toEqual({ staffplus: ["Eve"], staff: ["Bob"], vipplus: [], vip: [], dj: [], announce: ["Bob"] });
    expect(github.read("rooftop/announcements.txt")!.toString()).toBe("Cheers!\nVIP is open");
  });

  it("takes somebody off the list who lost the last rooftop role", async () => {
    await change();
    mocks.entries = [{ name: "Bob", permissions: "avatar" }];
    await change();
    expect(roles()).toMatchObject({ staff: [], staffplus: [], announce: [] });
  });

  it("makes no commit when the files stay the same", async () => {
    await change();
    const { head } = github;
    await change();
    expect(github.head).toBe(head);
  });

  it("does not let a server without rooftop roles replace the files", async () => {
    await change();
    await change(OTHER);
    expect(roles().staff).toEqual(["Bob"]);
  });

  it("keeps the old files when the database cannot be read", async () => {
    await change();
    mocks.databaseDown = true;
    await change();
    expect(roles().staff).toEqual(["Bob"]);
  });
});
