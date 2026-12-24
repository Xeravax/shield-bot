import { bot, patrolTimer, prisma } from "../../main.js";
import {
  buildLeaderboard,
  LEADERBOARD_SIZE,
  type LeaderboardPayload,
} from "../../utility/patrol/leaderboardPayload.js";

const CACHE_MS = 60_000;

const cache = new Map<string, { expires: number; payload: Promise<LeaderboardPayload> }>();

/**
 * Patrol time top 10 for the station's leaderboard board: this month, this year (UTC) and all time.
 * Kept for a minute per guild, because the endpoint is public. Null = the bot is not in that guild.
 */
export async function getPatrolLeaderboard(guildId: string): Promise<LeaderboardPayload | null> {
  if (!bot.guilds.cache.has(guildId)) {
    return null;
  }
  const now = Date.now();
  const cached = cache.get(guildId);
  if (cached && cached.expires > now) {
    return cached.payload;
  }
  const payload = loadLeaderboard(guildId, new Date(now));
  cache.set(guildId, { expires: now + CACHE_MS, payload });
  try {
    return await payload;
  } catch (error) {
    if (cache.get(guildId)?.payload === payload) {
      cache.delete(guildId);
    }
    throw error;
  }
}

async function loadLeaderboard(guildId: string, now: Date): Promise<LeaderboardPayload> {
  const year = now.getUTCFullYear();
  const [month, wholeYear, total] = await Promise.all([
    patrolTimer.getTopByMonth(guildId, year, now.getUTCMonth() + 1, LEADERBOARD_SIZE),
    patrolTimer.getTopByYear(guildId, year, LEADERBOARD_SIZE),
    patrolTimer.getTop(guildId, LEADERBOARD_SIZE),
  ]);
  const userIds = [...new Set([...month, ...wholeYear, ...total].map((row) => row.userId))];
  return buildLeaderboard(now, { month, year: wholeYear, total }, await loadNames(guildId, userIds));
}

/** VRChat name of the main account; without one, the name used in the Discord server. */
export async function loadNames(guildId: string, userIds: string[]): Promise<Map<string, string>> {
  const names = new Map<string, string>();
  if (userIds.length === 0) {
    return names;
  }
  const members = bot.guilds.cache.get(guildId)?.members.cache;
  const users = await prisma.user.findMany({
    where: { discordId: { in: userIds } },
    select: {
      discordId: true,
      vrchatAccounts: {
        where: { accountType: "MAIN" },
        select: { vrchatUsername: true },
        take: 1,
      },
    },
  });
  const vrchatNames = new Map(users.map((u) => [u.discordId, u.vrchatAccounts[0]?.vrchatUsername]));
  for (const userId of userIds) {
    const name = vrchatNames.get(userId) || members?.get(userId)?.displayName;
    if (name) {
      names.set(userId, name);
    }
  }
  return names;
}
