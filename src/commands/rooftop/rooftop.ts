import {
  ApplicationCommandOptionType,
  AttachmentBuilder,
  AutocompleteInteraction,
  CommandInteraction,
  EmbedBuilder,
  MessageFlags,
} from "discord.js";
import { Discord, Slash, SlashGroup, SlashOption, Guard } from "discordx";
import {
  addRooftopText,
  listRooftopTexts,
  removeRooftopText,
  ROOFTOP_TEXT_MAX_LENGTH,
  type RooftopTextKind,
} from "../../managers/rooftop/rooftopTexts.js";
import { GitHubPublisher } from "../../managers/whitelist/githubPublisher.js";
import { PermissionNodeGuard } from "../../utility/guards.js";
import { loggers } from "../../utility/logger.js";

const EMBED_LIMIT = 4000;
const NAMES: Record<RooftopTextKind, { one: string; many: string; file: string }> = {
  announcement: { one: "Announcement", many: "Rooftop announcements", file: "announcements.txt" },
  wheel: { one: "Wheel answer", many: "Spin The Wheel answers", file: "spin-the-wheel.txt" },
};

@Discord()
@SlashGroup({
  name: "rooftop",
  description: "Rooftop file management commands",
})
@SlashGroup("rooftop")
export class RooftopCommands {
  private githubPublisher = new GitHubPublisher();

  @Slash({ name: "force-update", description: "Force update rooftop files on GitHub" })
  @Guard(PermissionNodeGuard("rooftop.command.force-update"))
  async forceUpdate(interaction: CommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    try {
      const result = await this.githubPublisher.updateRepositoryWithRooftopFiles(
        interaction.guildId!,
        `chore(rooftop): force update rooftop files`,
      );
      await interaction.editReply({
        content: result.updated
          ? `✅ Successfully updated rooftop files on GitHub.\nCommit: ${result.commitSha}\nFiles: ${result.paths.join(", ")}\n\nConfigure VIPSystem **Combined Role List URL** to your GitHub raw URL:\n\`https://raw.githubusercontent.com/<owner>/<repo>/<branch>/rooftop/permissions.json\`\n\nOr use the Shield API:\n\`https://api.vrcshield.com/api/vrchat/${interaction.guildId}/rooftop/permissions\``
          : "✅ The rooftop files on GitHub were already up to date.",
      });
    } catch (error: unknown) {
      loggers.bot.error("Error forcing rooftop files update", error);
      await interaction.editReply({
        content: `❌ Error updating rooftop files: ${error instanceof Error ? error.message : "Unknown error"}`,
      });
    }
  }

  @Slash({ name: "announcement", description: "Add a new announcement" })
  @Guard(PermissionNodeGuard("rooftop.command.announcement"))
  async announcement(
    @SlashOption({
      description: "The announcement text to add",
      name: "content",
      required: true,
      type: ApplicationCommandOptionType.String,
      maxLength: ROOFTOP_TEXT_MAX_LENGTH,
    })
    content: string,
    interaction: CommandInteraction,
  ): Promise<void> {
    await this.add("announcement", content, interaction);
  }

  @Slash({ name: "announcement-list", description: "Show all announcements" })
  @Guard(PermissionNodeGuard("rooftop.command.announcement"))
  async announcementList(interaction: CommandInteraction): Promise<void> {
    await this.list("announcement", interaction);
  }

  @Slash({ name: "announcement-remove", description: "Remove an announcement" })
  @Guard(PermissionNodeGuard("rooftop.command.announcement"))
  async announcementRemove(
    @SlashOption({
      description: "The announcement to remove (type to search)",
      name: "announcement",
      required: true,
      type: ApplicationCommandOptionType.Integer,
      autocomplete: true,
    })
    id: number,
    interaction: CommandInteraction | AutocompleteInteraction,
  ): Promise<void> {
    await this.remove("announcement", id, interaction);
  }

  @Slash({ name: "wheel", description: "Add a new answer to Spin The Wheel" })
  @Guard(PermissionNodeGuard("rooftop.command.spinthebottle"))
  async wheel(
    @SlashOption({
      description: "The answer to add (the same one again gives it a bigger chance)",
      name: "content",
      required: true,
      type: ApplicationCommandOptionType.String,
      maxLength: ROOFTOP_TEXT_MAX_LENGTH,
    })
    content: string,
    interaction: CommandInteraction,
  ): Promise<void> {
    await this.add("wheel", content, interaction);
  }

  @Slash({ name: "wheel-list", description: "Show all answers of Spin The Wheel" })
  @Guard(PermissionNodeGuard("rooftop.command.spinthebottle"))
  async wheelList(interaction: CommandInteraction): Promise<void> {
    await this.list("wheel", interaction);
  }

  @Slash({ name: "wheel-remove", description: "Remove an answer from Spin The Wheel" })
  @Guard(PermissionNodeGuard("rooftop.command.spinthebottle"))
  async wheelRemove(
    @SlashOption({
      description: "The answer to remove (type to search)",
      name: "answer",
      required: true,
      type: ApplicationCommandOptionType.Integer,
      autocomplete: true,
    })
    id: number,
    interaction: CommandInteraction | AutocompleteInteraction,
  ): Promise<void> {
    await this.remove("wheel", id, interaction);
  }

  private async add(kind: RooftopTextKind, text: string, interaction: CommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { one } = NAMES[kind];
    const content = text.trim();
    if (!content) {
      await interaction.editReply({ content: `❌ ${one} cannot be empty.` });
      return;
    }
    try {
      await addRooftopText(kind, content, interaction.user.id);
      const published = await this.publish(interaction.guildId!, `chore(rooftop): add ${one.toLowerCase()}`);
      await interaction.editReply({ content: `✅ ${one} added: ${content}${published}`, allowedMentions: { parse: [] } });
    } catch (error: unknown) {
      await this.replyError(interaction, `adding ${one.toLowerCase()}`, error);
    }
  }

  private async list(kind: RooftopTextKind, interaction: CommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { many, file } = NAMES[kind];
    try {
      const texts = await listRooftopTexts(kind);
      if (texts.length === 0) {
        await interaction.editReply({ content: "ℹ️ There is nothing in this list yet." });
        return;
      }
      const lines = texts.map(({ content, ids }) => (ids.length > 1 ? `${content} (×${ids.length})` : content)).join("\n");
      const total = `${texts.length} in total`;
      if (lines.length > EMBED_LIMIT) {
        await interaction.editReply({
          content: `**${many}**: ${total}`,
          files: [new AttachmentBuilder(Buffer.from(lines, "utf-8"), { name: file })],
        });
        return;
      }
      await interaction.editReply({
        embeds: [new EmbedBuilder().setTitle(many).setDescription(lines).setFooter({ text: total })],
      });
    } catch (error: unknown) {
      await this.replyError(interaction, `listing ${many}`, error);
    }
  }

  private async remove(
    kind: RooftopTextKind,
    id: number,
    interaction: CommandInteraction | AutocompleteInteraction,
  ): Promise<void> {
    if (interaction.isAutocomplete()) {
      const query = String(interaction.options.getFocused()).toLowerCase();
      const texts = await listRooftopTexts(kind);
      await interaction.respond(
        texts
          .filter(({ content }) => content.toLowerCase().includes(query))
          .slice(0, 25)
          .map(({ ids, content }) => ({ name: content.slice(0, 100), value: ids[0] })),
      );
      return;
    }

    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    const { one } = NAMES[kind];
    try {
      const removed = await removeRooftopText(kind, id);
      if (!removed) {
        await interaction.editReply({ content: "❌ That one is not in the list. Choose one while you type." });
        return;
      }
      const published = await this.publish(interaction.guildId!, `chore(rooftop): remove ${one.toLowerCase()}`);
      const copies = removed.ids.length > 1 ? ` (it was in the list ${removed.ids.length} times)` : "";
      await interaction.editReply({
        content: `✅ ${one} removed: ${removed.content}${copies}${published}`,
        allowedMentions: { parse: [] },
      });
    } catch (error: unknown) {
      await this.replyError(interaction, `removing ${one.toLowerCase()}`, error);
    }
  }

  /** The list is already saved here, so a problem with GitHub is only a note in the answer. */
  private async publish(guildId: string, message: string): Promise<string> {
    try {
      await this.githubPublisher.updateRepositoryWithRooftopFiles(guildId, message);
      return "";
    } catch (error: unknown) {
      loggers.bot.warn("Error updating rooftop files after a text change", error);
      return "\n⚠️ It is saved, but not on GitHub yet. Try `/rooftop force-update` later.";
    }
  }

  private async replyError(interaction: CommandInteraction, action: string, error: unknown): Promise<void> {
    loggers.bot.error(`Error ${action}`, error);
    await interaction.editReply({
      content: `❌ Error ${action}: ${error instanceof Error ? error.message : "Unknown error"}`,
    });
  }
}
