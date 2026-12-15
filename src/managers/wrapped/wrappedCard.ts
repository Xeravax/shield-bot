import { readFileSync } from "node:fs";
import sharp from "sharp";
import { loggers } from "../../utility/logger.js";
import {
  formatHours,
  isFestiveSeason,
  MONTH_LONG,
  MONTH_SHORT,
  msToHours,
  type WrappedSummary,
} from "./wrappedStats.js";

export const CARD_WIDTH = 1080;
export const CARD_HEIGHT = 1350;
export const WRAPPED_LOGO_PATH = "public/shield-logo.png";

const GOLD = "#dfbd6b";
const GOLD_DIM = "#8a7340";
const TEXT = "#f3ead6";
const MUTED = "#b3a07e";
const LINE = "#3a3226";
const CELL = "#12100c";
const BERRY = "#c8323c";
const HOLLY = "#2f6b3f";
const SANS = "DejaVu Sans, Segoe UI, Arial, Helvetica, sans-serif";
const SERIF = "DejaVu Serif, Georgia, Times New Roman, serif";
const MONO = "DejaVu Sans Mono, Courier New, monospace";

/** Rough average glyph width (em) for bold serif, used to auto-fit text. */
const SERIF_EM = 0.68;

export type WrappedCardOptions = {
  festive?: boolean;
  /** data: URI of the logo; omitted when unavailable. */
  logoDataUri?: string | null;
};

/** Escape for XML text and strip glyphs the renderer is unlikely to have (emoji). */
export function svgText(input: string, maxLength = 40): string {
  const cleaned = input
    .replace(/\p{Extended_Pictographic}|️|‍/gu, "")
    .replace(/\s+/g, " ")
    .trim();
  const clipped = cleaned.length > maxLength ? `${cleaned.slice(0, maxLength - 1)}…` : cleaned;
  return clipped
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&apos;");
}

/** Largest font size (≤ base, ≥ min) at which `text` fits in `maxWidth`. */
export function fitFontSize(text: string, maxWidth: number, base: number, min = 22): number {
  const length = Math.max(1, [...text].length);
  return Math.max(min, Math.min(base, Math.floor(maxWidth / (length * SERIF_EM))));
}

/** Deterministic 0..1 sequence so a member's snowfall is the same every render. */
function seeded(seed: string): () => number {
  let h = 2166136261;
  for (const ch of seed) {
    h = Math.imul(h ^ ch.charCodeAt(0), 16777619);
  }
  return () => {
    h = Math.imul(h ^ (h >>> 15), 2246822507);
    h = Math.imul(h ^ (h >>> 13), 3266489909);
    h ^= h >>> 16;
    return (h >>> 0) / 4294967296;
  };
}

function snowflake(x: number, y: number, r: number, opacity: number): string {
  const arms = [0, 60, 120]
    .map(
      (deg) => `<g transform="rotate(${deg})">
        <line x1="${-r}" y1="0" x2="${r}" y2="0"/>
        <path d="M${r * 0.55} 0 l${r * 0.22} ${-r * 0.22} M${r * 0.55} 0 l${r * 0.22} ${r * 0.22} M${-r * 0.55} 0 l${-r * 0.22} ${-r * 0.22} M${-r * 0.55} 0 l${-r * 0.22} ${r * 0.22}" fill="none"/>
      </g>`,
    )
    .join("");
  return `<g transform="translate(${x.toFixed(1)} ${y.toFixed(1)})" stroke="${TEXT}" stroke-opacity="${opacity.toFixed(2)}" stroke-width="${Math.max(1.5, r / 7).toFixed(1)}" stroke-linecap="round">${arms}</g>`;
}

function snowfall(seed: string): string {
  const rand = seeded(seed);
  const flakes: string[] = [];
  for (let i = 0; i < 26; i++) {
    const x = 40 + rand() * (CARD_WIDTH - 80);
    const y = 40 + rand() * (CARD_HEIGHT - 80);
    const r = 6 + rand() * 14;
    flakes.push(snowflake(x, y, r, 0.06 + rand() * 0.14));
  }
  return flakes.join("");
}

/** A small holly sprig: two leaves and three berries. */
function holly(x: number, y: number, scale = 1): string {
  const leaf = "M0 0 C 14 -10, 30 -10, 44 -2 C 38 2, 36 8, 40 14 C 30 10, 24 14, 22 20 C 18 12, 10 10, 2 12 C 6 7, 4 3, 0 0 Z";
  return `<g transform="translate(${x} ${y}) scale(${scale})">
    <path d="${leaf}" fill="${HOLLY}" transform="rotate(-20)"/>
    <path d="${leaf}" fill="${HOLLY}" transform="scale(-1 1) rotate(-20)"/>
    <circle cx="-6" cy="6" r="8" fill="${BERRY}"/>
    <circle cx="8" cy="8" r="8" fill="${BERRY}"/>
    <circle cx="1" cy="-4" r="8" fill="${BERRY}"/>
    <circle cx="-1" cy="2" r="2.5" fill="#fff" fill-opacity="0.35"/>
  </g>`;
}

type Tile = { label: string; value: string; sub: string };

function tile(x: number, y: number, w: number, h: number, t: Tile): string {
  const valueSize = fitFontSize(t.value, w - 44, 44, 24);
  // If even the minimum size is too wide, trim with an ellipsis.
  const maxChars = Math.max(6, Math.floor((w - 44) / (valueSize * SERIF_EM)));
  return `
  <g transform="translate(${x} ${y})">
    <rect width="${w}" height="${h}" rx="14" fill="${CELL}" fill-opacity="0.92" stroke="${LINE}" stroke-width="2"/>
    <text x="22" y="38" font-family="${MONO}" font-size="17" letter-spacing="2.5" fill="${MUTED}">${svgText(t.label.toUpperCase(), 22)}</text>
    <text x="22" y="${valueSize >= 36 ? 88 : 84}" font-family="${SERIF}" font-size="${valueSize}" font-weight="bold" fill="${TEXT}">${svgText(t.value, maxChars)}</text>
    <text x="22" y="${h - 20}" font-family="${SANS}" font-size="18" fill="${GOLD_DIM}">${svgText(t.sub, 28)}</text>
  </g>`;
}

function plural(n: number, word: string, pluralWord = `${word}s`): string {
  return `${n.toLocaleString("en-US")} ${n === 1 ? word : pluralWord}`;
}

export function buildCardTiles(s: WrappedSummary): Tile[] {
  const tiles: Tile[] = [
    {
      label: "Rank",
      value: s.topPercent !== null ? `Top ${s.topPercent}%` : "Unranked",
      sub: s.rank !== null ? `#${s.rank} of ${plural(s.patrollerCount, "agent")}` : "No patrol time logged",
    },
    {
      label: "Operations",
      value: s.eventsAttended.toLocaleString("en-US"),
      sub: s.leadCount > 0 ? `Led a squad ${plural(s.leadCount, "time")}` : `${plural(s.distinctSquads, "squad")} served`,
    },
    {
      label: "Best month",
      value: s.bestMonth ? MONTH_LONG[s.bestMonth.index] : "None",
      sub: s.bestMonth ? `${formatHours(s.bestMonth.ms)} on patrol` : "Next year!",
    },
    {
      label: "Favourite squad",
      value: s.favoriteSquad?.name ?? "None yet",
      sub: s.favoriteSquad ? `Joined ${plural(s.favoriteSquad.count, "time")}` : "Join an operation",
    },
    {
      label: "Longest streak",
      value: plural(s.longestStreak, "month"),
      sub: `Active ${s.activeMonths} of 12 months`,
    },
  ];

  if (s.hosted + s.cohosted > 0) {
    tiles.push({
      label: "Hosted",
      value: s.hosted.toLocaleString("en-US"),
      sub: s.cohosted > 0 ? `Co-hosted ${s.cohosted}` : "Operations run",
    });
  } else if (s.eventsAttended >= 3) {
    const onTime = Math.round(
      ((s.eventsAttended - Math.min(s.lateCount, s.eventsAttended)) / s.eventsAttended) * 100,
    );
    tiles.push({ label: "On time", value: `${onTime}%`, sub: "Of operations attended" });
  } else {
    tiles.push({
      label: "Partners",
      value: s.topPartners.length.toLocaleString("en-US"),
      sub: "Regular squadmates",
    });
  }
  return tiles;
}

function barChart(monthlyMs: number[], x: number, y: number, w: number, h: number): string {
  const max = Math.max(...monthlyMs, 0);
  const slot = w / 12;
  const barW = slot * 0.62;
  const best = max > 0 ? monthlyMs.indexOf(max) : -1;
  return monthlyMs
    .map((ms, i) => {
      const bh = max > 0 ? Math.max(ms > 0 ? 6 : 2, (ms / max) * h) : 2;
      const bx = x + i * slot + (slot - barW) / 2;
      const by = y + h - bh;
      const fill = i === best ? GOLD : ms > 0 ? GOLD_DIM : LINE;
      const peakLabel =
        i === best
          ? `<text x="${(bx + barW / 2).toFixed(1)}" y="${(by - 10).toFixed(1)}" text-anchor="middle" font-family="${MONO}" font-size="18" fill="${GOLD}">${Math.round(msToHours(ms))}h</text>`
          : "";
      return `
    <rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="5" fill="${fill}"/>${peakLabel}
    <text x="${(bx + barW / 2).toFixed(1)}" y="${y + h + 32}" text-anchor="middle" font-family="${MONO}" font-size="18" fill="${i === best ? GOLD : MUTED}">${MONTH_SHORT[i].slice(0, 3)}</text>`;
    })
    .join("");
}

/** Build the 1080x1350 share card as SVG markup. */
export function buildWrappedCardSvg(
  summary: WrappedSummary,
  displayName: string,
  guildName: string,
  options: WrappedCardOptions = {},
): string {
  const festive = options.festive ?? false;
  const logo = options.logoDataUri ?? null;
  const name = svgText(displayName, 30);
  const nameSize = fitFontSize(displayName, CARD_WIDTH - 160, 64, 36);

  const days = msToHours(summary.totalMs) / 24;
  const hoursSub: string[] = [];
  if (days >= 1) {hoursSub.push(`≈ ${days.toFixed(1)} full days on duty`);}
  if (summary.yoyPercent !== null) {
    hoursSub.push(
      summary.yoyPercent >= 0
        ? `▲ ${summary.yoyPercent}% vs ${summary.year - 1}`
        : `▼ ${Math.abs(summary.yoyPercent)}% vs ${summary.year - 1}`,
    );
  }
  if (hoursSub.length === 0) {hoursSub.push(`Active ${summary.activeMonths} of 12 months`);}

  const tiles = buildCardTiles(summary);
  const tileW = (CARD_WIDTH - 160 - 2 * 18) / 3;
  const tileH = 132;
  const tilesSvg = tiles
    .map((t, i) => tile(80 + (i % 3) * (tileW + 18), 650 + Math.floor(i / 3) * (tileH + 18), tileW, tileH, t))
    .join("");

  const headerTextX = logo ? 236 : 80;

  return `<svg xmlns="http://www.w3.org/2000/svg" xmlns:xlink="http://www.w3.org/1999/xlink" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.4" y2="1">
      <stop offset="0" stop-color="#1c1711"/>
      <stop offset="1" stop-color="#090806"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.85" cy="0.06" r="0.65">
      <stop offset="0" stop-color="${GOLD}" stop-opacity="0.22"/>
      <stop offset="1" stop-color="${GOLD}" stop-opacity="0"/>
    </radialGradient>
    <radialGradient id="glow2" cx="0.05" cy="0.95" r="0.55">
      <stop offset="0" stop-color="${festive ? BERRY : GOLD_DIM}" stop-opacity="${festive ? 0.16 : 0.12}"/>
      <stop offset="1" stop-color="${festive ? BERRY : GOLD_DIM}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="100%" height="100%" fill="url(#bg)"/>
  <rect width="100%" height="100%" fill="url(#glow)"/>
  <rect width="100%" height="100%" fill="url(#glow2)"/>
  ${festive ? snowfall(`${summary.userId}:${summary.year}`) : ""}
  <rect x="24" y="24" width="${CARD_WIDTH - 48}" height="${CARD_HEIGHT - 48}" rx="22" fill="none" stroke="${GOLD_DIM}" stroke-width="2"/>
  ${festive ? `<rect x="34" y="34" width="${CARD_WIDTH - 68}" height="${CARD_HEIGHT - 68}" rx="16" fill="none" stroke="${BERRY}" stroke-opacity="0.55" stroke-width="2" stroke-dasharray="18 12"/>` : ""}

  ${logo ? `<image x="72" y="58" width="140" height="140" href="${logo}" xlink:href="${logo}" preserveAspectRatio="xMidYMid meet"/>` : ""}
  ${festive && logo ? holly(190, 70, 0.9) : ""}
  <text x="${headerTextX}" y="112" font-family="${MONO}" font-size="26" letter-spacing="7" fill="${GOLD}">S.H.I.E.L.D. WRAPPED</text>
  <text x="${headerTextX}" y="152" font-family="${SANS}" font-size="22" fill="${MUTED}">${svgText(guildName, 30)}</text>
  <text x="${CARD_WIDTH - 80}" y="132" text-anchor="end" font-family="${SERIF}" font-size="68" font-weight="bold" fill="${GOLD}">${summary.year}</text>
  ${festive ? `<text x="${CARD_WIDTH - 80}" y="170" text-anchor="end" font-family="${MONO}" font-size="17" letter-spacing="3" fill="${BERRY}">SEASON'S GREETINGS</text>` : ""}
  <line x1="80" y1="216" x2="${CARD_WIDTH - 80}" y2="216" stroke="${LINE}" stroke-width="2"/>

  <text x="80" y="268" font-family="${MONO}" font-size="20" letter-spacing="4" fill="${MUTED}">AGENT</text>
  <text x="80" y="${268 + nameSize + 4}" font-family="${SERIF}" font-size="${nameSize}" font-weight="bold" fill="${TEXT}">${name}</text>

  <text x="80" y="408" font-family="${MONO}" font-size="20" letter-spacing="4" fill="${MUTED}">HOURS ON PATROL</text>
  <text x="74" y="548" font-family="${SERIF}" font-size="150" font-weight="bold" fill="${GOLD}">${svgText(formatHours(summary.totalMs))}</text>
  <text x="80" y="604" font-family="${SANS}" font-size="24" fill="${TEXT}" fill-opacity="0.85">${svgText(hoursSub.join("  ·  "), 60)}</text>

  ${tilesSvg}

  <text x="80" y="985" font-family="${MONO}" font-size="20" letter-spacing="4" fill="${MUTED}">YOUR YEAR, MONTH BY MONTH</text>
  ${barChart(summary.monthlyMs, 80, 1036, CARD_WIDTH - 160, 88)}

  <line x1="80" y1="1182" x2="${CARD_WIDTH - 80}" y2="1182" stroke="${LINE}" stroke-width="2"/>
  <text x="80" y="1226" font-family="${MONO}" font-size="20" letter-spacing="4" fill="${MUTED}">PATROL PERSONA</text>
  <text x="80" y="1276" font-family="${SERIF}" font-size="${fitFontSize(summary.persona.title, 520, 46)}" font-weight="bold" fill="${TEXT}">${svgText(summary.persona.title, 30)}</text>
  <text x="80" y="1306" font-family="${SANS}" font-size="19" fill="${MUTED}">${svgText(summary.persona.blurb, 82)}</text>
  ${festive ? holly(CARD_WIDTH - 128, 1258, 1) : ""}
  <text x="${CARD_WIDTH - 172}" y="1266" text-anchor="end" font-family="${SANS}" font-size="20" fill="${festive ? BERRY : GOLD_DIM}">${festive ? "Happy holidays, Agent" : "/wrapped"}</text>
</svg>`;
}

let logoDataUri: string | null | undefined;

/** Load the logo once as a data URI; null if the file is missing. */
export function getWrappedLogoDataUri(): string | null {
  if (logoDataUri !== undefined) {
    return logoDataUri;
  }
  try {
    logoDataUri = `data:image/png;base64,${readFileSync(WRAPPED_LOGO_PATH).toString("base64")}`;
  } catch (error) {
    loggers.bot.warn(`Wrapped logo not found at ${WRAPPED_LOGO_PATH}`, error);
    logoDataUri = null;
  }
  return logoDataUri;
}

export async function renderWrappedCardPng(
  summary: WrappedSummary,
  displayName: string,
  guildName: string,
  options: WrappedCardOptions = {},
): Promise<Buffer> {
  const svg = buildWrappedCardSvg(summary, displayName, guildName, {
    festive: options.festive ?? isFestiveSeason(),
    logoDataUri: options.logoDataUri !== undefined ? options.logoDataUri : getWrappedLogoDataUri(),
  });
  return sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
}
