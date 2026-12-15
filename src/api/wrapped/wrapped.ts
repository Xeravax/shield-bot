import { Get, Router } from "@discordx/koa";
import type { Context } from "koa";
import { readFileSync } from "node:fs";
import { bot } from "../../main.js";
import { renderWrappedCardPng, WRAPPED_LOGO_PATH } from "../../managers/wrapped/wrappedCard.js";
import { loadWrapped } from "../../managers/wrapped/wrappedData.js";
import {
  buildWrappedPublicView,
  wrappedPreviewDescription,
  type WrappedPublicView,
} from "../../managers/wrapped/wrappedPublic.js";
import { isFestiveSeason, type WrappedSummary } from "../../managers/wrapped/wrappedStats.js";
import { getEnv } from "../../config/env.js";
import { loggers } from "../../utility/logger.js";
import {
  buildWrappedShareUrl,
  verifyWrappedShareToken,
  type WrappedShareClaims,
} from "../../utility/wrappedShareToken.js";

const CACHE_TTL_MS = 10 * 60 * 1000;
const CACHE_MAX = 200;

type Built = { view: WrappedPublicView; summary: WrappedSummary; at: number };
const viewCache = new Map<string, Built>();
const cardCache = new Map<string, { png: Buffer; at: number }>();

function prune<T extends { at: number }>(cache: Map<string, T>): void {
  const now = Date.now();
  for (const [key, value] of cache) {
    if (now - value.at > CACHE_TTL_MS) {cache.delete(key);}
  }
  while (cache.size > CACHE_MAX) {
    const oldest = cache.keys().next().value;
    if (oldest === undefined) {break;}
    cache.delete(oldest);
  }
}

function tokenFrom(ctx: Context): string | null {
  const raw = ctx.query.t;
  const value = Array.isArray(raw) ? raw[0] : raw;
  return typeof value === "string" && value.length > 0 ? value : null;
}

function escapeHtml(text: string): string {
  return text
    .replace(/&/g, "&amp;")
    .replace(/</g, "&lt;")
    .replace(/>/g, "&gt;")
    .replace(/"/g, "&quot;")
    .replace(/'/g, "&#39;");
}

async function buildView(claims: WrappedShareClaims): Promise<Built | null> {
  const key = `${claims.guildId}:${claims.discordId}:${claims.year}`;
  const cached = viewCache.get(key);
  if (cached && Date.now() - cached.at < CACHE_TTL_MS) {return cached;}

  const guild = bot.guilds.cache.get(claims.guildId);
  if (!guild) {return null;}

  const member = await guild.members.fetch(claims.discordId).catch(() => null);
  const user = member?.user ?? (await bot.users.fetch(claims.discordId).catch(() => null));
  const summary = await loadWrapped(claims.guildId, claims.discordId, claims.year);

  const view = buildWrappedPublicView(summary, {
    agentName: member?.displayName ?? user?.displayName ?? "Agent",
    avatarUrl: member?.displayAvatarURL({ size: 256 }) ?? user?.displayAvatarURL({ size: 256 }) ?? null,
    org: guild.name,
    roleNames: summary.ranksEarned
      .map((id) => guild.roles.cache.get(id)?.name)
      .filter((name): name is string => Boolean(name)),
    partnerCount: summary.topPartners.length,
    festive: isFestiveSeason(),
  });

  const built = { view, summary, at: Date.now() };
  viewCache.set(key, built);
  prune(viewCache);
  return built;
}

function setPrivateHeaders(ctx: Context): void {
  ctx.set("X-Robots-Tag", "noindex, nofollow");
  ctx.set("Referrer-Policy", "no-referrer");
}

@Router()
export class WrappedAPI {
  @Get("/wrapped/logo.png")
  async logo(ctx: Context): Promise<void> {
    try {
      ctx.body = readFileSync(WRAPPED_LOGO_PATH);
      ctx.set("Content-Type", "image/png");
      ctx.set("Cache-Control", "public, max-age=86400");
    } catch {
      ctx.status = 404;
    }
  }

  @Get("/wrapped")
  async page(ctx: Context): Promise<void> {
    setPrivateHeaders(ctx);
    ctx.set("Content-Type", "text/html; charset=utf-8");
    let html = readFileSync("public/wrapped.html", "utf-8");

    // Fill Open Graph tags so the link unfurls with the card in Discord.
    const token = tokenFrom(ctx);
    const claims = token ? verifyWrappedShareToken(token) : null;
    let title = "S.H.I.E.L.D. Wrapped";
    let description = "A year on patrol with S.H.I.E.L.D.";
    let image = "";
    if (token && claims) {
      try {
        const built = await buildView(claims);
        if (built) {
          title = `${built.view.agent.name}'s S.H.I.E.L.D. Wrapped ${claims.year}`;
          description = wrappedPreviewDescription(built.view);
          const base = getEnv().PUBLIC_API_BASE_URL.replace(/\/$/, "");
          image = `${base}/api/wrapped/card.png?t=${encodeURIComponent(token)}`;
        }
      } catch (error) {
        loggers.bot.error("Failed to build Wrapped preview tags", error);
      }
    }
    const meta = [
      `<title>${escapeHtml(title)}</title>`,
      `<meta property="og:type" content="website" />`,
      `<meta property="og:title" content="${escapeHtml(title)}" />`,
      `<meta property="og:description" content="${escapeHtml(description)}" />`,
      `<meta name="description" content="${escapeHtml(description)}" />`,
      `<meta name="theme-color" content="#dfbd6b" />`,
      image ? `<meta property="og:image" content="${escapeHtml(image)}" />` : "",
      image ? `<meta name="twitter:card" content="summary_large_image" />` : "",
      token && claims
        ? `<meta property="og:url" content="${escapeHtml(buildWrappedShareUrl(getEnv().PUBLIC_API_BASE_URL, token))}" />`
        : "",
    ]
      .filter(Boolean)
      .join("\n    ");
    html = html.replace("<!--WRAPPED_META-->", meta);
    ctx.body = html;
  }

  @Get("/api/wrapped")
  async data(ctx: Context): Promise<void> {
    setPrivateHeaders(ctx);
    ctx.set("Cache-Control", "private, max-age=300");
    const claims = verifyWrappedShareToken(tokenFrom(ctx));
    if (!claims) {
      ctx.status = 401;
      ctx.body = { error: "This Wrapped link is invalid." };
      return;
    }
    try {
      const built = await buildView(claims);
      if (!built) {
        ctx.status = 404;
        ctx.body = { error: "This Wrapped is no longer available." };
        return;
      }
      ctx.body = built.view;
    } catch (error) {
      loggers.bot.error("Failed to serve Wrapped data", error, claims);
      ctx.status = 500;
      ctx.body = { error: "Failed to load this Wrapped." };
    }
  }

  @Get("/api/wrapped/card.png")
  async card(ctx: Context): Promise<void> {
    setPrivateHeaders(ctx);
    const token = tokenFrom(ctx);
    const claims = verifyWrappedShareToken(token);
    if (!token || !claims) {
      ctx.status = 401;
      ctx.body = { error: "This Wrapped link is invalid." };
      return;
    }
    try {
      let png = cardCache.get(token);
      if (!png || Date.now() - png.at > CACHE_TTL_MS) {
        const built = await buildView(claims);
        if (!built) {
          ctx.status = 404;
          ctx.body = { error: "This Wrapped is no longer available." };
          return;
        }
        png = {
          png: await renderWrappedCardPng(built.summary, built.view.agent.name, built.view.org),
          at: Date.now(),
        };
        cardCache.set(token, png);
        prune(cardCache);
      }
      ctx.set("Content-Type", "image/png");
      ctx.set("Cache-Control", "public, max-age=600");
      if (ctx.query.download) {
        ctx.set("Content-Disposition", `attachment; filename="shield-wrapped-${claims.year}.png"`);
      }
      ctx.body = png.png;
    } catch (error) {
      loggers.bot.error("Failed to render Wrapped card", error, claims);
      ctx.status = 500;
      ctx.body = { error: "Failed to render card." };
    }
  }
}
