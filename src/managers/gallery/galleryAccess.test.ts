import { Collection, type GuildMember } from "discord.js";
import { describe, expect, it, vi } from "vitest";

const mocks = vi.hoisted(() => ({ grants: [] as Array<{ roleId: string; node: string }> }));
vi.mock("../../main.js", () => ({ prisma: { rolePermission: { findMany: async () => mocks.grants } } }));
vi.mock("../../config/env.js", () => ({ getEnv: () => ({ BOT_OWNER_ID: "owner" }) }));

import { invalidatePermissionNodeCache } from "../../utility/permissionNodes.js";
import { canManageGallery, canUploadToGallery } from "./galleryAccess.js";

async function access(nodes: string[], administrator = false) {
  mocks.grants = nodes.map((node) => ({ roleId: "role", node }));
  invalidatePermissionNodeCache("guild");
  const member = {
    id: "1",
    guild: { id: "guild" },
    permissions: { has: () => administrator },
    roles: { cache: new Collection([["role", {}]]) },
  } as unknown as GuildMember;
  return { upload: await canUploadToGallery(member), manage: await canManageGallery(member) };
}

describe("gallery access", () => {
  it.each([
    ["event host", ["patrol.tracked", "roles.host"]],
    ["EMT trainer", ["dashboard.roles.trainer.emt"]],
    ["TRU trainer", ["dashboard.roles.trainer.tru"]],
    ["cadet trainer", ["dashboard.roles.trainer.cadet"]],
    ["all trainers at once", ["dashboard.roles.trainer.*"]],
    ["somebody allowed separately", ["gallery.command.upload"]],
  ])("lets an %s upload, but not manage", async (_who, nodes) => {
    expect(await access(nodes)).toEqual({ upload: true, manage: false });
  });

  it("lets staff and administrators do both", async () => {
    expect(await access(["dashboard.roles.staff"])).toEqual({ upload: true, manage: true });
    expect(await access(["gallery.manage"])).toEqual({ upload: true, manage: true });
    expect(await access(["*"])).toEqual({ upload: true, manage: true });
    expect(await access([], true)).toEqual({ upload: true, manage: true });
  });

  it.each([
    ["nobody in particular", []],
    ["a member", ["patrol.tracked"]],
    ["a deputy", ["patrol.tracked", "patrol.avatar"]],
    ["a Jr. host", ["patrol.tracked", "roles.jrhost", "dashboard.roles.host"]],
    ["Development", ["attendance.command.event", "events.*", "patrol.*", "settings.*", "user.*", "vrchat.*", "whitelist.*"]],
  ])("refuses %s", async (_who, nodes) => {
    expect(await access(nodes)).toEqual({ upload: false, manage: false });
  });

  it("refuses when the member cannot be found", async () => {
    expect(await canUploadToGallery(null)).toBe(false);
  });
});
