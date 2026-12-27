import { Discord, Guard, Slash, SlashChoice, SlashGroup, SlashOption } from "discordx";
import {
  ApplicationCommandOptionType,
  AttachmentBuilder,
  CommandInteraction,
  MessageFlags,
} from "discord.js";
import { BotOwnerGuard } from "../../utility/guards.js";
import { whitelistManager } from "../../managers/whitelist/whitelistManager.js";
import { loggers } from "../../utility/logger.js";

/** The only place where the whitelist can be read as plain text: the API and GitHub have the encoded files alone. */
@Discord()
@SlashGroup({ name: "dev", description: "Development and debugging commands (Bot Owner only)" })
@SlashGroup("dev")
@Guard(BotOwnerGuard)
export class WhitelistTextCommand {
  @Slash({
    name: "whitelist-text",
    description: "Show the whitelist as plain text, only to you (Bot Owner only)",
  })
  async whitelistText(
    @SlashChoice({ name: "v2 (everything the station reads)", value: "v2" })
    @SlashChoice({ name: "v1 (names and permissions)", value: "v1" })
    @SlashOption({
      name: "version",
      description: "Which file to show (default v2)",
      type: ApplicationCommandOptionType.String,
      required: false,
    })
    version: string | undefined,
    @SlashOption({
      name: "guild_id",
      description: "Guild whose whitelist to show (defaults to this server)",
      type: ApplicationCommandOptionType.String,
      required: false,
    })
    guildIdOption: string | undefined,
    interaction: CommandInteraction,
  ): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    const guildId = guildIdOption?.trim() || interaction.guildId;
    if (!guildId) {
      await interaction.editReply({ content: "No guild given. Run this in a server or pass `guild_id`." });
      return;
    }

    try {
      const v1 = version === "v1";
      const text = v1
        ? await whitelistManager.generateWhitelistContent(guildId)
        : JSON.stringify(JSON.parse(await whitelistManager.generateWhitelistContentV2(guildId)), null, 2);
      const name = v1 ? "whitelist.txt" : "whitelist.v2.json";
      loggers.bot.info(`${interaction.user.tag} read ${name} of guild ${guildId} as plain text`);
      await interaction.editReply({
        content: `Plain text of \`${guildId}\`. It is not public: please keep it that way.`,
        files: [new AttachmentBuilder(Buffer.from(text, "utf8"), { name })],
      });
    } catch (error) {
      loggers.bot.error("Could not make the plain text whitelist", error);
      await interaction.editReply({
        content: `❌ Could not make the text: ${error instanceof Error ? error.message : String(error)}`,
      });
    }
  }
}
