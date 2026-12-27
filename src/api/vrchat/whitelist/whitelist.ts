import { Get, Router } from "@discordx/koa";
import { Context } from "koa";
import { whitelistManager } from "../../../managers/whitelist/whitelistManager.js";
import crypto from "crypto";

@Router()
export class WhitelistAPI {
  // Get encoded whitelist (for VRChat clients) - guild-specific
  @Get("/api/vrchat/:guildId/whitelist/encoded")
  async getEncodedWhitelist(ctx: Context) {
    try {
      const guildId = ctx.params.guildId;
      const encodedWhitelist = await whitelistManager.generateEncodedWhitelist(guildId);
      const etag = crypto.createHash("sha256").update(encodedWhitelist).digest("hex");
      const lastUpdate = whitelistManager.getLastUpdateTimestamp(guildId);
      const lastModified = lastUpdate ? new Date(lastUpdate).toUTCString() : undefined;

      if (
        ctx.headers["if-none-match"] === etag ||
        (lastModified && ctx.headers["if-modified-since"] === lastModified)
      ) {
        ctx.status = 304;
        return;
      }
      ctx.set("Cache-Control", "public, max-age=86400");
      ctx.set("ETag", etag);
      if (lastModified) {ctx.set("Last-Modified", lastModified);}
      ctx.body = {
        success: true,
        data: encodedWhitelist,
      };
    } catch (error: unknown) {
      ctx.status = 500;
      ctx.body = {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error occurred",
      };
    }
  }

  // Get the encoded v2 file - guild-specific. Same envelope as /encoded; the body is one JSON document with everything
  // the station reads: users, members, posters, leaderboard and gallery (see WhitelistGeneration).
  // There is no plain text version of v1 or v2 here on purpose: only the bot owner can get that, in Discord.
  @Get("/api/vrchat/:guildId/whitelist/v2/encoded")
  async getEncodedWhitelistV2(ctx: Context) {
    try {
      const { encoded, contentHash, generatedAt } = await whitelistManager.getSystemFile(ctx.params.guildId);
      if (ctx.headers["if-none-match"] === contentHash) {
        ctx.status = 304;
        return;
      }
      // Hours and roles change without a purge, so this must not be kept long.
      ctx.set("Cache-Control", "public, max-age=60");
      ctx.set("ETag", contentHash);
      ctx.set("Last-Modified", new Date(generatedAt * 1000).toUTCString());
      ctx.body = {
        success: true,
        data: encoded,
      };
    } catch (error: unknown) {
      ctx.status = 500;
      ctx.body = {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error occurred",
      };
    }
  }

  // Get whitelist statistics (v2 marker) - same data as /stats
  @Get("/api/vrchat/:guildId/whitelist/v2/stats")
  async getStatisticsV2(ctx: Context) {
    return this.getStatistics(ctx);
  }

  // Get whitelist statistics - guild-specific
  @Get("/api/vrchat/:guildId/whitelist/stats")
  async getStatistics(ctx: Context) {
    try {
      const guildId = ctx.params.guildId;
      const stats = await whitelistManager.getStatistics(guildId);

      ctx.body = {
        success: true,
        data: {
          ...stats,
          guildId,
        },
      };
    } catch (error: unknown) {
      ctx.status = 500;
      ctx.body = {
        success: false,
        error: error instanceof Error ? error.message : "Unknown error occurred",
      };
    }
  }
}
