import sharp from "sharp";
import {
  formatHours,
  MONTH_LONG,
  MONTH_SHORT,
  type WrappedSummary,
} from "./wrappedStats.js";

export const CARD_WIDTH = 1080;
export const CARD_HEIGHT = 1350;

const GOLD = "#dfbd6b";
const GOLD_DIM = "#8a7340";
const TEXT = "#f3ead6";
const MUTED = "#b3a07e";
const LINE = "#3a3226";
const SANS = "DejaVu Sans, Segoe UI, Arial, Helvetica, sans-serif";
const SERIF = "DejaVu Serif, Georgia, Times New Roman, serif";
const MONO = "DejaVu Sans Mono, Courier New, monospace";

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

function statBlock(x: number, y: number, label: string, value: string): string {
  return `
  <g transform="translate(${x} ${y})">
    <rect width="440" height="150" rx="14" fill="#12100c" stroke="${LINE}" stroke-width="2"/>
    <text x="28" y="48" font-family="${MONO}" font-size="22" letter-spacing="3" fill="${MUTED}">${svgText(label.toUpperCase(), 30)}</text>
    <text x="28" y="112" font-family="${SERIF}" font-size="50" font-weight="bold" fill="${TEXT}">${value}</text>
  </g>`;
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
      return `
    <rect x="${bx.toFixed(1)}" y="${by.toFixed(1)}" width="${barW.toFixed(1)}" height="${bh.toFixed(1)}" rx="5" fill="${fill}"/>
    <text x="${(bx + barW / 2).toFixed(1)}" y="${y + h + 34}" text-anchor="middle" font-family="${MONO}" font-size="20" fill="${i === best ? GOLD : MUTED}">${MONTH_SHORT[i].charAt(0)}</text>`;
    })
    .join("");
}

/** Build the 1080x1350 share card as SVG markup. */
export function buildWrappedCardSvg(
  summary: WrappedSummary,
  displayName: string,
  guildName: string,
): string {
  const hoursValue = svgText(formatHours(summary.totalMs));
  const rankValue =
    summary.topPercent !== null ? `Top ${summary.topPercent}%` : "Unranked";
  const bestMonth =
    summary.bestMonth ? MONTH_LONG[summary.bestMonth.index] : "None";
  const squad = summary.favoriteSquad
    ? svgText(summary.favoriteSquad.name, 16)
    : "None";

  return `<svg xmlns="http://www.w3.org/2000/svg" width="${CARD_WIDTH}" height="${CARD_HEIGHT}" viewBox="0 0 ${CARD_WIDTH} ${CARD_HEIGHT}">
  <defs>
    <linearGradient id="bg" x1="0" y1="0" x2="0.4" y2="1">
      <stop offset="0" stop-color="#1a1610"/>
      <stop offset="1" stop-color="#090806"/>
    </linearGradient>
    <radialGradient id="glow" cx="0.85" cy="0.08" r="0.6">
      <stop offset="0" stop-color="${GOLD}" stop-opacity="0.22"/>
      <stop offset="1" stop-color="${GOLD}" stop-opacity="0"/>
    </radialGradient>
  </defs>
  <rect width="100%" height="100%" fill="url(#bg)"/>
  <rect width="100%" height="100%" fill="url(#glow)"/>
  <rect x="24" y="24" width="${CARD_WIDTH - 48}" height="${CARD_HEIGHT - 48}" rx="22" fill="none" stroke="${GOLD_DIM}" stroke-width="2"/>

  <text x="80" y="120" font-family="${MONO}" font-size="26" letter-spacing="8" fill="${GOLD}">S.H.I.E.L.D. WRAPPED</text>
  <text x="${CARD_WIDTH - 80}" y="120" text-anchor="end" font-family="${SERIF}" font-size="44" font-weight="bold" fill="${GOLD}">${summary.year}</text>
  <line x1="80" y1="148" x2="${CARD_WIDTH - 80}" y2="148" stroke="${LINE}" stroke-width="2"/>

  <text x="80" y="214" font-family="${MONO}" font-size="22" letter-spacing="4" fill="${MUTED}">AGENT</text>
  <text x="80" y="276" font-family="${SERIF}" font-size="60" font-weight="bold" fill="${TEXT}">${svgText(displayName, 26)}</text>

  <text x="80" y="384" font-family="${MONO}" font-size="22" letter-spacing="4" fill="${MUTED}">HOURS ON PATROL</text>
  <text x="76" y="520" font-family="${SERIF}" font-size="150" font-weight="bold" fill="${GOLD}">${hoursValue}</text>

  ${statBlock(80, 580, "Rank", svgText(rankValue))}
  ${statBlock(560, 580, "Events attended", String(summary.eventsAttended))}
  ${statBlock(80, 750, "Best month", svgText(bestMonth))}
  ${statBlock(560, 750, "Favourite squad", squad)}

  <text x="80" y="966" font-family="${MONO}" font-size="22" letter-spacing="4" fill="${MUTED}">YOUR YEAR, MONTH BY MONTH</text>
  ${barChart(summary.monthlyMs, 80, 990, CARD_WIDTH - 160, 120)}

  <text x="80" y="1216" font-family="${MONO}" font-size="22" letter-spacing="4" fill="${MUTED}">PATROL PERSONA</text>
  <text x="80" y="1270" font-family="${SERIF}" font-size="46" font-weight="bold" fill="${TEXT}">${svgText(summary.persona.title, 30)}</text>
  <text x="${CARD_WIDTH - 80}" y="1270" text-anchor="end" font-family="${SANS}" font-size="22" fill="${MUTED}">${svgText(guildName, 28)}</text>
</svg>`;
}

export async function renderWrappedCardPng(
  summary: WrappedSummary,
  displayName: string,
  guildName: string,
): Promise<Buffer> {
  const svg = buildWrappedCardSvg(summary, displayName, guildName);
  return sharp(Buffer.from(svg)).png({ compressionLevel: 9 }).toBuffer();
}
