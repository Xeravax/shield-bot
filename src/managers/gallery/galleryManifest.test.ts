import { describe, expect, it } from "vitest";
import {
  buildGalleryManifest,
  cleanTitle,
  firstFreeSlot,
  GALLERY_MAX_ITEMS,
  newFileName,
  newMemberFolder,
  slugify,
  type GalleryRow,
} from "./galleryManifest.js";

const row = (id: number, slot: number, extra: Partial<GalleryRow> = {}): GalleryRow => ({
  id, slot, ownerId: "1", folder: "alex", fileName: `pic-${id}.png`, title: `Pic ${id}`, type: "IMAGE",
  width: 10, height: 20, durationSeconds: null, deletedAt: null, ...extra,
});
const build = (rows: GalleryRow[]) =>
  buildGalleryManifest("https://o.github.io/r", "gallery", rows, new Map([["1", "Älex ✨"]]));

describe("gallery names", () => {
  it("makes readable folders from the names people really use", () => {
    expect(slugify("-Sᴇʀᴇɴɪᴛʏ-")).toBe("serenity");
    expect(slugify("Cpl. _ALTAİR_")).toBe("cpl-altair");
    expect(slugify("♡Polarsaucer♡")).toBe("polarsaucer");
    expect(slugify("Ünï ✨ x")).toBe("uni-x");
  });

  it("never gives a member a reserved folder or one of somebody else", () => {
    expect(newMemberFolder("Shared", new Set())).toBe("member");
    expect(newMemberFolder("previews", new Set())).toBe("member");
    expect(newMemberFolder("日本語", new Set(["member"]))).toBe("member-2");
    expect(newMemberFolder("Alex", new Set(["alex", "alex-2"]))).toBe("alex-3");
    expect(newMemberFolder("../../whitelist", new Set())).toBe("whitelist");
  });

  it("keeps file names safe and unique", () => {
    expect(newFileName("../a b?.png", "jpg")).toMatch(/^a-b-png-[0-9a-f]{6}\.jpg$/);
    expect(newFileName("日本語", "mp4")).toMatch(/^file-[0-9a-f]{6}\.mp4$/);
    expect(newFileName("a", "jpg")).not.toBe(newFileName("a", "jpg"));
    expect(cleanTitle(" a\n\u0000 b ")).toBe("a b");
    expect(cleanTitle("\n")).toBe("Untitled");
    expect([...cleanTitle("✨".repeat(100))]).toHaveLength(60);
  });
});

describe("firstFreeSlot", () => {
  it("fills gaps first and stops when the gallery is full", () => {
    expect(firstFreeSlot([])).toBe(0);
    expect(firstFreeSlot([0, 1, 3])).toBe(2);
    expect(firstFreeSlot(Array.from({ length: GALLERY_MAX_ITEMS }, (_, i) => i))).toBeNull();
  });
});

describe("buildGalleryManifest", () => {
  it("tells the world which baked preview belongs to the item, and which address to copy", () => {
    const manifest = build([
      row(1, 0),
      row(2, 21, { ownerId: null, folder: "shared", fileName: "clip-a.mp4", type: "VIDEO", durationSeconds: 12 }),
    ]);
    expect(manifest.items[0]).toEqual({
      id: 2, type: "video", title: "Pic 2",
      url: "https://o.github.io/r/gallery/shared/clip-a.mp4",
      preview: 21, previewUrl: "https://o.github.io/r/gallery/previews/PREVIEW_21.jpg",
      shared: true, owner: "", width: 10, height: 20, duration: 12,
    });
    expect(manifest.items[1]).toMatchObject({ type: "image", owner: "Älex ✨", shared: false, preview: 0, duration: 0 });
  });

  it("hides a removed item at once, also while its files wait for the next commit", () => {
    expect(build([row(1, 0), row(2, 1, { deletedAt: new Date() })]).items.map((item) => item.id)).toEqual([1]);
  });
});
