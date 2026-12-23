import type { Client } from "discord.js";
import { prisma } from "../../main.js";
import { loggers } from "../../utility/logger.js";
import { leaderboardFilePath, sameLeaderboard } from "../../utility/patrol/leaderboardPayload.js";
import { GitHubPublisher } from "../whitelist/githubPublisher.js";
import { getPatrolLeaderboard } from "./patrolLeaderboard.js";

const githubPublisher = new GitHubPublisher();

/**
 * Puts the leaderboard next to the whitelist and posters on GitHub Pages, as the fallback for the station's board:
 * VRChat loads *.github.io for everyone, but api.vrcshield.com only for players who allow untrusted URLs.
 * Done for the guilds whose whitelist is published there too. Only commits when the hours changed.
 */
export async function publishLeaderboards(client: Client): Promise<void> {
  const guilds = await prisma.whitelistRole.findMany({ select: { guildId: true }, distinct: ["guildId"] });
  for (const { guildId } of guilds) {
    if (!guildId || !client.guilds.cache.has(guildId)) {continue;}
    try {
      const payload = await getPatrolLeaderboard(guildId);
      if (!payload) {continue;}
      const { updated } = await githubPublisher.updateFileIfChanged({
        guildId,
        path: leaderboardFilePath(guildId),
        content: `${JSON.stringify(payload)}\n`,
        isSame: (published) => sameLeaderboard(published, payload),
        commitMessage: "chore(leaderboard): update patrol hours",
      });
      loggers.patrol.debug(`Leaderboard on GitHub for ${guildId}: ${updated ? "updated" : "unchanged"}`);
    } catch (error) {
      loggers.patrol.warn(`Could not publish the leaderboard of ${guildId} to GitHub`, error);
    }
  }
}
