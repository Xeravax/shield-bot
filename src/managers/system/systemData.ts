import { PermissionFlagsBits, type Guild } from "discord.js";
import { getEnv } from "../../config/env.js";
import { EventDuty } from "../../generated/prisma/client.js";
import { bot, patrolTimer, prisma } from "../../main.js";
import { ensureGuildMembersFetched } from "../../utility/guildMemberCache.js";
import { DEFAULT_DURATION_MS } from "../../utility/ical.js";
import { loggers } from "../../utility/logger.js";
import { sameLeaderboard, type LeaderboardPayload } from "../../utility/patrol/leaderboardPayload.js";
import { getRoleIdsWithAnyNode, getRoleIdsWithNode } from "../../utility/permissionNodes.js";
import { publishedEventFields } from "../events/eventPlanningManager.js";
import { resolveEventMemberDisplayName } from "../events/eventUserDisplay.js";
import { galleryManager } from "../gallery/galleryManager.js";
import type { GalleryManifest } from "../gallery/galleryManifest.js";
import { getPatrolLeaderboard } from "../patrol/patrolLeaderboard.js";
import type { PosterManifest } from "../posters/posterManifest.js";
import { posterManager } from "../posters/posterManager.js";
import type { SystemFileChanges } from "./systemCommit.js";
import {
  buildSystemEvents,
  buildSystemMembers,
  buildSystemPhantom,
  type SystemEvents,
  type SystemMembers,
  type SystemPhantom,
} from "./systemFile.js";

/** Hours go up every minute for everyone on patrol. Every change makes all players read the whole file again. */
const HOURS_MS = 10 * 60_000;
/** Lists wait this long on the API after a publish, because GitHub Pages first has to put the pictures online. */
export const PAGES_DELAY_MS = 3 * 60_000;
/** A slow part must not hold up the whitelist. After a restart, Discord can need a while to list all members. */
const PATIENCE_MS = { api: 5_000, github: 60_000 };

/** "github": in the same commit as the pictures, so nothing has to wait. */
export type SystemTarget = "api" | "github";

export type SystemParts = {
  members?: SystemMembers;
  posters?: PosterManifest;
  leaderboard?: LeaderboardPayload;
  gallery?: GalleryManifest;
  events?: SystemEvents;
  phantom?: SystemPhantom;
};

type Hours = {
  month: Map<string, number>;
  total: Map<string, number>;
  leaderboard: LeaderboardPayload;
};

const hoursCache = new Map<string, { loadedAt: number; hours: Promise<Hours> }>();
const lastLeaderboard = new Map<string, LeaderboardPayload>();
const onlinePosters = new Map<string, PosterManifest>();
/** What each part was the last time it worked, per server and target. */
const lastParts = new Map<string, SystemParts>();

function getHours(guildId: string, maxAgeMs = HOURS_MS): Promise<Hours> {
  const now = Date.now();
  const cached = hoursCache.get(guildId);
  if (cached && now - cached.loadedAt < maxAgeMs) {
    return cached.hours;
  }
  const hours = loadHours(guildId, new Date(now));
  hoursCache.set(guildId, { loadedAt: now, hours });
  hours.catch(() => {
    if (hoursCache.get(guildId)?.hours === hours) {
      hoursCache.delete(guildId);
    }
  });
  return hours;
}

async function loadHours(guildId: string, now: Date): Promise<Hours> {
  const [month, total, board] = await Promise.all([
    patrolTimer.getTopByMonth(guildId, now.getUTCFullYear(), now.getUTCMonth() + 1),
    patrolTimer.getTop(guildId),
    getPatrolLeaderboard(guildId),
  ]);
  if (!board) {
    throw new Error("the bot is not in this server");
  }
  // A new time alone is not a change: keep the old one, or the file would never stay the same.
  const last = lastLeaderboard.get(guildId);
  const leaderboard = last && sameLeaderboard(JSON.stringify(last), board) ? last : board;
  lastLeaderboard.set(guildId, leaderboard);
  const byUser = (rows: Array<{ userId: string; totalMs: bigint | number }>) =>
    new Map(rows.map((row) => [row.userId, Number(row.totalMs)]));
  return { month: byUser(month), total: byUser(total), leaderboard };
}

/** The leaderboard of the v2 file: the same object until the hours in it change. */
export async function loadLeaderboard(guildId: string, maxAgeMs?: number): Promise<LeaderboardPayload> {
  return (await getHours(guildId, maxAgeMs)).leaderboard;
}

async function waitAtMost(ms: number, work: Promise<unknown>): Promise<void> {
  let timer: NodeJS.Timeout | undefined;
  await Promise.race([work, new Promise((resolve) => (timer = setTimeout(resolve, ms)))]);
  clearTimeout(timer);
}

function ids(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((id): id is string => typeof id === "string") : [];
}

/**
 * The roles that mean something in S.H.I.E.L.D., highest first: those that the bot works with (ranks, whitelist, staff,
 * hosts, trainers, permissions, activity checks) and those that Discord lists members under. Pings, colours and the
 * like stay out of the file, and so does the leave role: that is only shown to those who may see the member card.
 */
async function shownRoles(guild: Guild): Promise<Array<{ id: string; name: string; color: string }>> {
  const guildId = guild.id;
  const [settings, whitelistRoles, permissionRoles] = await Promise.all([
    prisma.guildSettings.findUnique({
      where: { guildId },
      select: {
        promotionRules: true,
        hostAttendanceRoleIds: true,
        jrHostRoleIds: true,
        shieldMemberRoleIds: true,
        staffRoleIds: true,
        trainerRoleIds: true,
        devGuardRoleIds: true,
        roleTrackingConfig: true,
        loaRoleId: true,
      },
    }),
    prisma.whitelistRole.findMany({ where: { guildId }, select: { discordRoleId: true } }),
    getRoleIdsWithAnyNode(guildId),
  ]);
  const rules = Array.isArray(settings?.promotionRules)
    ? (settings.promotionRules as Array<{ currentRankRoleId?: string; nextRankRoleId?: string } | null>)
    : [];
  const known = new Set<string | null | undefined>([
    ...rules.flatMap((rule) => [rule?.currentRankRoleId, rule?.nextRankRoleId]),
    ...whitelistRoles.map((role) => role.discordRoleId),
    ...permissionRoles,
    ...ids(settings?.hostAttendanceRoleIds),
    ...ids(settings?.jrHostRoleIds),
    ...ids(settings?.shieldMemberRoleIds),
    ...ids(settings?.staffRoleIds),
    ...ids(settings?.trainerRoleIds),
    ...ids(settings?.devGuardRoleIds),
    ...Object.keys((settings?.roleTrackingConfig as Record<string, unknown> | null) ?? {}),
  ]);
  return [...guild.roles.cache.values()]
    .filter((role) => role.id !== guild.id && !role.managed && role.id !== settings?.loaRoleId)
    .filter((role) => role.hoist || known.has(role.id))
    .sort((a, b) => b.comparePositionTo(a))
    .map((role) => ({ id: role.id, name: role.name, color: role.hexColor }));
}

/** Everyone who counts as a member for patrol hours, with at least one verified VRChat account. */
async function loadMembers(guild: Guild, hours: Hours): Promise<SystemMembers> {
  await ensureGuildMembersFetched(guild);
  const [roles, memberRoleIds] = await Promise.all([shownRoles(guild), getRoleIdsWithNode(guild.id, "patrol.tracked")]);
  const ownerId = getEnv().BOT_OWNER_ID;
  // The same people as hasNode(member, "patrol.tracked"), without asking for each of them.
  const members = guild.members.cache.filter(
    (member) =>
      !member.user.bot &&
      (memberRoleIds.some((id) => member.roles.cache.has(id)) ||
        member.permissions.has(PermissionFlagsBits.Administrator) ||
        member.id === ownerId),
  );
  const users = await prisma.user.findMany({
    where: {
      discordId: { in: [...members.keys()] },
      vrchatAccounts: { some: { accountType: { in: ["MAIN", "ALT"] } } },
    },
    select: {
      discordId: true,
      userPreferences: { select: { memberCardPublic: true } },
      vrchatAccounts: {
        where: { accountType: { in: ["MAIN", "ALT"] } },
        select: { vrchatUsername: true, vrcUserId: true, accountType: true },
      },
    },
  });
  return buildSystemMembers(
    hours.leaderboard.month.label,
    roles,
    users.map((user) => ({
      accounts: user.vrchatAccounts.map((account) => ({
        name: account.vrchatUsername,
        vrcUserId: account.vrcUserId,
        main: account.accountType === "MAIN",
      })),
      roleIds: [...(members.get(user.discordId)?.roles.cache.keys() ?? [])],
      hours: user.userPreferences?.memberCardPublic
        ? { monthMs: hours.month.get(user.discordId) ?? 0, totalMs: hours.total.get(user.discordId) ?? 0 }
        : null,
    })),
  );
}

/** Everyone in this server who enrolled, with all their verified accounts: they feel it on an alt too. */
async function loadPhantom(guild: Guild): Promise<SystemPhantom> {
  await ensureGuildMembersFetched(guild);
  const users = await prisma.user.findMany({
    where: { vrchatAccounts: { some: { accountType: "MAIN", phantomCompilerReason: { not: null } } } },
    select: {
      discordId: true,
      vrchatAccounts: {
        where: { accountType: { in: ["MAIN", "ALT"] } },
        select: { vrchatUsername: true, vrcUserId: true },
      },
    },
  });
  return buildSystemPhantom(
    users
      .filter((user) => guild.members.cache.has(user.discordId))
      .flatMap((user) => user.vrchatAccounts.map(({ vrchatUsername, vrcUserId }) => ({ name: vrchatUsername, vrcUserId }))),
  );
}

async function loadPosters(guildId: string, target: SystemTarget): Promise<PosterManifest | undefined> {
  // getManifest() makes the first posters for a server that has none.
  if (!(await prisma.communityPosterState.findUnique({ where: { guildId }, select: { guildId: true } }))) {
    return undefined;
  }
  const posters = await posterManager.getManifest(guildId);
  if (target === "github") {
    return posters;
  }
  const online = onlinePosters.get(guildId);
  if (online && Date.now() - Date.parse(posters.updatedAt) < PAGES_DELAY_MS) {
    return online;
  }
  onlinePosters.set(guildId, posters);
  return posters;
}

/** The events that Discord shows, with what the bot knows about them. Not those in a channel that members cannot see. */
async function loadEvents(guild: Guild): Promise<SystemEvents> {
  const audience = [guild.id, ...(await getRoleIdsWithNode(guild.id, "patrol.tracked"))];
  const events = [...guild.scheduledEvents.cache.values()].filter(
    (event) =>
      (event.isScheduled() || event.isActive()) &&
      (!event.channelId || audience.some((id) => event.channel?.permissionsFor(id)?.has(PermissionFlagsBits.ViewChannel))),
  );
  const planned = await prisma.plannedEvent.findMany({ where: { discordEventId: { in: events.map((event) => event.id) } } });
  const plans = new Map(planned.map((event) => [event.discordEventId, publishedEventFields(event)]));
  const sources = await Promise.all(
    events.map(async (event) => {
      const plan = plans.get(event.id);
      const startMs = event.scheduledStartTimestamp ?? 0;
      return {
        title: plan?.title ?? event.name,
        startMs,
        endMs: event.scheduledEndTimestamp ?? startMs + DEFAULT_DURATION_MS,
        ...(plan && {
          host: await resolveEventMemberDisplayName(guild, plan.hostId),
          coHost: plan.coHostId ? await resolveEventMemberDisplayName(guild, plan.coHostId) : undefined,
          onDuty: plan.duty === EventDuty.ON_DUTY,
        }),
      };
    }),
  );
  return buildSystemEvents(sources, Date.now());
}

/**
 * Everything of the v2 file except the users. A part that cannot be made now, or not in time, keeps its last contents
 * or is left out: a problem with the posters must not take the whitelist down with it.
 */
export async function loadSystemParts(
  guildId: string,
  target: SystemTarget,
  changes: SystemFileChanges = {},
): Promise<SystemParts> {
  const guild = bot.guilds.cache.get(guildId);
  if (!guild) {
    return {};
  }
  const memory = lastParts.get(`${guildId}:${target}`) ?? {};
  lastParts.set(`${guildId}:${target}`, memory);
  const attempt = async <K extends keyof SystemParts>(
    key: K,
    load: () => Promise<SystemParts[K]>,
  ): Promise<SystemParts[K]> => {
    const work = load().then(
      (part) => void (memory[key] = part),
      (error: unknown) => loggers.bot.warn(`The v2 file of ${guildId} has no new ${key}`, error),
    );
    await waitAtMost(PATIENCE_MS[target], work);
    return memory[key];
  };
  const [members, posters, leaderboard, gallery, events, phantom] = await Promise.all([
    attempt("members", async () => loadMembers(guild, await getHours(guildId))),
    attempt("posters", () => loadPosters(guildId, target)),
    attempt("leaderboard", () => loadLeaderboard(guildId)),
    attempt("gallery", async () =>
      changes.gallery ??
      galleryManager.getManifest(guildId, target === "api" ? new Date(Date.now() - PAGES_DELAY_MS) : undefined)),
    attempt("events", () => loadEvents(guild)),
    attempt("phantom", () => loadPhantom(guild)),
  ]);
  return { members, posters, leaderboard, gallery, events, phantom };
}
