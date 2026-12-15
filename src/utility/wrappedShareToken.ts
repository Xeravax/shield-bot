import { createHmac, timingSafeEqual } from "node:crypto";
import { getEnv } from "../config/env.js";
import { getUserExportSigningSecret } from "./userExportToken.js";

/**
 * Signed, non-expiring share token for a public S.H.I.E.L.D. Wrapped page.
 * Format: w1.<discordId>.<guildId>.<year>.<hmac>
 * Only the owner can mint one (via the Wrapped "Web link"/"Share" buttons).
 */
const TOKEN_VERSION = "w1";
const SNOWFLAKE_RE = /^\d{17,20}$/;
const YEAR_RE = /^\d{4}$/;

export type WrappedShareClaims = {
  discordId: string;
  guildId: string;
  year: number;
};

function sign(payload: string, secret: string): string {
  // Domain-separate from export tokens that share the same secret.
  return createHmac("sha256", secret).update(`wrapped:${payload}`).digest("base64url");
}

export function createWrappedShareToken(
  claims: WrappedShareClaims,
  secret: string = getUserExportSigningSecret(),
): string {
  if (!SNOWFLAKE_RE.test(claims.discordId) || !SNOWFLAKE_RE.test(claims.guildId)) {
    throw new Error("Invalid Discord id");
  }
  if (!YEAR_RE.test(String(claims.year))) {
    throw new Error("Invalid year");
  }
  const payload = `${TOKEN_VERSION}.${claims.discordId}.${claims.guildId}.${claims.year}`;
  return `${payload}.${sign(payload, secret)}`;
}

export function verifyWrappedShareToken(
  token: unknown,
  secret: string = getUserExportSigningSecret(),
): WrappedShareClaims | null {
  if (typeof token !== "string" || token.length > 200) {
    return null;
  }
  const parts = token.split(".");
  if (parts.length !== 5) {
    return null;
  }
  const [version, discordId, guildId, yearRaw, mac] = parts;
  if (
    version !== TOKEN_VERSION ||
    !SNOWFLAKE_RE.test(discordId) ||
    !SNOWFLAKE_RE.test(guildId) ||
    !YEAR_RE.test(yearRaw) ||
    !mac
  ) {
    return null;
  }
  const expected = Buffer.from(sign(`${version}.${discordId}.${guildId}.${yearRaw}`, secret));
  const actual = Buffer.from(mac);
  if (expected.length !== actual.length || !timingSafeEqual(expected, actual)) {
    return null;
  }
  return { discordId, guildId, year: Number(yearRaw) };
}

export function buildWrappedShareUrl(baseUrl: string, token: string): string {
  return `${baseUrl.replace(/\/$/, "")}/wrapped?t=${encodeURIComponent(token)}`;
}

export function getWrappedShareUrl(claims: WrappedShareClaims): string {
  return buildWrappedShareUrl(getEnv().PUBLIC_API_BASE_URL, createWrappedShareToken(claims));
}
