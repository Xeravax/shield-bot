import { Client } from "discord.js";
import * as cron from "node-cron";
import { getEnv } from "../../config/env.js";
import { publishLeaderboards } from "../../managers/patrol/leaderboardPublisher.js";
import { loggers } from "../../utility/logger.js";

/** First run shortly after start, once running patrol sessions are loaded again. */
const FIRST_RUN_MS = 2 * 60 * 1000;

let running = false;
let firstRun: NodeJS.Timeout | null = null;

async function run(client: Client): Promise<void> {
  if (running) {return;}
  running = true;
  try {
    await publishLeaderboards(client);
  } catch (error) {
    loggers.schedules.error("Leaderboard publishing failed", error);
  } finally {
    running = false;
  }
}

/**
 * Hourly, not more often: every change is a commit in the repository that also holds the whitelist history,
 * and GitHub Pages rebuilds the site for each one.
 */
export function initializeLeaderboardPublishSchedule(client: Client): cron.ScheduledTask | null {
  if (getEnv().ENV === "development") {
    loggers.schedules.info("Leaderboard is not published to GitHub in development.");
    return null;
  }
  firstRun = setTimeout(() => void run(client), FIRST_RUN_MS);
  const job = cron.schedule("7 * * * *", () => void run(client), { timezone: "UTC" });
  loggers.schedules.info("Leaderboard publish schedule initialized (hourly, at minute 7).");
  return job;
}

export function stopLeaderboardPublishSchedule(job: cron.ScheduledTask | null): void {
  if (firstRun) {
    clearTimeout(firstRun);
    firstRun = null;
  }
  if (job) {
    void job.stop();
  }
}
