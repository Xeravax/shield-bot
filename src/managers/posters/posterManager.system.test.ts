import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";

const db = vi.hoisted(() => ({ version: 1, posters: [] as Array<Record<string, unknown>> }));
vi.mock("../../config/env.js", () => ({ getEnv: () => ({ PUBLIC_API_BASE_URL: "https://api" }) }));
vi.mock("../../main.js", () => ({
  prisma: {
    guildSettings: { findUnique: async () => null },
    communityPosterState: {
      upsert: async () => ({}),
      update: async () => ({ version: ++db.version }),
      findUniqueOrThrow: async () => ({ version: db.version, updatedAt: new Date(0) }),
    },
    communityPoster: {
      upsert: async () => ({}),
      update: async () => ({}),
      findMany: async () => db.posters,
      findUnique: async ({ where }: { where: { guildId_slot: { slot: number } } }) =>
        db.posters.find((poster) => poster.slot === where.guildId_slot.slot) ?? null,
    },
  },
}));

import { FakeGitHub } from "../../utility/github/fakeGitHub.js";
import { setSystemFileSource } from "../system/systemCommit.js";
import { posterManager } from "./posterManager.js";

const GID = "813926536457224212";

describe("posters and the v2 file", () => {
  let github: FakeGitHub;

  beforeEach(() => {
    db.version = 1;
    db.posters = [{ slot: 0, slug: "a", title: "A", enabled: true, imageFile: "FRAME_0.jpg", groupId: "" }];
    github = new FakeGitHub();
    vi.stubEnv("GITHUB_TOKEN", "t");
    vi.stubEnv("GITHUB_REPO_OWNER", "o");
    vi.stubEnv("GITHUB_REPO_NAME", "r");
    vi.stubEnv("GITHUB_REPO_BRANCH", "main");
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) => github.handle(url, init));
    setSystemFileSource(async () => ({ path: "v2.txt", content: `v2 with posters ${db.version}` }));
  });
  afterEach(() => {
    setSystemFileSource(null);
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  it("commits a changed list and the v2 file with it together", async () => {
    await posterManager.updatePosterMeta({ guildId: GID, slot: 0, title: "B", updatedBy: "1" });
    expect(github.log).toHaveLength(2);
    expect(github.read("v2.txt")!.toString()).toBe("v2 with posters 2");
    expect(JSON.parse(github.read("station/poster.json")!.toString())).toMatchObject({ version: 2 });
  });

  it("leaves the v2 file alone for a picture that is not in the list", async () => {
    const image = await sharp({ create: { width: 32, height: 32, channels: 3, background: "red" } }).png().toBuffer();
    await posterManager.setJotmPicture({ guildId: GID, image, mimeType: "image/png", updatedBy: "1" });
    expect(github.log).toHaveLength(2);
    expect(github.read("v2.txt")).toBeUndefined();
  });

  it("still publishes the list when the v2 file cannot be made", async () => {
    setSystemFileSource(async () => {
      throw new Error("no database");
    });
    await posterManager.forceUpdate(GID);
    expect(github.read("station/poster.json")).toBeDefined();
    expect(github.read("v2.txt")).toBeUndefined();
  });
});
