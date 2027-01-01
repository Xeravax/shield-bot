import { getUserById } from "../../utility/vrchat.js";
import { prisma } from "../../main.js";
import { loggers } from "../../utility/logger.js";
import { decrypt } from "../../utility/encryption.js";
import { getEnv } from "../../config/env.js";
import type { SystemFileChanges } from "../system/systemCommit.js";
import { loadSystemParts, type SystemTarget } from "../system/systemData.js";
import crypto from "crypto";

export type SystemFile = {
  content: string;
  /** Of everything except the time, so it stays the same until something changes. */
  contentHash: string;
  /** Unix seconds: when this content first appeared. */
  generatedAt: number;
};

/**
 * Whitelist content generation and encoding
 */
export class WhitelistGeneration {
  // Guilds whose generated whitelist is temporarily forced empty (see WhitelistManager.resetAndRegenerate).
  // In-memory only: the database is never touched, and a restart clears it.
  private clearedGuilds: Set<string> = new Set();
  /** The newest v2 content per guild and target. */
  private readonly lastSystemFile = new Map<string, { contentHash: string; generatedAt: number }>();

  setCleared(guildId: string, cleared: boolean): void {
    if (cleared) {
      this.clearedGuilds.add(guildId);
    } else {
      this.clearedGuilds.delete(guildId);
    }
  }

  isCleared(guildId: string): boolean {
    return this.clearedGuilds.has(guildId);
  }

  /**
   * Get all users in the whitelist, filtered by guild
   * Optimized to reduce N+1 queries by batching username updates
   */
  async getWhitelistUsers(guildId: string): Promise<unknown[]> {
    if (this.clearedGuilds.has(guildId)) {
      return [];
    }

    // Use select to only fetch needed fields, and filter entries by guildId
    const entries = await prisma.whitelistEntry.findMany({
      where: {
        guildId: guildId,
      },
      select: {
        createdAt: true,
        user: {
          select: {
            discordId: true,
            vrchatAccounts: {
              where: {
                accountType: {
                  in: ["MAIN", "ALT"],
                },
              },
              select: {
                id: true,
                vrcUserId: true,
                vrchatUsername: true,
                accountType: true,
                usernameUpdatedAt: true,
              },
            },
          },
        },
        roleAssignments: {
          where: {
            OR: [{ expiresAt: null }, { expiresAt: { gt: new Date() } }],
            role: {
              guildId: guildId,
            },
          },
          select: {
            role: {
              select: {
                permissions: true,
              },
            },
          },
        },
      },
    });

    const usersWithCurrentNames: unknown[] = [];
    const accountsNeedingUpdate: Array<{ id: number; vrcUserId: string }> = [];

    // First pass: collect data and identify accounts needing username updates
    for (const entry of entries) {
      const validAccounts = entry.user.vrchatAccounts || [];

      if (validAccounts.length === 0) {
        continue; // Skip users without any valid VRChat accounts
      }

      // Get unique permissions from all roles (deduplicated)
      const allPermissions = new Set<string>();
      for (const assignment of entry.roleAssignments) {
        if (assignment.role.permissions) {
          // Split permissions by comma and add each one
          const permissions = assignment.role.permissions
            .split(",")
            .map((p: string) => p.trim());
          permissions.forEach((permission: string) => {
            if (permission) {allPermissions.add(permission);}
          });
        }
      }

      // Create an entry for each VRChat account
      for (const vrchatAccount of validAccounts) {
        // Check if we need to fetch username (no cache or cache is just the vrcUserId)
        if (
          !vrchatAccount.vrchatUsername ||
          vrchatAccount.vrchatUsername === vrchatAccount.vrcUserId
        ) {
          accountsNeedingUpdate.push({
            id: vrchatAccount.id,
            vrcUserId: vrchatAccount.vrcUserId,
          });
        }

        usersWithCurrentNames.push({
          discordId: entry.user.discordId,
          vrchatUsername: vrchatAccount.vrchatUsername || vrchatAccount.vrcUserId,
          roles: Array.from(allPermissions),
          roleNames: entry.roleAssignments.map(
            (assignment: { role: { permissions: unknown } }) => assignment.role.permissions,
          ),
          createdAt: entry.createdAt,
          accountType: vrchatAccount.accountType || "UNKNOWN",
          vrcUserId: vrchatAccount.vrcUserId,
        });
      }
    }

    // Batch update usernames to avoid N+1 queries
    if (accountsNeedingUpdate.length > 0) {
      const updatePromises = accountsNeedingUpdate.map(async (account) => {
        try {
          // getUserById will auto-correct if account.vrcUserId is actually a username
          const userInfo = await getUserById(account.vrcUserId);
          const userTyped = userInfo as { displayName?: string; username?: string } | null;
          const vrchatUsername =
            userTyped?.displayName ||
            userTyped?.username ||
            account.vrcUserId;

          // Refresh account data in case vrcUserId was updated by auto-correction
          const updatedAccount = await prisma.vRChatAccount.findUnique({
            where: { id: account.id },
            select: { vrcUserId: true },
          });
          
          const currentVrcUserId = updatedAccount?.vrcUserId || account.vrcUserId;

          // Update the cached username in the database
          if (vrchatUsername !== currentVrcUserId) {
            await prisma.vRChatAccount.update({
              where: { id: account.id },
              data: {
                vrchatUsername,
                usernameUpdatedAt: new Date(),
              },
            });

            // Update the username in the result array
            // Try both the original and potentially corrected vrcUserId
            const resultEntry = usersWithCurrentNames.find(
              (entry: unknown) => {
                const entryVrcUserId = (entry as { vrcUserId: string }).vrcUserId;
                return entryVrcUserId === account.vrcUserId || entryVrcUserId === currentVrcUserId;
              },
            );
            if (resultEntry) {
              (resultEntry as { vrchatUsername: string }).vrchatUsername =
                vrchatUsername;
              // Update vrcUserId in result if it was corrected
              if (currentVrcUserId !== account.vrcUserId) {
                (resultEntry as { vrcUserId: string }).vrcUserId = currentVrcUserId;
              }
            }
          }
        } catch (error) {
          // Log error but continue - we already have a fallback username
          const errorMessage = error instanceof Error ? error.message : String(error);
          loggers.bot.warn(
            `Failed to update username for vrcUserId "${account.vrcUserId}": ${errorMessage}`,
            error,
          );
        }
      });

      // Execute updates in parallel (with reasonable concurrency limit)
      // Process in batches of 10 to avoid overwhelming the API
      const batchSize = 10;
      for (let i = 0; i < updatePromises.length; i += batchSize) {
        const batch = updatePromises.slice(i, i + batchSize);
        await Promise.allSettled(batch);
      }
    }

    return usersWithCurrentNames;
  }

  /**
   * Generate raw whitelist content, filtered by guild
   */
  async generateWhitelistContent(guildId: string): Promise<string> {
    const users = await this.getWhitelistUsers(guildId);

    if (users.length === 0) {
      return "";
    }

    return users
      .map((user) => {
        const userEntry = user as { roles?: string[]; vrchatUsername?: string };
        const roles = (userEntry.roles || []).join(":"); // Use colon separator for roles
        return `${userEntry.vrchatUsername || ""},${roles}`; // Use comma separator between username and roles
      })
      .join("\n");
  }

  /**
   * Build the v2 JSON user map: display name -> sorted, de-duplicated permissions.
   * JSON avoids the "name,roles" format breaking on commas in display names.
   */
  async generateWhitelistUsersJson(guildId: string): Promise<Record<string, string[]>> {
    const users = await this.getWhitelistUsers(guildId);
    // A Map: names are typed by people, and in a plain object "constructor" would already be there.
    const map = new Map<string, Set<string>>();
    for (const user of users) {
      const entry = user as { roles?: string[]; vrchatUsername?: string };
      const name = (entry.vrchatUsername || "").trim();
      if (!name) {continue;}
      const set = map.get(name) ?? new Set<string>();
      map.set(name, set);
      for (const role of entry.roles || []) {
        const r = role.trim().toLowerCase();
        if (r) {set.add(r);}
      }
    }
    return Object.fromEntries(
      [...map].sort(([a], [b]) => (a < b ? -1 : 1)).map(([name, permissions]) => [name, [...permissions].sort()]),
    );
  }

  /** The v2 file as worlds load it: in the same XOR + checksum + Base64 envelope as v1. */
  async generateEncodedWhitelistV2(
    guildId: string,
    now: Date = new Date(),
    target: SystemTarget = "api",
    changes: SystemFileChanges = {},
  ): Promise<{ encoded: string } & Omit<SystemFile, "content">> {
    const { content, contentHash, generatedAt } = await this.generateWhitelistContentV2(guildId, now, target, changes);
    return { encoded: await this.xorEncode(content, guildId), contentHash, generatedAt };
  }

  /**
   * The v2 file in plain text, with everything the station reads:
   *   {"v":2,"generatedAt":<unix seconds>,"users":{"Name":["perm"]},
   *    "members":…,"posters":…,"leaderboard":…,"gallery":…,"events":…,"phantom":…}
   * "users" is always there, and other worlds read only that. The other parts (SystemParts) can be missing.
   * generatedAt says when this content first appeared, not when it was asked for: worlds refuse a file that is older
   * than the one they have. Never hand this text out without the envelope, except to the bot owner.
   */
  async generateWhitelistContentV2(
    guildId: string,
    now: Date = new Date(),
    target: SystemTarget = "api",
    changes: SystemFileChanges = {},
  ): Promise<SystemFile> {
    const [users, parts] = await Promise.all([
      this.generateWhitelistUsersJson(guildId),
      loadSystemParts(guildId, target, changes),
    ]);
    if (this.isCleared(guildId)) {
      parts.members = { month: "", roles: [], colors: [], list: {} };
    }
    const lists = JSON.stringify({ users, ...parts }).slice(1);
    const contentHash = crypto.createHash("sha256").update(lists).digest("hex");
    const key = `${guildId}:${target}`;
    const last = this.lastSystemFile.get(key);
    const generatedAt = last?.contentHash === contentHash ? last.generatedAt : Math.floor(now.getTime() / 1000);
    // Anyone can ask for any server; only remember the ones the bot is in, which are those with other parts.
    if (Object.keys(parts).length > 0) {
      this.lastSystemFile.set(key, { contentHash, generatedAt });
    }
    return { content: `{"v":2,"generatedAt":${generatedAt},${lists}`, contentHash, generatedAt };
  }

  /**
   * Generate encoded whitelist for PowerShell consumption, filtered by guild
   */
  async generateEncodedWhitelist(guildId: string): Promise<string> {
    const content = await this.generateWhitelistContent(guildId);
    return await this.xorEncode(content, guildId);
  }

  /**
   * XOR encode the content using the configured key (matching PowerShell script)
   * Reads key from database (if guildId provided) or falls back to environment variable
   * @throws Error if no XOR key is configured
   */
  async xorEncode(content: string, guildId?: string): Promise<string> {
    let xorKey: string | null = null;

    // Try to get key from database if guildId is provided
    if (guildId) {
      const settings = await prisma.guildSettings.findUnique({
        where: { guildId },
        select: { whitelistXorKey: true },
      });
      if (settings?.whitelistXorKey) {
        // Decrypt the key if it's encrypted
        const encryptionKey = getEnv().ENCRYPTION_KEY;
        if (encryptionKey) {
          try {
            xorKey = await decrypt(settings.whitelistXorKey, encryptionKey);
          } catch (error) {
            // If decryption fails, assume it's plaintext (backward compatibility)
            loggers.bot.warn("Failed to decrypt XOR key, assuming plaintext", error);
            xorKey = settings.whitelistXorKey;
          }
        } else {
          xorKey = settings.whitelistXorKey;
        }
      }
    }

    // Fall back to environment variable
    if (!xorKey) {
      xorKey = process.env.WHITELIST_XOR_KEY || null;
    }

    // Fail-safe: throw error if no key is configured
    if (!xorKey) {
      const errorMessage = guildId
        ? `whitelist XOR key not configured for guild ${guildId} and WHITELIST_XOR_KEY environment variable is missing`
        : "WHITELIST_XOR_KEY environment variable is not set";
      loggers.bot.error(errorMessage);
      throw new Error(errorMessage);
    }

    // Normalize line endings to LF only (\n), but KEEP them
    const normalizedContent = content.replace(/\r\n/g, "\n").trim();

    // Calculate checksum (over the UTF-8 bytes of the full text including newlines)
    const contentBytesForChecksum = Buffer.from(normalizedContent, "utf8");
    let checksum = 0;
    for (const byte of contentBytesForChecksum) {
      checksum += byte;
    }

    const contentWithChecksum = `${normalizedContent}|${checksum}`;

    // Convert to UTF-8 bytes
    const contentBytes = Buffer.from(contentWithChecksum, "utf8");
    const keyBytes = Buffer.from(xorKey, "utf8");

    if (keyBytes.length === 0) {
      throw new Error("XOR key cannot be empty");
    }

    // XOR encryption
    const xoredBytes = Buffer.alloc(contentBytes.length);
    for (let i = 0; i < contentBytes.length; i++) {
      xoredBytes[i] = contentBytes[i] ^ keyBytes[i % keyBytes.length];
    }

    // Base64 encode
    return xoredBytes.toString("base64");
  }
}

