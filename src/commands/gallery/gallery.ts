import {
  ApplicationCommandOptionType,
  Attachment,
  AutocompleteInteraction,
  CommandInteraction,
  EmbedBuilder,
  MessageFlags,
  User,
} from "discord.js";
import { Discord, Guard, Slash, SlashGroup, SlashOption } from "discordx";
import { canManageGallery, canUploadToGallery } from "../../managers/gallery/galleryAccess.js";
import { GalleryError, galleryManager } from "../../managers/gallery/galleryManager.js";
import { GALLERY_TITLE_MAX_LENGTH } from "../../managers/gallery/galleryManifest.js";
import { GuildGuard, resolveGuildMember } from "../../utility/guards.js";
import { loggers } from "../../utility/logger.js";

const EMBED_LIMIT = 4000;

@Discord()
@SlashGroup({ name: "gallery", description: "Pictures and videos to show in the VRChat worlds" })
@SlashGroup("gallery")
export class GalleryCommands {
  @Slash({ name: "upload", description: "Hosts, trainers and staff: upload a picture or video to your own folder (public)" })
  @Guard(GuildGuard)
  async upload(
    @SlashOption({
      name: "file",
      description: "PNG, JPEG or WebP, or a video of at most 3 minutes (MP4, MOV, WebM)",
      required: true,
      type: ApplicationCommandOptionType.Attachment,
    })
    file: Attachment,
    @SlashOption({
      name: "title",
      description: "Name shown in the gallery (default: the file name)",
      required: false,
      type: ApplicationCommandOptionType.String,
      maxLength: GALLERY_TITLE_MAX_LENGTH,
    })
    title: string | null,
    interaction: CommandInteraction,
  ): Promise<void> {
    await this.handleUpload(interaction, file, title, false);
  }

  @Slash({ name: "upload-shared", description: "Staff: upload a picture or video that everyone can use" })
  @Guard(GuildGuard)
  async uploadShared(
    @SlashOption({
      name: "file",
      description: "PNG, JPEG or WebP, or a video of at most 3 minutes (MP4, MOV, WebM)",
      required: true,
      type: ApplicationCommandOptionType.Attachment,
    })
    file: Attachment,
    @SlashOption({
      name: "title",
      description: "Name shown in the gallery (default: the file name)",
      required: false,
      type: ApplicationCommandOptionType.String,
      maxLength: GALLERY_TITLE_MAX_LENGTH,
    })
    title: string | null,
    interaction: CommandInteraction,
  ): Promise<void> {
    await this.handleUpload(interaction, file, title, true);
  }

  private async handleUpload(
    interaction: CommandInteraction,
    file: Attachment,
    title: string | null,
    shared: boolean,
  ): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const member = await resolveGuildMember(interaction);
      if (!(await (shared ? canManageGallery(member) : canUploadToGallery(member)))) {
        await interaction.editReply({
          content: shared
            ? "❌ Only staff can upload to the shared folder."
            : "❌ Only event hosts, trainers and staff can upload to the gallery.",
        });
        return;
      }
      const { item, url, published } = await galleryManager.upload({
        guildId: interaction.guildId!,
        uploadedBy: interaction.user.id,
        shared,
        title,
        file: { url: file.url, name: file.name, size: file.size },
      });
      const size = `${item.width}×${item.height}, ${(item.bytes / 1024 / 1024).toFixed(1)} MB`;
      await interaction.editReply({
        content: [
          `✅ **${item.title}** is added to ${shared ? "the shared folder, for everyone" : "your folder"} (${size}).`,
          `\`\`\`\n${url}\n\`\`\``,
          published
            ? "The link works in a minute or two."
            : "The link works in about 10 minutes: uploads are published together.",
          ...(item.type === "VIDEO"
            ? ["In VRChat, players need **Allow Untrusted URLs** in their settings to see videos from this address."]
            : []),
        ].join("\n"),
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "uploading to the gallery", error);
    }
  }

  @Slash({ name: "list", description: "Show gallery uploads and their links" })
  @Guard(GuildGuard)
  async list(
    @SlashOption({
      name: "shared",
      description: "Show the shared folder instead of your own",
      required: false,
      type: ApplicationCommandOptionType.Boolean,
    })
    shared: boolean | null,
    @SlashOption({
      name: "member",
      description: "Staff: show the folder of this member",
      required: false,
      type: ApplicationCommandOptionType.User,
    })
    member: User | null,
    interaction: CommandInteraction,
  ): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      if (!shared && member && member.id !== interaction.user.id && !(await canManageGallery(await resolveGuildMember(interaction)))) {
        await interaction.editReply({ content: "❌ Only staff can list the uploads of another member." });
        return;
      }
      const owner = shared ? null : (member ?? interaction.user).id;
      const items = await galleryManager.list(interaction.guildId!, owner);
      if (items.length === 0) {
        await interaction.editReply({ content: "ℹ️ There is nothing in this folder yet." });
        return;
      }

      let description = "";
      let shown = 0;
      for (const item of items) {
        const line = `${item.type === "VIDEO" ? "🎬" : "🖼️"} **${item.title}**${item.publishedAt ? "" : " (not public yet)"}\n${item.url}\n`;
        if (description.length + line.length > EMBED_LIMIT) {
          break;
        }
        description += line;
        shown++;
      }
      const embed = new EmbedBuilder()
        .setTitle(shared ? "Shared gallery" : "Gallery folder")
        .setDescription(description)
        .setFooter({ text: shown < items.length ? `Newest ${shown} of ${items.length}` : `${items.length} in total` });
      await interaction.editReply({ embeds: [embed] });
    } catch (error: unknown) {
      await this.replyError(interaction, "listing the gallery", error);
    }
  }

  @Slash({ name: "delete", description: "Remove one of your gallery uploads (staff: anyone's)" })
  @Guard(GuildGuard)
  async delete(
    @SlashOption({
      name: "item",
      description: "The upload to remove",
      required: true,
      type: ApplicationCommandOptionType.Integer,
      autocomplete: true,
    })
    itemId: number,
    interaction: CommandInteraction | AutocompleteInteraction,
  ): Promise<void> {
    const guildId = interaction.guildId!;
    const staff = await canManageGallery(await resolveGuildMember(interaction));
    if (interaction.isAutocomplete()) {
      const query = String(interaction.options.getFocused()).toLowerCase();
      const items = await galleryManager.removable(guildId, interaction.user.id, staff);
      await interaction.respond(
        items
          .map((item) => ({ name: `${item.title} (${item.folder})`.slice(0, 100), value: item.id }))
          .filter((choice) => choice.name.toLowerCase().includes(query))
          .slice(0, 25),
      );
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const result = await galleryManager.remove({ guildId, itemId, userId: interaction.user.id, isStaff: staff });
      await interaction.editReply({
        content: result
          ? `✅ **${result.item.title}** is removed. The link stops working ${result.published ? "in a few minutes" : "in about 10 minutes"}.`
          : "❌ That upload does not exist, or is not yours. Choose one from the list.",
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "removing from the gallery", error);
    }
  }

  private async replyError(interaction: CommandInteraction, action: string, error: unknown): Promise<void> {
    if (error instanceof GalleryError) {
      await interaction.editReply({ content: `❌ ${error.message}` });
      return;
    }
    loggers.bot.error(`Error ${action}`, error);
    await interaction.editReply({ content: "❌ Something went wrong. Try again later, or tell staff if it keeps happening." });
  }
}
