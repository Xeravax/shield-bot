import crypto from "crypto";
import sharp from "sharp";
import { afterEach, beforeEach, describe, expect, it, vi } from "vitest";
import type { GalleryItem } from "../../generated/prisma/index.js";

const audit = vi.hoisted(() => ({ logGalleryUpload: vi.fn(), logGalleryRemoval: vi.fn() }));
vi.mock("./galleryAuditLog.js", () => audit);

const GID = "813926536457224212";
const mocks = vi.hoisted(() => ({ rows: [] as GalleryItem[], env: { ENV: "production" } as Record<string, string> }));

/** Just enough of Prisma's filters for the queries of the gallery. */
function matches(row: Record<string, unknown>, where: Record<string, unknown> = {}): boolean {
  return Object.entries(where).every(([key, want]) => {
    if (key === "OR") {
      return (want as Array<Record<string, unknown>>).some((part) => matches(row, part));
    }
    if (want && typeof want === "object") {
      const test = want as { not?: unknown; in?: unknown[] };
      return "in" in test ? test.in!.includes(row[key]) : row[key] !== test.not;
    }
    return row[key] === want;
  });
}

vi.mock("../../config/env.js", () => ({ getEnv: () => mocks.env }));
vi.mock("../patrol/patrolLeaderboard.js", () => ({
  loadNames: async (_guild: string, ids: string[]) => new Map(ids.map((id) => [id, id === "2" ? "Alex" : `Älex`])),
}));
vi.mock("../../main.js", () => {
  let nextId = 1;
  const find = (where?: Record<string, unknown>) => mocks.rows.filter((row) => matches(row, where));
  return {
    prisma: {
      guildSettings: { findUnique: async () => null },
      $transaction: (all: Promise<unknown>[]) => Promise.all(all),
      galleryItem: {
        findMany: async ({ where }: { where?: Record<string, unknown> }) => find(where).map((row) => ({ ...row })),
        findFirst: async ({ where }: { where: Record<string, unknown> }) => find(where)[0] ?? null,
        create: async ({ data }: { data: Partial<GalleryItem> }) => {
          const row = { id: nextId++, publishedAt: null, deletedAt: null, createdAt: new Date(), ...data } as GalleryItem;
          mocks.rows.push(row);
          return { ...row };
        },
        update: async ({ where, data }: { where: { id: number }; data: Partial<GalleryItem> }) =>
          Object.assign(find(where)[0]!, data),
        updateMany: async ({ where, data }: { where: Record<string, unknown>; data: Partial<GalleryItem> }) =>
          find(where).forEach((row) => Object.assign(row, data)),
        deleteMany: async ({ where }: { where: Record<string, unknown> }) => {
          mocks.rows = mocks.rows.filter((row) => !matches(row, where));
        },
      },
    },
  };
});

import { GalleryManager, MEMBER_MAX_ITEMS, PUBLISH_INTERVAL_MS } from "./galleryManager.js";
import { GALLERY_MAX_ITEMS, type GalleryManifest } from "./galleryManifest.js";

/** GitHub's git API in memory, as strict as the real one where that matters here. */
class FakeGitHub {
  blobs = new Map<string, Buffer>();
  trees = new Map<string, Map<string, string>>();
  commits = new Map<string, { tree: string; parent: string; message: string }>();
  head = "";
  extraBytes = 0;
  failRefUpdates = 0;
  down = false;

  constructor() {
    this.push({ "whitelist.txt": "secret list" }, "start");
  }
  private sha(value: string | Buffer) {
    return crypto.createHash("sha1").update(value).digest("hex");
  }
  addBlob(content: Buffer) {
    const sha = this.sha(content);
    this.blobs.set(sha, content);
    return sha;
  }
  private addTree(files: Map<string, string>) {
    const sha = this.sha(JSON.stringify([...files].sort()));
    this.trees.set(sha, files);
    return sha;
  }
  private addCommit(tree: string, parent: string, message: string) {
    const sha = this.sha(`${tree}${parent}${message}${this.commits.size}`);
    this.commits.set(sha, { tree, parent, message });
    return sha;
  }
  /** A commit by another part of the bot. */
  push(files: Record<string, string>, message: string) {
    const next = new Map(this.files);
    for (const [path, text] of Object.entries(files)) {
      next.set(path, this.addBlob(Buffer.from(text)));
    }
    this.head = this.addCommit(this.addTree(next), this.head, message);
  }
  get files(): Map<string, string> {
    return this.trees.get(this.commits.get(this.head)?.tree ?? "") ?? new Map();
  }
  get log(): string[] {
    const messages: string[] = [];
    for (let at = this.head; at; at = this.commits.get(at)!.parent) {
      messages.unshift(this.commits.get(at)!.message);
    }
    return messages;
  }
  read(path: string) {
    return this.blobs.get(this.files.get(path) ?? "");
  }
  manifest(root = "gallery") {
    return JSON.parse(this.read(`${root}/gallery.json`)!.toString()) as GalleryManifest;
  }

  handle(url: string, init: RequestInit = {}): Response {
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (this.down) {
      return reply({ message: "Unavailable" }, 503);
    }
    const path = url.replace("https://api.github.com/repos/o/r/git/", "");
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const [kind, id = ""] = path.split("?")[0]!.split("/");
    if (kind === "ref") {
      return reply({ object: { sha: this.head } });
    }
    if (kind === "refs") {
      if (this.failRefUpdates > 0) {
        this.failRefUpdates--;
        this.push({ "whitelist.txt": `changed ${this.failRefUpdates}` }, "whitelist change");
      }
      if (this.commits.get(body.sha)!.parent !== this.head) {
        return reply({ message: "Update is not a fast forward" }, 422);
      }
      this.head = body.sha;
      return reply({});
    }
    if (kind === "commits") {
      return init.method === "POST"
        ? reply({ sha: this.addCommit(body.tree, body.parents[0], body.message) }, 201)
        : reply({ tree: { sha: this.commits.get(id)!.tree } });
    }
    if (kind === "blobs") {
      return init.method === "POST"
        ? reply({ sha: this.addBlob(Buffer.from(body.content, body.encoding)) }, 201)
        : reply({ content: this.blobs.get(id)!.toString("base64") });
    }
    if (init.method !== "POST") {
      const tree = [...this.trees.get(id)!].map(([p, sha]) => ({ path: p, type: "blob", size: this.blobs.get(sha)!.length }));
      return reply({ truncated: false, tree: [...tree, { path: "big", type: "blob", size: this.extraBytes }] });
    }
    const files = new Map(this.trees.get(body.base_tree)!);
    for (const entry of body.tree as Array<{ path: string; sha: string | null }>) {
      if (entry.sha === null ? !files.has(entry.path) : !this.blobs.has(entry.sha)) {
        return reply({ message: "GitRPC::BadObjectState" }, 422);
      }
      if (entry.sha === null) {
        files.delete(entry.path);
      } else {
        files.set(entry.path, entry.sha);
      }
    }
    return reply({ sha: this.addTree(files) }, 201);
  }
}

describe("GalleryManager", () => {
  let github: FakeGitHub;
  let manager: GalleryManager;
  let picture: Buffer;

  beforeEach(async () => {
    vi.clearAllMocks();
    mocks.rows = [];
    mocks.env = { ENV: "production" };
    github = new FakeGitHub();
    manager = new GalleryManager();
    picture = await sharp({ create: { width: 64, height: 32, channels: 3, background: "red" } }).png().toBuffer();
    vi.useFakeTimers({ toFake: ["Date"] });
    vi.stubEnv("GITHUB_TOKEN", "t");
    vi.stubEnv("GITHUB_REPO_OWNER", "o");
    vi.stubEnv("GITHUB_REPO_NAME", "r");
    vi.stubEnv("GITHUB_REPO_BRANCH", "main");
    vi.stubGlobal("fetch", async (url: string, init?: RequestInit) =>
      url.startsWith("https://cdn/") ? new Response(new Uint8Array(picture)) : github.handle(url, init));
  });
  afterEach(() => {
    vi.useRealTimers();
    vi.unstubAllGlobals();
    vi.unstubAllEnvs();
  });

  const upload = (uploadedBy = "1", shared = false, name = "My pic.png") =>
    manager.upload({ guildId: GID, uploadedBy, shared, file: { url: "https://cdn/x", name, size: 100 } });
  const later = () => vi.setSystemTime(Date.now() + PUBLISH_INTERVAL_MS + 1000);
  const paths = () => [...github.files.keys()].filter((p) => p.startsWith("gallery"));

  it("publishes the file, preview and list in one commit, in the uploader's folder", async () => {
    const { url, published } = await upload();
    expect(published).toBe(true);
    expect(url).toMatch(/^https:\/\/o\.github\.io\/r\/gallery\/alex\/my-pic-[0-9a-f]{6}\.jpg$/);
    expect(paths().sort()).toEqual([
      expect.stringMatching(/^gallery\/alex\/my-pic-\w+\.jpg$/),
      "gallery/gallery.json",
      "gallery/previews/PREVIEW_0.jpg",
    ]);
    expect(github.log).toEqual(["start", "chore(gallery): add 1, remove 0"]);
    expect((await sharp(github.read("gallery/previews/PREVIEW_0.jpg")).metadata()).format).toBe("jpeg");
    expect(github.manifest()).toEqual(await manager.getManifest(GID));
    expect(github.manifest().items[0]).toMatchObject({ url, title: "My pic", owner: "Älex", shared: false });
    expect(github.read("whitelist.txt")?.toString()).toBe("secret list");
  });

  it("keeps folders of members with the same name apart, and puts staff uploads in shared", async () => {
    await upload("1");
    await upload("2");
    await upload("2");
    await upload("2", true);
    expect(mocks.rows.map((row) => [row.folder, row.ownerId, row.slot])).toEqual([
      ["alex", "1", 0], ["alex-2", "2", 1], ["alex-2", "2", 2], ["shared", null, 3],
    ]);
  });

  it("collects uploads into one commit per interval, and only lists what is public", async () => {
    await upload();
    const second = await upload();
    await upload("2");
    expect(second.published).toBe(false);
    expect(github.log).toHaveLength(2);
    expect((await manager.getManifest(GID)).items).toHaveLength(1);
    await manager.publishAllDue();
    expect(github.log).toHaveLength(2);
    later();
    await manager.publishAllDue();
    expect(github.log.at(-1)).toBe("chore(gallery): add 2, remove 0");
    expect((await manager.getManifest(GID)).items).toHaveLength(3);
    later();
    await manager.publishAllDue();
    expect(github.log).toHaveLength(3);
  });

  it("does not overwrite a whitelist change that comes in between", async () => {
    github.failRefUpdates = 2;
    expect((await upload()).published).toBe(true);
    expect(github.log).toEqual(["start", "whitelist change", "whitelist change", "chore(gallery): add 1, remove 0"]);
    expect(github.read("whitelist.txt")?.toString()).toBe("changed 0");
  });

  it("removes every file, and lets only the owner or staff do it", async () => {
    const { item } = await upload("1");
    expect(await manager.remove({ guildId: GID, itemId: item.id, userId: "2", isStaff: false })).toBeNull();
    // Staff do not wait for the interval.
    expect((await manager.remove({ guildId: GID, itemId: item.id, userId: "2", isStaff: true }))?.published).toBe(true);
    expect(paths()).toEqual(["gallery/gallery.json"]);
    expect(github.manifest()).toMatchObject({ items: [] });
    expect(mocks.rows).toHaveLength(0);
  });

  it("writes every upload and removal to the audit log, and nothing that was refused", async () => {
    const { item, url } = await upload("1");
    expect(audit.logGalleryUpload).toHaveBeenCalledExactlyOnceWith(expect.objectContaining({ id: item.id }), url, expect.any(Buffer));
    const preview = audit.logGalleryUpload.mock.calls[0]![2] as Buffer;
    expect(preview.equals(github.read("gallery/previews/PREVIEW_0.jpg")!)).toBe(true);

    await manager.remove({ guildId: GID, itemId: item.id, userId: "2", isStaff: false });
    expect(audit.logGalleryRemoval).not.toHaveBeenCalled();
    await manager.remove({ guildId: GID, itemId: item.id, userId: "9", isStaff: true });
    expect(audit.logGalleryRemoval).toHaveBeenCalledExactlyOnceWith(
      expect.objectContaining({ id: item.id, uploadedBy: "1" }), "9", `gallery/alex/${item.fileName}`,
    );

    github.down = true;
    await expect(upload("1")).rejects.toThrow();
    expect(audit.logGalleryUpload).toHaveBeenCalledOnce();
  });

  it("does not let members remove shared items", async () => {
    const { item } = await upload("1", true);
    expect(await manager.remove({ guildId: GID, itemId: item.id, userId: "1", isStaff: false })).toBeNull();
  });

  it("can remove something that was never public", async () => {
    await upload();
    const { item } = await upload();
    await manager.remove({ guildId: GID, itemId: item.id, userId: "1", isStaff: false });
    later();
    await manager.publishAllDue();
    expect(github.manifest().items).toHaveLength(1);
    expect(mocks.rows).toHaveLength(1);
  });

  it("keeps an upload when publishing fails, and publishes it later", async () => {
    await upload();
    later();
    const handle = github.handle.bind(github);
    github.handle = (url, init) => (url.endsWith("/git/trees") ? new Response("{}", { status: 502 }) : handle(url, init));
    expect((await upload()).published).toBe(false);
    github.handle = handle;
    await manager.publishAllDue();
    expect(github.manifest().items).toHaveLength(2);
  });

  it("stores nothing when GitHub is not available", async () => {
    github.down = true;
    await expect(upload()).rejects.toThrow(/503/);
    expect(mocks.rows).toHaveLength(0);
  });

  it("refuses uploads that would take the Pages site over its limit", async () => {
    github.extraBytes = 900 * 1024 * 1024;
    await expect(upload()).rejects.toThrow(/no space left/);
  });

  it("limits members, but not the shared folder", async () => {
    await upload();
    const example = mocks.rows[0]!;
    mocks.rows = Array.from({ length: MEMBER_MAX_ITEMS }, (_, i) => ({ ...example, id: 100 + i, slot: i }));
    await expect(upload()).rejects.toThrow(/5 uploads/);
    expect((await upload("1", true)).item.slot).toBe(MEMBER_MAX_ITEMS);
    mocks.rows = [{ ...example, bytes: 50 * 1024 * 1024 }];
    await expect(upload()).rejects.toThrow(/50 MB/);
  });

  it("gives the preview number of a removed item to the next one, with the new picture", async () => {
    const { item } = await upload("1");
    await upload("2", true);
    await manager.remove({ guildId: GID, itemId: item.id, userId: "2", isStaff: true });
    const old = github.read("gallery/previews/PREVIEW_1.jpg");
    picture = await sharp({ create: { width: 32, height: 64, channels: 3, background: "blue" } }).png().toBuffer();
    expect((await upload("1")).item.slot).toBe(0);
    later();
    await manager.publishAllDue();
    expect(await sharp(github.read("gallery/previews/PREVIEW_0.jpg")).metadata()).toMatchObject({ width: 32, height: 64 });
    expect(github.read("gallery/previews/PREVIEW_1.jpg")).toEqual(old);
  });

  it("refuses uploads when every baked preview is in use", async () => {
    await upload();
    const example = mocks.rows[0];
    mocks.rows = Array.from({ length: GALLERY_MAX_ITEMS }, (_, i) => ({ ...example, id: 100 + i, slot: i, ownerId: `m${i}` }));
    await expect(upload("1", true)).rejects.toThrow(/full \(100 items\)/);
  });

  it("stays out of the real gallery in development, and out of other servers", async () => {
    mocks.env = { ENV: "development" };
    await upload();
    expect(paths().every((p) => p.startsWith("gallery-dev/"))).toBe(true);
    mocks.env = { ENV: "production", DASHBOARD_GUILD_ID: "999999999999999999" };
    await expect(upload()).rejects.toThrow(/main S\.H\.I\.E\.L\.D\. server/);
  });
});
