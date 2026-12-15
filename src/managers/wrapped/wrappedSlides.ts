import {
  ActionRowBuilder,
  ButtonBuilder,
  ButtonStyle,
  EmbedBuilder,
} from "discord.js";
import {
  formatHours,
  hourEquivalents,
  MONTH_LONG,
  monthlyBarChart,
  type WrappedSummary,
} from "./wrappedStats.js";

const GOLD = 0xdfbd6b;
const BERRY = 0xc8323c;
export const WRAPPED_LOGO_ATTACHMENT = "shield-logo.png";

export type WrappedSlideContext = {
  summary: WrappedSummary;
  displayName: string;
  avatarUrl: string | null;
  isSelf: boolean;
  /** Holiday theme (snow, red accents, seasonal copy). */
  festive?: boolean;
  /** Attach public/shield-logo.png as WRAPPED_LOGO_ATTACHMENT to show it as the thumbnail. */
  withLogo?: boolean;
  /** Resolve a role ID to a display name (falls back to a mention). */
  roleName: (roleId: string) => string;
};

export type WrappedSlideId =
  | "intro"
  | "hours"
  | "months"
  | "rank"
  | "events"
  | "partners"
  | "hosting"
  | "milestones"
  | "persona";

/** Which slides have something worth showing, in story order. */
export function wrappedSlideOrder(s: WrappedSummary): WrappedSlideId[] {
  if (!s.hasActivity) {return ["intro", "persona"];}
  const slides: WrappedSlideId[] = ["intro"];
  if (s.totalMs > 0) {slides.push("hours", "months");}
  if (s.rank !== null) {slides.push("rank");}
  if (s.eventsAttended > 0) {slides.push("events");}
  if (s.topPartners.length > 0) {slides.push("partners");}
  if (s.hosted + s.cohosted + s.staffed + s.plannedByType.length > 0) {slides.push("hosting");}
  if (s.ranksEarned.length > 0 || s.loaCount > 0 || s.veteranYears !== null) {
    slides.push("milestones");
  }
  slides.push("persona");
  return slides;
}

function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? word : pluralWord}`;
}

function you(ctx: WrappedSlideContext): string {
  return ctx.isSelf ? "You" : ctx.displayName;
}

function your(ctx: WrappedSlideContext): string {
  return ctx.isSelf ? "Your" : `${ctx.displayName}'s`;
}

export function buildWrappedSlide(
  ctx: WrappedSlideContext,
  slide: WrappedSlideId,
  index: number,
  total: number,
): EmbedBuilder {
  const s = ctx.summary;
  const embed = new EmbedBuilder()
    .setColor(ctx.festive && index % 2 === 1 ? BERRY : GOLD)
    .setAuthor({
      name: `S.H.I.E.L.D. Wrapped ${s.year}${ctx.festive ? " 🎄" : ""}`,
      iconURL: ctx.avatarUrl ?? undefined,
    })
    .setFooter({
      text: ctx.festive
        ? `❄️ Happy holidays from S.H.I.E.L.D. · ${index + 1} / ${total} · times in UTC`
        : `${index + 1} / ${total} · times in UTC`,
    });
  if (ctx.withLogo) {
    embed.setThumbnail(`attachment://${WRAPPED_LOGO_ATTACHMENT}`);
  }

  switch (slide) {
    case "intro": {
      if (!s.hasActivity) {
        return embed
          .setTitle(`Agent ${ctx.displayName}, your ${s.year} file is quiet`)
          .setDescription(
            `There's no patrol time or event attendance on record for ${s.year} yet.\n\n` +
              "Join a patrol VC or an operation and your next Wrapped will have plenty to say.",
          );
      }
      return embed
        .setTitle(`Agent ${ctx.displayName}, your ${s.year} is declassified.`)
        .setDescription(
          `Another year protecting VRChat with S.H.I.E.L.D.\n\n` +
            `We went through the logs: every patrol minute, every squad, every operation. ` +
            `Here's how ${ctx.isSelf ? "your" : "their"} year looked.\n\n` +
            (ctx.festive ? "🎁 The year's nearly wrapped, so let's unwrap yours.\n\n" : "") +
            "Press **Next** to begin the debrief. ▶",
        );
    }

    case "hours": {
      const lines = [`# ${formatHours(s.totalMs)}`, `${you(ctx)} spent **${formatHours(s.totalMs)}** on patrol this year.`];
      const eq = hourEquivalents(s.totalMs);
      if (eq.length > 0) {lines.push("", "That's:", ...eq.map((e) => `• ${e}`));}
      if (s.yoyPercent !== null) {
        lines.push(
          "",
          s.yoyPercent >= 0
            ? `📈 **${s.yoyPercent}% more** than ${s.year - 1}.`
            : `📉 ${Math.abs(s.yoyPercent)}% less than ${s.year - 1}. Quality over quantity.`,
        );
      }
      return embed.setTitle("⏱️ Time on patrol").setDescription(lines.join("\n"));
    }

    case "months": {
      const lines = ["```", monthlyBarChart(s.monthlyMs), "```"];
      if (s.bestMonth) {
        lines.push(
          `🏆 Peak month: **${MONTH_LONG[s.bestMonth.index]}** with **${formatHours(s.bestMonth.ms)}**.`,
        );
      }
      lines.push(
        `🗓️ Active in **${plural(s.activeMonths, "month")}**, longest streak **${plural(s.longestStreak, "month")}** in a row.`,
      );
      return embed.setTitle("📊 Month by month").setDescription(lines.join("\n"));
    }

    case "rank": {
      const rank = s.rank ?? 0;
      const lines = [
        `# Top ${s.topPercent}%`,
        `${you(ctx)} ranked **#${rank}** out of **${plural(s.patrollerCount, "agent")}** who patrolled in ${s.year}.`,
      ];
      if (rank === 1) {lines.push("", "👑 Nobody logged more hours. Legendary.");}
      else if (rank <= 3) {lines.push("", "🥇 A podium finish.");}
      else if ((s.topPercent ?? 100) <= 10) {lines.push("", "⭐ Among the most dedicated agents in the organization.");}
      return embed.setTitle("🎖️ Leaderboard").setDescription(lines.join("\n"));
    }

    case "events": {
      const lines = [
        `${you(ctx)} showed up to **${plural(s.eventsAttended, "operation")}**.`,
      ];
      if (s.favoriteSquad) {
        lines.push(
          `🛡️ Favourite squad: **${s.favoriteSquad.name}** (${plural(s.favoriteSquad.count, "time")}).`,
        );
      }
      if (s.distinctSquads > 1) {lines.push(`🔀 Served in **${plural(s.distinctSquads, "different squad")}**.`);}
      if (s.leadCount > 0) {lines.push(`🧭 Led a squad **${plural(s.leadCount, "time")}**.`);}
      if (s.busiestEventMonth && s.busiestEventMonth.count > 1) {
        lines.push(
          `📅 Busiest month: **${MONTH_LONG[s.busiestEventMonth.index]}** (${plural(s.busiestEventMonth.count, "operation")}).`,
        );
      }
      if (s.eventsAttended >= 3) {
        const onTime = Math.round(((s.eventsAttended - Math.min(s.lateCount, s.eventsAttended)) / s.eventsAttended) * 100);
        lines.push(`⏰ On time **${onTime}%** of the time.`);
      }
      return embed.setTitle("🚨 Operations").setDescription(lines.join("\n"));
    }

    case "partners": {
      const medals = ["🥇", "🥈", "🥉"];
      const lines = [`${your(ctx)} most trusted partners in the field:`, ""];
      s.topPartners.forEach((p, i) => {
        lines.push(`${medals[i]} <@${p.userId}>: ${plural(p.count, "shared squad")}`);
      });
      lines.push("", "Nobody patrols alone. Tag them, they earned it.");
      return embed.setTitle("🤝 Partners in the field").setDescription(lines.join("\n"));
    }

    case "hosting": {
      const lines: string[] = [];
      if (s.hosted > 0) {lines.push(`🎙️ Hosted **${plural(s.hosted, "operation")}**.`);}
      if (s.cohosted > 0) {lines.push(`🎧 Co-hosted **${plural(s.cohosted, "event")}**.`);}
      if (s.staffed > 0) {lines.push(`🧰 Staffed **${plural(s.staffed, "operation")}**.`);}
      if (s.plannedByType.length > 0) {
        const total = s.plannedByType.reduce((a, b) => a + b.count, 0);
        lines.push(
          "",
          `📋 Scheduled **${plural(total, "approved event")}**:`,
          ...s.plannedByType.map((t) => `• ${t.label}: ${t.count}`),
        );
      }
      lines.push("", "Behind every patrol is someone who made it happen.");
      return embed.setTitle("🎬 Behind the scenes").setDescription(lines.join("\n"));
    }

    case "milestones": {
      const lines: string[] = [];
      if (s.ranksEarned.length > 0) {
        lines.push(
          `⬆️ Ranks earned in ${s.year}:`,
          ...s.ranksEarned.map((id) => `• ${ctx.roleName(id)}`),
        );
      }
      if (s.veteranYears !== null) {
        lines.push(
          "",
          `🎗️ On the patrol logs for **${plural(s.veteranYears + 1, "year")}** now.`,
        );
      }
      if (s.loaCount > 0) {
        lines.push(
          "",
          `🌴 Took **${plural(s.loaCount, "leave of absence", "leaves of absence")}** (${plural(s.loaDays, "day")}). Rest is part of the job.`,
        );
      }
      return embed.setTitle("🏅 Milestones").setDescription(lines.join("\n").trim());
    }

    case "persona": {
      const lines = [`# ${s.persona.title}`, s.persona.blurb];
      if (s.hasActivity) {
        lines.push(
          "",
          `⏱️ ${formatHours(s.totalMs)} · 🚨 ${plural(s.eventsAttended, "operation")}` +
            (s.topPercent !== null ? ` · 🎖️ Top ${s.topPercent}%` : ""),
          "",
          ctx.isSelf
            ? "Thank you for everything you did for S.H.I.E.L.D. this year. Press **Share** to post your card, or **Web link** for the full interactive Wrapped."
            : `Thank them for their service.`,
        );
        if (ctx.festive) {
          lines.push("", `🎄 Happy holidays, Agent. Rest up, ${s.year + 1} needs you. ❄️`);
        }
      }
      embed.setTitle(`${your(ctx)} patrol persona`).setDescription(lines.join("\n"));
      if (s.hasActivity) {embed.setImage("attachment://shield-wrapped.png");}
      return embed;
    }
  }
}

export const WRAPPED_NAV_PATTERN = /^wrapped:nav:(\d+):(\d+):(\d{4}):(\d+)$/;
export const WRAPPED_SHARE_PATTERN = /^wrapped:share:(\d+):(\d{4})$/;
export const WRAPPED_WEB_PATTERN = /^wrapped:web:(\d+):(\d{4})$/;

export function buildWrappedButtons(
  viewerId: string,
  targetId: string,
  year: number,
  index: number,
  total: number,
  canShare: boolean,
): ActionRowBuilder<ButtonBuilder> {
  const row = new ActionRowBuilder<ButtonBuilder>();
  row.addComponents(
    new ButtonBuilder()
      .setCustomId(`wrapped:nav:${viewerId}:${targetId}:${year}:${Math.max(0, index - 1)}`)
      .setLabel("Back")
      .setEmoji("◀️")
      .setStyle(ButtonStyle.Secondary)
      .setDisabled(index === 0),
  );
  if (index < total - 1) {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`wrapped:nav:${viewerId}:${targetId}:${year}:${index + 1}`)
        .setLabel("Next")
        .setEmoji("▶️")
        .setStyle(ButtonStyle.Primary),
    );
  } else {
    row.addComponents(
      new ButtonBuilder()
        .setCustomId(`wrapped:nav:${viewerId}:${targetId}:${year}:0`)
        .setLabel("Replay")
        .setEmoji("🔁")
        .setStyle(ButtonStyle.Secondary),
    );
    if (canShare) {
      row.addComponents(
        new ButtonBuilder()
          .setCustomId(`wrapped:share:${targetId}:${year}`)
          .setLabel("Share")
          .setEmoji("📣")
          .setStyle(ButtonStyle.Success),
        new ButtonBuilder()
          .setCustomId(`wrapped:web:${targetId}:${year}`)
          .setLabel("Web link")
          .setEmoji("🌐")
          .setStyle(ButtonStyle.Secondary),
      );
    }
  }
  return row;
}
