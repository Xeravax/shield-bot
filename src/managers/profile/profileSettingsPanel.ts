import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonInteraction,
  ButtonStyle,
  Colors,
  CommandInteraction,
  EmbedBuilder,
  MessageActionRowComponentBuilder,
  MessageFlags,
  ModalSubmitInteraction,
} from "discord.js";
import {
  formatTimezoneDisplay,
  getResolvedUserPreferences,
  noShieldMemberDmEnabled,
  patrolDmEnabled,
  eventStatusDmEnabled,
  modReasonPingEnabled,
  memberCardPublicEnabled,
  type ResolvedUserPreferences,
} from "../../utility/userPreferences.js";
import { EVENT_TIMEZONE } from "../../utility/estTime.js";

type ProfileSettingsInteraction = ButtonInteraction | ModalSubmitInteraction;

export const MOD_REASON_PING_DISABLE_WARNING =
  "⚠️ By disabling mod reason pings, **you become responsible** for providing reasons for your own moderating actions. Failure to do so may result in punishment by higher staff.";

export function buildProfileSettingsEmbed(
  prefs: ResolvedUserPreferences,
): EmbedBuilder {
  const timezoneLine = prefs.timezoneStored
    ? formatTimezoneDisplay(prefs.timezone)
    : `${formatTimezoneDisplay(EVENT_TIMEZONE)} *(default)*`;

  return new EmbedBuilder()
    .setTitle("Profile Settings")
    .setColor(Colors.Blurple)
    .setDescription("Manage your personal bot preferences below.")
    .addFields(
      {
        name: "Timezone",
        value:
          `${timezoneLine}\n` +
          "Used when you type natural-language times (e.g. \"Saturday 8pm\"). Unix timestamps are always absolute.",
        inline: false,
      },
      {
        name: "Patrol completion DMs",
        value: patrolDmEnabled(prefs)
          ? "✅ **Enabled** - you receive a DM when a patrol session completes."
          : "❌ **Disabled** - no completion DMs.",
        inline: false,
      },
      {
        name: "Patrol join reminders",
        value: noShieldMemberDmEnabled(prefs)
          ? "✅ **Enabled** - you may be DM'd when joining patrol without the Shield Member role."
          : "❌ **Disabled** - no join reminders.",
        inline: false,
      },
      {
        name: "Event status updates",
        value: eventStatusDmEnabled(prefs)
          ? "✅ **Enabled** - you receive DMs when your planned events are submitted, approved, denied, or cancelled."
          : "❌ **Disabled** - no event status DMs.",
        inline: false,
      },
      {
        name: "Moderation reason pings",
        value: modReasonPingEnabled(prefs)
          ? "✅ **Enabled** - you get pinged in mod logs when a reason is missing."
          : "❌ **Disabled** - you will not be pinged; you are responsible for providing reasons yourself.",
        inline: false,
      },
      {
        name: "Public member card",
        value: memberCardPublicEnabled(prefs)
          ? "✅ **Enabled** - other members can see your verified MAIN VRChat account, patrol hours this month, and whether you are on leave (end date only, never the reason). Your PDA in the station shows your hours this month and in total."
          : "❌ **Disabled** - `/user lookup` shows only your Discord identity to others, and your PDA in the station cannot show your hours. You can still preview the full card yourself.",
        inline: false,
      },
    )
    .setFooter({ text: "Event scheduling rules (Monday ban, weekly limits) always use EST." });
}

export function buildProfileSettingsComponents(
  discordId: string,
  prefs: ResolvedUserPreferences,
): ActionRowBuilder<MessageActionRowComponentBuilder>[] {
  const patrolLabel = patrolDmEnabled(prefs) ? "Patrol DMs: On" : "Patrol DMs: Off";
  const shieldLabel = noShieldMemberDmEnabled(prefs)
    ? "Join reminders: On"
    : "Join reminders: Off";
  const eventStatusLabel = eventStatusDmEnabled(prefs)
    ? "Event status: On"
    : "Event status: Off";
  const modReasonPingLabel = modReasonPingEnabled(prefs)
    ? "Mod reason pings: On"
    : "Mod reason pings: Off";
  const memberCardLabel = memberCardPublicEnabled(prefs)
    ? "Public card: On"
    : "Public card: Off";

  return [
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`profile-settings:toggle-patrol-dm:${discordId}`)
        .setLabel(patrolLabel)
        .setStyle(
          patrolDmEnabled(prefs) ? ButtonStyle.Success : ButtonStyle.Secondary,
        ),
      new ButtonBuilder()
        .setCustomId(`profile-settings:toggle-no-shield-dm:${discordId}`)
        .setLabel(shieldLabel)
        .setStyle(
          noShieldMemberDmEnabled(prefs)
            ? ButtonStyle.Success
            : ButtonStyle.Secondary,
        ),
      new ButtonBuilder()
        .setCustomId(`profile-settings:toggle-event-status-dm:${discordId}`)
        .setLabel(eventStatusLabel)
        .setStyle(
          eventStatusDmEnabled(prefs)
            ? ButtonStyle.Success
            : ButtonStyle.Secondary,
        ),
      new ButtonBuilder()
        .setCustomId(`profile-settings:toggle-mod-reason-ping:${discordId}`)
        .setLabel(modReasonPingLabel)
        .setStyle(
          modReasonPingEnabled(prefs)
            ? ButtonStyle.Success
            : ButtonStyle.Secondary,
        ),
    ),
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`profile-settings:timezone:${discordId}`)
        .setLabel("Change timezone")
        .setStyle(ButtonStyle.Primary),
      new ButtonBuilder()
        .setCustomId(`profile-settings:reset-timezone:${discordId}`)
        .setLabel("Reset timezone to default")
        .setStyle(ButtonStyle.Secondary)
        .setDisabled(!prefs.timezoneStored),
    ),
    new ActionRowBuilder<MessageActionRowComponentBuilder>().addComponents(
      new ButtonBuilder()
        .setCustomId(`profile-settings:toggle-member-card:${discordId}`)
        .setLabel(memberCardLabel)
        .setStyle(
          memberCardPublicEnabled(prefs)
            ? ButtonStyle.Success
            : ButtonStyle.Secondary,
        ),
    ),
  ];
}

export async function buildProfileSettingsPanel(discordId: string): Promise<{
  embed: EmbedBuilder;
  components: ActionRowBuilder<MessageActionRowComponentBuilder>[];
}> {
  const prefs = await getResolvedUserPreferences(discordId);
  return {
    embed: buildProfileSettingsEmbed(prefs),
    components: buildProfileSettingsComponents(discordId, prefs),
  };
}

export async function replyWithProfileSettings(
  interaction: CommandInteraction,
): Promise<void> {
  const { embed, components } = await buildProfileSettingsPanel(interaction.user.id);
  await interaction.reply({
    embeds: [embed],
    components,
    flags: MessageFlags.Ephemeral,
  });
}

export async function editProfileSettingsMessage(
  interaction: ProfileSettingsInteraction,
): Promise<void> {
  const { embed, components } = await buildProfileSettingsPanel(interaction.user.id);
  const payload = { embeds: [embed], components, content: null };

  if (interaction.deferred || interaction.replied) {
    await interaction.editReply(payload);
    return;
  }

  if (interaction.isMessageComponent()) {
    await interaction.update(payload);
  }
}

export function isProfileSettingsOwner(
  interaction: ProfileSettingsInteraction,
  discordId: string,
): boolean {
  return interaction.user.id === discordId;
}

export async function assertProfileSettingsOwner(
  interaction: ProfileSettingsInteraction,
  discordId: string,
): Promise<boolean> {
  if (isProfileSettingsOwner(interaction, discordId)) {
    return true;
  }
  await interaction.reply({
    content: "❌ These settings are not yours.",
    flags: MessageFlags.Ephemeral,
  });
  return false;
}
