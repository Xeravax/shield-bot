import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { Client } from "discord.js";

const mocks = vi.hoisted(() => ({ guilds: vi.fn(), settings: vi.fn(), board: vi.fn() }));
vi.mock("../../main.js", () => ({
  prisma: { whitelistRole: { findMany: mocks.guilds }, guildSettings: { findUnique: mocks.settings } },
}));
vi.mock("./patrolLeaderboard.js", () => ({ getPatrolLeaderboard: mocks.board }));

import { publishLeaderboards } from "./leaderboardPublisher.js";

const GID = "813926536457224212";
const client = { guilds: { cache: new Map([[GID, {}]]) } } as unknown as Client;
const period = (m: number) => ({ label: "x", rows: [{ n: "Ünï ✨", m }] });
const board = (generatedAt: number, m: number) => ({ v: 1, generatedAt, month: period(m), year: period(m), total: period(m) });
const file = (value: unknown) => ({ sha: "abc", content: Buffer.from(JSON.stringify(value)).toString("base64") });
const reply = (status: number, body: unknown = {}) => new Response(JSON.stringify(body), { status });

describe("publishLeaderboards", () => {
  const request = vi.fn();

  beforeEach(() => {
    vi.stubGlobal("fetch", request);
    vi.stubEnv("GITHUB_TOKEN", "t");
    vi.stubEnv("GITHUB_REPO_OWNER", "o");
    vi.stubEnv("GITHUB_REPO_NAME", "r");
    vi.stubEnv("GITHUB_REPO_BRANCH", "main");
    mocks.guilds.mockResolvedValue([{ guildId: GID }, { guildId: null }, { guildId: "999999999999999999" }]);
    mocks.settings.mockResolvedValue(null);
    mocks.board.mockResolvedValue(board(200, 5));
  });

  afterEach(() => {
    request.mockReset();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const put = () => request.mock.calls.filter(([, init]) => init?.method === "PUT");

  it("creates the file the first time, only for guilds the bot is in", async () => {
    request.mockResolvedValueOnce(reply(404)).mockResolvedValueOnce(reply(201));
    await publishLeaderboards(client);
    expect(request).toHaveBeenCalledTimes(2);
    expect(put()[0]?.[0]).toBe(`https://api.github.com/repos/o/r/contents/station/leaderboard/${GID}.json`);
    const body = JSON.parse(put()[0]?.[1].body);
    expect(body).not.toHaveProperty("sha");
    expect(JSON.parse(Buffer.from(body.content, "base64").toString("utf-8"))).toEqual(board(200, 5));
  });

  it("does not commit when only the time differs", async () => {
    request.mockResolvedValueOnce(reply(200, file(board(100, 5))));
    await publishLeaderboards(client);
    expect(put()).toHaveLength(0);
  });

  it("replaces the file when the hours changed", async () => {
    request.mockResolvedValueOnce(reply(200, file(board(100, 4)))).mockResolvedValueOnce(reply(200));
    await publishLeaderboards(client);
    expect(JSON.parse(put()[0]?.[1].body)).toMatchObject({ sha: "abc", branch: "main" });
  });

  it("survives a refused commit and does not write after a failed read", async () => {
    request.mockResolvedValueOnce(reply(200, file(board(100, 4)))).mockResolvedValueOnce(reply(409));
    await expect(publishLeaderboards(client)).resolves.toBeUndefined();
    request.mockReset();
    request.mockResolvedValueOnce(reply(500));
    await expect(publishLeaderboards(client)).resolves.toBeUndefined();
    expect(put()).toHaveLength(0);
  });
});
