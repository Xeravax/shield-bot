import { AttachmentBuilder, escapeMarkdown } from "discord.js";
import type { GalleryItem } from "../../generated/prisma/index.js";
import { auditLogManager } from "../../main.js";
import { loggers } from "../../utility/logger.js";
import type { PostLogOptions } from "../logging/auditLogManager.js";

const PREVIEW_NAME = "preview.jpg";

type Field = NonNullable<PostLogOptions["fields"]>[number];

async function userField(name: string, userId: string): Promise<Field> {
  return { name, value: await auditLogManager.formatUser(userId), inline: true };
}

function itemFields(item: GalleryItem): Field[] {
  const size = `${item.width}×${item.height}, ${(item.bytes / 1024 / 1024).toFixed(1)} MB`;
  return [
    { name: "Folder", value: item.ownerId === null ? "Shared, for everyone" : `\`${item.folder}\``, inline: true },
    {
      name: item.type === "VIDEO" ? "Video" : "Picture",
      value: item.durationSeconds ? `${size}, ${item.durationSeconds} s` : size,
      inline: true,
    },
  ];
}

/** Does not hold up or fail the upload or removal itself. */
function post(guildId: string, build: () => Promise<Omit<PostLogOptions, "guildId" | "category">>): void {
  void (async () => {
    try {
      await auditLogManager.postLog({
        guildId,
        category: "gallery",
        allowedMentions: { parse: [] },
        ...(await build()),
      });
    } catch (error) {
      loggers.bot.warn("Failed to log a gallery change", error);
    }
  })();
}

/** The preview is attached, so staff can still see what it was after the upload is removed. */
export function logGalleryUpload(item: GalleryItem, url: string, thumbnail: Buffer): void {
  post(item.guildId, async () => ({
    title: item.ownerId === null ? "Shared Gallery Upload" : "Gallery Upload",
    description: `**${escapeMarkdown(item.title)}**\n${url}`,
    severity: "success",
    fields: [await userField("Uploaded by", item.uploadedBy), ...itemFields(item)],
    files: [new AttachmentBuilder(thumbnail, { name: PREVIEW_NAME })],
    imageUrl: `attachment://${PREVIEW_NAME}`,
    footer: `Gallery item ${item.id}`,
  }));
}

export function logGalleryRemoval(item: GalleryItem, removedBy: string, path: string): void {
  const own = item.uploadedBy === removedBy;
  post(item.guildId, async () => ({
    title: own ? "Gallery Upload Removed" : "Gallery Upload Removed by Staff",
    description: `**${escapeMarkdown(item.title)}**\n\`${path}\``,
    severity: own ? "info" : "warn",
    fields: [
      await userField("Removed by", removedBy),
      ...(own ? [] : [await userField("Uploaded by", item.uploadedBy)]),
      ...itemFields(item),
    ],
    footer: `Gallery item ${item.id}`,
  }));
}
