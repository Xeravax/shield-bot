import type { GuildMember } from "discord.js";
import { hasNode } from "../../utility/permissionNodes.js";

/** Shared uploads, and managing the uploads of others. Discord administrators always can. */
const STAFF_NODES = ["gallery.manage", "dashboard.roles.staff"];

/**
 * Uploads are public at once, so they are for event hosts, trainers and staff. Jr. hosts (roles.jrhost) are left out on
 * purpose; dashboard.roles.host is not used here because it can be given to them too. Neither is events.manage.approve,
 * because roles with events.* have it without being hosts, such as Development.
 */
const UPLOAD_NODES = [
  "gallery.command.upload",
  "roles.host",
  "dashboard.roles.trainer.emt",
  "dashboard.roles.trainer.tru",
  "dashboard.roles.trainer.cadet",
  ...STAFF_NODES,
];

async function hasAny(member: GuildMember | null, nodes: string[]): Promise<boolean> {
  if (!member) {
    return false;
  }
  for (const node of nodes) {
    if (await hasNode(member, node)) {
      return true;
    }
  }
  return false;
}

export function canUploadToGallery(member: GuildMember | null): Promise<boolean> {
  return hasAny(member, UPLOAD_NODES);
}

export function canManageGallery(member: GuildMember | null): Promise<boolean> {
  return hasAny(member, STAFF_NODES);
}
