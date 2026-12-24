import { execFileSync, spawnSync } from "child_process";
import { existsSync, mkdtempSync, readFileSync, rmSync } from "fs";
import os from "os";
import path from "path";
import sharp from "sharp";
import { afterAll, describe, expect, it, vi } from "vitest";
import { GalleryError, MAX_VIDEO_BYTES, prepareMedia } from "./galleryMedia.js";

const solid = (width: number, height: number, background: string | { r: number; g: number; b: number; alpha?: number }, channels: 3 | 4 = 3) =>
  sharp({ create: { width, height, channels, background } });

describe("pictures", () => {
  it("makes a too large picture fit VRChat's 2048 limit, and keeps its shape", async () => {
    const media = await prepareMedia(await solid(3840, 2160, "red").png().toBuffer());
    expect(media).toMatchObject({ type: "IMAGE", extension: "jpg", width: 2048, height: 1152, durationSeconds: null });
    expect(await sharp(media.bytes).metadata()).toMatchObject({ format: "jpeg", width: 2048, height: 1152 });
    expect(await sharp(media.thumbnail).metadata()).toMatchObject({ format: "jpeg", width: 512, height: 288 });
  });

  it("does not enlarge a small picture", async () => {
    const media = await prepareMedia(await solid(100, 50, "red").webp().toBuffer());
    expect(media).toMatchObject({ extension: "jpg", width: 100, height: 50 });
  });

  it("keeps transparency as PNG, but not for a PNG that only could be transparent", async () => {
    const see = await prepareMedia(await solid(20, 20, { r: 0, g: 0, b: 0, alpha: 0.5 }, 4).png().toBuffer());
    expect(see.extension).toBe("png");
    expect((await sharp(see.bytes).metadata()).hasAlpha).toBe(true);
    const opaque = await prepareMedia(await solid(20, 20, { r: 0, g: 0, b: 0, alpha: 1 }, 4).png().toBuffer());
    expect(opaque.extension).toBe("jpg");
  });

  it("turns phone pictures upright and removes the location", async () => {
    const photo = await solid(40, 20, "red")
      .jpeg()
      .withExif({ IFD3: { GPSLatitudeRef: "N", GPSLatitude: "52/1 5/1 0/1" } })
      .withMetadata({ orientation: 6 })
      .toBuffer();
    expect(await sharp(photo).metadata()).toMatchObject({ width: 40, height: 20, orientation: 6, exif: expect.anything() });
    const media = await prepareMedia(photo);
    expect([media.width, media.height]).toEqual([20, 40]);
    expect((await sharp(media.bytes).metadata()).exif).toBeUndefined();
  });

  it("refuses what is not a picture or video", async () => {
    const gif = await solid(5, 5, "red").gif().toBuffer();
    for (const input of [Buffer.alloc(0), Buffer.from("a"), Buffer.from("<html></html>"), gif]) {
      await expect(prepareMedia(input)).rejects.toBeInstanceOf(GalleryError);
    }
  });
});

describe("videos without ffmpeg", () => {
  it("says what is wrong instead of failing with a technical error", async () => {
    vi.stubEnv("FFMPEG_PATH", path.join(os.tmpdir(), "no-such-ffmpeg"));
    const mp4 = Buffer.concat([Buffer.from([0, 0, 0, 24]), Buffer.from("ftypisom"), Buffer.alloc(12)]);
    await expect(prepareMedia(mp4)).rejects.toThrow(/ffmpeg is missing/);
    vi.unstubAllEnvs();
  });
});

// CI has no ffmpeg by default; these run where it is installed.
describe.skipIf(spawnSync("ffmpeg", ["-version"]).status !== 0)("videos", { timeout: 60_000 }, () => {
  const folder = mkdtempSync(path.join(os.tmpdir(), "gallery-test-"));
  afterAll(() => rmSync(folder, { recursive: true, force: true }));
  const make = (name: string, ...args: string[]) => {
    const file = path.join(folder, name);
    execFileSync("ffmpeg", ["-loglevel", "error", "-y", "-f", "lavfi", "-i", ...args, file]);
    return readFileSync(file);
  };
  const inspect = (bytes: Buffer) =>
    spawnSync("ffmpeg", ["-hide_banner", "-i", "pipe:0"], { input: bytes }).stderr.toString();

  it("converts HEVC 10-bit with a location to H.264 that starts at once, with a thumbnail", async () => {
    const source = make(
      "phone.mov", "testsrc=size=2560x1440:rate=30:duration=2", "-f", "lavfi", "-i", "sine=duration=2",
      "-c:v", "libx265", "-x265-params", "log-level=error", "-pix_fmt", "yuv420p10le", "-c:a", "aac",
      "-metadata", "location=+52.0907+005.1214/", "-metadata", "title=secret",
    );
    expect(source.includes("+52.0907")).toBe(true);
    const media = await prepareMedia(source);
    expect(media).toMatchObject({ type: "VIDEO", extension: "mp4", width: 1920, height: 1080, durationSeconds: 2 });
    const info = inspect(media.bytes);
    expect(info).toMatch(/Video: h264.*yuv420p[(,]/);
    expect(info).toMatch(/Audio: aac/);
    expect(media.bytes.includes("+52.0907")).toBe(false);
    expect(media.bytes.includes("secret")).toBe(false);
    expect(media.bytes.indexOf("moov")).toBeLessThan(media.bytes.indexOf("mdat"));
    expect(await sharp(media.thumbnail).metadata()).toMatchObject({ format: "jpeg", width: 512, height: 288 });
    expect(existsSync(".gallery-tmp")).toBe(false);
  });

  it("accepts WebM, portrait and without sound", async () => {
    const media = await prepareMedia(
      make("clip.webm", "testsrc=size=300x501:rate=10:duration=1", "-c:v", "libvpx", "-deadline", "realtime"),
    );
    expect(media.type).toBe("VIDEO");
    expect(media.height).toBeGreaterThan(media.width);
    expect([media.width % 2, media.height % 2]).toEqual([0, 0]);
  });

  it("keeps the longest video under the size limit, also when it is hard to compress", async () => {
    // Noise is the worst case. Small and slow, so that making it here stays quick.
    const media = await prepareMedia(
      make("noise.mp4", "nullsrc=size=640x360:rate=5:duration=179,geq=random(1)*255:128:128",
        "-c:v", "libx264", "-preset", "ultrafast", "-b:v", "2000k", "-maxrate", "2000k", "-bufsize", "2000k"),
    );
    // Close to the limit: proves that this sample needs it.
    expect(media.bytes.length).toBeGreaterThan(MAX_VIDEO_BYTES / 2);
    expect(media.bytes.length).toBeLessThanOrEqual(MAX_VIDEO_BYTES);
    expect(media.durationSeconds).toBe(179);
  });

  it("refuses videos over 3 minutes and files with only sound", async () => {
    const long = make("long.mp4", "color=size=16x16:rate=1:duration=200", "-c:v", "libx264");
    await expect(prepareMedia(long)).rejects.toThrow(/maximum is 3 minutes/);
    const sound = make("sound.mp4", "sine=duration=1", "-c:a", "aac");
    await expect(prepareMedia(sound)).rejects.toThrow(/no readable video/);
  });
});
