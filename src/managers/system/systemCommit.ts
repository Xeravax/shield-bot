import { loggers } from "../../utility/logger.js";
import type { GalleryManifest } from "../gallery/galleryManifest.js";

export type RepositoryFile = { path: string; content: string };

/** What the commit is about to publish, when the database does not say so yet. */
export type SystemFileChanges = { gallery?: GalleryManifest };

type SystemFileSource = (guildId: string, changes: SystemFileChanges) => Promise<RepositoryFile | null>;

let source: SystemFileSource | null = null;

/** Set by the whitelist manager, which makes the v2 file. A setter, because it would otherwise import in a circle. */
export function setSystemFileSource(next: SystemFileSource | null): void {
  source = next;
}

/**
 * The v2 file as it should be after this commit, so the posters and gallery publish it together with their own files:
 * GitHub builds the site for every commit, about 10 times per hour at most. Null: leave the published one alone.
 */
export async function systemFileForCommit(guildId: string, changes: SystemFileChanges = {}): Promise<RepositoryFile | null> {
  try {
    return source ? await source(guildId, changes) : null;
  } catch (error) {
    loggers.bot.warn(`The v2 file of ${guildId} is not part of this commit, the hourly one will bring it`, error);
    return null;
  }
}
