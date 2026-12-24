import type { Client } from "discord.js";
import { beforeEach, describe, expect, it, vi } from "vitest";
import type { GalleryItem } from "../../generated/prisma/index.js";
import type { PostLogOptions } from "../logging/auditLogManager.js";

const mocks = vi.hoisted(() => ({
  postLog: vi.fn(),
  formatUser: vi.fn(async (id: string) => `<@${id}>`),
}));
vi.mock("../../main.js", () => ({ prisma: {}, auditLogManager: mocks }));

import { AuditLogManager } from "../logging/auditLogManager.js";
import type { LoggingSetupManager } from "../logging/loggingSetup.js";
import { logGalleryRemoval, logGalleryUpload } from "./galleryAuditLog.js";

const picture = {
  id: 15, guildId: "guild", ownerId: "1", uploadedBy: "1", folder: "alex", fileName: "a-1.jpg", title: "My *pic*",
  type: "IMAGE", bytes: 1_572_864, width: 1920, height: 1080, durationSeconds: null,
} as GalleryItem;
const sharedVideo = { ...picture, ownerId: null, folder: "shared", type: "VIDEO", durationSeconds: 48 } as GalleryItem;

async function logged(): Promise<PostLogOptions> {
  await vi.waitFor(() => expect(mocks.postLog).toHaveBeenCalledOnce());
  return mocks.postLog.mock.calls[0]![0] as PostLogOptions;
}
/** As the logging system draws it, which throws when Discord would not accept it. */
const embed = (options: PostLogOptions) =>
  new AuditLogManager({} as Client, {} as LoggingSetupManager).buildEmbed(options).toJSON();

describe("gallery audit log", () => {
  beforeEach(() => vi.clearAllMocks());

  it("logs who uploaded what, with the link and the preview picture", async () => {
    logGalleryUpload(picture, "https://o.github.io/r/gallery/alex/a-1.jpg", Buffer.from("jpeg"));
    const options = await logged();
    expect(options).toMatchObject({ guildId: "guild", category: "gallery", allowedMentions: { parse: [] } });
    expect(options.files?.map((file) => [file.name, String(file.attachment)])).toEqual([["preview.jpg", "jpeg"]]);
    expect(embed(options)).toMatchObject({
      title: "Gallery Upload",
      description: "**My \\*pic\\***\nhttps://o.github.io/r/gallery/alex/a-1.jpg",
      image: { url: "attachment://preview.jpg" },
      footer: { text: "Gallery item 15" },
      fields: [
        { name: "Uploaded by", value: "<@1>" },
        { name: "Folder", value: "`alex`" },
        { name: "Picture", value: "1920×1080, 1.5 MB" },
      ],
    });
  });

  it("makes clear when an upload is for everyone", async () => {
    logGalleryUpload(sharedVideo, "https://o.github.io/x.mp4", Buffer.from("jpeg"));
    expect(embed(await logged())).toMatchObject({
      title: "Shared Gallery Upload",
      fields: [{}, { value: "Shared, for everyone" }, { name: "Video", value: "1920×1080, 1.5 MB, 48 s" }],
    });
  });

  it("logs somebody removing their own upload", async () => {
    logGalleryRemoval(picture, "1", "gallery/alex/a-1.jpg");
    const options = await logged();
    expect(options.severity).toBe("info");
    expect(embed(options)).toMatchObject({ title: "Gallery Upload Removed", fields: [{ name: "Removed by" }, {}, {}] });
  });

  it("names both people when staff remove the upload of somebody else", async () => {
    logGalleryRemoval(picture, "9", "gallery/alex/a-1.jpg");
    const options = await logged();
    expect(options.severity).toBe("warn");
    expect(embed(options)).toMatchObject({
      title: "Gallery Upload Removed by Staff",
      fields: [{ name: "Removed by", value: "<@9>" }, { name: "Uploaded by", value: "<@1>" }, {}, {}],
    });
  });

  it("does not throw when logging fails", async () => {
    mocks.postLog.mockRejectedValueOnce(new Error("Discord is down"));
    expect(() => logGalleryUpload(picture, "https://o.github.io/x.jpg", Buffer.from("jpeg"))).not.toThrow();
    await logged();
  });
});
