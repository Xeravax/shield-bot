import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Context } from "koa";

const MAIN = "813926536457224212";
const OTHER = "999999999999999999";
const mocks = vi.hoisted(() => ({
  env: {} as Record<string, string>,
  guilds: new Map<string, { id: string; members: { cache: Map<string, unknown> } }>(),
  whitelistGuilds: [] as string[],
  entries: vi.fn(),
  parts: vi.fn(),
  board: vi.fn(),
}));
vi.mock("../../config/env.js", () => ({ getEnv: () => mocks.env }));
vi.mock("../../main.js", () => ({
  bot: { guilds: { cache: mocks.guilds } },
  prisma: {
    guildSettings: { findUnique: async () => null },
    whitelistEntry: { findMany: mocks.entries },
    whitelistRole: {
      findFirst: async ({ where }: { where: { guildId: string } }) =>
        mocks.whitelistGuilds.includes(where.guildId) ? { id: 1 } : null,
      findMany: async () => mocks.whitelistGuilds.map((guildId) => ({ guildId })),
    },
  },
}));
vi.mock("../system/systemData.js", () => ({ loadSystemParts: mocks.parts, loadLeaderboard: mocks.board }));

import { WhitelistAPI } from "../../api/vrchat/whitelist/whitelist.js";
import { FakeGitHub } from "../../utility/github/fakeGitHub.js";
import { inPagesQueue } from "../../utility/github/pagesRepository.js";
import { systemFileForCommit } from "../system/systemCommit.js";
import { WhitelistManager, whitelistManager } from "./whitelistManager.js";

const entry = (name: string, permissions: string) => ({
  createdAt: new Date(0),
  user: { discordId: name, vrchatAccounts: [{ id: 1, vrcUserId: `usr_${name}`, vrchatUsername: name, accountType: "MAIN" }] },
  roleAssignments: [{ role: { permissions } }],
});
function decode(encoded: string): string {
  const bytes = Buffer.from(encoded, "base64");
  const key = Buffer.from("TEST_KEY");
  for (let i = 0; i < bytes.length; i++) {bytes[i]! ^= key[i % key.length]!;}
  const text = bytes.toString("utf8");
  return text.slice(0, text.lastIndexOf("|"));
}

describe("publishing the whitelist files", () => {
  let github: FakeGitHub;
  let manager: WhitelistManager;

  beforeEach(() => {
    mocks.env = { ENV: "production", DASHBOARD_GUILD_ID: MAIN };
    mocks.guilds.clear();
    mocks.guilds.set(MAIN, { id: MAIN, members: { cache: new Map([["d1", {}]]) } });
    mocks.whitelistGuilds = [MAIN];
    mocks.entries.mockResolvedValue([entry("Bob", "staff,pickup")]);
    mocks.parts.mockResolvedValue({ posters: { version: 1 } });
    mocks.board.mockResolvedValue({ v: 1, generatedAt: 1 });
    github = new FakeGitHub();
    github.push({ "whitelist.v2.txt": "readable", "station/poster.json": "{}" }, "older files");
    manager = new WhitelistManager();
    vi.stubEnv("WHITELIST_XOR_KEY", "TEST_KEY");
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
    vi.clearAllMocks();
  });

  const v2 = () => JSON.parse(decode(github.read("whitelist.encoded.v2.txt")!.toString()));

  it("commits both encoded files at once and takes the plain text versions off GitHub", async () => {
    const result = await manager.publishWhitelist(MAIN, "Updated whitelist for Bob");
    expect(result).toMatchObject({ updated: true, commitSha: github.head });
    expect(github.log).toEqual(["start", "older files", "Updated whitelist for Bob"]);
    expect([...github.files.keys()].sort()).toEqual([
      "station/poster.json", "whitelist.encoded.txt", "whitelist.encoded.v2.txt",
    ]);
    expect(decode(github.read("whitelist.encoded.txt")!.toString())).toBe("Bob,staff:pickup");
    expect(v2()).toMatchObject({ v: 2, users: { Bob: ["pickup", "staff"] }, posters: { version: 1 } });
    expect(mocks.parts).toHaveBeenCalledWith(MAIN, "github", {});
  });

  it("does not commit when nothing changed, not even when forced", async () => {
    await manager.publishWhitelist(MAIN);
    expect(await manager.publishWhitelist(MAIN)).toEqual({ updated: false, reason: "Content unchanged" });
    expect((await manager.publishWhitelist(MAIN, "again", true)).updated).toBe(false);
    expect(github.log).toHaveLength(3);
  });

  it("makes the commit again when another one comes in between", async () => {
    github.failRefUpdates = 2;
    expect((await manager.publishWhitelist(MAIN, "ours")).updated).toBe(true);
    expect(github.log.at(-1)).toBe("ours");
    expect(github.read("whitelist.txt")).toBeUndefined();
  });

  it("puts what is true at the moment of the commit in it, not what was true when it had to wait", async () => {
    let release = () => {};
    const busy = inPagesQueue(() => new Promise<void>((resolve) => (release = resolve)));
    const publish = manager.publishWhitelist(MAIN);
    await new Promise((resolve) => setTimeout(resolve, 5));
    mocks.entries.mockResolvedValue([entry("Eve", "avatar")]);
    release();
    await Promise.all([busy, publish]);
    expect(v2().users).toEqual({ Eve: ["avatar"] });
  });

  it("clears and regenerates", async () => {
    const { clear, regenerate, userCount } = await manager.resetAndRegenerate(MAIN);
    expect([clear.updated, regenerate.updated, userCount]).toEqual([true, true, 1]);
    expect(v2().users).toEqual({ Bob: ["pickup", "staff"] });
  });

  it("updates the hours every hour, with the leaderboard file for older worlds, and repairs what failed", async () => {
    github.down = true;
    await expect(manager.publishWhitelist(MAIN)).rejects.toThrow(/503/);
    github.down = false;
    expect((await manager.publishSystemFiles(MAIN)).updated).toBe(true);
    expect(v2().users).toHaveProperty("Bob");
    expect(github.read(`station/leaderboard/${MAIN}.json`)!.toString()).toBe('{"v":1,"generatedAt":1}\n');
    expect((await manager.publishSystemFiles(MAIN)).updated).toBe(false);
    mocks.parts.mockResolvedValue({ posters: { version: 1 }, members: { month: "x", roles: [], list: { Bob: { r: [], m: 5, t: 9 } } } });
    expect((await manager.publishSystemFiles(MAIN)).updated).toBe(true);
    expect(v2().members.list.Bob).toEqual({ r: [], m: 5, t: 9 });
  });

  it("leaves the main server's v2 file alone for a server that shares its repository", async () => {
    mocks.guilds.set(OTHER, { id: OTHER, members: { cache: new Map() } });
    mocks.whitelistGuilds = [MAIN, OTHER];
    await manager.publishWhitelist(MAIN);
    const before = github.read("whitelist.encoded.v2.txt");
    mocks.entries.mockResolvedValue([entry("Stranger", "staff")]);
    await manager.publishSystemFiles(OTHER);
    expect(await systemFileForCommit(OTHER)).toBeNull();
    expect(github.read("whitelist.encoded.v2.txt")).toEqual(before);
    expect(decode(github.read("whitelist.encoded.txt")!.toString())).toBe("Bob,staff:pickup");
    expect(github.read(`station/leaderboard/${OTHER}.json`)).toBeDefined();
  });

  it("does not replace the v2 file in development, and publishes nothing for a server without a whitelist", async () => {
    mocks.env.ENV = "development";
    expect(await systemFileForCommit(MAIN)).toBeNull();
    expect(await manager.publishSystemFiles(MAIN)).toEqual({ updated: false });
    mocks.env.ENV = "production";
    expect(await manager.publishSystemFiles(OTHER)).toEqual({ updated: false });
    expect(github.log).toHaveLength(2);
  });

  it("publishes a changed card setting soon, but keeps commits for that apart", async () => {
    vi.useFakeTimers();
    manager.queueSystemPublish("d1");
    manager.queueSystemPublish("d1");
    manager.queueSystemPublish("somebody else");
    await vi.advanceTimersByTimeAsync(31_000);
    expect(github.log).toHaveLength(3);
    mocks.parts.mockResolvedValue({ posters: { version: 2 } });
    manager.queueSystemPublish("d1");
    await vi.advanceTimersByTimeAsync(60_000);
    expect(github.log).toHaveLength(3);
    await vi.advanceTimersByTimeAsync(10 * 60_000);
    expect(github.log).toHaveLength(4);
  });

  it("publishes a whole week of new events in one commit", async () => {
    vi.useFakeTimers();
    for (let i = 0; i < 9; i++) {
      manager.queueGuildSystemPublish(MAIN);
      await vi.advanceTimersByTimeAsync(1_000);
    }
    mocks.parts.mockResolvedValue({ events: { list: [{ n: "Patrol Event", s: 1, e: 2 }] } });
    await vi.advanceTimersByTimeAsync(30_000);
    expect(github.log).toHaveLength(3);
    expect(v2().events.list).toHaveLength(1);
  });
});

describe("the whitelist API", () => {
  beforeEach(() => {
    mocks.env = { ENV: "production" };
    mocks.guilds.clear();
    mocks.guilds.set(MAIN, { id: MAIN, members: { cache: new Map() } });
    mocks.entries.mockResolvedValue([entry("Bob", "staff")]);
    mocks.parts.mockResolvedValue({ posters: { version: 1 } });
    vi.stubEnv("WHITELIST_XOR_KEY", "TEST_KEY");
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllEnvs();
    vi.clearAllMocks();
  });

  const ask = async (guildId: string, headers: Record<string, string> = {}) => {
    const sent: Record<string, string> = {};
    const ctx = { params: { guildId }, headers, status: 200, body: undefined as unknown, set: (k: string, v: string) => (sent[k] = v) };
    await new WhitelistAPI().getEncodedWhitelistV2(ctx as unknown as Context);
    return { status: ctx.status, body: ctx.body as { success: boolean; data: string } | undefined, sent };
  };

  it("serves v2 encoded, made once for all players, and answers 304 when it is the same", async () => {
    whitelistManager.queueSystemPublish("nobody");
    const answers = await Promise.all([ask(MAIN), ask(MAIN), ask(MAIN)]);
    expect(mocks.entries).toHaveBeenCalledTimes(1);
    expect(JSON.parse(decode(answers[0]!.body!.data))).toMatchObject({ v: 2, users: { Bob: ["staff"] }, posters: { version: 1 } });
    expect(answers[0]!.sent["Cache-Control"]).toBe("public, max-age=60");
    const again = await ask(MAIN, { "if-none-match": answers[0]!.sent.ETag! });
    expect([again.status, again.body]).toEqual([304, undefined]);
  });

  it("does not remember servers the bot is not in", async () => {
    mocks.parts.mockResolvedValue({});
    await ask("123");
    await ask("123");
    expect(mocks.entries).toHaveBeenCalledTimes(2);
  });

  it("has no plain text version of either list", () => {
    const methods = Object.getOwnPropertyNames(WhitelistAPI.prototype);
    expect(methods.filter((name) => /raw|text|plain/i.test(name))).toEqual([]);
    expect(methods).toEqual(["constructor", "getEncodedWhitelist", "getEncodedWhitelistV2", "getStatisticsV2", "getStatistics"]);
  });
});
