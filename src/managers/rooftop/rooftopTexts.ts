import { prisma } from "../../main.js";

/** The texts that the rooftop world reads from the bot. The wheel uses the list of the old Spin the Bottle game. */
export type RooftopTextKind = "announcement" | "wheel";
/** Most that fits in the database column. */
export const ROOFTOP_TEXT_MAX_LENGTH = 191;
export type RooftopText = { ids: number[]; content: string };

/** Oldest first, like in the published file. Copies (a bigger chance on the wheel) are one item. */
export async function listRooftopTexts(kind: RooftopTextKind): Promise<RooftopText[]> {
  const query = {
    orderBy: [{ createdAt: "asc" as const }, { id: "asc" as const }],
    select: { id: true, content: true },
  };
  const rows = kind === "announcement"
    ? await prisma.announcement.findMany(query)
    : await prisma.spinTheBottleResponse.findMany(query);
  const texts = new Map<string, RooftopText>();
  for (const { id, content } of rows) {
    const known = texts.get(content);
    if (known) {
      known.ids.push(id);
    } else {
      texts.set(content, { ids: [id], content });
    }
  }
  return [...texts.values()];
}

export async function addRooftopText(kind: RooftopTextKind, content: string, createdBy: string): Promise<void> {
  const data = { content, createdBy };
  await (kind === "announcement"
    ? prisma.announcement.create({ data })
    : prisma.spinTheBottleResponse.create({ data }));
}

/** Removes a text with all its copies. Null when it is not there (any more). */
export async function removeRooftopText(kind: RooftopTextKind, id: number): Promise<RooftopText | null> {
  const text = (await listRooftopTexts(kind)).find((item) => item.ids.includes(id));
  if (!text) {
    return null;
  }
  // By id: the database sees no difference between upper and lower case.
  const where = { id: { in: text.ids } };
  await (kind === "announcement"
    ? prisma.announcement.deleteMany({ where })
    : prisma.spinTheBottleResponse.deleteMany({ where }));
  return text;
}
