// Fills in the texts of the rooftop world: `npx prisma db seed`.
// Only adds what is missing, so it is safe to run again. A text that was removed with /rooftop comes back, though.
import "dotenv/config";
import { readFileSync } from "node:fs";
import { PrismaMariaDb } from "@prisma/adapter-mariadb";
import { PrismaClient } from "../src/generated/prisma/client.js";

/** One text per line. A line that is there more often has a bigger chance on the wheel, so those are kept. */
function readLines(file) {
  return readFileSync(new URL(`./seeds/${file}`, import.meta.url), "utf8")
    .split(/\r?\n/)
    .map((line) => line.trim())
    .filter(Boolean);
}

async function addMissing(name, model, file) {
  const present = new Map();
  for (const { content } of await model.findMany({ select: { content: true } })) {
    present.set(content, (present.get(content) ?? 0) + 1);
  }
  const missing = readLines(file).filter((content) => {
    const left = present.get(content) ?? 0;
    present.set(content, left - 1);
    return left <= 0;
  });
  if (missing.length > 0) {
    await model.createMany({ data: missing.map((content) => ({ content })) });
  }
  console.log(`${name}: ${missing.length} added, ${await model.count()} in total`);
}

if (!process.env.DATABASE_URL) {
  throw new Error("DATABASE_URL is not set");
}
const prisma = new PrismaClient({ adapter: new PrismaMariaDb(process.env.DATABASE_URL) });
try {
  await addMissing("Announcements", prisma.announcement, "announcements.txt");
  await addMissing("Spin The Wheel", prisma.spinTheBottleResponse, "spin-the-wheel.txt");
  console.log("Use /rooftop force-update on Discord to publish them.");
} finally {
  await prisma.$disconnect();
}
