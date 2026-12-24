import { Client } from "discord.js";
import { loggers } from "../utility/logger.js";
import { initializePatrolTopSchedule, stopPatrolTopSchedule } from "./patrol/patrolTop.js";
import { initializeLeaderboardPublishSchedule, stopLeaderboardPublishSchedule } from "./patrol/leaderboardPublish.js";
import { initializePromotionCheckSchedule, stopPromotionCheckSchedule } from "./patrol/promotionCheck.js";
import { initializeLOAExpirationSchedule, stopLOAExpirationSchedule } from "./loa/loaExpiration.js";
import { initializeRoleTrackingSchedule, stopRoleTrackingSchedule } from "./roleTracking/roleTrackingCheck.js";
import {
  initializeHostWeeklyEventReminderSchedule,
  stopHostWeeklyEventReminderSchedule,
} from "./events/hostWeeklyEventReminder.js";
import {
  initializeServerStatsSchedule,
  stopServerStatsSchedule,
} from "./serverStats/serverStatsRefresh.js";
import {
  initializeMessageArchiveRetentionSchedule,
  stopMessageArchiveRetentionSchedule,
} from "./logging/messageRetention.js";
import {
  initializeTempBanExpirySchedule,
  stopTempBanExpirySchedule,
} from "./logging/tempBanExpiry.js";
import {
  initializeGroupAuditLogPollSchedule,
  stopGroupAuditLogPollSchedule,
} from "./vrchat/groupAuditLogPoll.js";
import {
  initializeWhitelistMaintenanceSchedule,
  stopWhitelistMaintenanceSchedule,
} from "./whitelist/whitelistMaintenance.js";
import { initializeGalleryPublishSchedule, stopGalleryPublishSchedule } from "./gallery/galleryPublish.js";
import * as cron from "node-cron";

let patrolTopJob: cron.ScheduledTask | null = null;
let promotionCheckJob: cron.ScheduledTask | null = null;
let loaExpirationJob: cron.ScheduledTask | null = null;
let roleTrackingJob: cron.ScheduledTask | null = null;
let hostWeeklyEventReminderJob: cron.ScheduledTask | null = null;
let serverStatsJob: cron.ScheduledTask | null = null;
let messageArchiveRetentionJob: cron.ScheduledTask | null = null;
let tempBanExpiryJob: cron.ScheduledTask | null = null;
let groupAuditLogPollJob: cron.ScheduledTask | null = null;
let whitelistMaintenanceJob: cron.ScheduledTask | null = null;
let leaderboardPublishJob: cron.ScheduledTask | null = null;
let galleryPublishJob: cron.ScheduledTask | null = null;

export function initializeSchedules(client: Client) {
  loggers.schedules.info("Initializing scheduled tasks...");

  // Initialize patrol top schedule
  patrolTopJob = initializePatrolTopSchedule(client);

  // Initialize promotion check schedule (daily 10 AM UTC)
  promotionCheckJob = initializePromotionCheckSchedule(client);

  // Initialize LOA expiration schedule
  loaExpirationJob = initializeLOAExpirationSchedule(client);

  // Initialize role tracking schedule
  roleTrackingJob = initializeRoleTrackingSchedule(client);

  // Host weekly event reminder (Thursday 15:00 Europe/Amsterdam)
  hostWeeklyEventReminderJob = initializeHostWeeklyEventReminderSchedule(client);

  // Server stats voice channel refresh (every 10 minutes)
  serverStatsJob = initializeServerStatsSchedule(client);

  // Message archive / purge TXT retention (daily)
  messageArchiveRetentionJob = initializeMessageArchiveRetentionSchedule(client);

  // Temp ban expiry (every 15 minutes)
  tempBanExpiryJob = initializeTempBanExpirySchedule(client);

  // VRChat group audit log poll (every 2 minutes)
  groupAuditLogPollJob = initializeGroupAuditLogPollSchedule(client);

  // Whitelist: expire roles and refresh stale VRChat display names (every 10 minutes)
  whitelistMaintenanceJob = initializeWhitelistMaintenanceSchedule(client);

  // Patrol leaderboard on GitHub Pages, the fallback for the station's board (hourly)
  leaderboardPublishJob = initializeLeaderboardPublishSchedule(client);

  // Gallery uploads that wait for their turn to go to GitHub Pages (every 2 minutes)
  galleryPublishJob = initializeGalleryPublishSchedule();

  loggers.schedules.info("All scheduled tasks initialized.");
}

export function stopSchedules() {
  loggers.schedules.info("Stopping scheduled tasks...");

  // Stop patrol top schedule
  stopPatrolTopSchedule(patrolTopJob);
  patrolTopJob = null;

  // Stop promotion check schedule
  stopPromotionCheckSchedule(promotionCheckJob);
  promotionCheckJob = null;

  // Stop LOA expiration schedule
  stopLOAExpirationSchedule(loaExpirationJob);
  loaExpirationJob = null;

  // Stop role tracking schedule
  stopRoleTrackingSchedule(roleTrackingJob);
  roleTrackingJob = null;

  stopHostWeeklyEventReminderSchedule(hostWeeklyEventReminderJob);
  hostWeeklyEventReminderJob = null;

  stopServerStatsSchedule(serverStatsJob);
  serverStatsJob = null;

  stopMessageArchiveRetentionSchedule(messageArchiveRetentionJob);
  messageArchiveRetentionJob = null;

  stopTempBanExpirySchedule(tempBanExpiryJob);
  tempBanExpiryJob = null;

  stopGroupAuditLogPollSchedule(groupAuditLogPollJob);
  groupAuditLogPollJob = null;

  stopWhitelistMaintenanceSchedule(whitelistMaintenanceJob);
  whitelistMaintenanceJob = null;

  stopLeaderboardPublishSchedule(leaderboardPublishJob);
  leaderboardPublishJob = null;

  stopGalleryPublishSchedule(galleryPublishJob);
  galleryPublishJob = null;

  loggers.schedules.info("All scheduled tasks stopped.");
}
