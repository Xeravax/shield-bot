import type { GalleryItem } from "../../generated/prisma/index.js";
import { getEnv } from "../../config/env.js";
import { prisma } from "../../main.js";
import { loggers } from "../../utility/logger.js";
import { inPagesQueue, PagesRepository } from "../../utility/github/pagesRepository.js";
import { loadNames } from "../patrol/patrolLeaderboard.js";
import { systemFileForCommit } from "../system/systemCommit.js";
import { GitHubPublisher } from "../whitelist/githubPublisher.js";
import { logGalleryRemoval, logGalleryUpload } from "./galleryAuditLog.js";
import {
  buildGalleryManifest,
  cleanTitle,
  filePath,
  firstFreeSlot,
  GALLERY_MAX_ITEMS,
  newFileName,
  newMemberFolder,
  previewPath,
  SHARED_FOLDER,
  type GalleryManifest,
} from "./galleryManifest.js";
import { GalleryError, MAX_INPUT_BYTES, prepareMedia } from "./galleryMedia.js";

export { GalleryError };

const MB = 1024 * 1024;

/** With 100 places in total, this leaves room for at least 20 members. */
export const MEMBER_MAX_ITEMS = 5;
export const MEMBER_MAX_BYTES = 50 * MB;
/** GitHub Pages stops at 1 GB for the whole site. The rest stays free for the whitelist and posters. */
export const SITE_MAX_BYTES = 900 * MB;
/**
 * GitHub Pages builds the site about 10 times per hour at most, and every commit is a build. The gallery takes 6 of
 * those, so a busy evening of uploads does not hold up the whitelist.
 */
export const PUBLISH_INTERVAL_MS = 10 * 60 * 1000;
const DOWNLOAD_TIMEOUT_MS = 2 * 60 * 1000;

/** Runs tasks one after another. */
function createQueue(): <T>(task: () => Promise<T>) => Promise<T> {
  let last: Promise<unknown> = Promise.resolve();
  return (task) => {
    const run = last.then(task, task);
    last = run.catch(() => undefined);
    return run;
  };
}

/** Converting is heavy, and takes long for videos: one at a time, but without holding up the rest of the gallery. */
const inConversionQueue = createQueue();
/** Everything that hands out a place or folder, or commits. */
const inGalleryQueue = createQueue();

function isPending(row: GalleryItem): boolean {
  return row.publishedAt === null || row.deletedAt !== null;
}

function storedBytes(rows: GalleryItem[]): number {
  return rows.reduce((sum, row) => sum + row.bytes, 0);
}

export class GalleryManager {
  private readonly githubPublisher = new GitHubPublisher();
  private readonly lastPublish = new Map<string, number>();

  /** The bot in development uses the same repository, and must not replace the previews and list of the real gallery. */
  private get root(): string {
    return getEnv().ENV === "development" ? "gallery-dev" : "gallery";
  }

  private async repository(guildId: string): Promise<{ repository: PagesRepository; baseUrl: string }> {
    const settings = await this.githubPublisher.getGitHubSettings(guildId);
    return {
      repository: new PagesRepository(settings),
      baseUrl: `https://${settings.owner}.github.io/${settings.repo}`,
    };
  }

  /** There is one gallery folder in the repository, so only one server can use it. */
  private assertGalleryGuild(guildId: string): void {
    const mainGuildId = getEnv().DASHBOARD_GUILD_ID;
    if (mainGuildId && guildId !== mainGuildId) {
      throw new GalleryError("The gallery is only available in the main S.H.I.E.L.D. server.");
    }
  }

  private assertMemberLimits(ownRows: GalleryItem[], extraBytes: number): void {
    if (ownRows.length >= MEMBER_MAX_ITEMS) {
      throw new GalleryError(`You have ${MEMBER_MAX_ITEMS} uploads, the maximum. Remove one first with \`/gallery delete\`.`);
    }
    if (storedBytes(ownRows) + extraBytes > MEMBER_MAX_BYTES) {
      throw new GalleryError(
        `This does not fit: you have ${MEMBER_MAX_BYTES / MB} MB in total. Remove something first with \`/gallery delete\`.`,
      );
    }
  }

  private ownRows(guildId: string, ownerId: string): Promise<GalleryItem[]> {
    return prisma.galleryItem.findMany({ where: { guildId, ownerId, deletedAt: null } });
  }

  async upload(options: {
    guildId: string;
    uploadedBy: string;
    /** Staff only (checked by the caller): put it in the folder for everyone. */
    shared: boolean;
    title?: string | null;
    file: { url: string; name: string; size: number };
  }): Promise<{ item: GalleryItem; url: string; published: boolean }> {
    const { guildId, uploadedBy, shared, file } = options;
    this.assertGalleryGuild(guildId);
    if (file.size > MAX_INPUT_BYTES) {
      throw new GalleryError(`That file is too large: the maximum is ${MAX_INPUT_BYTES / MB} MB.`);
    }
    if (!shared) {
      this.assertMemberLimits(await this.ownRows(guildId, uploadedBy), 0);
    }

    const media = await inConversionQueue(async () => {
      const response = await fetch(file.url, { signal: AbortSignal.timeout(DOWNLOAD_TIMEOUT_MS) });
      if (!response.ok) {
        throw new GalleryError(`Discord did not return the file (${response.status}). Please try again.`);
      }
      return prepareMedia(Buffer.from(await response.arrayBuffer()));
    });

    const { repository, baseUrl } = await this.repository(guildId);
    const item = await inGalleryQueue(async () => {
      const rows = await prisma.galleryItem.findMany({ where: { guildId } });
      if (!shared) {
        this.assertMemberLimits(rows.filter((row) => row.ownerId === uploadedBy && !row.deletedAt), media.bytes.length);
      }
      const slot = firstFreeSlot(rows.map((row) => row.slot));
      if (slot === null) {
        throw new GalleryError(`The gallery is full (${GALLERY_MAX_ITEMS} items). Ask staff to remove some.`);
      }
      const { totalBytes } = await repository.getState();
      const waiting = storedBytes(rows.filter((row) => row.publishedAt === null && !row.deletedAt));
      if (totalBytes + waiting + media.bytes.length + media.thumbnail.length > SITE_MAX_BYTES) {
        throw new GalleryError("The gallery has no space left on GitHub Pages. Ask staff to remove some items.");
      }

      const title = cleanTitle(options.title || file.name.replace(/\.[^.]+$/, "").replace(/_/g, " "));
      const folder = shared ? SHARED_FOLDER : await this.memberFolder(guildId, uploadedBy, rows);
      const [blobSha, thumbSha] = await Promise.all([
        repository.createBlob(media.bytes),
        repository.createBlob(media.thumbnail),
      ]);
      return prisma.galleryItem.create({
        data: {
          guildId,
          ownerId: shared ? null : uploadedBy,
          uploadedBy,
          folder,
          fileName: newFileName(title, media.extension),
          title,
          type: media.type,
          slot,
          bytes: media.bytes.length,
          width: media.width,
          height: media.height,
          durationSeconds: media.durationSeconds,
          blobSha,
          thumbSha,
        },
      });
    });
    loggers.bot.info(`Gallery: ${uploadedBy} uploaded ${item.folder}/${item.fileName} (${item.bytes} bytes)`);
    const url = `${baseUrl}/${filePath(this.root, item)}`;
    logGalleryUpload(item, url, media.thumbnail);
    return { item, url, published: await this.publishIfDue(guildId) };
  }

  private async memberFolder(guildId: string, ownerId: string, rows: GalleryItem[]): Promise<string> {
    const existing = rows.find((row) => row.ownerId === ownerId);
    if (existing) {
      return existing.folder;
    }
    const names = await loadNames(guildId, [ownerId]);
    return newMemberFolder(names.get(ownerId) ?? "", new Set(rows.map((row) => row.folder)));
  }

  /** Members can remove their own uploads, staff everything. Returns null when there is no such item for this user. */
  async remove(options: {
    guildId: string;
    itemId: number;
    userId: string;
    isStaff: boolean;
  }): Promise<{ item: GalleryItem; published: boolean } | null> {
    const { guildId, itemId, userId, isStaff } = options;
    const item = await inGalleryQueue(async () => {
      const row = await prisma.galleryItem.findFirst({ where: { id: itemId, guildId, deletedAt: null } });
      if (!row || (!isStaff && row.ownerId !== userId)) {
        return null;
      }
      return prisma.galleryItem.update({ where: { id: row.id }, data: { deletedAt: new Date() } });
    });
    if (!item) {
      return null;
    }
    loggers.bot.info(`Gallery: ${userId} removed ${item.folder}/${item.fileName}`);
    logGalleryRemoval(item, userId, filePath(this.root, item));
    // Staff may be removing something that should not be public: that does not wait for its turn.
    return { item, published: await this.publishIfDue(guildId, isStaff && item.ownerId !== userId) };
  }

  /** Newest first. `ownerId` null = the shared folder. */
  async list(guildId: string, ownerId: string | null): Promise<Array<GalleryItem & { url: string }>> {
    const { baseUrl } = await this.repository(guildId);
    const rows = await prisma.galleryItem.findMany({
      where: { guildId, ownerId, deletedAt: null },
      orderBy: { id: "desc" },
    });
    return rows.map((row) => ({ ...row, url: `${baseUrl}/${filePath(this.root, row)}` }));
  }

  /** What this user could remove, newest first. */
  async removable(guildId: string, userId: string, isStaff: boolean): Promise<GalleryItem[]> {
    return prisma.galleryItem.findMany({
      where: { guildId, deletedAt: null, ...(isStaff ? {} : { ownerId: userId }) },
      orderBy: { id: "desc" },
    });
  }

  /** The list for the world, with only what is really on GitHub (since `publishedBefore`, when given). */
  async getManifest(guildId: string, publishedBefore?: Date): Promise<GalleryManifest> {
    const { baseUrl } = await this.repository(guildId);
    const rows = await prisma.galleryItem.findMany({
      where: { guildId, publishedAt: publishedBefore ? { not: null, lte: publishedBefore } : { not: null } },
    });
    return this.buildManifest(guildId, baseUrl, rows);
  }

  private async buildManifest(guildId: string, baseUrl: string, rows: GalleryItem[]): Promise<GalleryManifest> {
    const owners = [...new Set(rows.flatMap((row) => row.ownerId ?? []))];
    return buildGalleryManifest(baseUrl, this.root, rows, await loadNames(guildId, owners));
  }

  /** Publishes for every server where something waits and it is time again. Called by the schedule. */
  async publishAllDue(): Promise<void> {
    const waiting = await prisma.galleryItem.findMany({
      where: { OR: [{ publishedAt: null }, { deletedAt: { not: null } }] },
      select: { guildId: true },
      distinct: ["guildId"],
    });
    for (const { guildId } of waiting) {
      await this.publishIfDue(guildId);
    }
  }

  /** True when everything that waited is on GitHub now. When it fails, the schedule tries again. */
  private async publishIfDue(guildId: string, now = false): Promise<boolean> {
    try {
      return await inGalleryQueue(async () => {
        if (!now && Date.now() - (this.lastPublish.get(guildId) ?? 0) < PUBLISH_INTERVAL_MS) {
          return false;
        }
        await this.publish(guildId);
        return true;
      });
    } catch (error) {
      loggers.bot.error(`Gallery of ${guildId} could not be published to GitHub`, error);
      return false;
    }
  }

  private async publish(guildId: string): Promise<void> {
    const rows = await prisma.galleryItem.findMany({ where: { guildId }, orderBy: { id: "asc" } });
    const pending = rows.filter(isPending);
    if (pending.length === 0) {
      return;
    }
    const { repository, baseUrl } = await this.repository(guildId);
    const live = rows.filter((row) => !row.deletedAt);
    const added = live.filter((row) => row.publishedAt === null);
    const removed = rows.filter((row) => row.deletedAt);

    const files = added.flatMap((row) => [
      { path: filePath(this.root, row), sha: row.blobSha },
      { path: previewPath(this.root, row.slot), sha: row.thumbSha },
    ]);
    const remove = removed.flatMap((row) => [filePath(this.root, row), previewPath(this.root, row.slot)]);

    const manifest = await this.buildManifest(guildId, baseUrl, live);
    files.push({
      path: `${this.root}/gallery.json`,
      sha: await repository.createBlob(Buffer.from(`${JSON.stringify(manifest)}\n`, "utf-8")),
    });

    await inPagesQueue(async () => {
      const systemFile = await systemFileForCommit(guildId, { gallery: manifest });
      if (systemFile) {
        files.push({
          path: systemFile.path,
          sha: await repository.createBlob(Buffer.from(systemFile.content, "utf-8")),
        });
      }
      await repository.commit(`chore(gallery): add ${added.length}, remove ${removed.length}`, files, remove);
      // Only a commit costs a Pages build. When GitHub refuses it, the next run of the schedule can try again.
      this.lastPublish.set(guildId, Date.now());
      // Inside the queue as well: the next commit makes its list from the database.
      await prisma.$transaction([
        prisma.galleryItem.updateMany({
          where: { id: { in: added.map((row) => row.id) } },
          data: { publishedAt: new Date() },
        }),
        prisma.galleryItem.deleteMany({ where: { id: { in: removed.map((row) => row.id) } } }),
      ]);
    });
    loggers.bot.info(`Gallery of ${guildId} published: ${added.length} added, ${removed.length} removed`);
  }
}

export const galleryManager = new GalleryManager();
