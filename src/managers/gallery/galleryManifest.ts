import crypto from "crypto";

/**
 * Gallery contract with the VRChat world.
 *
 * Files on GitHub Pages:
 *   gallery/<uploader>/<file>         the picture or video itself
 *   gallery/shared/<file>             the same, uploaded by staff for everyone
 *   gallery/previews/PREVIEW_<n>.jpg  a small picture of one item, at most 512x512
 *   gallery/gallery.json              the list below
 *
 * How a world shows it:
 * - Show the list as text. Download a preview only when the player clicks an item, and keep one in memory at a time:
 *   loading them all takes minutes (VRChat allows one image per 5 seconds) and enough memory to crash players.
 * - Udon cannot make a VRCUrl from text, so the world cannot load an address from the JSON. It bakes PREVIEW_0.jpg ...
 *   PREVIEW_99.jpg, and "preview" says which of those belongs to the item. A number is used again after a removal.
 * - Put "url" in a text field for the player to copy, and paste it in the VRCUrlInputField of the TV.
 *   The picture or video itself is not loaded before that.
 * - "owner" is the VRChat name of the main account: compare it with the local player for "my uploads".
 *
 * The API has the newest list. gallery.json is the fallback for players who do not allow untrusted URLs.
 */

/** VRChat refuses to load pictures larger than this in either direction. */
export const VRCHAT_MAX_IMAGE_SIZE = 2048;

export const SHARED_FOLDER = "shared";
const RESERVED_FOLDERS = new Set([SHARED_FOLDER, "previews"]);

/** The world bakes one PREVIEW_<n>.jpg address per item. To allow more, first update the world, then this number. */
export const GALLERY_MAX_ITEMS = 100;

export const GALLERY_TITLE_MAX_LENGTH = 60;

export type GalleryRow = {
  id: number;
  ownerId: string | null;
  folder: string;
  fileName: string;
  title: string;
  type: "IMAGE" | "VIDEO";
  slot: number;
  width: number;
  height: number;
  durationSeconds: number | null;
  deletedAt: Date | null;
};

export type GalleryManifest = {
  v: 1;
  items: Array<{
    id: number;
    type: "image" | "video";
    title: string;
    url: string;
    /** n of PREVIEW_<n>.jpg */
    preview: number;
    /** The full address of that preview, for websites. */
    previewUrl: string;
    shared: boolean;
    /** Empty for shared items. Discord ids are never part of this. */
    owner: string;
    width: number;
    height: number;
    /** Seconds; 0 for pictures. */
    duration: number;
  }>;
};

export function filePath(root: string, item: { folder: string; fileName: string }): string {
  return `${root}/${item.folder}/${item.fileName}`;
}

export function previewPath(root: string, slot: number): string {
  return `${root}/previews/PREVIEW_${slot}.jpg`;
}

/** Null = the gallery is full. */
export function firstFreeSlot(used: Iterable<number>): number | null {
  const taken = new Set(used);
  for (let slot = 0; slot < GALLERY_MAX_ITEMS; slot++) {
    if (!taken.has(slot)) {
      return slot;
    }
  }
  return null;
}

/** `baseUrl` is the address of the Pages site, `root` the gallery's folder in it. */
export function buildGalleryManifest(
  baseUrl: string,
  root: string,
  rows: GalleryRow[],
  names: Map<string, string>,
): GalleryManifest {
  return {
    v: 1,
    // A removed item disappears at once, also while its files wait for the next commit.
    items: rows
      .filter((row) => !row.deletedAt)
      .sort((a, b) => b.id - a.id)
      .map((row) => ({
        id: row.id,
        type: row.type === "VIDEO" ? "video" : "image",
        title: row.title,
        url: `${baseUrl}/${filePath(root, row)}`,
        preview: row.slot,
        previewUrl: `${baseUrl}/${previewPath(root, row.slot)}`,
        shared: row.ownerId === null,
        owner: row.ownerId === null ? "" : (names.get(row.ownerId) ?? ""),
        width: row.width,
        height: row.height,
        duration: row.durationSeconds ?? 0,
      })),
  };
}

/** Small capitals are popular in VRChat names and have no standard conversion to normal letters. */
const SMALL_CAPS = new Map(
  [..."ᴀʙᴄᴅᴇғꜰɢʜɪᴊᴋʟᴍɴᴏᴘǫʀꜱᴛᴜᴠᴡʏᴢ"].map((letter, i) => [letter, "abcdeffghijklmnopqrstuvwyz"[i] ?? ""]),
);

/** Lowercase letters, digits and dashes: safe in a web address without escaping. Can be empty. */
export function slugify(text: string, maxLength = 32): string {
  return [...text.normalize("NFKD").toLowerCase()]
    .map((letter) => SMALL_CAPS.get(letter) ?? letter)
    .join("")
    .replace(/[\u0300-\u036f]/g, "")
    .replace(/[^a-z0-9]+/g, "-")
    .slice(0, maxLength)
    .replace(/^-+|-+$/g, "");
}

/** Folder for a member's first upload: their name, with a number when somebody else has that folder. */
export function newMemberFolder(name: string, taken: Set<string>): string {
  const slug = slugify(name);
  const base = slug.length < 2 || RESERVED_FOLDERS.has(slug) ? "member" : slug;
  let folder = base;
  for (let n = 2; taken.has(folder); n++) {
    folder = `${base}-${n}`;
  }
  return folder;
}

export function cleanTitle(title: string): string {
  // eslint-disable-next-line no-control-regex
  const clean = title.replace(/[\u0000-\u001f\u007f]/g, " ").replace(/\s+/g, " ").trim();
  return [...clean].slice(0, GALLERY_TITLE_MAX_LENGTH).join("").trim() || "Untitled";
}

/** The random part means a new file never has the address of an old one that is still cached somewhere. */
export function newFileName(title: string, extension: string): string {
  return `${slugify(title, 40) || "file"}-${crypto.randomBytes(3).toString("hex")}.${extension}`;
}
