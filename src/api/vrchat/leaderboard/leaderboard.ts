import { Get, Router } from "@discordx/koa";
import { Context } from "koa";
import crypto from "crypto";
import { getPatrolLeaderboard } from "../../../managers/patrol/patrolLeaderboard.js";
import { loggers } from "../../../utility/logger.js";

@Router()
export class LeaderboardAPI {
  /** Patrol time top 10 of this month, this year and all time, for the board in the station's roll call room. */
  @Get("/api/vrchat/:guildId/leaderboard.json")
  async getLeaderboard(ctx: Context) {
    try {
      const guildId = ctx.params.guildId;
      if (!guildId || !/^\d{17,20}$/.test(guildId)) {
        ctx.status = 400;
        ctx.body = { success: false, error: "Invalid guild id" };
        return;
      }

      const payload = await getPatrolLeaderboard(guildId);
      if (!payload) {
        ctx.status = 404;
        ctx.body = { success: false, error: "Unknown guild" };
        return;
      }

      const content = JSON.stringify(payload);
      const etag = crypto.createHash("sha256").update(content).digest("hex");
      if (ctx.headers["if-none-match"] === etag) {
        ctx.status = 304;
        return;
      }

      ctx.set("Cache-Control", "public, max-age=60");
      ctx.set("Content-Type", "application/json; charset=utf-8");
      ctx.set("ETag", etag);
      ctx.body = content;
    } catch (error: unknown) {
      loggers.patrol.error("Failed to build the patrol leaderboard", error);
      ctx.status = 500;
      ctx.body = { success: false, error: "Leaderboard unavailable" };
    }
  }
}
