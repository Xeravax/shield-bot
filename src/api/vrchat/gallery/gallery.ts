import { Get, Router } from "@discordx/koa";
import { Context } from "koa";
import crypto from "crypto";
import { bot } from "../../../main.js";
import { galleryManager } from "../../../managers/gallery/galleryManager.js";
import { loggers } from "../../../utility/logger.js";

@Router()
export class GalleryAPI {
  /**
   * Everything in the gallery, newest first, with the full address to copy and where its preview is.
   * How a world uses it is described in managers/gallery/galleryManifest.ts.
   */
  @Get("/api/vrchat/:guildId/gallery.json")
  async getGallery(ctx: Context) {
    try {
      const guildId = ctx.params.guildId;
      if (!guildId || !/^\d{17,20}$/.test(guildId)) {
        ctx.status = 400;
        ctx.body = { success: false, error: "Invalid guild id" };
        return;
      }
      if (!bot.guilds.cache.has(guildId)) {
        ctx.status = 404;
        ctx.body = { success: false, error: "Unknown guild" };
        return;
      }

      const content = JSON.stringify(await galleryManager.getManifest(guildId));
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
      loggers.bot.error("Failed to build the gallery list", error);
      ctx.status = 500;
      ctx.body = { success: false, error: "Gallery unavailable" };
    }
  }
}
