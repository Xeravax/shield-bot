import { describe, expect, it, vi, beforeEach } from "vitest";

const db = vi.hoisted(() => ({ settingsFindUnique: vi.fn(), parts: vi.fn() }));

vi.mock("../../main.js", () => ({
  prisma: { guildSettings: { findUnique: db.settingsFindUnique } },
}));

vi.mock("../system/systemData.js", () => ({ loadSystemParts: db.parts }));

import { WhitelistGeneration } from "./whitelistGeneration.js";

function decode(encoded: string, key: string): string {
  const bytes = Buffer.from(encoded, "base64");
  const keyBytes = Buffer.from(key, "utf8");
  for (let i = 0; i < bytes.length; i++) {bytes[i] ^= keyBytes[i % keyBytes.length];}
  return bytes.toString("utf8");
}

describe("WhitelistGeneration v2", () => {
  beforeEach(() => {
    db.settingsFindUnique.mockReset();
    db.settingsFindUnique.mockResolvedValue(null);
    db.parts.mockReset();
    db.parts.mockResolvedValue({});
    process.env.WHITELIST_XOR_KEY = "TEST_KEY";
  });

  it("merges duplicate names, lower-cases and sorts permissions", async () => {
    const gen = new WhitelistGeneration();
    vi.spyOn(gen, "getWhitelistUsers").mockResolvedValue([
      { vrchatUsername: "Alice, the Janitor", roles: ["Station", "jotm"] },
      { vrchatUsername: "Alice, the Janitor", roles: ["avatar", "station"] },
      { vrchatUsername: "Bob", roles: [] },
      { vrchatUsername: "", roles: ["staff"] },
    ]);

    const users = await gen.generateWhitelistUsersJson("g1");

    expect(users).toEqual({
      "Alice, the Janitor": ["avatar", "jotm", "station"],
      Bob: [],
    });
  });

  it("survives names that are special in JavaScript", async () => {
    const gen = new WhitelistGeneration();
    vi.spyOn(gen, "getWhitelistUsers").mockResolvedValue(
      ["constructor", "__proto__", "Bob"].map((vrchatUsername) => ({ vrchatUsername, roles: ["staff"] })),
    );
    expect((await gen.generateWhitelistContentV2("g1")).content).toContain(
      '"users":{"Bob":["staff"],"__proto__":["staff"],"constructor":["staff"]}',
    );
  });

  it("wraps the JSON in the v1 envelope with a checksum and a stable content hash", async () => {
    const gen = new WhitelistGeneration();
    vi.spyOn(gen, "getWhitelistUsers").mockResolvedValue([{ vrchatUsername: "Bob", roles: ["staff"] }]);

    const a = await gen.generateEncodedWhitelistV2("g1", new Date(1_000_000_000_000));
    const b = await gen.generateEncodedWhitelistV2("g1", new Date(1_000_000_060_000));

    const decoded = decode(a.encoded, "TEST_KEY");
    const sep = decoded.lastIndexOf("|");
    const body = decoded.slice(0, sep);
    const checksum = Number(decoded.slice(sep + 1));
    expect(JSON.parse(body)).toEqual({ v: 2, generatedAt: 1_000_000_000, users: { Bob: ["staff"] } });
    expect(checksum).toBe([...Buffer.from(body, "utf8")].reduce((s, x) => s + x, 0));
    // generatedAt differs, the content hash (ETag) does not
    expect(a.encoded).not.toBe(b.encoded);
    expect(a.contentHash).toBe(b.contentHash);
  });

  it("raw v2 is the plain JSON that the encoded version wraps", async () => {
    const gen = new WhitelistGeneration();
    vi.spyOn(gen, "getWhitelistUsers").mockResolvedValue([{ vrchatUsername: "Bob", roles: ["staff"] }]);
    const now = new Date(1_000_000_000_000);

    const raw = await gen.generateWhitelistContentV2("g1", now);
    const enc = await gen.generateEncodedWhitelistV2("g1", now);

    expect(JSON.parse(raw.content)).toEqual({ v: 2, generatedAt: 1_000_000_000, users: { Bob: ["staff"] } });
    expect(decode(enc.encoded, "TEST_KEY").startsWith(raw.content + "|")).toBe(true);
    expect(raw.contentHash).toBe(enc.contentHash);
  });

  it("adds the other parts after the users, without the ones that are missing", async () => {
    const gen = new WhitelistGeneration();
    vi.spyOn(gen, "getWhitelistUsers").mockResolvedValue([{ vrchatUsername: "Bob", roles: ["staff"] }]);
    const gallery = { v: 1, items: [] };
    const changes = { gallery: { v: 1 as const, items: [] } };
    db.parts.mockResolvedValue({ members: { month: "x", roles: [], list: {} }, posters: undefined, gallery });

    const { content } = await gen.generateWhitelistContentV2("g1", new Date(1_000_000_000_000), "github", changes);

    expect(db.parts).toHaveBeenCalledWith("g1", "github", changes);
    expect(content).toBe(
      '{"v":2,"generatedAt":1000000000,"users":{"Bob":["staff"]},"members":{"month":"x","roles":[],"list":{}},"gallery":{"v":1,"items":[]}}',
    );
  });

  it("only gets a new time when something changed, separately for the API and GitHub", async () => {
    const gen = new WhitelistGeneration();
    vi.spyOn(gen, "getWhitelistUsers").mockResolvedValue([{ vrchatUsername: "Bob", roles: ["staff"] }]);
    const at = async (seconds: number, version: number, target: "api" | "github" = "api") => {
      db.parts.mockResolvedValue({ posters: { version } });
      return (await gen.generateWhitelistContentV2("g1", new Date(seconds * 1000), target)).generatedAt;
    };
    expect(await at(100, 1)).toBe(100);
    expect(await at(160, 1)).toBe(100);
    expect(await at(170, 2, "github")).toBe(170);
    expect(await at(220, 1)).toBe(100);
    expect(await at(280, 2)).toBe(280);
    expect(await at(340, 2, "github")).toBe(170);
  });

  it("has no members either while the whitelist is cleared", async () => {
    const gen = new WhitelistGeneration();
    db.parts.mockResolvedValue({ members: { month: "x", roles: ["Captain"], list: { Bob: { r: [0] } } } });
    gen.setCleared("g1", true);
    expect(JSON.parse((await gen.generateWhitelistContentV2("g1")).content)).toMatchObject({
      users: {}, members: { roles: [], list: {} },
    });
  });
});
