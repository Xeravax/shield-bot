import { Client } from "discord.js";
import * as cron from "node-cron";
import { getEnv } from "../../config/env.js";
import { prisma } from "../../main.js";
import { whitelistManager } from "../../managers/whitelist/whitelistManager.js";
import { loggers } from "../../utility/logger.js";

/** First run shortly after start, once running patrol sessions are loaded again. */
const FIRST_RUN_MS = 2 * 60 * 1000;

let running = false;
let firstRun: NodeJS.Timeout | null = null;

/**
 * Keeps the files on GitHub Pages up to date. VRChat loads *.github.io for everyone, but api.vrcshield.com only for
 * players who allow untrusted URLs, so for the others this is where hours, roles and names come from.
 */
export async function publishAllSystemFiles(client: Client): Promise<void> {
  const guilds = await prisma.whitelistRole.findMany({ select: { guildId: true }, distinct: ["guildId"] });
  for (const { guildId } of guilds) {
    if (!guildId || !client.guilds.cache.has(guildId)) {continue;}
    try {
      const { updated } = await whitelistManager.publishSystemFiles(guildId);
      loggers.schedules.debug(`Files on GitHub for ${guildId}: ${updated ? "updated" : "unchanged"}`);
    } catch (error) {
      loggers.schedules.warn(`Could not bring the files of ${guildId} on GitHub up to date`, error);
    }
  }
}

async function run(client: Client): Promise<void> {
  if (running) {return;}
  running = true;
  try {
    await publishAllSystemFiles(client);
  } catch (error) {
    loggers.schedules.error("Publishing the files on GitHub failed", error);
  } finally {
    running = false;
  }
}

/**
 * Hourly, not more often: every change is a commit in the repository that also holds the whitelist history,
 * and GitHub Pages rebuilds the site for each one.
 */
export function initializeSystemPublishSchedule(client: Client): cron.ScheduledTask | null {
  if (getEnv().ENV === "development") {
    loggers.schedules.info("Hours and roles are not published to GitHub in development.");
    return null;
  }
  firstRun = setTimeout(() => void run(client), FIRST_RUN_MS);
  const job = cron.schedule("7 * * * *", () => void run(client), { timezone: "UTC" });
  loggers.schedules.info("System file publish schedule initialized (hourly, at minute 7).");
  return job;
}

export function stopSystemPublishSchedule(job: cron.ScheduledTask | null): void {
  if (firstRun) {
    clearTimeout(firstRun);
    firstRun = null;
  }
  if (job) {
    void job.stop();
  }
}
