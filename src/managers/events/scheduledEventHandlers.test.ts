import { beforeEach, describe, expect, it, vi } from "vitest";

const queue = vi.hoisted(() => vi.fn());
vi.mock("../../main.js", () => ({ bot: {}, prisma: { discordEventSync: { findUnique: async () => null } } }));
vi.mock("../whitelist/whitelistManager.js", () => ({ whitelistManager: { queueGuildSystemPublish: queue } }));
vi.mock("../calendarSync/calendarSyncManager.js", () => ({
  calendarSyncManager: {
    shouldSyncEvent: () => false,
    syncDiscordEventToVRChat: async () => ({ success: false, error: "VRChat is down" }),
    deleteVRChatEvent: async () => ({ success: false, error: "VRChat is down" }),
  },
}));

import { GuildScheduledEventCreateEvent } from "../../events/discord/guildScheduledEventCreate.js";
import { GuildScheduledEventDeleteEvent } from "../../events/discord/guildScheduledEventDelete.js";
import { GuildScheduledEventUpdateEvent } from "../../events/discord/guildScheduledEventUpdate.js";

/** Whatever happens to the VRChat calendar, and also when the event has already started. */
describe("a change to the events on Discord reaches the schedule in the station", () => {
  const event = { id: "1", name: "Patrol", guildId: "server" };
  beforeEach(() => queue.mockClear());

  it.each([
    ["new", () => new GuildScheduledEventCreateEvent().onGuildScheduledEventCreate([event] as never)],
    ["changed", () => new GuildScheduledEventUpdateEvent().onGuildScheduledEventUpdate([null, event] as never)],
    ["cancelled", () => new GuildScheduledEventDeleteEvent().onGuildScheduledEventDelete([event] as never)],
  ])("%s", async (_what, happens) => {
    await happens();
    expect(queue.mock.calls).toEqual([["server"]]);
  });
});
