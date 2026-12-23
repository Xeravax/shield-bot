import { prisma } from "../../main.js";
import { decrypt } from "../../utility/encryption.js";
import { getEnv } from "../../config/env.js";
import { loggers } from "../../utility/logger.js";
import { purgeCloudflareCache } from "../../utility/cloudflare/purgeCache.js";

/** "whitelist.txt" -> "whitelist.v2.txt"; a path without an extension gets ".v2" appended. */
function toV2Path(path: string): string {
  const slash = path.lastIndexOf("/");
  const dot = path.lastIndexOf(".");
  return dot > slash + 1 ? `${path.slice(0, dot)}.v2${path.slice(dot)}` : `${path}.v2`;
}

/**
 * GitHub publishing operations for whitelist
 */
export class GitHubPublisher {
  /**
   * Get GitHub settings for a guild, falling back to environment variables
   */
  private async getGitHubSettings(guildId?: string): Promise<{
    token: string;
    owner: string;
    repo: string;
    branch: string;
    encodedFilePath: string;
    decodedFilePath: string;
    encodedV2FilePath: string;
    decodedV2FilePath: string;
  }> {
    // v2 paths: env override, else the v1 path with ".v2" before the extension.
    const v2Paths = (encoded: string, decoded: string) => ({
      encodedV2FilePath: process.env.GITHUB_REPO_ENCODED_V2_FILE_PATH || toV2Path(encoded),
      decodedV2FilePath: process.env.GITHUB_REPO_DECODED_V2_FILE_PATH || toV2Path(decoded),
    });

    // Try to get settings from database if guildId is provided
    if (guildId) {
      const settings = await prisma.guildSettings.findUnique({
        where: { guildId },
      });

      if (
        settings?.whitelistGitHubToken &&
        settings?.whitelistGitHubOwner &&
        settings?.whitelistGitHubRepo
      ) {
        // Decrypt the token if it's encrypted
        const encryptionKey = getEnv().ENCRYPTION_KEY;
        let decryptedToken = settings.whitelistGitHubToken;
        if (encryptionKey) {
          try {
            decryptedToken = await decrypt(settings.whitelistGitHubToken, encryptionKey);
          } catch (error) {
            // If decryption fails, assume it's plaintext (backward compatibility)
            // Note: We'll log this but continue with the plaintext value
            // In production, you may want to handle this differently
            loggers.bot.warn("Failed to decrypt GitHub token, assuming plaintext", error);
          }
        }

        return {
          token: decryptedToken,
          owner: settings.whitelistGitHubOwner,
          repo: settings.whitelistGitHubRepo,
          branch: settings.whitelistGitHubBranch || "main",
          encodedFilePath: settings.whitelistGitHubEncodedPath || "whitelist.encoded.txt",
          decodedFilePath: settings.whitelistGitHubDecodedPath || "whitelist.txt",
          ...v2Paths(
            settings.whitelistGitHubEncodedPath || "whitelist.encoded.txt",
            settings.whitelistGitHubDecodedPath || "whitelist.txt",
          ),
        };
      }
    }

    // Fall back to environment variables
    const token = process.env.GITHUB_TOKEN;
    const owner = process.env.GITHUB_REPO_OWNER;
    const repo = process.env.GITHUB_REPO_NAME;
    const branch = process.env.GITHUB_REPO_BRANCH || "main";
    const encodedFilePath =
      process.env.GITHUB_REPO_ENCODED_FILE_PATH || "whitelist.encoded.txt";
    const decodedFilePath =
      process.env.GITHUB_REPO_DECODED_FILE_PATH || "whitelist.txt";

    if (!token) {
      throw new Error("GITHUB_TOKEN not configured (neither in database nor environment)");
    }
    if (!owner) {
      throw new Error("GITHUB_REPO_OWNER not configured (neither in database nor environment)");
    }
    if (!repo) {
      throw new Error("GITHUB_REPO_NAME not configured (neither in database nor environment)");
    }

    return {
      token,
      owner,
      repo,
      branch,
      encodedFilePath,
      decodedFilePath,
      ...v2Paths(encodedFilePath, decodedFilePath),
    };
  }

  /**
   * Update a GitHub repository with BOTH encoded and decoded whitelist files in a single commit.
   * Uses the low-level Git data API per the provided guide.
   * Reads settings from database (if guildId provided) or falls back to environment variables.
   */
  async updateRepositoryWithWhitelist(
    encodedData: string,
    decodedData: string,
    commitMessage?: string,
    guildId?: string,
    v2?: { encodedData: string; decodedData: string },
  ): Promise<{
    updated: boolean;
    commitSha?: string;
    paths?: string[];
    branch?: string;
  }> {
    const {
      token,
      owner,
      repo,
      branch,
      encodedFilePath,
      decodedFilePath,
      encodedV2FilePath,
      decodedV2FilePath,
    } = await this.getGitHubSettings(guildId);

    const apiBase = `https://api.github.com`;

    const gh = async (path: string, init?: RequestInit) => {
      const res = await fetch(`${apiBase}${path}`, {
        ...init,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          ...(init?.headers || {}),
        },
      } as RequestInit);
      if (!res.ok) {
        const text = await res.text();
        throw new Error(
          `GitHub API error ${res.status} ${res.statusText}: ${text}`,
        );
      }
      return res.json();
    };

    // Step 1: Get latest commit on branch
    const ref = await gh(`/repos/${owner}/${repo}/git/refs/heads/${branch}`);
    const latestCommitSha = (ref as { object?: { sha?: string } })?.object?.sha;
    if (!latestCommitSha)
      {throw new Error("Failed to resolve latest commit sha");}

    // Step 2: Get base tree of that commit
    const latestCommit = await gh(
      `/repos/${owner}/${repo}/git/commits/${latestCommitSha}`,
    );
    const baseTreeSha = (latestCommit as { tree?: { sha?: string } })?.tree?.sha;
    if (!baseTreeSha) {throw new Error("Failed to resolve base tree sha");}

    // Step 3: Create blobs for every file (v1 encoded/decoded, plus v2 when provided)
    const files: Array<{ path: string; content: string }> = [
      { path: encodedFilePath, content: encodedData },
      { path: decodedFilePath, content: decodedData },
    ];
    if (v2) {
      files.push(
        { path: encodedV2FilePath, content: v2.encodedData },
        { path: decodedV2FilePath, content: v2.decodedData },
      );
    }
    const blobs = await Promise.all(
      files.map(async (file) => {
        const blob = await gh(`/repos/${owner}/${repo}/git/blobs`, {
          method: "POST",
          body: JSON.stringify({ content: file.content, encoding: "utf-8" }),
        });
        const sha = (blob as { sha?: string })?.sha;
        if (!sha) {throw new Error(`Failed to create blob for ${file.path}`);}
        return { path: file.path, sha };
      }),
    );

    // Step 4: Create a new tree with all updated files
    const newTree = await gh(`/repos/${owner}/${repo}/git/trees`, {
      method: "POST",
      body: JSON.stringify({
        base_tree: baseTreeSha,
        tree: blobs.map(({ path, sha }) => ({
          path,
          mode: "100644",
          type: "blob",
          sha,
        })),
      }),
    });
    const newTreeSha = (newTree as { sha?: string })?.sha;
    if (!newTreeSha) {throw new Error("Failed to create new tree");}

    // Step 5: Create a new commit
    const message =
      commitMessage?.trim() && commitMessage.length > 0
        ? commitMessage
        : `chore(whitelist): update encoded (${encodedFilePath}) and decoded (${decodedFilePath}) at ${new Date().toISOString()}`;

    // Optional author/committer identity
    const authorName = process.env.GIT_AUTHOR_NAME || undefined;
    const authorEmail = process.env.GIT_AUTHOR_EMAIL || undefined;
    const committerName = process.env.GIT_COMMITTER_NAME || authorName;
    const committerEmail = process.env.GIT_COMMITTER_EMAIL || authorEmail;
    const nowIso = new Date().toISOString();

    const author =
      authorName && authorEmail
        ? { name: authorName, email: authorEmail, date: nowIso }
        : undefined;
    const committer =
      committerName && committerEmail
        ? { name: committerName, email: committerEmail, date: nowIso }
        : undefined;

    const commitBody: {
      message: string;
      tree: string;
      parents: string[];
      author?: { name: string; email: string; date: string };
      committer?: { name: string; email: string; date: string };
    } = {
      message,
      tree: newTreeSha,
      parents: [latestCommitSha],
    };
    if (author) {
      commitBody.author = author;
    }
    if (committer) {
      commitBody.committer = committer;
    }

    const newCommit = await gh(`/repos/${owner}/${repo}/git/commits`, {
      method: "POST",
      body: JSON.stringify(commitBody),
    });
    const newCommitSha = (newCommit as { sha?: string })?.sha;
    if (!newCommitSha) {throw new Error("Failed to create new commit");}

    // Step 6: Update branch reference
    await gh(`/repos/${owner}/${repo}/git/refs/heads/${branch}`, {
      method: "PATCH",
      body: JSON.stringify({ sha: newCommitSha, force: false }),
    });

    return {
      updated: true,
      commitSha: newCommitSha,
      paths: files.map((f) => f.path),
      branch,
    };
  }

  /**
   * Get VRChat usernames with a specific whitelist permission.
   */
  private async getUsernamesByPermission(
    permission: string,
    guildId: string,
  ): Promise<string[]> {
    try {
      const entries = await prisma.whitelistEntry.findMany({
        where: {
          guildId: guildId,
        },
        select: {
          user: {
            select: {
              vrchatAccounts: {
                where: {
                  accountType: {
                    in: ["MAIN", "ALT"],
                  },
                },
                select: {
                  vrchatUsername: true,
                  accountType: true,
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

      const usernames = new Set<string>();

      for (const entry of entries) {
        // Check if user has the requested permission
        let hasPermission = false;
        for (const assignment of entry.roleAssignments) {
          if (assignment.role.permissions) {
            const permissions = assignment.role.permissions
              .split(",")
              .map((p: string) => p.trim());
            if (permissions.includes(permission)) {
              hasPermission = true;
              break;
            }
          }
        }

        if (hasPermission && entry.user.vrchatAccounts && entry.user.vrchatAccounts.length > 0) {
          // Prefer MAIN account, then ALT
          const accountTypes = ["MAIN", "ALT"];
          let selectedAccount = null;
          for (const accountType of accountTypes) {
            selectedAccount = entry.user.vrchatAccounts.find(
              (acc) => acc.accountType === accountType,
            );
            if (selectedAccount) {
              break;
            }
          }
          // Fallback to first account if no match found
          if (!selectedAccount) {
            selectedAccount = entry.user.vrchatAccounts[0];
          }
          if (selectedAccount?.vrchatUsername) {
            usernames.add(selectedAccount.vrchatUsername);
          }
        }
      }

      return Array.from(usernames).sort();
    } catch (error) {
      console.error(`Error getting users by permission ${permission}:`, error);
      return [];
    }
  }

  /**
   * Get usernames for a rooftop tier, checking multiple permission aliases.
   */
  private async getRooftopTierUsernames(
    permissions: string[],
    guildId: string,
  ): Promise<string[]> {
    const usernames = new Set<string>();
    for (const permission of permissions) {
      const tierUsers = await this.getUsernamesByPermission(permission, guildId);
      for (const username of tierUsers) {
        usernames.add(username);
      }
    }
    return Array.from(usernames).sort();
  }

  /**
   * Build the combined VIPSystem role list JSON.
   * @see VIPSystem "Combined Role List URL" (Use Combined Endpoint)
   */
  private buildCombinedRoleListJson(guildId: string): Promise<string> {
    return Promise.all([
      this.getRooftopTierUsernames(
        ["rooftop_staffplus", "rooftop_bouncer"],
        guildId,
      ),
      this.getRooftopTierUsernames(["rooftop_staff"], guildId),
      this.getRooftopTierUsernames(["rooftop_vipplus"], guildId),
      this.getRooftopTierUsernames(["rooftop_vip"], guildId),
      this.getRooftopTierUsernames(["rooftop_dj"], guildId),
    ]).then(([staffplus, staff, vipplus, vip, dj]) =>
      JSON.stringify({ staffplus, staff, vipplus, vip, dj }, null, 1),
    );
  }

  /**
   * Generate all rooftop files content
   */
  async generateRooftopFiles(guildId: string): Promise<{
    announcement: string;
    permissionsJson: string;
    announcements: string;
    spinthebottle: string;
  }> {
    const [announcementUsernames, permissionsJson, announcements, spinthebottle] =
      await Promise.all([
        this.getUsernamesByPermission("rooftop_announce", guildId),
        this.buildCombinedRoleListJson(guildId),
        (async () => {
          try {
            const announcements = await prisma.announcement.findMany({
              orderBy: {
                createdAt: "asc",
              },
              select: {
                content: true,
              },
            });
            return announcements.map((announcement) => announcement.content).join("\n");
          } catch (error) {
            console.error("Error getting announcements:", error);
            return "";
          }
        })(),
        (async () => {
          try {
            const responses = await prisma.spinTheBottleResponse.findMany({
              orderBy: {
                createdAt: "asc",
              },
              select: {
                content: true,
              },
            });
            return responses.map((response) => response.content).join("\n");
          } catch (error) {
            console.error("Error getting spin the bottle responses:", error);
            return "";
          }
        })(),
      ]);

    return {
      announcement: announcementUsernames.join("\n"),
      permissionsJson,
      announcements,
      spinthebottle,
    };
  }

  /**
   * Update GitHub repository with all rooftop files in a single commit.
   * Reads settings from database (if guildId provided) or falls back to environment variables.
   */
  async updateRepositoryWithRooftopFiles(
    guildId: string,
    commitMessage?: string,
  ): Promise<{
    updated: boolean;
    commitSha?: string;
    paths?: string[];
    branch?: string;
  }> {
    const { token, owner, repo, branch } = await this.getGitHubSettings(guildId);

    const apiBase = `https://api.github.com`;

    const gh = async (path: string, init?: RequestInit) => {
      const res = await fetch(`${apiBase}${path}`, {
        ...init,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          ...(init?.headers || {}),
        },
      } as RequestInit);
      if (!res.ok) {
        const text = await res.text();
        throw new Error(
          `GitHub API error ${res.status} ${res.statusText}: ${text}`,
        );
      }
      return res.json();
    };

    // Generate all rooftop file contents
    const files = await this.generateRooftopFiles(guildId);

    // Step 1: Get latest commit on branch
    const ref = await gh(`/repos/${owner}/${repo}/git/refs/heads/${branch}`);
    const latestCommitSha = (ref as { object?: { sha?: string } })?.object?.sha;
    if (!latestCommitSha)
      {throw new Error("Failed to resolve latest commit sha");}

    // Step 2: Get base tree of that commit
    const latestCommit = await gh(
      `/repos/${owner}/${repo}/git/commits/${latestCommitSha}`,
    );
    const baseTreeSha = (latestCommit as { tree?: { sha?: string } })?.tree?.sha;
    if (!baseTreeSha) {throw new Error("Failed to resolve base tree sha");}

    // Step 3: Create blobs for all files
    const fileData = [
      { path: "rooftop/permissions.json", content: files.permissionsJson },
      { path: "rooftop/announcement.txt", content: files.announcement },
      { path: "rooftop/announcements.txt", content: files.announcements },
      { path: "rooftop/spinthebottle.txt", content: files.spinthebottle },
    ];

    const blobShas = await Promise.all(
      fileData.map((file) =>
        gh(`/repos/${owner}/${repo}/git/blobs`, {
          method: "POST",
          body: JSON.stringify({ content: file.content, encoding: "utf-8" }),
        }).then((blob) => {
          const sha = (blob as { sha?: string })?.sha;
          if (!sha) {throw new Error(`Failed to create blob for ${file.path}`);}
          return { path: file.path, sha };
        }),
      ),
    );

    // Step 4: Create a new tree with all updated files
    const newTree = await gh(`/repos/${owner}/${repo}/git/trees`, {
      method: "POST",
      body: JSON.stringify({
        base_tree: baseTreeSha,
        tree: blobShas.map(({ path, sha }) => ({
          path,
          mode: "100644",
          type: "blob",
          sha,
        })),
      }),
    });
    const newTreeSha = (newTree as { sha?: string })?.sha;
    if (!newTreeSha) {throw new Error("Failed to create new tree");}

    // Step 5: Create a new commit
    const message =
      commitMessage?.trim() && commitMessage.length > 0
        ? commitMessage
        : `chore(rooftop): update rooftop files at ${new Date().toISOString()}`;

    // Optional author/committer identity
    const authorName = process.env.GIT_AUTHOR_NAME || undefined;
    const authorEmail = process.env.GIT_AUTHOR_EMAIL || undefined;
    const committerName = process.env.GIT_COMMITTER_NAME || authorName;
    const committerEmail = process.env.GIT_COMMITTER_EMAIL || authorEmail;
    const nowIso = new Date().toISOString();

    const author =
      authorName && authorEmail
        ? { name: authorName, email: authorEmail, date: nowIso }
        : undefined;
    const committer =
      committerName && committerEmail
        ? { name: committerName, email: committerEmail, date: nowIso }
        : undefined;

    const commitBody: {
      message: string;
      tree: string;
      parents: string[];
      author?: { name: string; email: string; date: string };
      committer?: { name: string; email: string; date: string };
    } = {
      message,
      tree: newTreeSha,
      parents: [latestCommitSha],
    };
    if (author) {
      commitBody.author = author;
    }
    if (committer) {
      commitBody.committer = committer;
    }

    const newCommit = await gh(`/repos/${owner}/${repo}/git/commits`, {
      method: "POST",
      body: JSON.stringify(commitBody),
    });
    const newCommitSha = (newCommit as { sha?: string })?.sha;
    if (!newCommitSha) {throw new Error("Failed to create new commit");}

    // Step 6: Update branch reference
    await gh(`/repos/${owner}/${repo}/git/refs/heads/${branch}`, {
      method: "PATCH",
      body: JSON.stringify({ sha: newCommitSha, force: false }),
    });

    const zoneId = process.env.CLOUDFLARE_ZONE_ID ?? "";
    const apiToken = process.env.CLOUDFLARE_API_TOKEN ?? "";
    if (zoneId && apiToken) {
      try {
        await purgeCloudflareCache(zoneId, apiToken, [
          `https://api.vrcshield.com/api/vrchat/${guildId}/rooftop/permissions`,
        ]);
        loggers.bot.info(`Purged Cloudflare cache for rooftop permissions (guild ${guildId})`);
      } catch (err) {
        loggers.bot.warn("Cloudflare purge failed for rooftop permissions", err);
      }
    }

    return {
      updated: true,
      commitSha: newCommitSha,
      paths: fileData.map((f) => f.path),
      branch,
    };
  }

  /**
   * Resolve GitHub owner/repo/branch used for poster Pages URLs.
   * Same credentials as whitelist/rooftop (env or guild DB overrides).
   */
  async getPosterRepoSettings(guildId?: string): Promise<{
    owner: string;
    repo: string;
    branch: string;
  }> {
    const { owner, repo, branch } = await this.getGitHubSettings(guildId);
    return { owner, repo, branch };
  }

  /**
   * Commit one small text file, unless the published version is already the same.
   * A single request does the commit, so it cannot leave anything half done; when someone else commits at the same
   * moment GitHub answers 409 and the caller can simply try again later.
   */
  async updateFileIfChanged(options: {
    guildId?: string;
    path: string;
    content: string;
    /** Compares with the published text. Default: exactly equal. */
    isSame?: (published: string) => boolean;
    commitMessage: string;
  }): Promise<{ updated: boolean }> {
    const { token, owner, repo, branch } = await this.getGitHubSettings(options.guildId);
    const url = `https://api.github.com/repos/${owner}/${repo}/contents/${options.path}`;
    const headers = {
      Accept: "application/vnd.github+json",
      Authorization: `Bearer ${token}`,
      "X-GitHub-Api-Version": "2022-11-28",
      "Content-Type": "application/json",
    };

    const current = await fetch(`${url}?ref=${encodeURIComponent(branch)}`, { headers });
    let sha: string | undefined;
    if (current.ok) {
      const file = (await current.json()) as { sha?: string; content?: string };
      sha = file.sha;
      const published = Buffer.from(file.content ?? "", "base64").toString("utf-8");
      if (options.isSame ? options.isSame(published) : published === options.content) {
        return { updated: false };
      }
    } else if (current.status !== 404) {
      throw new Error(`GitHub API error ${current.status} ${current.statusText}: ${await current.text()}`);
    }

    const name = process.env.GIT_AUTHOR_NAME;
    const email = process.env.GIT_AUTHOR_EMAIL;
    const result = await fetch(url, {
      method: "PUT",
      headers,
      body: JSON.stringify({
        message: options.commitMessage,
        content: Buffer.from(options.content, "utf-8").toString("base64"),
        branch,
        ...(sha ? { sha } : {}),
        ...(name && email ? { author: { name, email }, committer: { name, email } } : {}),
      }),
    });
    if (!result.ok) {
      throw new Error(`GitHub API error ${result.status} ${result.statusText}: ${await result.text()}`);
    }
    return { updated: true };
  }

  /**
   * Commit station/poster.json and optionally a framed JPEG for a slot.
   * JPEG bytes are stored only on GitHub Pages — never in the API/DB.
   */
  async updateRepositoryWithPosterFiles(
    options: {
      guildId?: string;
      /** station/poster.json contents. Omit to publish only an image (e.g. the JOTM picture). */
      posterJson?: string;
      /** Filename under station/posters/ (e.g. FRAME_3.jpg). */
      imageFile?: string;
      jpegBytes?: Buffer;
      /** Extra filenames that receive the same JPEG (legacy named files for old world uploads). */
      extraImageFiles?: string[];
      /** Copy existing files inside station/posters/ (re-uses the blob; nothing is re-uploaded). */
      copies?: Array<{ from: string; to: string }>;
      ensureNoJekyll?: boolean;
      commitMessage?: string;
    },
  ): Promise<{
    updated: boolean;
    commitSha?: string;
    paths?: string[];
    branch?: string;
    owner: string;
    repo: string;
  }> {
    const { token, owner, repo, branch } = await this.getGitHubSettings(
      options.guildId,
    );

    const apiBase = `https://api.github.com`;

    const gh = async (path: string, init?: RequestInit) => {
      const res = await fetch(`${apiBase}${path}`, {
        ...init,
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
          "Content-Type": "application/json",
          ...(init?.headers || {}),
        },
      } as RequestInit);
      if (!res.ok) {
        const text = await res.text();
        throw new Error(
          `GitHub API error ${res.status} ${res.statusText}: ${text}`,
        );
      }
      return res.json();
    };

    const ghOptional = async (path: string) => {
      const res = await fetch(`${apiBase}${path}`, {
        headers: {
          Accept: "application/vnd.github+json",
          Authorization: `Bearer ${token}`,
          "X-GitHub-Api-Version": "2022-11-28",
        },
      });
      if (res.status === 404) {
        return null;
      }
      if (!res.ok) {
        const text = await res.text();
        throw new Error(
          `GitHub API error ${res.status} ${res.statusText}: ${text}`,
        );
      }
      return res.json();
    };

    const ref = await gh(`/repos/${owner}/${repo}/git/refs/heads/${branch}`);
    const latestCommitSha = (ref as { object?: { sha?: string } })?.object?.sha;
    if (!latestCommitSha) {
      throw new Error("Failed to resolve latest commit sha");
    }

    const latestCommit = await gh(
      `/repos/${owner}/${repo}/git/commits/${latestCommitSha}`,
    );
    const baseTreeSha = (latestCommit as { tree?: { sha?: string } })?.tree?.sha;
    if (!baseTreeSha) {
      throw new Error("Failed to resolve base tree sha");
    }

    type FileEntry =
      | { path: string; content: string; encoding: "utf-8" }
      | { path: string; content: string; encoding: "base64" };

    const fileData: FileEntry[] = [];
    if (options.posterJson !== undefined) {
      fileData.push({
        path: "station/poster.json",
        content: options.posterJson,
        encoding: "utf-8",
      });
    }

    if (options.jpegBytes && options.imageFile) {
      const base64 = options.jpegBytes.toString("base64");
      for (const name of [options.imageFile, ...(options.extraImageFiles ?? [])]) {
        fileData.push({
          path: `station/posters/${name}`,
          content: base64,
          encoding: "base64",
        });
      }
    }

    // Copies point the new path at the existing blob: one tree entry, no upload.
    const copyEntries: Array<{ path: string; sha: string }> = [];
    for (const copy of options.copies ?? []) {
      const source = await ghOptional(
        `/repos/${owner}/${repo}/contents/station/posters/${encodeURIComponent(copy.from)}?ref=${encodeURIComponent(branch)}`,
      );
      const sha = (source as { sha?: string } | null)?.sha;
      if (!sha) {
        throw new Error(`Cannot copy station/posters/${copy.from}: not found in ${owner}/${repo}@${branch}`);
      }
      copyEntries.push({ path: `station/posters/${copy.to}`, sha });
    }

    if (fileData.length === 0 && copyEntries.length === 0) {
      throw new Error("Nothing to publish: neither poster.json nor an image was given");
    }

    if (options.ensureNoJekyll !== false) {
      const existing = await ghOptional(
        `/repos/${owner}/${repo}/contents/.nojekyll?ref=${encodeURIComponent(branch)}`,
      );
      if (!existing) {
        fileData.push({
          path: ".nojekyll",
          content: "",
          encoding: "utf-8",
        });
      }
    }

    const blobShas = await Promise.all(
      fileData.map((file) =>
        gh(`/repos/${owner}/${repo}/git/blobs`, {
          method: "POST",
          body: JSON.stringify({
            content: file.content,
            encoding: file.encoding,
          }),
        }).then((blob) => {
          const sha = (blob as { sha?: string })?.sha;
          if (!sha) {
            throw new Error(`Failed to create blob for ${file.path}`);
          }
          return { path: file.path, sha };
        }),
      ),
    );

    const newTree = await gh(`/repos/${owner}/${repo}/git/trees`, {
      method: "POST",
      body: JSON.stringify({
        base_tree: baseTreeSha,
        tree: [...blobShas, ...copyEntries].map(({ path, sha }) => ({
          path,
          mode: "100644",
          type: "blob",
          sha,
        })),
      }),
    });
    const newTreeSha = (newTree as { sha?: string })?.sha;
    if (!newTreeSha) {
      throw new Error("Failed to create new tree");
    }

    const message =
      options.commitMessage?.trim() && options.commitMessage.length > 0
        ? options.commitMessage
        : `chore(posters): update station posters at ${new Date().toISOString()}`;

    const authorName = process.env.GIT_AUTHOR_NAME || undefined;
    const authorEmail = process.env.GIT_AUTHOR_EMAIL || undefined;
    const committerName = process.env.GIT_COMMITTER_NAME || authorName;
    const committerEmail = process.env.GIT_COMMITTER_EMAIL || authorEmail;
    const nowIso = new Date().toISOString();

    const author =
      authorName && authorEmail
        ? { name: authorName, email: authorEmail, date: nowIso }
        : undefined;
    const committer =
      committerName && committerEmail
        ? { name: committerName, email: committerEmail, date: nowIso }
        : undefined;

    const commitBody: {
      message: string;
      tree: string;
      parents: string[];
      author?: { name: string; email: string; date: string };
      committer?: { name: string; email: string; date: string };
    } = {
      message,
      tree: newTreeSha,
      parents: [latestCommitSha],
    };
    if (author) {
      commitBody.author = author;
    }
    if (committer) {
      commitBody.committer = committer;
    }

    const newCommit = await gh(`/repos/${owner}/${repo}/git/commits`, {
      method: "POST",
      body: JSON.stringify(commitBody),
    });
    const newCommitSha = (newCommit as { sha?: string })?.sha;
    if (!newCommitSha) {
      throw new Error("Failed to create new commit");
    }

    await gh(`/repos/${owner}/${repo}/git/refs/heads/${branch}`, {
      method: "PATCH",
      body: JSON.stringify({ sha: newCommitSha, force: false }),
    });

    const zoneId = process.env.CLOUDFLARE_ZONE_ID ?? "";
    const apiToken = process.env.CLOUDFLARE_API_TOKEN ?? "";
    // Only poster.json goes through the API/Cloudflare; images are served by GitHub Pages.
    if (zoneId && apiToken && options.guildId && options.posterJson !== undefined) {
      try {
        const apiBaseUrl = getEnv().PUBLIC_API_BASE_URL.replace(/\/$/, "");
        await purgeCloudflareCache(zoneId, apiToken, [
          `${apiBaseUrl}/api/vrchat/${options.guildId}/posters.json`,
        ]);
        loggers.bot.info(
          `Purged Cloudflare cache for posters.json (guild ${options.guildId})`,
        );
      } catch (err) {
        loggers.bot.warn("Cloudflare purge failed for posters.json", err);
      }
    }

    return {
      updated: true,
      commitSha: newCommitSha,
      paths: fileData.map((f) => f.path),
      branch,
      owner,
      repo,
    };
  }
}

