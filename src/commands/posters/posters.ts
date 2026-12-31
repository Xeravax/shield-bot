import {
  ApplicationCommandOptionType,
  Attachment,
  CommandInteraction,
  MessageFlags,
} from "discord.js";
import { Discord, Slash, SlashGroup, SlashOption, Guard } from "discordx";
import {
  PosterFrameError,
  PosterValidationError,
  posterManager,
} from "../../managers/posters/posterManager.js";
import { POSTERS_MAX_SLOTS } from "../../managers/posters/posterManifest.js";
import { PermissionNodeGuardAny } from "../../utility/guards.js";
import { loggers } from "../../utility/logger.js";

@Discord()
@SlashGroup({
  name: "poster",
  description: "Community Board poster management",
})
@SlashGroup("poster")
export class PosterCommands {
  @Slash({ name: "set", description: "Upload or replace a poster slot" })
  @Guard(
    PermissionNodeGuardAny("posters.command.set", "dashboard.roles.staff"),
  )
  async set(
    @SlashOption({
      name: "slot",
      description: `Poster slot index (0-${POSTERS_MAX_SLOTS - 1})`,
      required: true,
      type: ApplicationCommandOptionType.Integer,
      minValue: 0,
      maxValue: POSTERS_MAX_SLOTS - 1,
    })
    slot: number,
    @SlashOption({
      name: "image",
      description: "Poster image (PNG, JPEG, or WebP)",
      required: true,
      type: ApplicationCommandOptionType.Attachment,
    })
    image: Attachment,
    @SlashOption({
      name: "title",
      description: "Display title (omit to keep the current title)",
      required: false,
      type: ApplicationCommandOptionType.String,
    })
    title: string | null,
    @SlashOption({
      name: "id",
      description: "Optional slug id (defaults from title)",
      required: false,
      type: ApplicationCommandOptionType.String,
    })
    id: string | null,
    @SlashOption({
      name: "group_id",
      description: "Optional VRChat group id (full grp_… UUID)",
      required: false,
      type: ApplicationCommandOptionType.String,
    })
    groupId: string | null,
    interaction: CommandInteraction,
  ): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });

    if (!interaction.guildId) {
      await interaction.editReply({
        content: "❌ This command can only be used in a server.",
      });
      return;
    }

    try {
      const response = await fetch(image.url);
      if (!response.ok) {
        await interaction.editReply({
          content: `❌ Failed to download attachment (${response.status}).`,
        });
        return;
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      const result = await posterManager.setPoster({
        guildId: interaction.guildId,
        slot,
        title: title ?? undefined,
        id,
        groupId: groupId ?? undefined,
        image: buffer,
        mimeType: image.contentType,
        updatedBy: interaction.user.id,
      });

      const entry = result.manifest.posters.find((p) => p.slot === slot);
      await interaction.editReply({
        content: [
          `✅ Poster slot **${slot}** updated.`,
          `Version: **${result.manifest.version}**`,
          `Id: \`${entry?.id ?? "?"}\``,
          `Title: ${entry?.title ?? title ?? "?"}`,
          `Enabled: ${entry?.enabled ? "yes" : "no"}`,
          entry?.groupId ? `Group: \`${entry.groupId}\`` : "Group: (none)",
          `Image: ${result.imageUrl}`,
          result.commitSha ? `Commit: \`${result.commitSha.slice(0, 7)}\`` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "setting poster", error);
    }
  }

  @Slash({
    name: "migrate-files",
    description: "One-time: copy poster images to numbered FRAME_{slot}.jpg files",
  })
  @Guard(
    PermissionNodeGuardAny("posters.command.set", "dashboard.roles.staff"),
  )
  async migrateFiles(interaction: CommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!interaction.guildId) {
      await interaction.editReply({
        content: "❌ This command can only be used in a server.",
      });
      return;
    }

    try {
      const result = await posterManager.migrateFilesToNumbered(
        interaction.guildId,
        interaction.user.id,
      );
      if (result.copied.length === 0) {
        await interaction.editReply({
          content: `✅ Nothing to migrate: every slot already uses FRAME_{slot}.jpg (slotCount ${result.manifest.slotCount}).`,
        });
        return;
      }
      await interaction.editReply({
        content: [
          `✅ Copied ${result.copied.length} poster(s) to numbered files (v${result.manifest.version}, slotCount ${result.manifest.slotCount}).`,
          ...result.copied.map((c) => `• slot ${c.slot}: \`${c.from}\` → \`${c.to}\``),
          "The named files are kept for world uploads that still use them.",
        ].join("\n"),
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "migrating poster files", error);
    }
  }

  @Slash({
    name: "jotm-picture",
    description: "Upload the Janitor of the Month picture shown on the JOTM board",
  })
  @Guard(
    PermissionNodeGuardAny("posters.command.set", "dashboard.roles.staff"),
  )
  async jotmPicture(
    @SlashOption({
      name: "image",
      description: "Picture (PNG, JPEG, or WebP). Framed to a 1024x1024 square.",
      required: true,
      type: ApplicationCommandOptionType.Attachment,
    })
    image: Attachment,
    interaction: CommandInteraction,
  ): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!interaction.guildId) {
      await interaction.editReply({
        content: "❌ This command can only be used in a server.",
      });
      return;
    }

    try {
      const response = await fetch(image.url);
      if (!response.ok) {
        await interaction.editReply({
          content: `❌ Failed to download attachment (${response.status}).`,
        });
        return;
      }
      const buffer = Buffer.from(await response.arrayBuffer());
      const result = await posterManager.setJotmPicture({
        guildId: interaction.guildId,
        image: buffer,
        mimeType: image.contentType,
        updatedBy: interaction.user.id,
      });
      await interaction.editReply({
        content: [
          "✅ Janitor of the Month picture updated.",
          `Image: ${result.imageUrl}`,
          result.commitSha ? `Commit: \`${result.commitSha.slice(0, 7)}\`` : "",
          "Players see it the next time they join (GitHub Pages can take a few minutes).",
        ]
          .filter(Boolean)
          .join("\n"),
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "updating the JOTM picture", error);
    }
  }

  @Slash({
    name: "rooftop-picture",
    description: "Another picture for a slot, only on the rooftop (tall frames)",
  })
  @Guard(
    PermissionNodeGuardAny("posters.command.set", "dashboard.roles.staff"),
  )
  async rooftopPicture(
    @SlashOption({
      name: "slot",
      description: `Poster slot index (0-${POSTERS_MAX_SLOTS - 1})`,
      required: true,
      type: ApplicationCommandOptionType.Integer,
      minValue: 0,
      maxValue: POSTERS_MAX_SLOTS - 1,
    })
    slot: number,
    @SlashOption({
      name: "image",
      description: "Picture (PNG, JPEG, or WebP), best about 2:3. Made to fit 1334x2048.",
      required: true,
      type: ApplicationCommandOptionType.Attachment,
    })
    image: Attachment,
    interaction: CommandInteraction,
  ): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!interaction.guildId) {
      await interaction.editReply({
        content: "❌ This command can only be used in a server.",
      });
      return;
    }

    try {
      const response = await fetch(image.url);
      if (!response.ok) {
        await interaction.editReply({
          content: `❌ Failed to download attachment (${response.status}).`,
        });
        return;
      }
      const result = await posterManager.setRooftopPicture({
        guildId: interaction.guildId,
        slot,
        image: Buffer.from(await response.arrayBuffer()),
        mimeType: image.contentType,
        updatedBy: interaction.user.id,
      });
      await interaction.editReply({
        content: [
          `✅ Rooftop picture of slot **${slot}** updated (v${result.manifest.version}). The station keeps its own.`,
          `Image: ${result.imageUrl}`,
          result.commitSha ? `Commit: \`${result.commitSha.slice(0, 7)}\`` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "updating the rooftop picture", error);
    }
  }

  @Slash({ name: "disable", description: "Disable a poster slot (keeps JPEG)" })
  @Guard(
    PermissionNodeGuardAny("posters.command.disable", "dashboard.roles.staff"),
  )
  async disable(
    @SlashOption({
      name: "slot",
      description: `Poster slot index (0-${POSTERS_MAX_SLOTS - 1})`,
      required: true,
      type: ApplicationCommandOptionType.Integer,
      minValue: 0,
      maxValue: POSTERS_MAX_SLOTS - 1,
    })
    slot: number,
    interaction: CommandInteraction,
  ): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!interaction.guildId) {
      await interaction.editReply({
        content: "❌ This command can only be used in a server.",
      });
      return;
    }

    try {
      const result = await posterManager.updatePosterMeta({
        guildId: interaction.guildId,
        slot,
        enabled: false,
        updatedBy: interaction.user.id,
        commitMessage: `chore(posters): disable slot ${slot}`,
      });
      await interaction.editReply({
        content: `✅ Slot **${slot}** disabled (v${result.manifest.version}). JPEG kept at ${result.imageUrl}`,
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "disabling poster", error);
    }
  }

  @Slash({ name: "enable", description: "Enable a poster slot" })
  @Guard(
    PermissionNodeGuardAny("posters.command.enable", "dashboard.roles.staff"),
  )
  async enable(
    @SlashOption({
      name: "slot",
      description: `Poster slot index (0-${POSTERS_MAX_SLOTS - 1})`,
      required: true,
      type: ApplicationCommandOptionType.Integer,
      minValue: 0,
      maxValue: POSTERS_MAX_SLOTS - 1,
    })
    slot: number,
    interaction: CommandInteraction,
  ): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!interaction.guildId) {
      await interaction.editReply({
        content: "❌ This command can only be used in a server.",
      });
      return;
    }

    try {
      const result = await posterManager.updatePosterMeta({
        guildId: interaction.guildId,
        slot,
        enabled: true,
        updatedBy: interaction.user.id,
        commitMessage: `chore(posters): enable slot ${slot}`,
      });
      await interaction.editReply({
        content: `✅ Slot **${slot}** enabled (v${result.manifest.version}). Image: ${result.imageUrl}`,
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "enabling poster", error);
    }
  }

  @Slash({ name: "list", description: "List poster slots and public URLs" })
  @Guard(
    PermissionNodeGuardAny("posters.command.list", "dashboard.roles.staff"),
  )
  async list(interaction: CommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!interaction.guildId) {
      await interaction.editReply({
        content: "❌ This command can only be used in a server.",
      });
      return;
    }

    try {
      const list = await posterManager.listForStaff(interaction.guildId);
      const lines = list.posters.map(
        (p) =>
          `• **${p.slot}** \`${p.id}\` — ${p.title} — ${p.enabled ? "enabled" : "disabled"}${p.groupId ? ` — group \`${p.groupId}\`` : ""}\n  \`${p.file}\`\n  ${p.imageUrl}`,
      );
      await interaction.editReply({
        content: [
          `**Community Board posters** (v${list.version})`,
          `Updated: ${list.updatedAt}`,
          `JSON: ${list.jsonUrl}`,
          "",
          ...lines,
        ].join("\n"),
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "listing posters", error);
    }
  }

  @Slash({
    name: "set-group",
    description: "Set or clear the VRChat group opened from a poster slot",
  })
  @Guard(
    PermissionNodeGuardAny("posters.command.set", "dashboard.roles.staff"),
  )
  async setGroup(
    @SlashOption({
      name: "slot",
      description: `Poster slot index (0-${POSTERS_MAX_SLOTS - 1})`,
      required: true,
      type: ApplicationCommandOptionType.Integer,
      minValue: 0,
      maxValue: POSTERS_MAX_SLOTS - 1,
    })
    slot: number,
    @SlashOption({
      name: "group_id",
      description:
        "Full grp_… UUID from vrchat.com (omit or empty to clear)",
      required: false,
      type: ApplicationCommandOptionType.String,
    })
    groupId: string | null,
    interaction: CommandInteraction,
  ): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!interaction.guildId) {
      await interaction.editReply({
        content: "❌ This command can only be used in a server.",
      });
      return;
    }

    try {
      const result = await posterManager.updatePosterMeta({
        guildId: interaction.guildId,
        slot,
        groupId: groupId ?? "",
        updatedBy: interaction.user.id,
        commitMessage: `chore(posters): set group for slot ${slot}`,
      });
      const entry = result.manifest.posters.find((p) => p.slot === slot);
      await interaction.editReply({
        content: entry?.groupId
          ? `✅ Slot **${slot}** group set to \`${entry.groupId}\` (v${result.manifest.version}).`
          : `✅ Slot **${slot}** group cleared (v${result.manifest.version}).`,
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "setting poster group", error);
    }
  }

  @Slash({
    name: "force-update",
    description: "Republish station/poster.json from the database",
  })
  @Guard(
    PermissionNodeGuardAny(
      "posters.command.force-update",
      "dashboard.roles.staff",
    ),
  )
  async forceUpdate(interaction: CommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!interaction.guildId) {
      await interaction.editReply({
        content: "❌ This command can only be used in a server.",
      });
      return;
    }

    try {
      const result = await posterManager.forceUpdate(interaction.guildId);
      await interaction.editReply({
        content: [
          `✅ Republished \`station/poster.json\` (v${result.manifest.version}).`,
          `URL: ${result.jsonUrl}`,
          result.commitSha ? `Commit: \`${result.commitSha.slice(0, 7)}\`` : "",
        ]
          .filter(Boolean)
          .join("\n"),
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "force-updating posters", error);
    }
  }

  @Slash({
    name: "seed-frames",
    description:
      "Enable official FRAME_*.jpg slots and publish poster.json (does not re-upload images)",
  })
  @Guard(
    PermissionNodeGuardAny(
      "posters.command.seed-frames",
      "dashboard.roles.staff",
    ),
  )
  async seedFrames(interaction: CommandInteraction): Promise<void> {
    await interaction.deferReply({ flags: MessageFlags.Ephemeral });
    if (!interaction.guildId) {
      await interaction.editReply({
        content: "❌ This command can only be used in a server.",
      });
      return;
    }

    try {
      const result = await posterManager.seedOfficialFrames(
        interaction.guildId,
        interaction.user.id,
      );
      const lines = result.posters.map(
        (l) => `• **${l.slot}** \`${l.file}\` → ${l.imageUrl}`,
      );
      await interaction.editReply({
        content: [
          `✅ Seeded official FRAME posters (v${result.manifest.version}).`,
          `Images were not re-uploaded — URLs keep the existing FRAME_*.jpg names.`,
          result.commitSha ? `Commit: \`${result.commitSha.slice(0, 7)}\`` : "",
          "",
          ...lines,
        ]
          .filter(Boolean)
          .join("\n"),
      });
    } catch (error: unknown) {
      await this.replyError(interaction, "seeding FRAME posters", error);
    }
  }

  private async replyError(
    interaction: CommandInteraction,
    action: string,
    error: unknown,
  ): Promise<void> {
    if (
      error instanceof PosterValidationError ||
      error instanceof PosterFrameError
    ) {
      await interaction.editReply({ content: `❌ ${error.message}` });
      return;
    }
    loggers.bot.error(`Error ${action}`, error);
    await interaction.editReply({
      content: `❌ Error ${action}: ${error instanceof Error ? error.message : "Unknown error"}`,
    });
  }
}
