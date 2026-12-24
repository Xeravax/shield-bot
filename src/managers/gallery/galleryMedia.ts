import { execFile } from "child_process";
import { mkdir, readFile, rm, writeFile } from "fs/promises";
import path from "path";
import sharp from "sharp";
import { loggers } from "../../utility/logger.js";
import { VRCHAT_MAX_IMAGE_SIZE } from "./galleryManifest.js";

const MB = 1024 * 1024;

/** What a member may send; the published file is always converted and much smaller. It is kept in memory. */
export const MAX_INPUT_BYTES = 50 * MB;
/** 8K screenshots fit. Keeps a small file that unpacks to an enormous picture from using up the memory. */
const MAX_INPUT_PIXELS = 8192 * 8192;

const MAX_IMAGE_BYTES = 8 * MB;
/**
 * GitHub refuses files over 100 MB, but Pages also has 1 GB for the whole site and about 100 GB of traffic a month,
 * and a video is downloaded by every player in the room.
 */
export const MAX_VIDEO_BYTES = 25 * MB;
export const MAX_VIDEO_SECONDS = 180;
const FULL_HD_MAX_SECONDS = 60;
const AUDIO_KBPS = 128;
const MAX_VIDEO_KBPS = 8000;

/** 1 MB of memory in VRChat, instead of 16 MB for a full picture. */
const THUMBNAIL_SIZE = 512;
const BACKGROUND = { r: 17, g: 17, b: 17 };
const FFMPEG_TIMEOUT_MS = 10 * 60 * 1000;
/** Not the system's temporary folder: on the Pelican server that is only 100 MB, and in memory. */
const WORK_FOLDER = path.join(process.cwd(), ".gallery-tmp");

/** A problem the member can do something about; the message is shown to them. */
export class GalleryError extends Error {
  constructor(message: string) {
    super(message);
    this.name = "GalleryError";
  }
}

export type PreparedMedia = {
  type: "IMAGE" | "VIDEO";
  extension: "jpg" | "png" | "mp4";
  bytes: Buffer;
  thumbnail: Buffer;
  width: number;
  height: number;
  durationSeconds: number | null;
};

/**
 * Turns an upload into something VRChat can load. Not more than one video at a time (see WORK_FOLDER). Always converted, never passed on as it came: that keeps it within
 * the limits and removes hidden data such as the location in phone pictures, because the result is public.
 */
export async function prepareMedia(input: Buffer): Promise<PreparedMedia> {
  if (input.length === 0) {
    throw new GalleryError("That file is empty.");
  }
  if (input.length > MAX_INPUT_BYTES) {
    throw new GalleryError(`That file is too large: the maximum is ${MAX_INPUT_BYTES / MB} MB.`);
  }
  const container = videoContainer(input);
  return container ? prepareVideo(input, container) : prepareImage(input);
}

/** Decided by the content, not by the file name or the type Discord reports. */
function videoContainer(input: Buffer): "mov" | "matroska" | null {
  if (input.toString("latin1", 4, 8) === "ftyp") {
    // HEIC and AVIF pictures use the same container as MP4.
    return /^(hei|hev|mif|msf|avi)/.test(input.toString("latin1", 8, 12)) ? null : "mov";
  }
  return input.length >= 4 && input.readUInt32BE(0) === 0x1a45dfa3 ? "matroska" : null;
}

async function prepareImage(input: Buffer): Promise<PreparedMedia> {
  const open = () => sharp(input, { limitInputPixels: MAX_INPUT_PIXELS });
  let format: string | undefined;
  let hasAlpha: boolean;
  try {
    const metadata = await open().metadata();
    format = metadata.format;
    hasAlpha = metadata.hasAlpha === true && !(await open().stats()).isOpaque;
  } catch {
    throw new GalleryError("That picture cannot be read. It may be damaged, or larger than 67 megapixels.");
  }
  if (format !== "jpeg" && format !== "png" && format !== "webp") {
    throw new GalleryError("Unsupported file. Use PNG, JPEG or WebP for pictures, and MP4, MOV or WebM for videos.");
  }

  // Large transparent pictures are the only ones that can stay too big; those get smaller in steps.
  for (const size of [VRCHAT_MAX_IMAGE_SIZE, 1536, 1024]) {
    const resized = open().rotate().resize(size, size, { fit: "inside", withoutEnlargement: true });
    const { data, info } = await (hasAlpha
      ? resized.png({ compressionLevel: 9 })
      : resized.jpeg({ quality: 88, mozjpeg: true })
    ).toBuffer({ resolveWithObject: true });
    if (data.length <= MAX_IMAGE_BYTES) {
      return {
        type: "IMAGE",
        extension: hasAlpha ? "png" : "jpg",
        bytes: data,
        thumbnail: await makeThumbnail(data),
        width: info.width,
        height: info.height,
        durationSeconds: null,
      };
    }
  }
  throw new GalleryError("That picture stays too large, even when made smaller. Save it as JPEG and try again.");
}

async function makeThumbnail(picture: Buffer): Promise<Buffer> {
  return sharp(picture)
    .resize(THUMBNAIL_SIZE, THUMBNAIL_SIZE, { fit: "inside", withoutEnlargement: true })
    .flatten({ background: BACKGROUND })
    .jpeg({ quality: 82, mozjpeg: true })
    .toBuffer();
}

/** Runs ffmpeg and returns what it reported. `allowFailure`: only asking for information counts as an error for it. */
function ffmpeg(args: string[], allowFailure = false): Promise<string> {
  return new Promise((resolve, reject) => {
    execFile(
      process.env.FFMPEG_PATH || "ffmpeg",
      // Only local files: a video can contain references that make ffmpeg open other addresses.
      ["-hide_banner", "-nostdin", "-y", "-protocol_whitelist", "file", ...args],
      { timeout: FFMPEG_TIMEOUT_MS, maxBuffer: 4 * MB, windowsHide: true },
      (error, _stdout, stderr) => {
        if (!error || (allowFailure && typeof error.code === "number")) {
          resolve(stderr);
        } else if (error.code === "ENOENT") {
          loggers.bot.error("Gallery video refused: ffmpeg not found. Install it or set FFMPEG_PATH.");
          reject(new GalleryError("Videos cannot be uploaded right now: ffmpeg is missing on the bot's server."));
        } else {
          loggers.bot.warn(`Gallery video could not be converted: ${stderr.slice(-500)}`);
          reject(new GalleryError("That video cannot be converted. Try saving it as a normal MP4 first."));
        }
      },
    );
  });
}

async function prepareVideo(input: Buffer, container: "mov" | "matroska"): Promise<PreparedMedia> {
  // Also clears what was left when the bot stopped halfway.
  await rm(WORK_FOLDER, { recursive: true, force: true });
  await mkdir(WORK_FOLDER);
  try {
    const source = path.join(WORK_FOLDER, "input");
    const output = path.join(WORK_FOLDER, "output.mp4");
    const frame = path.join(WORK_FOLDER, "frame.png");
    await writeFile(source, input);

    const info = await ffmpeg(["-f", container, "-i", source], true);
    const length = /Duration: (\d+):(\d+):(\d+(?:\.\d+)?)/.exec(info);
    if (!length || !/Stream #.*Video:/.test(info)) {
      throw new GalleryError("That file has no readable video in it.");
    }
    const seconds = Number(length[1]) * 3600 + Number(length[2]) * 60 + Number(length[3]);
    if (seconds > MAX_VIDEO_SECONDS) {
      throw new GalleryError(`That video is too long: the maximum is ${MAX_VIDEO_SECONDS / 60} minutes.`);
    }

    // The bitrate follows from the length, so that every allowed video fits; 10% is kept free for the container.
    const fittingKbps = (MAX_VIDEO_BYTES * 8 * 0.9) / 1000 / Math.max(seconds, 1) - AUDIO_KBPS;
    const kbps = Math.floor(Math.min(fittingKbps, MAX_VIDEO_KBPS));
    const [width, height] = seconds <= FULL_HD_MAX_SECONDS ? [1920, 1080] : [1280, 720];
    await ffmpeg([
      // One thread everywhere. By default ffmpeg uses every core of the machine, and with them 1 GB of memory for a
      // 4K video: enough for the server to stop the whole bot. Now that is about 400 MB.
      "-threads", "1", "-filter_threads", "1",
      "-f", container, "-i", source,
      // Only picture and sound: action cameras keep GPS positions in extra tracks.
      "-map", "0:v:0", "-map", "0:a:0?", "-map_metadata", "-1", "-map_chapters", "-1",
      "-vf", `scale='min(${width},iw)':'min(${height},ih)':force_original_aspect_ratio=decrease:force_divisible_by=2,setsar=1`,
      "-fpsmax", "60",
      // H.264 with 4:2:0 colour plays on every headset; other formats fail on some.
      "-c:v", "libx264", "-preset", "veryfast", "-pix_fmt", "yuv420p",
      "-crf", "23", "-maxrate", `${kbps}k`, "-bufsize", `${kbps}k`,
      "-c:a", "aac", "-b:a", `${AUDIO_KBPS}k`, "-ac", "2",
      // Lets the video start before it is completely downloaded.
      "-movflags", "+faststart",
      "-threads", "1",
      output,
    ]);
    // Picks a typical frame from the start, because the very first one is often black.
    // Few candidates, because it keeps all of them in memory.
    await ffmpeg(["-threads", "1", "-i", output, "-vf", "thumbnail=30", "-frames:v", "1", frame]);

    const bytes = await readFile(output);
    if (bytes.length > MAX_VIDEO_BYTES) {
      throw new GalleryError(`That video stays larger than ${MAX_VIDEO_BYTES / MB} MB. Make it shorter and try again.`);
    }
    const picture = await readFile(frame);
    const size = await sharp(picture).metadata();
    return {
      type: "VIDEO",
      extension: "mp4",
      bytes,
      thumbnail: await makeThumbnail(picture),
      width: size.width,
      height: size.height,
      durationSeconds: Math.max(1, Math.round(seconds)),
    };
  } finally {
    await rm(WORK_FOLDER, { recursive: true, force: true });
  }
}
