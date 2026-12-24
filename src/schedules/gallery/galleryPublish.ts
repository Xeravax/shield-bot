import * as cron from "node-cron";
import { galleryManager } from "../../managers/gallery/galleryManager.js";
import { loggers } from "../../utility/logger.js";

/**
 * Looks often, but only commits when the gallery's own interval has passed (PUBLISH_INTERVAL_MS). Also picks up what
 * was still waiting when the bot restarted, or when GitHub was not available.
 */
export function initializeGalleryPublishSchedule(): cron.ScheduledTask {
  const job = cron.schedule("*/2 * * * *", async () => {
    try {
      await galleryManager.publishAllDue();
    } catch (error) {
      loggers.schedules.error("Gallery publishing failed", error);
    }
  });
  loggers.schedules.info("Gallery publish schedule initialized (every 2 minutes).");
  return job;
}

export function stopGalleryPublishSchedule(job: cron.ScheduledTask | null): void {
  if (job) {
    void job.stop();
  }
}
