import {
  ActionRowBuilder,
  ApplicationCommandOptionType,
  AttachmentBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  CommandInteraction,
  GuildMember,
  MessageFlags,
  User,
} from "discord.js";
import { ButtonComponent, Discord, Guard, Slash, SlashOption } from "discordx";
import {
  canViewMemberCardDetails,
  VIEW_PRIVATE_MEMBER_CARD_NODE,
} from "../../managers/profile/memberCard.js";
import { renderWrappedCardPng, WRAPPED_LOGO_PATH } from "../../managers/wrapped/wrappedCard.js";
import { loadWrapped, WRAPPED_MIN_YEAR } from "../../managers/wrapped/wrappedData.js";
import {
  buildWrappedButtons,
  buildWrappedSlide,
  WRAPPED_LOGO_ATTACHMENT,
  WRAPPED_NAV_PATTERN,
  WRAPPED_SHARE_PATTERN,
  WRAPPED_WEB_PATTERN,
  wrappedSlideOrder,
} from "../../managers/wrapped/wrappedSlides.js";
import { isFestiveSeason, type WrappedSummary } from "../../managers/wrapped/wrappedStats.js";
import { getWrappedShareUrl } from "../../utility/wrappedShareToken.js";
import { existsSync } from "node:fs";
import { matchComponentId } from "../../utility/componentId.js";
import { GuildGuard } from "../../utility/guards.js";
import { loggers } from "../../utility/logger.js";
import { hasNode } from "../../utility/permissionNodes.js";
import { getResolvedUserPreferences } from "../../utility/userPreferences.js";

const CARD_FILENAME = "shield-wrapped.png";
const HAS_LOGO = existsSync(WRAPPED_LOGO_PATH);

function viewFullButton(url: string): ActionRowBuilder<ButtonBuilder> {
  return new ActionRowBuilder<ButtonBuilder>().addComponents(
    new ButtonBuilder()
      .setStyle(ButtonStyle.Link)
      .setURL(url)
      .setLabel("View full Wrapped")
      .setEmoji("🌐"),
  );
}

type AnyInteraction = CommandInteraction | ButtonInteraction;

async function resolveTarget(
  interaction: AnyInteraction,
  targetId: string,
): Promise<{ displayName: string; avatarUrl: string | null }> {
  const member = await interaction.guild?.members.fetch(targetId).catch(() => null);
  if (member) {
    return { displayName: member.displayName, avatarUrl: member.displayAvatarURL() };
  }
  const user = await interaction.client.users.fetch(targetId).catch(() => null);
  return {
    displayName: user?.displayName ?? "Agent",
    avatarUrl: user?.displayAvatarURL() ?? null,
  };
}

/** Viewing someone else's Wrapped follows the same rules as their member card. */
async function canViewWrapped(interaction: AnyInteraction, targetId: string): Promise<boolean> {
  if (interaction.user.id === targetId) {return true;}
  const member = interaction.member;
  const [prefs, viewerCanViewPrivate] = await Promise.all([
    getResolvedUserPreferences(targetId),
    member && "roles" in member
      ? hasNode(member as GuildMember, VIEW_PRIVATE_MEMBER_CARD_NODE)
      : Promise.resolve(false),
  ]);
  return canViewMemberCardDetails({
    viewerId: interaction.user.id,
    targetId,
    memberCardPublic: prefs.memberCardPublic,
    viewerCanViewPrivate,
  });
}

async function buildSlidePayload(
  interaction: AnyInteraction,
  summary: WrappedSummary,
  targetId: string,
  requestedIndex: number,
) {
  const order = wrappedSlideOrder(summary);
  const index = Math.min(Math.max(0, requestedIndex), order.length - 1);
  const slide = order[index];
  const target = await resolveTarget(interaction, targetId);
  const isSelf = interaction.user.id === targetId;

  const embed = buildWrappedSlide(
    {
      summary,
      displayName: target.displayName,
      avatarUrl: target.avatarUrl,
      isSelf,
      festive: isFestiveSeason(),
      withLogo: HAS_LOGO,
      roleName: (roleId) => {
        const role = interaction.guild?.roles.cache.get(roleId);
        return role ? `**${role.name}**` : `<@&${roleId}>`;
      },
    },
    slide,
    index,
    order.length,
  );

  const files: AttachmentBuilder[] = [];
  if (HAS_LOGO) {
    files.push(new AttachmentBuilder(WRAPPED_LOGO_PATH, { name: WRAPPED_LOGO_ATTACHMENT }));
  }
  if (slide === "persona" && summary.hasActivity) {
    const png = await renderWrappedCardPng(
      summary,
      target.displayName,
      interaction.guild?.name ?? "S.H.I.E.L.D.",
    );
    files.push(new AttachmentBuilder(png, { name: CARD_FILENAME }));
  }

  const components = [
    buildWrappedButtons(
      interaction.user.id,
      targetId,
      summary.year,
      index,
      order.length,
      isSelf && summary.hasActivity,
    ),
  ];

  return { embeds: [embed], files, components };
}

async function replyError(interaction: AnyInteraction, content: string): Promise<void> {
  if (interaction.deferred || interaction.replied) {
    await interaction.followUp({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
  } else {
    await interaction.reply({ content, flags: MessageFlags.Ephemeral }).catch(() => {});
  }
}

@Discord()
export class WrappedCommand {
  @Slash({
    name: "wrapped",
    description: "Your S.H.I.E.L.D. Wrapped: a recap of your year on patrol",
  })
  @Guard(GuildGuard)
  async wrapped(
    @SlashOption({
      name: "year",
      description: "Which year to recap (defaults to this year)",
      type: ApplicationCommandOptionType.Integer,
      required: false,
      minValue: WRAPPED_MIN_YEAR,
      maxValue: 2100,
    })
    yearOpt: number | null,
    @SlashOption({
      name: "user",
      description: "View another member's Wrapped (if their card is public)",
      type: ApplicationCommandOptionType.User,
      required: false,
    })
    userOpt: User | null,
    interaction: CommandInteraction,
  ): Promise<void> {
    const guildId = interaction.guildId;
    if (!guildId) {return;}

    const currentYear = new Date().getUTCFullYear();
    const year = yearOpt ?? currentYear;
    const target = userOpt ?? interaction.user;

    if (year > currentYear) {
      await replyError(interaction, "❌ That year hasn't happened yet. Even S.H.I.E.L.D. can't see the future.");
      return;
    }
    if (target.bot) {
      await replyError(interaction, "❌ Bots don't get a Wrapped. They never sleep anyway.");
      return;
    }

    try {
      await interaction.deferReply({ flags: MessageFlags.Ephemeral });
      if (!(await canViewWrapped(interaction, target.id))) {
        await interaction.editReply({
          content:
            "🔒 That member keeps their stats private. They can enable **Public member card** in `/profile settings`.",
        });
        return;
      }

      const summary = await loadWrapped(guildId, target.id, year);
      await interaction.editReply(await buildSlidePayload(interaction, summary, target.id, 0));
    } catch (error) {
      loggers.bot.error("Error building S.H.I.E.L.D. Wrapped", error);
      await replyError(interaction, "❌ Failed to build your Wrapped. Please try again.");
    }
  }

  @ButtonComponent({ id: WRAPPED_NAV_PATTERN })
  async navigate(interaction: ButtonInteraction): Promise<void> {
    const match = matchComponentId(interaction.customId, WRAPPED_NAV_PATTERN);
    if (!match || !interaction.guildId) {return;}
    const [, viewerId, targetId, yearStr, indexStr] = match;

    if (interaction.user.id !== viewerId) {
      await replyError(interaction, "This Wrapped belongs to someone else. Run `/wrapped` for your own!");
      return;
    }

    try {
      await interaction.deferUpdate();
      const summary = await loadWrapped(interaction.guildId, targetId, Number(yearStr));
      const payload = await buildSlidePayload(interaction, summary, targetId, Number(indexStr));
      // Clear the previous slide's card image when moving away from the finale.
      await interaction.editReply({ ...payload, attachments: [] });
    } catch (error) {
      loggers.bot.error("Error navigating S.H.I.E.L.D. Wrapped", error);
      await replyError(interaction, "❌ Failed to load that slide. Please try again.");
    }
  }

  @ButtonComponent({ id: WRAPPED_SHARE_PATTERN })
  async share(interaction: ButtonInteraction): Promise<void> {
    const match = matchComponentId(interaction.customId, WRAPPED_SHARE_PATTERN);
    if (!match || !interaction.guildId) {return;}
    const [, targetId, yearStr] = match;

    if (interaction.user.id !== targetId) {
      await replyError(interaction, "You can only share your own Wrapped.");
      return;
    }

    try {
      await interaction.deferReply();
      const summary = await loadWrapped(interaction.guildId, targetId, Number(yearStr));
      const target = await resolveTarget(interaction, targetId);
      const png = await renderWrappedCardPng(
        summary,
        target.displayName,
        interaction.guild?.name ?? "S.H.I.E.L.D.",
      );
      const url = getWrappedShareUrl({
        discordId: targetId,
        guildId: interaction.guildId,
        year: summary.year,
      });
      await interaction.editReply({
        content: `${isFestiveSeason() ? "🎄" : "🛡️"} <@${targetId}>'s **S.H.I.E.L.D. Wrapped ${summary.year}**: *${summary.persona.title}*. Get yours with \`/wrapped\`!`,
        files: [new AttachmentBuilder(png, { name: CARD_FILENAME })],
        components: [viewFullButton(url)],
        allowedMentions: { parse: [] },
      });
    } catch (error) {
      loggers.bot.error("Error sharing S.H.I.E.L.D. Wrapped", error);
      await replyError(interaction, "❌ Failed to share your Wrapped. Please try again.");
    }
  }

  @ButtonComponent({ id: WRAPPED_WEB_PATTERN })
  async webLink(interaction: ButtonInteraction): Promise<void> {
    const match = matchComponentId(interaction.customId, WRAPPED_WEB_PATTERN);
    if (!match || !interaction.guildId) {return;}
    const [, targetId, yearStr] = match;

    if (interaction.user.id !== targetId) {
      await replyError(interaction, "You can only create a link to your own Wrapped.");
      return;
    }

    try {
      const url = getWrappedShareUrl({
        discordId: targetId,
        guildId: interaction.guildId,
        year: Number(yearStr),
      });
      await interaction.reply({
        content:
          `🌐 **Your interactive Wrapped ${yearStr}** is ready:\n${url}\n\n` +
          "-# Anyone with this link can view it, so share it wherever you like. " +
          "It shows your own stats only: no partner names or leave details.",
        components: [viewFullButton(url)],
        flags: MessageFlags.Ephemeral,
      });
    } catch (error) {
      loggers.bot.error("Error creating Wrapped web link", error);
      await replyError(interaction, "❌ Failed to create your link. Please try again.");
    }
  }
}
