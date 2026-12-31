import { prisma } from "../../main.js";
import { inPagesQueue } from "../../utility/github/pagesRepository.js";
import { loggers } from "../../utility/logger.js";
import { systemFileForCommit } from "../system/systemCommit.js";
import { GitHubPublisher } from "../whitelist/githubPublisher.js";
import {
  createFramedPosterJpeg,
  createRooftopPosterJpeg,
  PosterFrameError,
} from "./posterFrame.js";
import {
  assertPosterTitle,
  assertValidPosterGroupId,
  buildPosterManifest,
  DEFAULT_STATION_FRAME_POSTERS,
  JOTM_IMAGE_FILE,
  JOTM_IMAGE_SIZE,
  posterImagePublicUrl,
  legacyImageFileForSlot,
  posterJsonPublicUrl,
  posterSlotImageFile,
  POSTERS_LEGACY_DUAL_WRITE,
  POSTERS_MAX_SLOTS,
  rooftopPosterPublicUrl,
  slugifyPosterId,
  type PosterManifest,
} from "./posterManifest.js";

export { PosterFrameError };

export class PosterValidationError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "PosterValidationError";
  }
}

function parseOptionalGroupId(
  input: string | null | undefined,
  opts?: { allowClear?: boolean },
): string | undefined {
  if (input === undefined) {
    return undefined;
  }
  if (input === null || input.trim() === "") {
    if (opts?.allowClear === false) {
      throw new PosterValidationError("Group id cannot be empty.");
    }
    return "";
  }
  try {
    return assertValidPosterGroupId(input);
  } catch (error) {
    throw new PosterValidationError(
      error instanceof Error ? error.message : "Invalid group id.",
    );
  }
}

let publishChain: Promise<unknown> = Promise.resolve();

function withPublishLock<T>(fn: () => Promise<T>): Promise<T> {
  const run = publishChain.then(fn, fn);
  publishChain = run.then(
    () => undefined,
    () => undefined,
  );
  return run;
}

function assertGuildId(guildId: string | undefined | null): string {
  if (!guildId || !/^\d{17,20}$/.test(guildId)) {
    throw new PosterValidationError("A valid guild id is required.");
  }
  return guildId;
}

export class PosterManager {
  private githubPublisher = new GitHubPublisher();

  async ensureSeeded(guildId: string): Promise<void> {
    const gid = assertGuildId(guildId);

    await prisma.communityPosterState.upsert({
      where: { guildId: gid },
      create: { guildId: gid, version: 0 },
      update: {},
    });

    // Only the original seven slots are seeded (their named files already exist on GitHub).
    // Higher slots are created on first upload, so poster.json's slotCount stays as small as
    // the posters actually in use.
    for (const defaults of DEFAULT_STATION_FRAME_POSTERS) {
      await prisma.communityPoster.upsert({
        where: { guildId_slot: { guildId: gid, slot: defaults.slot } },
        create: {
          guildId: gid,
          slot: defaults.slot,
          slug: defaults.slug,
          title: defaults.title,
          imageFile: defaults.imageFile,
          enabled: true,
        },
        update: {},
      });
    }
  }

  async getManifest(guildId: string): Promise<PosterManifest> {
    const gid = assertGuildId(guildId);
    await this.ensureSeeded(gid);

    const [state, posters] = await Promise.all([
      prisma.communityPosterState.findUniqueOrThrow({ where: { guildId: gid } }),
      prisma.communityPoster.findMany({
        where: { guildId: gid },
        orderBy: { slot: "asc" },
      }),
    ]);

    return buildPosterManifest(
      state.version,
      state.updatedAt,
      posters.map((p) => ({
        slot: p.slot,
        slug: p.slug,
        title: p.title,
        enabled: p.enabled,
        imageFile: p.imageFile,
        groupId: p.groupId,
      })),
    );
  }

  async getManifestJson(guildId: string): Promise<string> {
    return `${JSON.stringify(await this.getManifest(guildId), null, 2)}\n`;
  }

  private async resolveRepo(guildId: string): Promise<{
    owner: string;
    repo: string;
  }> {
    return this.githubPublisher.getPosterRepoSettings(guildId);
  }

  /** A changed list also goes into the v2 file, in the same commit. */
  private publish(
    options: Parameters<GitHubPublisher["updateRepositoryWithPosterFiles"]>[0] & { guildId: string },
  ): ReturnType<GitHubPublisher["updateRepositoryWithPosterFiles"]> {
    return inPagesQueue(async () =>
      this.githubPublisher.updateRepositoryWithPosterFiles({
        ...options,
        systemFile: options.posterJson === undefined ? null : await systemFileForCommit(options.guildId),
      }),
    );
  }

  imagePublicUrl(owner: string, repo: string, imageFile: string): string {
    return posterImagePublicUrl(owner, repo, imageFile);
  }

  async listForStaff(guildId: string): Promise<{
    version: number;
    updatedAt: string;
    jsonUrl: string;
    /** Slots in use (poster.json slotCount). */
    slotCount: number;
    /** Highest slot index + 1 the world bakes URLs for (upload range). */
    maxSlots: number;
    posters: Array<{
      slot: number;
      id: string;
      title: string;
      enabled: boolean;
      file: string;
      imageUrl: string;
      groupId: string | null;
    }>;
  }> {
    const gid = assertGuildId(guildId);
    const manifest = await this.getManifest(gid);
    const { owner, repo } = await this.resolveRepo(gid);
    return {
      version: manifest.version,
      updatedAt: manifest.updatedAt,
      jsonUrl: posterJsonPublicUrl(owner, repo),
      slotCount: manifest.slotCount,
      maxSlots: POSTERS_MAX_SLOTS,
      posters: manifest.posters.map((p) => ({
        slot: p.slot,
        id: p.id,
        title: p.title,
        enabled: p.enabled,
        file: p.file,
        imageUrl: posterImagePublicUrl(owner, repo, p.file),
        groupId: p.groupId ?? null,
      })),
    };
  }

  private assertSlot(slot: number): void {
    if (!Number.isInteger(slot) || slot < 0 || slot >= POSTERS_MAX_SLOTS) {
      throw new PosterValidationError(
        `Slot must be an integer from 0 to ${POSTERS_MAX_SLOTS - 1} (baked world slots only).`,
      );
    }
  }

  private assertTitle(title: string): string {
    try {
      return assertPosterTitle(title);
    } catch (error) {
      throw new PosterValidationError(
        error instanceof Error ? error.message : "Invalid title.",
      );
    }
  }

  /**
   * Replace the Janitor of the Month picture (FRAME_JOTM.jpg). Framed like the posters, at
   * JOTM_IMAGE_SIZE, and committed in place so the world's baked URL picks it up on next join.
   * poster.json is not touched.
   */
  async setJotmPicture(options: {
    guildId: string;
    image: Buffer;
    mimeType?: string | null;
    updatedBy: string;
  }): Promise<{ imageUrl: string; commitSha?: string }> {
    const gid = assertGuildId(options.guildId);
    const jpeg = await createFramedPosterJpeg(options.image, options.mimeType, JOTM_IMAGE_SIZE);

    return withPublishLock(async () => {
      const publish = await this.publish({
        guildId: gid,
        imageFile: JOTM_IMAGE_FILE,
        jpegBytes: jpeg,
        commitMessage: `chore(posters): update ${JOTM_IMAGE_FILE} (by ${options.updatedBy})`,
      });
      const { owner, repo } = await this.resolveRepo(gid);
      const imageUrl = posterImagePublicUrl(owner, repo, JOTM_IMAGE_FILE);
      loggers.bot.info(`JOTM picture published for guild ${gid} (commit ${publish.commitSha})`);
      return { imageUrl, commitSha: publish.commitSha };
    });
  }

  async setPoster(options: {
    guildId: string;
    slot: number;
    /** When omitted, keeps the existing title (required only for a brand-new slot). */
    title?: string;
    id?: string | null;
    groupId?: string | null;
    image: Buffer;
    mimeType?: string | null;
    updatedBy: string;
    commitMessage?: string;
  }): Promise<{
    manifest: PosterManifest;
    imageUrl: string;
    commitSha?: string;
  }> {
    const gid = assertGuildId(options.guildId);
    this.assertSlot(options.slot);
    const jpeg = await createFramedPosterJpeg(options.image, options.mimeType);
    const rooftopJpeg = await createRooftopPosterJpeg(options.image, options.mimeType);

    return withPublishLock(async () => {
      await this.ensureSeeded(gid);

      const existing = await prisma.communityPoster.findUnique({
        where: { guildId_slot: { guildId: gid, slot: options.slot } },
      });

      const title =
        options.title !== undefined
          ? this.assertTitle(options.title)
          : existing?.title;
      if (!title) {
        throw new PosterValidationError(
          "Title is required when uploading a new poster slot.",
        );
      }

      const slug =
        options.id !== undefined && options.id !== null
          ? slugifyPosterId(options.id.trim() || title)
          : options.title !== undefined
            ? slugifyPosterId(title)
            : (existing?.slug ?? slugifyPosterId(title));

      const groupIdUpdate = parseOptionalGroupId(options.groupId);

      // Always the numbered file the world bakes for this slot.
      const imageFile = posterSlotImageFile(options.slot);
      const legacyFile = POSTERS_LEGACY_DUAL_WRITE ? legacyImageFileForSlot(options.slot) : undefined;

      await prisma.communityPoster.upsert({
        where: { guildId_slot: { guildId: gid, slot: options.slot } },
        create: {
          guildId: gid,
          slot: options.slot,
          slug,
          title,
          imageFile,
          groupId: groupIdUpdate ?? "",
          enabled: true,
          updatedBy: options.updatedBy,
        },
        update: {
          imageFile,
          enabled: true,
          updatedBy: options.updatedBy,
          ...(options.title !== undefined ? { title, slug } : {}),
          ...(options.id !== undefined && options.id !== null
            ? { slug: slugifyPosterId(options.id.trim() || title) }
            : {}),
          ...(groupIdUpdate !== undefined ? { groupId: groupIdUpdate } : {}),
        },
      });

      const state = await prisma.communityPosterState.update({
        where: { guildId: gid },
        data: { version: { increment: 1 } },
      });

      const manifest = await this.getManifest(gid);
      const posterJson = `${JSON.stringify(manifest, null, 2)}\n`;

      const publish = await this.publish({
        guildId: gid,
        posterJson,
        imageFile,
        jpegBytes: jpeg,
        // Old world uploads still bake the named file for slots 0–6.
        extraImageFiles: legacyFile ? [legacyFile] : undefined,
        rooftopImage: { file: imageFile, jpegBytes: rooftopJpeg },
        commitMessage:
          options.commitMessage ??
          `chore(posters): set ${imageFile} (slot ${options.slot}) v${state.version}`,
      });

      const { owner, repo } = await this.resolveRepo(gid);
      const imageUrl = posterImagePublicUrl(owner, repo, imageFile);
      loggers.bot.info(
        `Poster ${imageFile} published for guild ${gid} (v${state.version}, commit ${publish.commitSha})`,
      );

      return {
        manifest,
        imageUrl,
        commitSha: publish.commitSha,
      };
    });
  }

  /**
   * Another picture for a slot on the rooftop only, for example a larger or tall version of the
   * poster. The station keeps its own. The next /poster set for the slot replaces both.
   */
  async setRooftopPicture(options: {
    guildId: string;
    slot: number;
    image: Buffer;
    mimeType?: string | null;
    updatedBy: string;
  }): Promise<{ manifest: PosterManifest; imageUrl: string; commitSha?: string }> {
    const gid = assertGuildId(options.guildId);
    this.assertSlot(options.slot);
    const jpegBytes = await createRooftopPosterJpeg(options.image, options.mimeType);

    return withPublishLock(async () => {
      await this.ensureSeeded(gid);
      const existing = await prisma.communityPoster.findUnique({
        where: { guildId_slot: { guildId: gid, slot: options.slot } },
      });
      if (!existing) {
        throw new PosterValidationError(
          `Slot ${options.slot} has no poster yet. Use /poster set first.`,
        );
      }

      // The worlds load pictures again only for a new list version.
      const state = await prisma.communityPosterState.update({
        where: { guildId: gid },
        data: { version: { increment: 1 } },
      });
      const manifest = await this.getManifest(gid);
      const file = posterSlotImageFile(options.slot);
      const publish = await this.publish({
        guildId: gid,
        posterJson: `${JSON.stringify(manifest, null, 2)}\n`,
        rooftopImage: { file, jpegBytes },
        commitMessage: `chore(posters): rooftop picture for slot ${options.slot} v${state.version} (by ${options.updatedBy})`,
      });

      const { owner, repo } = await this.resolveRepo(gid);
      loggers.bot.info(`Rooftop picture ${file} published for guild ${gid} (v${state.version}, commit ${publish.commitSha})`);
      return {
        manifest,
        imageUrl: rooftopPosterPublicUrl(owner, repo, file),
        commitSha: publish.commitSha,
      };
    });
  }

  async updatePosterMeta(options: {
    guildId: string;
    slot: number;
    enabled?: boolean;
    title?: string;
    id?: string | null;
    /** Set to a grp_ UUID, or empty string / null to clear. */
    groupId?: string | null;
    updatedBy: string;
    commitMessage?: string;
  }): Promise<{
    manifest: PosterManifest;
    imageUrl: string;
    commitSha?: string;
  }> {
    const gid = assertGuildId(options.guildId);
    this.assertSlot(options.slot);

    return withPublishLock(async () => {
      await this.ensureSeeded(gid);

      const existing = await prisma.communityPoster.findUnique({
        where: { guildId_slot: { guildId: gid, slot: options.slot } },
      });
      if (!existing) {
        throw new PosterValidationError(`Slot ${options.slot} does not exist.`);
      }

      const title =
        options.title !== undefined
          ? this.assertTitle(options.title)
          : existing.title;
      if (options.title !== undefined && !title) {
        throw new PosterValidationError("Title cannot be empty.");
      }

      const groupIdUpdate = parseOptionalGroupId(options.groupId);

      const nextSlug =
        options.id !== undefined && options.id !== null
          ? slugifyPosterId(options.id.trim() || title)
          : options.title !== undefined
            ? slugifyPosterId(title)
            : existing.slug;

      const nextEnabled =
        options.enabled !== undefined ? options.enabled : existing.enabled;
      const nextGroupId =
        groupIdUpdate !== undefined ? groupIdUpdate : existing.groupId;

      const changed =
        nextEnabled !== existing.enabled ||
        title !== existing.title ||
        nextSlug !== existing.slug ||
        nextGroupId !== existing.groupId;

      const file = posterSlotImageFile(options.slot);
      const { owner, repo } = await this.resolveRepo(gid);
      const imageUrl = posterImagePublicUrl(owner, repo, file);

      if (!changed) {
        const manifest = await this.getManifest(gid);
        return { manifest, imageUrl };
      }

      await prisma.communityPoster.update({
        where: { guildId_slot: { guildId: gid, slot: options.slot } },
        data: {
          updatedBy: options.updatedBy,
          ...(options.enabled !== undefined ? { enabled: nextEnabled } : {}),
          ...(options.title !== undefined ? { title, slug: nextSlug } : {}),
          ...(options.id !== undefined && options.id !== null
            ? { slug: nextSlug }
            : {}),
          ...(groupIdUpdate !== undefined ? { groupId: nextGroupId } : {}),
        },
      });

      const state = await prisma.communityPosterState.update({
        where: { guildId: gid },
        data: { version: { increment: 1 } },
      });

      const manifest = await this.getManifest(gid);
      const posterJson = `${JSON.stringify(manifest, null, 2)}\n`;

      // Metadata only — never touch existing JPEG files.
      const publish = await this.publish({
        guildId: gid,
        posterJson,
        commitMessage:
          options.commitMessage ??
          `chore(posters): update slot ${options.slot} metadata v${state.version}`,
      });

      return {
        manifest,
        imageUrl,
        commitSha: publish.commitSha,
      };
    });
  }

  async forceUpdate(
    guildId: string,
    commitMessage?: string,
  ): Promise<{
    manifest: PosterManifest;
    commitSha?: string;
    jsonUrl: string;
  }> {
    const gid = assertGuildId(guildId);

    return withPublishLock(async () => {
      await this.ensureSeeded(gid);
      const manifest = await this.getManifest(gid);
      const posterJson = `${JSON.stringify(manifest, null, 2)}\n`;

      // JSON only — existing FRAME_*.jpg stay as-is on GitHub.
      const publish = await this.publish({
        guildId: gid,
        posterJson,
        commitMessage:
          commitMessage ??
          `chore(posters): force update poster.json v${manifest.version}`,
      });

      const { owner, repo } = await this.resolveRepo(gid);
      return {
        manifest,
        commitSha: publish.commitSha,
        jsonUrl: posterJsonPublicUrl(owner, repo),
      };
    });
  }

  /**
   * One-time move to numbered files: copy every slot's current image (e.g. FRAME_COBALT.jpg)
   * to FRAME_{slot}.jpg in one commit (blob re-use, no upload), then point the DB at the
   * numbered names and publish poster.json. The named files stay for old world uploads.
   */
  async migrateFilesToNumbered(
    guildId: string,
    updatedBy: string,
  ): Promise<{
    copied: Array<{ slot: number; from: string; to: string }>;
    manifest: PosterManifest;
    commitSha?: string;
  }> {
    const gid = assertGuildId(guildId);

    return withPublishLock(async () => {
      await this.ensureSeeded(gid);
      const posters = await prisma.communityPoster.findMany({
        where: { guildId: gid },
        orderBy: { slot: "asc" },
      });
      const copied = posters
        .filter((p) => p.imageFile && p.imageFile !== posterSlotImageFile(p.slot))
        .map((p) => ({ slot: p.slot, from: p.imageFile, to: posterSlotImageFile(p.slot) }));

      if (copied.length === 0) {
        return { copied, manifest: await this.getManifest(gid) };
      }

      // Files first: if GitHub fails, the DB still points at files that exist.
      await this.publish({
        guildId: gid,
        copies: copied.map(({ from, to }) => ({ from, to })),
        commitMessage: `chore(posters): copy ${copied.length} poster(s) to numbered FRAME_{slot}.jpg`,
      });

      for (const c of copied) {
        await prisma.communityPoster.update({
          where: { guildId_slot: { guildId: gid, slot: c.slot } },
          data: { imageFile: c.to, updatedBy },
        });
      }
      const state = await prisma.communityPosterState.update({
        where: { guildId: gid },
        data: { version: { increment: 1 } },
      });

      const manifest = await this.getManifest(gid);
      const publish = await this.publish({
        guildId: gid,
        posterJson: `${JSON.stringify(manifest, null, 2)}\n`,
        commitMessage: `chore(posters): numbered poster files v${state.version}`,
      });

      loggers.bot.info(`Migrated ${copied.length} poster file(s) to numbered names for guild ${gid}`);
      return { copied, manifest, commitSha: publish.commitSha };
    });
  }

  /**
   * Point DB slots at existing FRAME_*.jpg names and publish poster.json only.
   * Does not upload or rewrite any JPEG files.
   */
  async seedOfficialFrames(
    guildId: string,
    updatedBy: string,
  ): Promise<{
    manifest: PosterManifest;
    commitSha?: string;
    posters: Array<{ slot: number; file: string; imageUrl: string }>;
  }> {
    const gid = assertGuildId(guildId);

    return withPublishLock(async () => {
      await this.ensureSeeded(gid);

      for (const frame of DEFAULT_STATION_FRAME_POSTERS) {
        await prisma.communityPoster.upsert({
          where: { guildId_slot: { guildId: gid, slot: frame.slot } },
          create: {
            guildId: gid,
            slot: frame.slot,
            slug: frame.slug,
            title: frame.title,
            imageFile: frame.imageFile,
            enabled: true,
            updatedBy,
          },
          update: {
            slug: frame.slug,
            title: frame.title,
            imageFile: frame.imageFile,
            enabled: true,
            updatedBy,
          },
        });
      }

      const state = await prisma.communityPosterState.update({
        where: { guildId: gid },
        data: { version: { increment: 1 } },
      });

      const manifest = await this.getManifest(gid);
      const posterJson = `${JSON.stringify(manifest, null, 2)}\n`;

      const publish = await this.publish({
        guildId: gid,
        posterJson,
        commitMessage: `chore(posters): seed official FRAME_* metadata v${state.version}`,
      });

      const { owner, repo } = await this.resolveRepo(gid);
      loggers.bot.info(
        `Seeded official FRAME posters for guild ${gid} (v${state.version}, JSON only)`,
      );

      return {
        manifest,
        commitSha: publish.commitSha,
        posters: DEFAULT_STATION_FRAME_POSTERS.map((frame) => ({
          slot: frame.slot,
          file: frame.imageFile,
          imageUrl: posterImagePublicUrl(owner, repo, frame.imageFile),
        })),
      };
    });
  }
}

export const posterManager = new PosterManager();
