import {
  Client,
  ChannelType,
  Guild,
  GuildMember,
  VoiceChannel,
  VoiceState,
  EmbedBuilder,
  Colors,
  ButtonBuilder,
  ButtonStyle,
  ActionRowBuilder,
  TextChannel,
  ContainerBuilder,
  TextDisplayBuilder,
  MessageFlags,
  SectionBuilder,
  roleMention,
  type MessageCreateOptions,
} from "discord.js";
import { prisma, auditLogManager, loaManager } from "../../main.js";
import { loggers } from "../../utility/logger.js";
import {
  formatPromotionUserLines,
  getMainVRChatAccountInfo,
  hasEnoughHoursSinceLastNotification,
} from "../../utility/vrchat/promotionAccountInfo.js";
import { blocksPatrolTracking } from "../loa/loaManager.js";
import { hasNode } from "../../utility/permissionNodes.js";
import { scrubRoleDisplay } from "../../utility/patrol/scrubRoleDisplay.js";
import { splitByUtcDay } from "../../utility/patrol/patrolDays.js";

/** Single rank-based promotion rule (current rank -> next rank at required hours, optional cooldown) */
export interface PromotionRule {
  currentRankRoleId: string;
  nextRankRoleId: string;
  requiredHours: number;
  cooldownHours?: number;
  declinedCooldownHours?: number;
}

export const DEFAULT_DECLINED_COOLDOWN_HOURS = 360;

export function getDeclinedCooldownHours(rule: PromotionRule): number {
  return rule.declinedCooldownHours ?? DEFAULT_DECLINED_COOLDOWN_HOURS;
}

type RoleObtainedRow = {
  obtainedAt: Date;
  cooldownPausedAt: Date | null;
  cooldownPauseAccumulatedMs: bigint;
};

type PromotionNotificationSnapshot = {
  status: string;
  totalHoursAtNotify: number | null | undefined;
  resolvedAt: Date | null;
} | null;

export type PromotionCooldownStatus = {
  met: boolean;
  unchecked: boolean;
  kind: "none" | "normal" | "declined" | "unchecked";
  line: string | null;
  hoursSince: number | null;
  requiredHours: number;
};

/** Per-rule eligibility breakdown for promotion check reporting */
export interface RuleEligibilityEntry {
  currentRankName: string;
  nextRankName: string;
  requiredHours: number;
  cooldownHours: number | undefined;
  declinedCooldownHours: number;
  hasCurrentRole: boolean;
  totalHours: number;
  hoursMet: boolean;
  hoursRemaining: number;
  cooldownObtainedAt: Date | null;
  hoursSinceCooldownStart: number | null;
  cooldownMet: boolean;
  cooldownKind: PromotionCooldownStatus["kind"];
  alreadyNotified: boolean;
  eligible: boolean;
}

export interface PromotionEligibilityReport {
  totalHours: number;
  rules: RuleEligibilityEntry[];
  onLOA: boolean;
  blocked: boolean;
  blockReason: string | null;
}

const MONTH_NAMES = [
  "January",
  "February",
  "March",
  "April",
  "May",
  "June",
  "July",
  "August",
  "September",
  "October",
  "November",
  "December",
];

function parseStaffRoleIds(guildId: string, staffRoleIds: unknown): string[] {
  if (staffRoleIds === null || staffRoleIds === undefined) {
    return [];
  }
  if (Array.isArray(staffRoleIds)) {
    return staffRoleIds
      .filter(
        (item: unknown) =>
          item !== null &&
          item !== undefined &&
          (typeof item === "string" || typeof item === "number" || typeof item === "boolean"),
      )
      .map((item: unknown) => String(item));
  }
  loggers.patrol.warn(
    `Expected staffRoleIds to be an array for guild ${guildId}, got ${typeof staffRoleIds}. Using empty array.`,
  );
  return [];
}

function staffPingPrefix(staffRoleIds: string[]): string[] {
  if (staffRoleIds.length === 0) {
    return [];
  }
  return [staffRoleIds.map((roleId) => roleMention(roleId)).join(" "), ""];
}

function parseChannelIdList(value: unknown): string[] {
  if (!Array.isArray(value)) {
    return [];
  }
  return value.filter((id): id is string => typeof id === "string" && id.length > 0);
}

type TrackedUser = {
  userId: string;
  channelId: string;
  startedAt: Date;
};

type TopUserResult = {
  userId: string;
  totalMs: bigint | number;
};

/** Someone alone in a patrol VC; alert staff every ALONE_ALERT_INTERVAL_MINUTES. */
type AloneWatch = {
  guildId: string;
  channelId: string;
  userId: string;
  aloneSince: Date;
  lastNotifiedMinutes: number;
  timeout: ReturnType<typeof setTimeout> | null;
};

const ALONE_ALERT_INTERVAL_MINUTES = 5;

export class PatrolTimerManager {
  private client: Client;
  // guildId => Map<userId, TrackedUser>
  private tracked: Map<string, Map<string, TrackedUser>> = new Map();
  // guildId => Set<userId> for paused users
  private pausedUsers: Map<string, Set<string>> = new Map();
  // guildId => boolean for guild-wide pause
  private pausedGuilds: Set<string> = new Set();
  /** `${guildId}:${channelId}` => alone watch */
  private aloneWatches: Map<string, AloneWatch> = new Map();
  private onPatrolStateChange: ((guildId: string) => void) | null = null;

  constructor(client: Client) {
    this.client = client;
  }

  /** Optional callback when users join/leave patrol (e.g. AoC panel refresh). */
  setOnPatrolStateChange(callback: (guildId: string) => void): void {
    this.onPatrolStateChange = callback;
  }

  private notifyPatrolStateChange(guildId: string): void {
    this.onPatrolStateChange?.(guildId);
  }

  formatDurationPublic(ms: number): string {
    return this.formatDuration(ms);
  }

  async init() {
    // Warm tracked maps for all guilds the bot is in
    for (const guild of this.client.guilds.cache.values()) {
      this.tracked.set(guild.id, new Map());
    }

    // Load persisted active sessions
    const activeSessions = await prisma.activeVoicePatrolSession.findMany();
    for (const session of activeSessions) {
      if (!this.tracked.has(session.guildId))
        {this.tracked.set(session.guildId, new Map());}
      const guildMap = this.tracked.get(session.guildId);
      if (guildMap) {
        guildMap.set(session.userId, {
          userId: session.userId,
          channelId: session.channelId,
          startedAt: session.startedAt,
        });
      }
    }

    // On startup, scan current voice states and resume tracking for members
    // already connected to channels within the configured category.
    for (const guild of this.client.guilds.cache.values()) {
      try {
        await this.resumeActiveForGuild(guild);
      } catch (err) {
        loggers.patrol.error(
          `Failed to resume active sessions for guild ${guild.id}`,
          err,
        );
      }
    }
  }

  // Settings helpers
  async getSettings(guildId: string) {
    let settings = await prisma.guildSettings.findUnique({
      where: { guildId },
    });
    if (!settings) {
      settings = await prisma.guildSettings.create({
        data: { guildId },
      });
    }
    // One-time backfill from legacy VoicePatrolSettings table if present
    if (!settings.patrolChannelCategoryId) {
      try {
        const rows = await prisma
          .$queryRaw`SELECT channelCategoryId FROM VoicePatrolSettings WHERE guildId = ${guildId} LIMIT 1`;
        const legacy = Array.isArray(rows) && rows.length > 0 ? rows[0] : null;
        if (legacy) {
          const patch: Record<string, unknown> = {};
          if (legacy.channelCategoryId && !settings.patrolChannelCategoryId)
            {patch.patrolChannelCategoryId = legacy.channelCategoryId as string;}
          if (Object.keys(patch).length > 0) {
            settings = await prisma.guildSettings.update({
              where: { guildId },
              data: patch,
            });
          }
        }
      } catch (_) {
        // ignore if table doesn't exist
      }
    }
    return settings as {
      guildId: string;
      patrolChannelCategoryId?: string | null;
      promotionChannelId?: string | null;
      toPromoteChannelId?: string | null;
      promotionRules?: PromotionRule[] | null;
      loaNotificationChannelId?: string | null;
      staffRoleIds?: unknown;
      patrolAloneExcludeChannelIds?: unknown;
    };
  }

  /**
   * Resolve effective promotion rules from the promotionRules array.
   */
  getEffectivePromotionRules(settings: { promotionRules?: unknown }): PromotionRule[] | null {
    const rules = settings.promotionRules as PromotionRule[] | null | undefined;
    if (Array.isArray(rules) && rules.length > 0) {
      return rules;
    }
    return null;
  }

  /**
   * Get when the user obtained the given role (for promotion cooldown: hours since obtaining role).
   * Returns null if we have no record (e.g. they had the role before the bot recorded it).
   */
  async getRoleObtainedAt(guildId: string, discordId: string, roleId: string): Promise<Date | null> {
    const row = await this.getRoleObtainedRecord(guildId, discordId, roleId);
    return row?.obtainedAt ?? null;
  }

  async getRoleObtainedRecord(
    guildId: string,
    discordId: string,
    roleId: string,
  ): Promise<RoleObtainedRow | null> {
    const row = await prisma.voicePatrolRoleObtainedAt.findUnique({
      where: {
        guildId_userId_roleId: { guildId, userId: discordId, roleId },
      },
      select: {
        obtainedAt: true,
        cooldownPausedAt: true,
        cooldownPauseAccumulatedMs: true,
      },
    });
    return row ?? null;
  }

  getEffectiveHoursSinceRoleObtained(row: RoleObtainedRow, nowMs = Date.now()): number {
    const accumulated = Number(row.cooldownPauseAccumulatedMs);
    const activePause = row.cooldownPausedAt ? nowMs - row.cooldownPausedAt.getTime() : 0;
    const elapsedMs = nowMs - row.obtainedAt.getTime() - accumulated - activePause;
    return Math.max(0, elapsedMs) / (1000 * 60 * 60);
  }

  async pausePromotionCooldown(guildId: string, userId: string): Promise<void> {
    const now = new Date();
    await prisma.voicePatrolRoleObtainedAt.updateMany({
      where: { guildId, userId, cooldownPausedAt: null },
      data: { cooldownPausedAt: now },
    });
  }

  async resumePromotionCooldown(guildId: string, userId: string): Promise<void> {
    const rows = await prisma.voicePatrolRoleObtainedAt.findMany({
      where: { guildId, userId, cooldownPausedAt: { not: null } },
    });
    const nowMs = Date.now();
    for (const row of rows) {
      if (!row.cooldownPausedAt) {
        continue;
      }
      const pauseMs = nowMs - row.cooldownPausedAt.getTime();
      await prisma.voicePatrolRoleObtainedAt.update({
        where: { id: row.id },
        data: {
          cooldownPauseAccumulatedMs: row.cooldownPauseAccumulatedMs + BigInt(pauseMs),
          cooldownPausedAt: null,
        },
      });
    }
  }

  async isPromotionBlocked(guildId: string, userId: string): Promise<{ blocked: boolean; reason: string | null }> {
    const block = await prisma.voicePatrolPromotionBlock.findUnique({
      where: { guildId_userId: { guildId, userId } },
      select: { reason: true },
    });
    return { blocked: block !== null, reason: block?.reason ?? null };
  }

  async getPromotionCooldownStatus(
    guildId: string,
    userId: string,
    rule: PromotionRule,
    currentRankName: string,
    notification: PromotionNotificationSnapshot,
    bypassCooldown: boolean,
  ): Promise<PromotionCooldownStatus> {
    if (bypassCooldown) {
      return {
        met: true,
        unchecked: false,
        kind: "none",
        line: "Cooldown: bypassed (staff suggestion).",
        hoursSince: null,
        requiredHours: 0,
      };
    }

    if (notification?.status === "DENIED" && notification.resolvedAt) {
      const requiredHours = getDeclinedCooldownHours(rule);
      const hoursSince = (Date.now() - notification.resolvedAt.getTime()) / (1000 * 60 * 60);
      const met = hoursSince >= requiredHours;
      const remaining = requiredHours - hoursSince;
      const line = met
        ? `Declined cooldown: ${hoursSince.toFixed(1)}h since denial for **${currentRankName}** promotion (required ${requiredHours}h). ✓`
        : `Declined cooldown: ${hoursSince.toFixed(1)}h since denial (required ${requiredHours}h). **${remaining.toFixed(1)}h remaining.**`;
      return {
        met,
        unchecked: false,
        kind: "declined",
        line,
        hoursSince,
        requiredHours,
      };
    }

    if (rule.cooldownHours === undefined || rule.cooldownHours === null || rule.cooldownHours <= 0) {
      return {
        met: true,
        unchecked: false,
        kind: "none",
        line: null,
        hoursSince: null,
        requiredHours: 0,
      };
    }

    const row = await this.getRoleObtainedRecord(guildId, userId, rule.currentRankRoleId);
    if (row === null) {
      return {
        met: true,
        unchecked: true,
        kind: "unchecked",
        line: `Cooldown: no role-obtained data (unchecked). Required ${rule.cooldownHours}h since obtaining **${currentRankName}**.`,
        hoursSince: null,
        requiredHours: rule.cooldownHours,
      };
    }

    const hoursSince = this.getEffectiveHoursSinceRoleObtained(row);
    const met = hoursSince >= rule.cooldownHours;
    const remaining = rule.cooldownHours - hoursSince;
    const line = met
      ? `Cooldown: ${hoursSince.toFixed(1)}h since obtaining **${currentRankName}** (required ${rule.cooldownHours}h). ✓`
      : `Cooldown: ${hoursSince.toFixed(1)}h since obtaining **${currentRankName}** (required ${rule.cooldownHours}h). **${remaining.toFixed(1)}h remaining.**`;
    return {
      met,
      unchecked: false,
      kind: "normal",
      line,
      hoursSince,
      requiredHours: rule.cooldownHours,
    };
  }

  async setBotuserRole(_guildId: string, _roleId: string | null) {
    // patrolBotuserRoleId field was removed from schema
    // This method is kept for backward compatibility but does nothing
  }

  async setCategory(guildId: string, categoryId: string | null) {
    await this.getSettings(guildId); // ensure row
    await prisma.guildSettings.update({
      where: { guildId },
      data: { patrolChannelCategoryId: categoryId ?? null },
    });
  }

  // Core tracking

  async handleVoiceStateUpdate(oldState: VoiceState, newState: VoiceState) {
    try {
      const guild = newState.guild || oldState.guild;
      if (!guild) {return;}
      const guildId = guild.id;
      const member = newState.member || oldState.member;
      if (!member || member.user.bot) {return;}
      const settings = await this.getSettings(guildId);
      if (!settings.patrolChannelCategoryId) {return;} // not configured

      const leftChannelId = oldState.channelId;
      const joinedChannelId = newState.channelId;
      const aloneExcludeIds = parseChannelIdList(settings.patrolAloneExcludeChannelIds);

      // Ensure map
      if (!this.tracked.has(guildId)) {this.tracked.set(guildId, new Map());}
      // Map is created above, using it for channel checks
      // const _guildMap = this.tracked.get(guildId)!;

      // Helper to check if a channel is in tracked category
      const isInTrackedCategory = (cid: string | null | undefined) => {
        if (!cid) {return false;}
        const ch = guild.channels.cache.get(cid);
        if (!ch || ch.type !== ChannelType.GuildVoice) {return false;}
        return (
          (ch as VoiceChannel).parentId === settings.patrolChannelCategoryId
        );
      };

      const wasTracked = isInTrackedCategory(leftChannelId);
      const nowTracked = isInTrackedCategory(joinedChannelId);

      // If moving from one patrol channel to another patrol channel, update channelId without resetting
      if (wasTracked && nowTracked && leftChannelId !== joinedChannelId && joinedChannelId) {
        if (!(await this.memberHasShieldMemberRole(member))) {
          await this.clearUntrackedPatrolSession(guildId, member.id);
          this.evaluateAloneInChannel(guild, leftChannelId, settings.patrolChannelCategoryId, aloneExcludeIds);
          this.evaluateAloneInChannel(guild, joinedChannelId, settings.patrolChannelCategoryId, aloneExcludeIds);
          return;
        }
        const guildMap = this.tracked.get(guildId);
        const tracked = guildMap?.get(member.id);
        if (tracked) {
          // Update the channelId in the tracking map
          tracked.channelId = joinedChannelId;
          // Update persisted session
          await prisma.activeVoicePatrolSession
            .upsert({
              where: { guildId_userId: { guildId, userId: member.id } },
              update: { channelId: joinedChannelId },
              create: { guildId, userId: member.id, channelId: joinedChannelId, startedAt: tracked.startedAt },
            })
            .catch((err: unknown) =>
              loggers.patrol.error("Failed to update session channel", err),
            );
        }
        this.evaluateAloneInChannel(guild, leftChannelId, settings.patrolChannelCategoryId, aloneExcludeIds);
        this.evaluateAloneInChannel(guild, joinedChannelId, settings.patrolChannelCategoryId, aloneExcludeIds);
        return; // Don't stop/start tracking, just update channel
      }

      // If leaving a tracked channel, stop and persist
      if (wasTracked && !nowTracked) {
        await this.stopTrackingAndPersist(guildId, member, leftChannelId);
        this.notifyPatrolStateChange(guildId);
      }

      // If joining a tracked channel, start tracking
      if (nowTracked && !wasTracked) {
        if (joinedChannelId) {
          // Check for LOA before starting tracking
          void this.checkLOAAndStartTracking(guild, guildId, member, joinedChannelId, settings).catch((err) =>
            loggers.patrol.error("Error in checkLOAAndStartTracking", err),
          );
          this.notifyPatrolStateChange(guildId);
        }
      }

      if (wasTracked && nowTracked && leftChannelId !== joinedChannelId) {
        this.notifyPatrolStateChange(guildId);
      }

      // Alone-in-VC staff alerts (5 / 10 / 15 … minutes)
      if (wasTracked) {
        this.evaluateAloneInChannel(guild, leftChannelId, settings.patrolChannelCategoryId, aloneExcludeIds);
      }
      if (nowTracked) {
        this.evaluateAloneInChannel(guild, joinedChannelId, settings.patrolChannelCategoryId, aloneExcludeIds);
      }
    } catch (err) {
      loggers.patrol.error("voiceStateUpdate error", err);
    }
  }

  private startTracking(
    guildId: string,
    member: GuildMember,
    channelId: string,
  ) {
    if (member.user.bot) {return;}
    if (!this.tracked.has(guildId)) {this.tracked.set(guildId, new Map());}
    const guildMap = this.tracked.get(guildId);
    if (!guildMap) {return;}
    // Avoid clobbering an existing tracking session (e.g., during startup scan)
    if (guildMap.has(member.id)) {return;}
    const startedAt = new Date();
    guildMap.set(member.id, { userId: member.id, channelId, startedAt });
    // Persist to DB
    prisma.activeVoicePatrolSession
      .upsert({
        where: { guildId_userId: { guildId, userId: member.id } },
        update: { channelId, startedAt },
        create: { guildId, userId: member.id, channelId, startedAt },
      })
      .catch((err: unknown) =>
        loggers.patrol.error("Failed to persist session", err),
      );
    // console.log(`[PatrolTimer] Start ${member.user.tag} in ${channelId}`);
  }

  private async stopTrackingAndPersist(guildId: string, member: GuildMember, leftChannelId?: string | null) {
    const guildMap = this.tracked.get(guildId);
    if (!guildMap) {return;}
    const tracked = guildMap.get(member.id);
    if (!tracked) {return;}
    
    guildMap.delete(member.id);
    
    // Don't persist time without Shield Member role, on LOA, or when paused
    if (!(await this.memberHasShieldMemberRole(member))) {
      await this.clearUntrackedPatrolSession(guildId, member.id);
      return;
    }

    if (await this.isUserPausedOrOnLOA(guildId, member.id)) {
      // Delete persisted session
      await prisma.activeVoicePatrolSession
        .deleteMany({
          where: { guildId, userId: member.id },
        })
        .catch((err: unknown) =>
          loggers.patrol.error("Failed to delete session", err),
        );
      return;
    }
    
    // If switching channels within same category, we still finalize from old channel
    const nowMs = Date.now();
    const delta = nowMs - tracked.startedAt.getTime();
    if (delta < 3000) {return;} // ignore very short joins; parity with original impl
    // Delete persisted session
    await prisma.activeVoicePatrolSession
      .deleteMany({
        where: { guildId, userId: member.id },
      })
      .catch((err: unknown) =>
        loggers.patrol.error("Failed to delete session", err),
      );
    // Ensure a corresponding User row exists for this Discord ID
    await this.ensureUser(member.id);
    // Use the tracked channelId or fall back to leftChannelId parameter
    const channelIdForLogging = tracked.channelId || leftChannelId || null;
    // Upsert DB row and increment time
    await prisma.voicePatrolTime.upsert({
      where: { guildId_userId: { guildId, userId: member.id } },
      update: { totalMs: { increment: BigInt(delta) }, channelId: channelIdForLogging },
      create: { guildId, userId: member.id, totalMs: BigInt(delta), channelId: channelIdForLogging },
    });

    // Also persist monthly totals, splitting across month boundaries (UTC)
    await this.persistMonthly(
      guildId,
      member.id,
      tracked.startedAt,
      new Date(nowMs),
    );
    await this.persistDaily(guildId, member.id, tracked.startedAt, new Date(nowMs));

    // Log patrol completion
    await this.logPatrolCompletion(
      guildId,
      member.id,
      delta,
      channelIdForLogging,
      tracked.startedAt,
      new Date(nowMs),
    );

    // Send DM notification if user hasn't opted out
    await this.sendPatrolCompletionDM(member, delta, channelIdForLogging);

    // Check for promotion eligibility
    await this.checkPromotion(guildId, member);
  }

  /** Scan the guild's voice channels within the tracked category and resume tracking for present members. */
  private async resumeActiveForGuild(guild: Guild): Promise<void> {
    const settings = await this.getSettings(guild.id);
    if (!settings.patrolChannelCategoryId) {return;}

    // Find all voice channels under the tracked category
    const voiceChannels = guild.channels.cache.filter(
      (c): c is VoiceChannel =>
        c?.type === ChannelType.GuildVoice &&
        (c as VoiceChannel).parentId === settings.patrolChannelCategoryId,
    );

    if (!voiceChannels.size) {return;}

    const trackedUsers = new Set<string>();
    const aloneExcludeIds = parseChannelIdList(settings.patrolAloneExcludeChannelIds);

    for (const ch of voiceChannels.values()) {
      // ch.members contains members currently connected to this voice channel
      for (const member of ch.members.values()) {
        if (member.user.bot) {continue;}
        if (!(await this.memberHasShieldMemberRole(member))) {
          await this.clearUntrackedPatrolSession(guild.id, member.id);
          continue;
        }
        trackedUsers.add(member.id);
        this.startTracking(guild.id, member, ch.id);
      }
      this.evaluateAloneInChannel(
        guild,
        ch.id,
        settings.patrolChannelCategoryId,
        aloneExcludeIds,
      );
    }

    // Stop tracking for users who have persisted sessions but are no longer in a tracked channel
    const guildMap = this.tracked.get(guild.id);
    if (guildMap) {
      for (const [userId, _tracked] of guildMap.entries()) {
        if (!trackedUsers.has(userId)) {
          // User left while bot was down, stop and persist
          const member = guild.members.cache.get(userId);
          if (member) {
            // Get channelId from tracked data
            const tracked = guildMap.get(userId);
            await this.stopTrackingAndPersist(guild.id, member, tracked?.channelId);
          } else {
            // Member not in cache, perhaps left guild, just delete session
            guildMap.delete(userId);
            await prisma.activeVoicePatrolSession
              .deleteMany({
                where: { guildId: guild.id, userId },
              })
              .catch((err: unknown) =>
                loggers.patrol.error("Failed to delete session", err),
              );
          }
        }
      }
    }
  }

  // Commands
  async getCurrentTrackedList(guildId: string) {
    const guildMap = this.tracked.get(guildId);
    if (!guildMap)
      {return [] as Array<{ userId: string; ms: number; channelId: string }>;}
    const now = Date.now();
    const arr: Array<{ userId: string; ms: number; channelId: string }> = [];
    for (const tu of guildMap.values()) {
      // Show 0ms if paused or on LOA
      const isPausedOrOnLOA = this.isUserPaused(guildId, tu.userId) || await this.isUserPausedOrOnLOA(guildId, tu.userId);
      const ms = isPausedOrOnLOA 
        ? 0 
        : now - tu.startedAt.getTime();
      arr.push({
        userId: tu.userId,
        channelId: tu.channelId,
        ms,
      });
    }
    return arr;
  }

  async getTop(guildId: string, limit?: number) {
    const rows = await prisma.voicePatrolTime.findMany({
      where: { guildId },
      orderBy: { totalMs: "desc" },
      take: undefined, // we'll sort after adding live deltas
    });

    // Merge live tracked deltas
    const now = Date.now();
    const guildMap = this.tracked.get(guildId);
    const byUser: Record<string, number> = {};

    for (const r of rows) {
      byUser[r.userId] = Number(r.totalMs);
    }
    if (guildMap) {
      for (const tu of guildMap.values()) {
        // Only add delta if user is not paused or on LOA
        if (!this.isUserPaused(guildId, tu.userId) && !(await this.isUserPausedOrOnLOA(guildId, tu.userId))) {
          const delta = now - tu.startedAt.getTime();
          if (delta > 0) {byUser[tu.userId] = (byUser[tu.userId] ?? 0) + delta;}
        }
      }
    }

    // To array and sort desc
    const arr = Object.entries(byUser)
      .map(([userId, totalMs]) => ({ userId, totalMs }))
      .sort((a, b) => b.totalMs - a.totalMs);

    const limited =
      limit && limit > 0 ? arr.slice(0, Math.min(limit, 1000)) : arr;

    // Return in a shape similar to prisma rows expected by command code
    return limited.map((r) => ({
      userId: r.userId,
      totalMs: BigInt(Math.max(0, Math.floor(r.totalMs))),
    }));
  }

  async getTopByMonth(
    guildId: string,
    year: number,
    month: number,
    limit?: number,
  ): Promise<Array<TopUserResult>> {
    const rows = await prisma.voicePatrolMonthlyTime.findMany({
      where: { guildId, year, month },
      orderBy: { totalMs: "desc" },
      take: undefined,
    });
    // Merge live delta if querying the current UTC month
    const now = new Date();
    const isCurrentMonth =
      now.getUTCFullYear() === year && now.getUTCMonth() + 1 === month;
    if (!isCurrentMonth) {
      const limited =
        limit && limit > 0 ? rows.slice(0, Math.min(limit, 1000)) : rows;
      // Convert Prisma rows to consistent shape
      return limited.map((r) => ({
        userId: r.userId,
        totalMs: r.totalMs,
      }));
    }

    const monthStart = new Date(
      Date.UTC(year, month - 1, 1, 0, 0, 0, 0),
    ).getTime();
    const nowMs = now.getTime();
    const guildMap = this.tracked.get(guildId);
    const byUser: Record<string, number> = {};

    for (const r of rows) {byUser[r.userId] = Number(r.totalMs);}

    if (guildMap) {
      for (const tu of guildMap.values()) {
        // Only add delta if user is not paused or on LOA
        if (!this.isUserPaused(guildId, tu.userId) && !(await this.isUserPausedOrOnLOA(guildId, tu.userId))) {
          const startMs = Math.max(tu.startedAt.getTime(), monthStart);
          const delta = Math.max(0, nowMs - startMs);
          if (delta > 0) {byUser[tu.userId] = (byUser[tu.userId] ?? 0) + delta;}
        }
      }
    }

    const arr = Object.entries(byUser)
      .map(([userId, totalMs]) => ({ userId, totalMs }))
      .sort((a, b) => b.totalMs - a.totalMs);
    const limited =
      limit && limit > 0 ? arr.slice(0, Math.min(limit, 1000)) : arr;
    return limited.map((r) => ({
      userId: r.userId,
      totalMs: BigInt(Math.max(0, Math.floor(r.totalMs))),
    }));
  }

  async getTopByYear(
    guildId: string,
    year: number,
    limit?: number,
  ): Promise<Array<TopUserResult>> {
    // Get all monthly records for this year
    const rows = await prisma.voicePatrolMonthlyTime.findMany({
      where: { guildId, year },
      orderBy: { totalMs: "desc" },
      take: undefined,
    });

    // Aggregate by user (sum across all months in the year)
    const byUser: Record<string, number> = {};
    for (const r of rows) {
      byUser[r.userId] = (byUser[r.userId] ?? 0) + Number(r.totalMs);
    }

    // Merge live delta if querying the current UTC year
    const now = new Date();
    const currentYear = now.getUTCFullYear();
    const currentMonth = now.getUTCMonth() + 1;
    const isCurrentYear = currentYear === year;

    if (isCurrentYear) {
      const guildMap = this.tracked.get(guildId);
      if (guildMap) {
        const monthStart = new Date(
          Date.UTC(year, currentMonth - 1, 1, 0, 0, 0, 0),
        ).getTime();
        const nowMs = now.getTime();
        
        for (const tu of guildMap.values()) {
          // Only add delta if user is not paused
          if (!this.isUserPaused(guildId, tu.userId) && !(await this.isUserPausedOrOnLOA(guildId, tu.userId))) {
            const startMs = Math.max(tu.startedAt.getTime(), monthStart);
            const delta = Math.max(0, nowMs - startMs);
            if (delta > 0) {
              byUser[tu.userId] = (byUser[tu.userId] ?? 0) + delta;
            }
          }
        }
      }
    }

    // To array and sort desc
    const arr = Object.entries(byUser)
      .map(([userId, totalMs]) => ({ userId, totalMs }))
      .sort((a, b) => b.totalMs - a.totalMs);

    const limited =
      limit && limit > 0 ? arr.slice(0, Math.min(limit, 1000)) : arr;

    return limited.map((r) => ({
      userId: r.userId,
      totalMs: BigInt(Math.max(0, Math.floor(r.totalMs))),
    }));
  }

  /** Top by the daily totals from `since` (a UTC midnight) until now, sessions still running included. */
  async getTopSince(guildId: string, since: Date, limit: number): Promise<Array<TopUserResult>> {
    const rows = await prisma.voicePatrolDailyTime.groupBy({
      by: ["userId"],
      where: { guildId, day: { gte: since } },
      _sum: { totalMs: true },
    });
    const byUser = new Map<string, number>(rows.map((r) => [r.userId, Number(r._sum.totalMs ?? 0)]));

    const nowMs = Date.now();
    for (const tu of this.tracked.get(guildId)?.values() ?? []) {
      if (this.isUserPaused(guildId, tu.userId) || (await this.isUserPausedOrOnLOA(guildId, tu.userId))) {continue;}
      const delta = nowMs - Math.max(tu.startedAt.getTime(), since.getTime());
      if (delta > 0) {byUser.set(tu.userId, (byUser.get(tu.userId) ?? 0) + delta);}
    }

    return [...byUser]
      .map(([userId, totalMs]) => ({ userId, totalMs }))
      .sort((a, b) => b.totalMs - a.totalMs)
      .slice(0, limit);
  }

  async getUserTotalForMonth(
    guildId: string,
    userId: string,
    year: number,
    month: number,
  ) {
    const row = await prisma.voicePatrolMonthlyTime.findUnique({
      where: { guildId_userId_year_month: { guildId, userId, year, month } },
    });
    let base = row?.totalMs ? Number(row.totalMs) : 0;

    // Add live delta for current month if user is currently tracked and not paused or on LOA
    const now = new Date();
    const isCurrentMonth =
      now.getUTCFullYear() === year && now.getUTCMonth() + 1 === month;
    if (isCurrentMonth && !this.isUserPaused(guildId, userId) && !(await this.isUserPausedOrOnLOA(guildId, userId))) {
      const guildMap = this.tracked.get(guildId);
      const tu = guildMap?.get(userId);
      if (tu) {
        const monthStart = new Date(
          Date.UTC(year, month - 1, 1, 0, 0, 0, 0),
        ).getTime();
        const startMs = Math.max(tu.startedAt.getTime(), monthStart);
        const delta = Math.max(0, Date.now() - startMs);
        base += delta;
      }
    }
    return base;
  }

  async getUserTotalForYear(
    guildId: string,
    userId: string,
    year: number,
  ) {
    // Get all monthly records for this user in this year
    const rows = await prisma.voicePatrolMonthlyTime.findMany({
      where: { guildId, userId, year },
      select: { totalMs: true, month: true },
    });
    
    let total = 0;
    for (const row of rows) {
      total += Number(row.totalMs);
    }

    // Add live delta for current month if user is currently tracked and not paused or on LOA
    const now = new Date();
    const currentYear = now.getUTCFullYear();
    const currentMonth = now.getUTCMonth() + 1;
    if (year === currentYear && !this.isUserPaused(guildId, userId) && !(await this.isUserPausedOrOnLOA(guildId, userId))) {
      const guildMap = this.tracked.get(guildId);
      const tu = guildMap?.get(userId);
      if (tu) {
        const monthStart = new Date(
          Date.UTC(year, currentMonth - 1, 1, 0, 0, 0, 0),
        ).getTime();
        const startMs = Math.max(tu.startedAt.getTime(), monthStart);
        const delta = Math.max(0, Date.now() - startMs);
        total += delta;
      }
    }
    
    return total;
  }

  async getTopForChannel(guild: Guild, channelId: string) {
    // Get members in this voice channel
    const members = guild.members.cache.filter(
      (m) => !m.user.bot && m.voice?.channelId === channelId,
    );
    const ids = members.map((m) => m.id);
    if (ids.length === 0) {return [];}
    const rows = await prisma.voicePatrolTime.findMany({
      where: { guildId: guild.id, userId: { in: ids } },
      orderBy: { totalMs: "desc" },
    });

    const now = Date.now();
    const guildMap = this.tracked.get(guild.id);
    const byUser: Record<string, number> = {};

    for (const r of rows) {
      byUser[r.userId] = Number(r.totalMs);
    }
    if (guildMap) {
      for (const tu of guildMap.values()) {
        if (tu.channelId !== channelId) {continue;} // only add deltas for this channel
        if (!ids.includes(tu.userId)) {continue;}
        // Only add delta if user is not paused or on LOA
        if (!this.isUserPaused(guild.id, tu.userId) && !(await this.isUserPausedOrOnLOA(guild.id, tu.userId))) {
          const delta = now - tu.startedAt.getTime();
          if (delta > 0) {byUser[tu.userId] = (byUser[tu.userId] ?? 0) + delta;}
        }
      }
    }

    const arr = Object.entries(byUser)
      .map(([userId, totalMs]) => ({ userId, totalMs }))
      .sort((a, b) => b.totalMs - a.totalMs);

    return arr.map((r) => ({
      userId: r.userId,
      totalMs: BigInt(Math.max(0, Math.floor(r.totalMs))),
    }));
  }

  async reset(guildId: string, userId?: string) {
    if (userId) {
      // Clear database records
      await prisma.voicePatrolTime.updateMany({
        where: { guildId, userId },
        data: { totalMs: BigInt(0) },
      });
      await prisma.activeVoicePatrolSession.deleteMany({
        where: { guildId, userId },
      });
      
      // Clear in-memory tracking for this specific user
      const guildMap = this.tracked.get(guildId);
      if (guildMap) {
        const tracked = guildMap.get(userId);
        if (tracked) {
          // Reset their start time to now instead of deleting,
          // so they continue being tracked if still in channel
          tracked.startedAt = new Date();
        }
      }
    } else {
      // Clear database records for all users
      await prisma.voicePatrolTime.updateMany({
        where: { guildId },
        data: { totalMs: BigInt(0) },
      });
      await prisma.activeVoicePatrolSession.deleteMany({
        where: { guildId },
      });
      
      // Clear in-memory tracking for all users in this guild
      const guildMap = this.tracked.get(guildId);
      if (guildMap) {
        const now = new Date();
        for (const tracked of guildMap.values()) {
          // Reset their start time to now instead of deleting,
          // so they continue being tracked if still in channel
          tracked.startedAt = now;
        }
      }
    }
  }

  async getUserTotal(guildId: string, userId: string) {
    const row = await prisma.voicePatrolTime.findUnique({
      where: { guildId_userId: { guildId, userId } },
    });
    let base = row?.totalMs ? Number(row.totalMs) : 0;
    // Add live delta if user is not paused or on LOA
    if (!this.isUserPaused(guildId, userId) && !(await this.isUserPausedOrOnLOA(guildId, userId))) {
      const guildMap = this.tracked.get(guildId);
      const tu = guildMap?.get(userId);
      if (tu) {
        const delta = Date.now() - tu.startedAt.getTime();
        base += delta;
      }
    }
    return base;
  }

  /**
   * Pause time tracking for a specific user.
   * Persists their current time and prevents further accumulation.
   * Returns true if successful, false if user has active timer.
   */
  async pauseUser(guildId: string, userId: string): Promise<boolean> {
    // Check if user is currently tracked (active timer)
    const guildMap = this.tracked.get(guildId);
    const tracked = guildMap?.get(userId);
    if (tracked) {
      return false; // Cannot pause while user has active timer
    }

    // Add to paused set
    if (!this.pausedUsers.has(guildId)) {
      this.pausedUsers.set(guildId, new Set());
    }
    const pausedSet = this.pausedUsers.get(guildId);
    if (pausedSet) {
      pausedSet.add(userId);
    }
    
    return true;
  }

  /**
   * Unpause time tracking for a specific user.
   */
  async unpauseUser(guildId: string, userId: string) {
    const paused = this.pausedUsers.get(guildId);
    if (paused) {
      paused.delete(userId);
    }

    // Reset their start time if they're currently tracked
    const guildMap = this.tracked.get(guildId);
    const tracked = guildMap?.get(userId);
    if (tracked) {
      tracked.startedAt = new Date();
    }
  }

  /**
   * Pause time tracking for all users in the guild.
   * Returns true if successful, false if any users have active timers.
   */
  async pauseGuild(guildId: string): Promise<boolean> {
    // Check if any users are currently tracked (have active timers)
    const guildMap = this.tracked.get(guildId);
    if (guildMap && guildMap.size > 0) {
      return false; // Cannot pause guild while users have active timers
    }

    this.pausedGuilds.add(guildId);
    return true;
  }

  /**
   * Unpause time tracking for all users in the guild.
   */
  async unpauseGuild(guildId: string) {
    this.pausedGuilds.delete(guildId);

    // Reset start times for all currently tracked users
    const guildMap = this.tracked.get(guildId);
    if (guildMap) {
      const now = new Date();
      for (const tracked of guildMap.values()) {
        tracked.startedAt = now;
      }
    }
  }

  /**
   * Check if a user is paused (either individually or guild-wide).
   * Note: This is synchronous and only checks the manual pause state.
   * For LOA checks, use isUserPausedOrOnLOA (async).
   */
  isUserPaused(guildId: string, userId: string): boolean {
    if (this.pausedGuilds.has(guildId)) {return true;}
    const paused = this.pausedUsers.get(guildId);
    return paused ? paused.has(userId) : false;
  }

  /**
   * Check if a user is paused or on a blocking LOA (async version for LOA checks).
   * Note: notificationsPaused controls only alerts, not tracking. Only blocking LOAs pause tracking.
   */
  private async isUserPausedOrOnLOA(guildId: string, userId: string): Promise<boolean> {
    // Check manual pause first (synchronous)
    if (this.isUserPaused(guildId, userId)) {return true;}
    
    // Only blocking LOAs pause patrol time tracking
    try {
      const loa = await loaManager.getActiveLOA(guildId, userId);
      return blocksPatrolTracking(loa);
    } catch (error) {
      loggers.patrol.error(`Error checking LOA for user ${userId} in guild ${guildId}`, error);
      return false; // On error, don't pause (fail open)
    }
  }

  /**
   * Check if the entire guild is paused.
   */
  isGuildPaused(guildId: string): boolean {
    return this.pausedGuilds.has(guildId);
  }

  /**
   * Adjust time for a specific user (add or subtract milliseconds).
   * @param guildId - Guild ID
   * @param userId - User ID
   * @param deltaMs - Milliseconds to add (positive) or subtract (negative)
   * @param year - Year to adjust (defaults to current year)
   * @param month - Month to adjust (defaults to current month)
   */
  async adjustUserTime(guildId: string, userId: string, deltaMs: number, year?: number, month?: number) {
    await this.ensureUser(userId);
    
    // Determine target year and month
    const now = new Date();
    const targetYear = year ?? now.getUTCFullYear();
    const targetMonth = month ?? (now.getUTCMonth() + 1);
    
    // Update all-time total
    const row = await prisma.voicePatrolTime.findUnique({
      where: { guildId_userId: { guildId, userId } },
    });
    
    const currentTotal = row?.totalMs ? Number(row.totalMs) : 0;
    const newTotal = Math.max(0, currentTotal + deltaMs); // Don't go below 0
    
    await prisma.voicePatrolTime.upsert({
      where: { guildId_userId: { guildId, userId } },
      update: { totalMs: BigInt(newTotal) },
      create: { guildId, userId, totalMs: BigInt(newTotal) },
    });

    // Also adjust specified month's total
    const monthRow = await prisma.voicePatrolMonthlyTime.findUnique({
      where: { guildId_userId_year_month: { guildId, userId, year: targetYear, month: targetMonth } },
    });
    
    const currentMonthTotal = monthRow?.totalMs ? Number(monthRow.totalMs) : 0;
    const newMonthTotal = Math.max(0, currentMonthTotal + deltaMs);
    
    await prisma.voicePatrolMonthlyTime.upsert({
      where: { guildId_userId_year_month: { guildId, userId, year: targetYear, month: targetMonth } },
      update: { totalMs: BigInt(newMonthTotal) },
      create: { guildId, userId, year: targetYear, month: targetMonth, totalMs: BigInt(newMonthTotal) },
    });
  }

  /**
   * Get all years that have patrol data for this guild.
   * Returns array of objects with year, user count, and total hours.
   */
  async getAvailableYears(guildId: string): Promise<
    Array<{
      year: number;
      userCount: number;
      totalHours: number;
    }>
  > {
    // Get all records for this guild
    const records = await prisma.voicePatrolMonthlyTime.findMany({
      where: { guildId },
      select: {
        year: true,
        userId: true,
        totalMs: true,
      },
    });

    // Group by year and aggregate
    const yearMap = new Map<
      number,
      { userIds: Set<string>; totalMs: bigint }
    >();

    for (const record of records) {
      if (!yearMap.has(record.year)) {
        yearMap.set(record.year, {
          userIds: new Set(),
          totalMs: BigInt(0),
        });
      }
      const yearData = yearMap.get(record.year);
      if (yearData) {
        yearData.userIds.add(record.userId);
        yearData.totalMs += record.totalMs;
      }
    }

    // Convert to array and sort by year descending
    return Array.from(yearMap.entries())
      .map(([year, data]) => ({
        year,
        userCount: data.userIds.size,
        totalHours: Math.floor(Number(data.totalMs) / 1000 / 60 / 60),
      }))
      .sort((a, b) => b.year - a.year);
  }

  /**
   * Get all months that have patrol data for this guild (optionally filtered by year).
   * Returns array of objects with year, month, user count, and total hours.
   */
  async getAvailableMonths(
    guildId: string,
    year?: number,
  ): Promise<
    Array<{
      year: number;
      month: number;
      userCount: number;
      totalHours: number;
    }>
  > {
    const where: { guildId: string; year?: number } = { guildId };
    if (year !== undefined) {
      where.year = year;
    }

    const records = await prisma.voicePatrolMonthlyTime.findMany({
      where,
      select: {
        year: true,
        month: true,
        userId: true,
        totalMs: true,
      },
    });

    // Group by year+month and aggregate
    const monthMap = new Map<
      string,
      { year: number; month: number; userIds: Set<string>; totalMs: bigint }
    >();

    for (const record of records) {
      const key = `${record.year}-${record.month}`;
      if (!monthMap.has(key)) {
        monthMap.set(key, {
          year: record.year,
          month: record.month,
          userIds: new Set(),
          totalMs: BigInt(0),
        });
      }
      const monthData = monthMap.get(key);
      if (monthData) {
        monthData.userIds.add(record.userId);
        monthData.totalMs += record.totalMs;
      }
    }

    // Convert to array and sort by year/month descending
    return Array.from(monthMap.values())
      .map((data) => ({
        year: data.year,
        month: data.month,
        userCount: data.userIds.size,
        totalHours: Math.floor(Number(data.totalMs) / 1000 / 60 / 60),
      }))
      .sort((a, b) => {
        if (a.year !== b.year) {return b.year - a.year;}
        return b.month - a.month;
      });
  }

  /**
   * Format milliseconds to human-readable string (e.g., "1h 30m 45s")
   */
  private formatDuration(ms: number): string {
    const s = Math.floor(ms / 1000);
    const days = Math.floor(s / 86400);
    const hours = Math.floor((s % 86400) / 3600);
    const minutes = Math.floor((s % 3600) / 60);
    const seconds = s % 60;
    const parts: string[] = [];
    if (days) {parts.push(`${days}d`);}
    if (hours) {parts.push(`${hours}h`);}
    if (minutes) {parts.push(`${minutes}m`);}
    if (seconds || parts.length === 0) {parts.push(`${seconds}s`);}
    return parts.join(" ");
  }

  /**
   * Send DM to user when patrol session completes (if not opted out)
   */
  private async sendPatrolCompletionDM(
    member: GuildMember,
    durationMs: number,
    channelId: string | null,
  ) {
    try {
      // Get user preferences
      const user = await prisma.user.findUnique({
        where: { discordId: member.id },
        include: { userPreferences: true },
      });

      // Check if user has opted out of patrol DMs
      if (user?.userPreferences?.patrolDmDisabled) {
        return; // User has opted out
      }

      // Try to get channel name
      const guild = member.guild;
      let channelName = "Unknown Channel";
      if (channelId) {
        const channel = guild.channels.cache.get(channelId);
        if (channel) {
          channelName = channel.name;
        }
      }

      const durationStr = this.formatDuration(durationMs);

      // Get monthly, yearly, and overall totals
      const now = new Date();
      const currentYear = now.getUTCFullYear();
      const currentMonth = now.getUTCMonth() + 1;
      const monthlyTotal = await this.getUserTotalForMonth(
        guild.id,
        member.id,
        currentYear,
        currentMonth,
      );
      const yearlyTotal = await this.getUserTotalForYear(
        guild.id,
        member.id,
        currentYear,
      );
      const overallTotal = await this.getUserTotal(guild.id, member.id);

      const monthlyStr = this.formatDuration(monthlyTotal);
      const yearlyStr = this.formatDuration(yearlyTotal);
      const overallStr = this.formatDuration(overallTotal);

      // Create embed
      const embed = new EmbedBuilder()
        .setTitle("✅ Patrol Session Completed")
        .setDescription(
          `Your patrol session has ended.\n\n**Duration:** ${durationStr}\n**Channel:** ${channelName}`,
        )
        .addFields(
          { name: `${MONTH_NAMES[currentMonth - 1]} ${currentYear}`, value: monthlyStr, inline: true },
          { name: `This Year (${currentYear})`, value: yearlyStr, inline: true },
          { name: "All-Time Total", value: overallStr, inline: true },
        )
        .setColor(Colors.Green)
        .setFooter({ text: "S.H.I.E.L.D. Bot - Patrol System" })
        .setTimestamp();

      // Add button to disable DMs
      const disableButton = new ButtonBuilder()
        .setCustomId(`patrol-dm-disable:${member.id}`)
        .setLabel("Disable Patrol DM")
        .setStyle(ButtonStyle.Secondary);

      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(disableButton);

      // Send DM
      try {
        await member.user.send({
          embeds: [embed],
          components: [row],
        });
        loggers.patrol.info(`Sent patrol completion DM to ${member.user.tag}`);
      } catch (dmError: unknown) {
        // If DM fails (user has DMs disabled, etc.), log but don't throw
        loggers.patrol.warn(`Failed to send patrol completion DM to ${member.id}`, dmError);
      }
    } catch (err) {
      loggers.patrol.error("sendPatrolCompletionDM error", err);
    }
  }

  /**
   * Destinations for patrol hour / alone alerts: the forum Patrol Hours thread.
   */
  private async resolvePatrolLogChannels(guildId: string): Promise<
    {
      id: string;
      guild: Guild;
      send: (
        options: string | MessageCreateOptions,
      ) => Promise<unknown>;
    }[]
  > {
    try {
      const guild = await this.client.guilds.fetch(guildId).catch(() => null);
      if (guild) {
        const thread = await auditLogManager.resolveCategoryThread(
          guild,
          "patrol",
        );
        if (thread) {
          return [thread];
        }
      }
    } catch (error) {
      loggers.patrol.debug("Failed to resolve patrol forum thread", {
        guildId,
        error: error instanceof Error ? error.message : String(error),
      });
    }
    return [];
  }

  /**
   * Log patrol completion to the Patrol Hours forum thread and/or configured log channel.
   */
  private async logPatrolCompletion(
    guildId: string,
    userId: string,
    durationMs: number,
    channelId: string | null,
    sessionStartedAt: Date,
    sessionEndedAt: Date,
  ) {
    try {
      const destinations = await this.resolvePatrolLogChannels(guildId);
      if (destinations.length === 0) {
        return;
      }

      const guild = destinations[0].guild;
      let channelName = "Unknown Channel";
      if (channelId) {
        const patrolChannel = guild.channels.cache.get(channelId);
        if (patrolChannel) {
          channelName = patrolChannel.name;
        }
      }

      const durationStr = this.formatDuration(durationMs);

      const now = new Date();
      const currentYear = now.getUTCFullYear();
      const currentMonth = now.getUTCMonth() + 1;
      const monthlyTotal = await this.getUserTotalForMonth(guildId, userId, currentYear, currentMonth);
      const yearlyTotal = await this.getUserTotalForYear(guildId, userId, currentYear);
      const overallTotal = await this.getUserTotal(guildId, userId);

      const monthlyStr = this.formatDuration(monthlyTotal);
      const yearlyStr = this.formatDuration(yearlyTotal);
      const overallStr = this.formatDuration(overallTotal);

      const member = await guild.members.fetch(userId).catch(() => null);
      const userTag = member?.user.tag ?? userId;
      const mainAccount = await getMainVRChatAccountInfo(userId);

      const removeButtonId = `patrol-session-remove:${guildId}:${userId}:${sessionStartedAt.getTime()}:${sessionEndedAt.getTime()}`;
      const removeButton = new ButtonBuilder()
        .setCustomId(removeButtonId)
        .setLabel("Remove time")
        .setStyle(ButtonStyle.Danger);

      const userSection = new SectionBuilder()
        .setButtonAccessory(removeButton)
        .addTextDisplayComponents(
          new TextDisplayBuilder().setContent(
            [
              "**📊 Patrol session completed**",
              "",
              ...formatPromotionUserLines(userId, userTag, mainAccount),
            ].join("\n"),
          ),
          new TextDisplayBuilder().setContent(
            [
              "**Session**",
              `**Channel** ${channelName}`,
              `**Duration** ${durationStr}`,
              `<t:${Math.floor(sessionEndedAt.getTime() / 1000)}:F>`,
            ].join("\n"),
          ),
        );

      const totalsDisplay = new TextDisplayBuilder().setContent(
        [
          "**Patrol totals**",
          `**${MONTH_NAMES[currentMonth - 1]} ${currentYear}** ${monthlyStr}`,
          `**This year (${currentYear})** ${yearlyStr}`,
          `**All-time** ${overallStr}`,
        ].join("\n"),
      );

      const container = new ContainerBuilder()
        .setAccentColor(Colors.Blue)
        .addSectionComponents(userSection)
        .addTextDisplayComponents(totalsDisplay);

      const payload = {
        components: [container],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { parse: [] },
      } as MessageCreateOptions;

      for (const textChannel of destinations) {
        await textChannel.send(payload).catch((err) => {
          loggers.patrol.warn(
            `Failed to post patrol completion to ${textChannel.id}`,
            err,
          );
        });
      }
      loggers.patrol.debug(`Logged patrol completion for ${userId} in guild ${guildId}`);
    } catch (err) {
      loggers.patrol.error("logPatrolCompletion error", err);
    }
  }

  /**
   * Log command / staff bot usage to the Bot Log forum thread.
   * Fire-and-forget so callers are not blocked waiting on Discord.
   */
  async logCommandUsage(
    guildId: string,
    action: string,
    executorId: string,
    targetUserId?: string,
    details?: string,
  ) {
    void (async () => {
      try {
        const actionDisplay = action
          .split("-")
          .map((word) => word.charAt(0).toUpperCase() + word.slice(1))
          .join(" ");

        const embed = new EmbedBuilder()
          .setTitle("⚙️ Bot Command Usage")
          .addFields(
            { name: "Action", value: actionDisplay, inline: true },
            { name: "Executor", value: `<@${executorId}>`, inline: true },
          )
          .setColor(Colors.Orange)
          .setFooter({ text: "S.H.I.E.L.D. Bot" })
          .setTimestamp();

        if (targetUserId) {
          embed.addFields({ name: "Target User", value: `<@${targetUserId}>`, inline: true });
        }

        if (details) {
          embed.addFields({ name: "Details", value: details, inline: false });
        }

        await auditLogManager.fanOutBotLog(guildId, {
          embeds: [embed],
          allowedMentions: { users: [] },
        });
        loggers.patrol.debug(`Logged command usage: ${action} by ${executorId} in guild ${guildId}`);
      } catch (err) {
        loggers.patrol.error("logCommandUsage error", err);
      }
    })();
  }

  // Alone-in-VC staff alerts (patrol category only)

  private aloneWatchKey(guildId: string, channelId: string): string {
    return `${guildId}:${channelId}`;
  }

  private clearAloneWatch(guildId: string, channelId: string): void {
    const key = this.aloneWatchKey(guildId, channelId);
    const watch = this.aloneWatches.get(key);
    if (!watch) {
      return;
    }
    if (watch.timeout) {
      clearTimeout(watch.timeout);
    }
    this.aloneWatches.delete(key);
  }

  /**
   * Clear alone watch when a channel is added to the exclude list.
   */
  clearAloneWatchForChannel(guildId: string, channelId: string): void {
    this.clearAloneWatch(guildId, channelId);
  }

  /**
   * Start/continue/clear alone watch for a patrol-category voice channel.
   * Alerts staff in the patrol log every 5 minutes while one human remains alone.
   */
  private evaluateAloneInChannel(
    guild: Guild,
    channelId: string | null | undefined,
    categoryId: string | null | undefined,
    excludeChannelIds: string[] = [],
  ): void {
    if (!channelId || !categoryId) {
      return;
    }

    if (excludeChannelIds.includes(channelId)) {
      this.clearAloneWatch(guild.id, channelId);
      return;
    }

    const ch = guild.channels.cache.get(channelId);
    if (!ch || ch.type !== ChannelType.GuildVoice) {
      this.clearAloneWatch(guild.id, channelId);
      return;
    }

    const voice = ch as VoiceChannel;
    if (voice.parentId !== categoryId) {
      this.clearAloneWatch(guild.id, channelId);
      return;
    }

    const humans = voice.members.filter((m) => !m.user.bot);
    if (humans.size !== 1) {
      this.clearAloneWatch(guild.id, channelId);
      return;
    }

    const aloneMember = humans.first();
    if (!aloneMember) {
      this.clearAloneWatch(guild.id, channelId);
      return;
    }

    this.ensureAloneWatch(guild.id, channelId, aloneMember.id);
  }

  private ensureAloneWatch(guildId: string, channelId: string, userId: string): void {
    const key = this.aloneWatchKey(guildId, channelId);
    const existing = this.aloneWatches.get(key);
    if (existing && existing.userId === userId) {
      return;
    }

    this.clearAloneWatch(guildId, channelId);

    const watch: AloneWatch = {
      guildId,
      channelId,
      userId,
      aloneSince: new Date(),
      lastNotifiedMinutes: 0,
      timeout: null,
    };
    this.aloneWatches.set(key, watch);
    this.scheduleAloneAlert(watch);
    loggers.patrol.debug(
      `Alone watch started for ${userId} in ${channelId} (guild ${guildId})`,
    );
  }

  private scheduleAloneAlert(watch: AloneWatch): void {
    const nextMilestone =
      watch.lastNotifiedMinutes + ALONE_ALERT_INTERVAL_MINUTES;
    const elapsedMs = Date.now() - watch.aloneSince.getTime();
    const delay = Math.max(0, nextMilestone * 60_000 - elapsedMs);

    if (watch.timeout) {
      clearTimeout(watch.timeout);
    }

    watch.timeout = setTimeout(() => {
      void this.fireAloneAlert(watch, nextMilestone).catch((err) =>
        loggers.patrol.error("fireAloneAlert error", err),
      );
    }, delay);
  }

  private async fireAloneAlert(
    watch: AloneWatch,
    minutesAlone: number,
  ): Promise<void> {
    const key = this.aloneWatchKey(watch.guildId, watch.channelId);
    if (this.aloneWatches.get(key) !== watch) {
      return;
    }

    const guild = this.client.guilds.cache.get(watch.guildId);
    if (!guild) {
      this.clearAloneWatch(watch.guildId, watch.channelId);
      return;
    }

    const settings = await this.getSettings(watch.guildId);
    if (!settings.patrolChannelCategoryId) {
      this.clearAloneWatch(watch.guildId, watch.channelId);
      return;
    }

    const aloneExcludeIds = parseChannelIdList(settings.patrolAloneExcludeChannelIds);
    if (aloneExcludeIds.includes(watch.channelId)) {
      this.clearAloneWatch(watch.guildId, watch.channelId);
      return;
    }

    const ch = guild.channels.cache.get(watch.channelId);
    if (!ch || ch.type !== ChannelType.GuildVoice) {
      this.clearAloneWatch(watch.guildId, watch.channelId);
      return;
    }

    const voice = ch as VoiceChannel;
    if (voice.parentId !== settings.patrolChannelCategoryId) {
      this.clearAloneWatch(watch.guildId, watch.channelId);
      return;
    }

    const humans = voice.members.filter((m) => !m.user.bot);
    const stillAlone =
      humans.size === 1 && humans.first()?.id === watch.userId;
    if (!stillAlone) {
      this.clearAloneWatch(watch.guildId, watch.channelId);
      return;
    }

    watch.lastNotifiedMinutes = minutesAlone;
    await this.sendAloneStaffAlert(watch, minutesAlone, settings);
    this.scheduleAloneAlert(watch);
  }

  private async sendAloneStaffAlert(
    watch: AloneWatch,
    minutesAlone: number,
    settings: Awaited<ReturnType<typeof this.getSettings>>,
  ): Promise<void> {
    const destinations = await this.resolvePatrolLogChannels(watch.guildId);
    if (destinations.length === 0) {
      loggers.patrol.debug(
        `Alone alert skipped: no patrol log destination for guild ${watch.guildId}`,
      );
      return;
    }

    const staffRoleIds = parseStaffRoleIds(watch.guildId, settings.staffRoleIds);
    if (staffRoleIds.length === 0) {
      loggers.patrol.debug(
        `Alone alert skipped: no staff roles for guild ${watch.guildId}`,
      );
      return;
    }

    const aloneSinceUnix = Math.floor(watch.aloneSince.getTime() / 1000);
    const staffMentions = staffRoleIds.map((id) => roleMention(id)).join(" ");

    const embed = new EmbedBuilder()
      .setTitle("Alone in patrol channel")
      .setDescription(
        `<@${watch.userId}> has been alone in <#${watch.channelId}> for **${minutesAlone} minutes**.`,
      )
      .addFields(
        { name: "User", value: `<@${watch.userId}>`, inline: true },
        { name: "Channel", value: `<#${watch.channelId}>`, inline: true },
        {
          name: "Alone since",
          value: `<t:${aloneSinceUnix}:R> (<t:${aloneSinceUnix}:t>)`,
          inline: false,
        },
      )
      .setColor(Colors.Orange)
      .setFooter({ text: "S.H.I.E.L.D. Bot - Patrol System" })
      .setTimestamp();

    const payload = {
      content: staffMentions,
      embeds: [embed],
      allowedMentions: { roles: staffRoleIds, users: [watch.userId] },
    };

    for (const textChannel of destinations) {
      await textChannel.send(payload).catch((err) => {
        loggers.patrol.warn(
          `Failed to post alone alert to ${textChannel.id}`,
          err,
        );
      });
    }

    loggers.patrol.info(
      `Alone alert: ${watch.userId} alone ${minutesAlone}m in ${watch.channelId} (guild ${watch.guildId})`,
    );
  }

  // Internals
  private async ensureUser(discordId: string) {
    try {
      await prisma.user.upsert({
        where: { discordId },
        create: { discordId },
        update: {},
      });
    } catch (e) {
      loggers.patrol.error("ensureUser failed", e);
    }
  }

  /**
   * Get a detailed eligibility report for a member across all promotion rules.
   * Used by the check command to explain why a user has or has not been promoted.
   */
  async getPromotionEligibilityReport(
    guildId: string,
    member: GuildMember,
  ): Promise<PromotionEligibilityReport | null> {
    const settings = await this.getSettings(guildId);
    const rules = this.getEffectivePromotionRules(settings);
    if (!rules || rules.length === 0) {
      return null;
    }
    const totalTime = await this.getUserTotal(guildId, member.id);
    const totalHours = totalTime / (1000 * 60 * 60);
    const onLOA = (await loaManager.getActiveLOA(guildId, member.id)) !== null;
    const block = await this.isPromotionBlocked(guildId, member.id);
    const entries: RuleEligibilityEntry[] = [];
    for (const rule of rules) {
      const hasCurrentRole = member.roles.cache.has(rule.currentRankRoleId);
      const hoursMet = totalHours >= rule.requiredHours;
      const hoursRemaining = Math.max(0, rule.requiredHours - totalHours);
      const currentRankName = scrubRoleDisplay(
        member.guild.roles.cache.get(rule.currentRankRoleId)?.name ?? rule.currentRankRoleId,
      );
      const nextRankName = scrubRoleDisplay(
        member.guild.roles.cache.get(rule.nextRankRoleId)?.name ?? rule.nextRankRoleId,
      );
      const notificationForRule = await prisma.voicePatrolPromotionNotification.findUnique({
        where: {
          guildId_userId_nextRankRoleId: { guildId, userId: member.id, nextRankRoleId: rule.nextRankRoleId },
        },
        select: { status: true, totalHoursAtNotify: true, resolvedAt: true },
      });
      const cooldownStatus = await this.getPromotionCooldownStatus(
        guildId,
        member.id,
        rule,
        currentRankName,
        notificationForRule,
        false,
      );
      const cooldownObtainedAt =
        cooldownStatus.kind === "normal"
          ? (await this.getRoleObtainedAt(guildId, member.id, rule.currentRankRoleId))
          : notificationForRule?.status === "DENIED" && notificationForRule.resolvedAt
            ? notificationForRule.resolvedAt
            : null;
      const alreadyNotified = !!(
        notificationForRule &&
        (notificationForRule.status === "PENDING" ||
          notificationForRule.status === "APPROVED" ||
          (notificationForRule.status === "DENIED" &&
            !hasEnoughHoursSinceLastNotification(totalHours, notificationForRule.totalHoursAtNotify)))
      );
      const eligible =
        !onLOA &&
        !block.blocked &&
        hasCurrentRole &&
        hoursMet &&
        cooldownStatus.met &&
        !alreadyNotified;
      entries.push({
        currentRankName,
        nextRankName,
        requiredHours: rule.requiredHours,
        cooldownHours: rule.cooldownHours,
        declinedCooldownHours: getDeclinedCooldownHours(rule),
        hasCurrentRole,
        totalHours,
        hoursMet,
        hoursRemaining,
        cooldownObtainedAt,
        hoursSinceCooldownStart: cooldownStatus.hoursSince,
        cooldownMet: cooldownStatus.met,
        cooldownKind: cooldownStatus.kind,
        alreadyNotified,
        eligible,
      });
    }
    return { totalHours, rules: entries, onLOA, blocked: block.blocked, blockReason: block.reason };
  }

  /**
   * Run promotion check for one member; send notification(s) if eligible.
   * Returns true if at least one notification was sent.
   * Used by automatic (on leave), manual check, and staff suggest command.
   * @param options.bypassCooldown When true, cooldown is not required (e.g. staff suggest); hours and notification rules still apply.
   */
  async runPromotionCheckForMember(
    guildId: string,
    member: GuildMember,
    options?: { bypassCooldown?: boolean },
  ): Promise<boolean> {
    const bypassCooldown = options?.bypassCooldown === true;
    let sent = false;
    try {
      const settings = await this.getSettings(guildId);
      if (!settings.promotionChannelId) {
        return false;
      }
      const rules = this.getEffectivePromotionRules(settings);
      if (!rules || rules.length === 0) {
        return false;
      }
      if (await loaManager.getActiveLOA(guildId, member.id)) {
        return false;
      }
      const block = await this.isPromotionBlocked(guildId, member.id);
      if (block.blocked) {
        return false;
      }
      const totalTime = await this.getUserTotal(guildId, member.id);
      const totalHours = totalTime / (1000 * 60 * 60);
      const staffRoleIds = parseStaffRoleIds(guildId, settings.staffRoleIds);
      const channel = await member.guild.channels.fetch(settings.promotionChannelId);
      if (!channel || !channel.isTextBased()) {
        return false;
      }
      for (const rule of rules) {
        if (!member.roles.cache.has(rule.currentRankRoleId)) {
          continue;
        }
        if (totalHours < rule.requiredHours) {
          continue;
        }
        const notification = await prisma.voicePatrolPromotionNotification.findUnique({
          where: {
            guildId_userId_nextRankRoleId: { guildId, userId: member.id, nextRankRoleId: rule.nextRankRoleId },
          },
          select: { id: true, status: true, totalHoursAtNotify: true, resolvedAt: true },
        });
        if (notification) {
          if (notification.status === "PENDING" || notification.status === "APPROVED") {
            continue;
          }
          if (notification.status === "DENIED") {
            if (!hasEnoughHoursSinceLastNotification(totalHours, notification.totalHoursAtNotify)) {
              continue;
            }
          }
        }
        const currentRankName = scrubRoleDisplay(
          member.guild.roles.cache.get(rule.currentRankRoleId)?.name ?? "Current",
        );
        const nextRankName = scrubRoleDisplay(
          member.guild.roles.cache.get(rule.nextRankRoleId)?.name ?? "Next",
        );
        const cooldownStatus = await this.getPromotionCooldownStatus(
          guildId,
          member.id,
          rule,
          currentRankName,
          notification,
          bypassCooldown,
        );
        if (!cooldownStatus.met && !cooldownStatus.unchecked) {
          continue;
        }
        const declinedStr =
          rule.declinedCooldownHours !== undefined && rule.declinedCooldownHours !== null
            ? `, declined cooldown ${rule.declinedCooldownHours}h`
            : "";
        const ruleSummary =
          rule.cooldownHours !== null && rule.cooldownHours !== undefined && rule.cooldownHours > 0
            ? `${rule.requiredHours}h patrol, ${rule.cooldownHours}h cooldown after current rank${declinedStr}`
            : `${rule.requiredHours}h patrol${declinedStr}`;
        const mainAccount = await getMainVRChatAccountInfo(member.id);
        const lines: string[] = [
          ...staffPingPrefix(staffRoleIds),
          "**Patrol promotion – 🟠 Pending**",
          "",
          "**🟠 Pending** - ✅ Approve · ❌ Deny",
          "",
          "A member is eligible for promotion.",
          "",
          ...formatPromotionUserLines(member.id, member.user.tag, mainAccount),
          "",
          "**Promotion**",
          `**${currentRankName}** → **${nextRankName}**`,
          "",
          "**Rule**",
          ruleSummary,
          "",
          "**Total patrol hours**",
          `${totalHours.toFixed(1)}h (required: ${rule.requiredHours}h) ✓`,
        ];
        if (cooldownStatus.line) {
          lines.push("", "**Cooldown**", cooldownStatus.line);
        }
        lines.push(
          "",
          "**Why eligible**",
          notification?.status === "DENIED"
            ? "Hours, declined cooldown, and extra patrol time met; re-proposing after denial."
            : "Hours and cooldown met; first notification for this rank.",
          "",
          `<t:${Math.floor(Date.now() / 1000)}:F>`,
        );
        const approveId = `patrol-promo:approve:${guildId}:${member.id}:${rule.currentRankRoleId}:${rule.nextRankRoleId}`;
        const denyId = `patrol-promo:deny:${guildId}:${member.id}:${rule.currentRankRoleId}:${rule.nextRankRoleId}`;
        const threadId = `patrol-promo:thread:${guildId}:${member.id}:${rule.currentRankRoleId}:${rule.nextRankRoleId}`;
        const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
          new ButtonBuilder().setCustomId(approveId).setLabel("Approve").setStyle(ButtonStyle.Success),
          new ButtonBuilder().setCustomId(denyId).setLabel("Deny").setStyle(ButtonStyle.Danger),
          new ButtonBuilder().setCustomId(threadId).setLabel("Thread").setStyle(ButtonStyle.Secondary),
        );
        const container = new ContainerBuilder()
          .setAccentColor(Colors.Grey)
          .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join("\n")))
          .addActionRowComponents(row);
        const sentMessage = await (channel as TextChannel).send({
          components: [container],
          flags: MessageFlags.IsComponentsV2,
          allowedMentions: { users: [member.id], roles: staffRoleIds },
        });
        await sentMessage.react("🟠");
        await sentMessage.react("✅");
        await sentMessage.react("❌");
        if (notification?.status === "DENIED") {
          await prisma.voicePatrolPromotionNotification.update({
            where: { id: notification.id },
            data: {
              status: "PENDING",
              messageId: sentMessage.id,
              totalHoursAtNotify: totalHours,
              notifiedAt: new Date(),
              resolvedAt: null,
              resolvedBy: null,
            },
          });
        } else {
          await prisma.voicePatrolPromotionNotification.create({
            data: {
              guildId,
              userId: member.id,
              nextRankRoleId: rule.nextRankRoleId,
              totalHoursAtNotify: totalHours,
              messageId: sentMessage.id,
              status: "PENDING",
            } as Parameters<typeof prisma.voicePatrolPromotionNotification.create>[0]["data"],
          });
        }
        loggers.patrol.info(`Promotion notification sent for ${member.user.tag}: ${currentRankName} → ${nextRankName} (${totalHours.toFixed(2)}h)`);
        sent = true;
      }
    } catch (err) {
      loggers.patrol.error("runPromotionCheckForMember error", err);
    }
    return sent;
  }

  /**
   * Subtract patrol time for a completed session (reverse of persistMonthly + total).
   */
  async subtractPatrolSessionTime(
    guildId: string,
    userId: string,
    startedAt: Date,
    endedAt: Date,
  ): Promise<void> {
    await this.ensureUser(userId);
    let curStart = new Date(startedAt);
    const endMs = endedAt.getTime();
    let totalRemoved = 0;

    while (curStart.getTime() < endMs) {
      const y = curStart.getUTCFullYear();
      const m = curStart.getUTCMonth();
      const nextMonthStart = new Date(
        Date.UTC(m === 11 ? y + 1 : y, (m + 1) % 12, 1, 0, 0, 0, 0),
      );
      const segmentEndMs = Math.min(endMs, nextMonthStart.getTime());
      const segDelta = segmentEndMs - curStart.getTime();
      if (segDelta > 0) {
        totalRemoved += segDelta;
        const monthRow = await prisma.voicePatrolMonthlyTime.findUnique({
          where: {
            guildId_userId_year_month: {
              guildId,
              userId,
              year: y,
              month: m + 1,
            },
          },
        });
        const currentMonthTotal = monthRow?.totalMs ? Number(monthRow.totalMs) : 0;
        const newMonthTotal = Math.max(0, currentMonthTotal - segDelta);
        await prisma.voicePatrolMonthlyTime.upsert({
          where: {
            guildId_userId_year_month: {
              guildId,
              userId,
              year: y,
              month: m + 1,
            },
          },
          update: { totalMs: BigInt(newMonthTotal) },
          create: { guildId, userId, year: y, month: m + 1, totalMs: BigInt(0) },
        });
      }
      curStart = new Date(segmentEndMs);
    }

    await this.subtractDaily(guildId, userId, startedAt, endedAt);

    if (totalRemoved > 0) {
      const row = await prisma.voicePatrolTime.findUnique({
        where: { guildId_userId: { guildId, userId } },
      });
      const currentTotal = row?.totalMs ? Number(row.totalMs) : 0;
      const newTotal = Math.max(0, currentTotal - totalRemoved);
      await prisma.voicePatrolTime.upsert({
        where: { guildId_userId: { guildId, userId } },
        update: { totalMs: BigInt(newTotal) },
        create: { guildId, userId, totalMs: BigInt(0) },
      });
    }
  }

  /**
   * Mark an original pending promotion message as denied/superseded (best-effort edit).
   */
  async denyPromotionMessageGracefully(
    guild: Guild,
    promotionChannelId: string,
    notification: {
      id: number;
      messageId: string | null;
      userId: string;
      nextRankRoleId: string;
      totalHoursAtNotify: number | null;
    },
    staffUserId: string,
    currentRankRoleId: string,
  ): Promise<void> {
    const now = new Date();
    await prisma.voicePatrolPromotionNotification.update({
      where: { id: notification.id },
      data: { status: "DENIED", resolvedAt: now, resolvedBy: staffUserId },
    });

    if (!notification.messageId) {
      return;
    }

    const channel = await guild.channels.fetch(promotionChannelId).catch(() => null);
    if (!channel?.isTextBased()) {
      return;
    }

    const message = await (channel as TextChannel).messages.fetch(notification.messageId).catch(() => null);
    if (!message) {
      return;
    }

    const currentRankName = scrubRoleDisplay(
      guild.roles.cache.get(currentRankRoleId)?.name ?? "Current",
    );
    const nextRankName = scrubRoleDisplay(
      guild.roles.cache.get(notification.nextRankRoleId)?.name ?? "Next",
    );
    const member = await guild.members.fetch(notification.userId).catch(() => null);
    const mainAccount = await getMainVRChatAccountInfo(notification.userId);
    const userTag = member?.user.tag ?? notification.userId;

    const resolvedContent = [
      "**Patrol promotion – superseded**",
      "",
      "❌ This suggestion was replaced by a resuggestion in a thread.",
      "",
      ...formatPromotionUserLines(notification.userId, userTag, mainAccount),
      "",
      "**Promotion**",
      `**${currentRankName}** → **${nextRankName}**`,
      "",
      "**Superseded by**",
      `<@${staffUserId}>`,
      "",
      `<t:${Math.floor(Date.now() / 1000)}:F>`,
    ].join("\n");

    const resolvedContainer = new ContainerBuilder()
      .setAccentColor(Colors.Red)
      .addTextDisplayComponents(new TextDisplayBuilder().setContent(resolvedContent));

    try {
      await message.edit({
        content: "",
        embeds: [],
        components: [resolvedContainer],
        flags: MessageFlags.IsComponentsV2,
      });
    } catch (editErr) {
      loggers.patrol.warn(
        `Could not edit promotion message ${notification.messageId}; recreating denied notice`,
        editErr,
      );
      try {
        await (channel as TextChannel).send({
          content: `_(Could not update original message - superseded pending promotion for <@${notification.userId}> → **${nextRankName}**.)_`,
          allowedMentions: { users: [notification.userId] },
        });
      } catch {
        // ignore
      }
    }
  }

  /**
   * Resuggest every pending promotion into a new thread; deny/supersede originals.
   */
  async resuggestAllPendingPromotions(
    guild: Guild,
    staffUserId: string,
  ): Promise<{ threadId: string | null; resent: number; skipped: number }> {
    const settings = await this.getSettings(guild.id);
    if (!settings.promotionChannelId) {
      throw new Error("Promotion channel not configured");
    }

    const rules = this.getEffectivePromotionRules(settings);
    if (!rules || rules.length === 0) {
      throw new Error("No promotion rules configured");
    }

    const pending = await prisma.voicePatrolPromotionNotification.findMany({
      where: { guildId: guild.id, status: "PENDING" },
      orderBy: { notifiedAt: "asc" },
    });

    if (pending.length === 0) {
      return { threadId: null, resent: 0, skipped: 0 };
    }

    const promoChannel = await guild.channels.fetch(settings.promotionChannelId);
    if (!promoChannel?.isTextBased()) {
      throw new Error("Invalid promotion channel");
    }

    const staffRoleIds = parseStaffRoleIds(guild.id, settings.staffRoleIds);

    const threadName = `Promotion resuggestions - ${new Date().toISOString().slice(0, 10)}`;
    const thread = await (promoChannel as TextChannel).threads.create({
      name: threadName.slice(0, 100),
      autoArchiveDuration: 10080,
      reason: `Promotion resuggest by ${staffUserId}`,
    });

    let resent = 0;
    let skipped = 0;

    for (const notification of pending) {
      const rule = rules.find(
        (r) =>
          r.nextRankRoleId === notification.nextRankRoleId &&
          guild.members.cache.get(notification.userId)?.roles.cache.has(r.currentRankRoleId),
      ) ?? rules.find((r) => r.nextRankRoleId === notification.nextRankRoleId);

      if (!rule) {
        skipped++;
        continue;
      }

      const member = await guild.members.fetch(notification.userId).catch(() => null);
      if (!member) {
        skipped++;
        continue;
      }

      await this.denyPromotionMessageGracefully(
        guild,
        settings.promotionChannelId,
        notification,
        staffUserId,
        rule.currentRankRoleId,
      );

      const totalTime = await this.getUserTotal(guild.id, member.id);
      const totalHours = totalTime / (1000 * 60 * 60);

      const currentRankName = scrubRoleDisplay(
        guild.roles.cache.get(rule.currentRankRoleId)?.name ?? "Current",
      );
      const nextRankName = scrubRoleDisplay(
        guild.roles.cache.get(rule.nextRankRoleId)?.name ?? "Next",
      );

      const mainAccount = await getMainVRChatAccountInfo(member.id);
      const ruleSummary =
        rule.cooldownHours !== null && rule.cooldownHours !== undefined && rule.cooldownHours > 0
          ? `${rule.requiredHours}h patrol, ${rule.cooldownHours}h cooldown after current rank`
          : `${rule.requiredHours}h patrol`;

      const lines: string[] = [
        ...staffPingPrefix(staffRoleIds),
        "**Patrol promotion – 🟠 Pending (resuggested)**",
        "",
        "**🟠 Pending** - ✅ Approve · ❌ Deny",
        "",
        "A member is eligible for promotion (resent by staff).",
        "",
        ...formatPromotionUserLines(member.id, member.user.tag, mainAccount),
        "",
        "**Promotion**",
        `**${currentRankName}** → **${nextRankName}**`,
        "",
        "**Rule**",
        ruleSummary,
        "",
        "**Total patrol hours**",
        `${totalHours.toFixed(1)}h (required: ${rule.requiredHours}h) ✓`,
        "",
        `<t:${Math.floor(Date.now() / 1000)}:F>`,
      ];

      const approveId = `patrol-promo:approve:${guild.id}:${member.id}:${rule.currentRankRoleId}:${rule.nextRankRoleId}`;
      const denyId = `patrol-promo:deny:${guild.id}:${member.id}:${rule.currentRankRoleId}:${rule.nextRankRoleId}`;
      const threadId = `patrol-promo:thread:${guild.id}:${member.id}:${rule.currentRankRoleId}:${rule.nextRankRoleId}`;
      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        new ButtonBuilder().setCustomId(approveId).setLabel("Approve").setStyle(ButtonStyle.Success),
        new ButtonBuilder().setCustomId(denyId).setLabel("Deny").setStyle(ButtonStyle.Danger),
        new ButtonBuilder().setCustomId(threadId).setLabel("Thread").setStyle(ButtonStyle.Secondary),
      );
      const container = new ContainerBuilder()
        .setAccentColor(Colors.Grey)
        .addTextDisplayComponents(new TextDisplayBuilder().setContent(lines.join("\n")))
        .addActionRowComponents(row);

      const sentMessage = await thread.send({
        components: [container],
        flags: MessageFlags.IsComponentsV2,
        allowedMentions: { users: [member.id], roles: staffRoleIds },
      });
      await sentMessage.react("🟠").catch(() => null);
      await sentMessage.react("✅").catch(() => null);
      await sentMessage.react("❌").catch(() => null);

      await prisma.voicePatrolPromotionNotification.update({
        where: { id: notification.id },
        data: {
          status: "PENDING",
          messageId: sentMessage.id,
          totalHoursAtNotify: totalHours,
          notifiedAt: new Date(),
          resolvedAt: null,
          resolvedBy: null,
        },
      });

      resent++;
    }

    return { threadId: thread.id, resent, skipped };
  }

  /**
   * Check if a user is eligible for promotion and send notification if so (called on patrol leave).
   */
  private async checkPromotion(guildId: string, member: GuildMember): Promise<void> {
    await this.runPromotionCheckForMember(guildId, member);
  }

  private async persistMonthly(
    guildId: string,
    userId: string,
    startedAt: Date,
    endedAt: Date,
  ) {
    // Split [startedAt, endedAt) across months in UTC and increment each bucket
    let curStart = new Date(startedAt);
    const endMs = endedAt.getTime();

    while (curStart.getTime() < endMs) {
      const y = curStart.getUTCFullYear();
      const m = curStart.getUTCMonth(); // 0-11
      const nextMonthStart = new Date(
        Date.UTC(m === 11 ? y + 1 : y, (m + 1) % 12, 1, 0, 0, 0, 0),
      );
      const segmentEndMs = Math.min(endMs, nextMonthStart.getTime());
      const segDelta = segmentEndMs - curStart.getTime();
      if (segDelta > 0) {
        await prisma.voicePatrolMonthlyTime.upsert({
          where: {
            guildId_userId_year_month: {
              guildId,
              userId,
              year: y,
              month: m + 1,
            },
          },
          update: { totalMs: { increment: BigInt(segDelta) } },
          create: {
            guildId,
            userId,
            year: y,
            month: m + 1,
            totalMs: BigInt(segDelta),
          },
        });
      }
      curStart = new Date(segmentEndMs);
    }
  }

  /** Adds a finished session to the daily totals. These only feed the weekly leaderboard, so a failure is logged and nothing else stops. */
  private async persistDaily(guildId: string, userId: string, startedAt: Date, endedAt: Date): Promise<void> {
    try {
      for (const { day, ms } of splitByUtcDay(startedAt, endedAt)) {
        await prisma.voicePatrolDailyTime.upsert({
          where: { guildId_userId_day: { guildId, userId, day } },
          update: { totalMs: { increment: BigInt(ms) } },
          create: { guildId, userId, day, totalMs: BigInt(ms) },
        });
      }
    } catch (err) {
      loggers.patrol.error("Failed to store daily patrol time", err);
    }
  }

  /** Takes a removed session out of the daily totals again (never below 0). */
  private async subtractDaily(guildId: string, userId: string, startedAt: Date, endedAt: Date): Promise<void> {
    for (const { day, ms } of splitByUtcDay(startedAt, endedAt)) {
      const where = { guildId_userId_day: { guildId, userId, day } };
      const row = await prisma.voicePatrolDailyTime.findUnique({ where });
      if (!row) {continue;}
      const left = Math.max(0, Number(row.totalMs) - ms);
      await prisma.voicePatrolDailyTime.update({ where, data: { totalMs: BigInt(left) } });
    }
  }

  /**
   * Check for LOA, notify staff if needed, and start tracking only if not on LOA.
   */
  private async checkLOAAndStartTracking(
    guild: Guild,
    guildId: string,
    member: GuildMember,
    channelId: string,
    settings: Awaited<ReturnType<typeof this.getSettings>>,
  ): Promise<void> {
    // Check if user is manually paused first
    // If manually paused, don't start tracking and don't trigger LOA alerts/DMs
    if (this.isUserPaused(guildId, member.id)) {
      // User is manually paused - don't start tracking, don't alert staff, don't DM user
      return;
    }
    
    // Check if user is on a blocking LOA (only if not manually paused)
    const loa = await loaManager.getActiveLOA(guildId, member.id);
    
    if (loa && blocksPatrolTracking(loa)) {
      // User is on a blocking LOA - notify staff but don't start tracking
      await this.checkLOAAndNotify(guild, guildId, member.id, channelId, settings, loa);
      
      // Inform user that their time won't be tracked (unless notifications are paused)
      if (!loa.notificationsPaused) {
        await this.notifyUserAboutLOATracking(member.id);
      }
      return;
    }
    
    if (!(await this.memberHasShieldMemberRole(member))) {
      await this.notifyUserAboutNoShieldMemberCompensation(member, channelId);
      return;
    }

    this.startTracking(guildId, member, channelId);
  }

  /** Whether the member is eligible for patrol voice time tracking. */
  private async memberHasShieldMemberRole(member: GuildMember): Promise<boolean> {
    return hasNode(member, "patrol.tracked");
  }

  /** Remove in-memory and persisted patrol session without recording time. */
  private async clearUntrackedPatrolSession(
    guildId: string,
    userId: string,
  ): Promise<void> {
    const guildMap = this.tracked.get(guildId);
    guildMap?.delete(userId);
    await prisma.activeVoicePatrolSession
      .deleteMany({ where: { guildId, userId } })
      .catch((err: unknown) =>
        loggers.patrol.error("Failed to clear untracked patrol session", err),
      );
  }

  /**
   * DM users without Shield Member role that patrol time is not being recorded.
   */
  private async notifyUserAboutNoShieldMemberCompensation(
    member: GuildMember,
    channelId: string,
  ): Promise<void> {
    try {
      const user = await prisma.user.findUnique({
        where: { discordId: member.id },
        include: { userPreferences: true },
      });

      if (user?.userPreferences?.patrolNoShieldMemberDmDisabled) {
        return;
      }

      const guild = member.guild;
      let channelName = "a patrol channel";
      const channel = guild.channels.cache.get(channelId);
      if (channel) {
        channelName = channel.name;
      }

      const embed = new EmbedBuilder()
        .setTitle("Patrol Channel - Hours Not Recorded")
        .setDescription(
          `You joined **${channelName}**, which is a patrol channel. This can happen if a staff member moved you here, or your current roles allow access to these channels.`,
        )
        .addFields(
          {
            name: "Why aren't my hours counting?",
            value:
              "Patrol hours are only recorded for members with the **Shield Member** role. You don't have that role yet, so your time here is **not** being tracked or saved.",
          },
          {
            name: "How do I earn patrol hours?",
            value:
              "Apply for Shield and complete training. Once you have the Shield Member role, your patrol time will be tracked automatically and you will stop receiving this message.",
          },
        )
        .setColor(Colors.Orange)
        .setFooter({ text: "S.H.I.E.L.D. Bot - Patrol System" })
        .setTimestamp();

      const ignoreButton = new ButtonBuilder()
        .setCustomId(`patrol-no-shield-member-dm-ignore:${member.id}`)
        .setLabel("Don't remind me about this")
        .setStyle(ButtonStyle.Secondary);

      const row = new ActionRowBuilder<ButtonBuilder>().addComponents(
        ignoreButton,
      );

      await member.user.send({ embeds: [embed], components: [row] });
      loggers.patrol.info(
        `Sent no-Shield-Member patrol notice to ${member.user.tag}`,
      );
    } catch (error) {
      loggers.patrol.debug(
        `Could not DM user ${member.id} about no Shield Member compensation: ${error}`,
      );
    }
  }

  /**
   * Send a DM to the user informing them that their time won't be tracked during LOA.
   */
  private async notifyUserAboutLOATracking(userId: string): Promise<void> {
    try {
      const user = await this.client.users.fetch(userId);
      const embed = new EmbedBuilder()
        .setTitle("⚠️ LOA Time Tracking Paused")
        .setDescription(
          "You've joined a patrol channel while on Leave of Absence. Your patrol time **will not be tracked** during your LOA period.",
        )
        .addFields({
          name: "Want to Resume Tracking?",
          value: "If you'd like to end your LOA early and resume time tracking, please refer back to your original LOA request message and click the **\"End Early\"** button.",
        })
        .setColor(Colors.Orange)
        .setTimestamp();

      await user.send({ embeds: [embed] });
      loggers.patrol.info(`Sent LOA tracking notification to user ${userId}`);
    } catch (error) {
      // User may have DMs disabled, which is fine - just log it
      loggers.patrol.debug(`Could not DM user ${userId} about LOA tracking pause: ${error}`);
    }
  }

  private async checkLOAAndNotify(
    guild: Guild,
    guildId: string,
    userId: string,
    channelId: string,
    settings: Awaited<ReturnType<typeof this.getSettings>>,
    loa: { notificationsPaused: boolean },
  ): Promise<void> {
    try {
      if (loa.notificationsPaused) {
        return;
      }

      // Use settings passed in (from handleVoiceStateUpdate which already called getSettings)
      if (!settings?.loaNotificationChannelId) {
        loggers.patrol.debug(`LOA notification channel not configured for guild ${guildId}`);
        return;
      }

      const staffRoleIds = parseStaffRoleIds(guildId, settings.staffRoleIds);
      if (staffRoleIds.length === 0) {
        loggers.patrol.debug(`No staff roles configured for guild ${guildId}`);
        return;
      }

      // Get notification channel (use passed-in guild object)
      const channel = await guild.channels.fetch(settings.loaNotificationChannelId);

      if (!channel || !channel.isTextBased()) {
        loggers.patrol.warn(`Invalid LOA notification channel ${settings.loaNotificationChannelId} for guild ${guildId}`);
        return;
      }

      // Build staff mention
      const staffMentions = staffRoleIds.map((roleId) => `<@&${roleId}>`).join(" ");

      // Get channel name for display
      const patrolChannel = guild.channels.cache.get(channelId);
      const channelName = patrolChannel?.name || "Unknown Channel";

      // Create embed
      const embed = new EmbedBuilder()
        .setTitle("⚠️ LOA Alert")
        .setDescription(`A user on Leave of Absence has joined a patrol channel.`)
        .addFields(
          {
            name: "User",
            value: `<@${userId}>`,
            inline: true,
          },
          {
            name: "Channel",
            value: `<#${channelId}> (${channelName})`,
            inline: true,
          },
          {
            name: "Status",
            value: "Time tracking is paused for this user",
            inline: false,
          },
        )
        .setColor(Colors.Orange)
        .setTimestamp();

      // Send notification
      await channel.send({
        content: `${staffMentions}`,
        embeds: [embed],
        allowedMentions: {},
      });

      loggers.patrol.info(`Sent LOA notification for user ${userId} joining patrol in guild ${guildId}`);
    } catch (error) {
      loggers.patrol.error("Error checking LOA and notifying staff", error);
    }
  }
}
// No default export; a singleton is created and exported from main.ts
