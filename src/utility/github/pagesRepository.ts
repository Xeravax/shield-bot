const API = "https://api.github.com";
const TIMEOUT_MS = 60_000;
const COMMIT_ATTEMPTS = 4;

export type RepositorySettings = { token: string; owner: string; repo: string; branch: string };

export type RepositoryState = {
  commitSha: string;
  treeSha: string;
  /** Size of everything GitHub Pages publishes now. */
  totalBytes: number;
  paths: Set<string>;
};

class GitHubApiError extends Error {
  constructor(readonly status: number, message: string) {
    super(message);
    this.name = "GitHubApiError";
  }
}

export type CommitResult = { updated: boolean; commitSha?: string };

let lastCommit: Promise<unknown> = Promise.resolve();

/**
 * Commits one after another. The v2 file has parts of everything (whitelist, posters, hours, gallery), and every commit
 * brings its own copy. So make that copy inside the queue: one that was made earlier would undo the commit before it.
 */
export function inPagesQueue<T>(task: () => Promise<T>): Promise<T> {
  const run = lastCommit.then(task, task);
  lastCommit = run.catch(() => undefined);
  return run;
}

/** The GitHub Pages repository with everything the worlds load: whitelist, posters, leaderboard and gallery. */
export class PagesRepository {
  constructor(private readonly settings: RepositorySettings) {}

  private async request<T>(path: string, method = "GET", body?: unknown): Promise<T> {
    const { token, owner, repo } = this.settings;
    const response = await fetch(`${API}/repos/${owner}/${repo}/git/${path}`, {
      method,
      headers: {
        Accept: "application/vnd.github+json",
        Authorization: `Bearer ${token}`,
        "X-GitHub-Api-Version": "2022-11-28",
        "Content-Type": "application/json",
      },
      body: body === undefined ? undefined : JSON.stringify(body),
      signal: AbortSignal.timeout(TIMEOUT_MS),
    });
    if (!response.ok) {
      throw new GitHubApiError(
        response.status,
        `GitHub API error ${response.status} on ${method} ${path.split("?")[0]}: ${await response.text()}`,
      );
    }
    return (await response.json()) as T;
  }

  /** Stores a file without publishing it: that only happens when a commit uses it, so this starts no Pages build. */
  async createBlob(content: Buffer): Promise<string> {
    const blob = await this.request<{ sha: string }>("blobs", "POST", {
      content: content.toString("base64"),
      encoding: "base64",
    });
    return blob.sha;
  }

  async getState(): Promise<RepositoryState> {
    const ref = await this.request<{ object: { sha: string } }>(`ref/heads/${this.settings.branch}`);
    const commitSha = ref.object.sha;
    const commit = await this.request<{ tree: { sha: string } }>(`commits/${commitSha}`);
    const tree = await this.request<{
      truncated: boolean;
      tree: Array<{ path: string; type: string; size?: number }>;
    }>(`trees/${commit.tree.sha}?recursive=1`);
    if (tree.truncated) {
      throw new Error("GitHub did not list every file, so the size of the Pages site is unknown");
    }
    const files = tree.tree.filter((entry) => entry.type === "blob");
    return {
      commitSha,
      treeSha: commit.tree.sha,
      totalBytes: files.reduce((sum, file) => sum + (file.size ?? 0), 0),
      paths: new Set(files.map((file) => file.path)),
    };
  }

  /**
   * One commit with all changes; none when the files are already like this. When another commit comes in between (a
   * second bot, or somebody on GitHub), GitHub refuses ours and it is made again on top of theirs.
   */
  async commit(message: string, files: Array<{ path: string; sha: string }>, remove: string[]): Promise<CommitResult> {
    for (let attempt = 1; ; attempt++) {
      const state = await this.getState();
      const entry = (path: string, sha: string | null) => ({ path, mode: "100644", type: "blob", sha });
      const changes = [
        ...files.map((file) => entry(file.path, file.sha)),
        // Removing a file that is not there is an error for GitHub.
        ...remove.filter((path) => state.paths.has(path)).map((path) => entry(path, null)),
      ];
      if (changes.length === 0) {
        return { updated: false };
      }
      const tree = await this.request<{ sha: string }>("trees", "POST", { base_tree: state.treeSha, tree: changes });
      if (tree.sha === state.treeSha) {
        return { updated: false };
      }
      const name = process.env.GIT_AUTHOR_NAME;
      const email = process.env.GIT_AUTHOR_EMAIL;
      const commit = await this.request<{ sha: string }>("commits", "POST", {
        message,
        tree: tree.sha,
        parents: [state.commitSha],
        ...(name && email ? { author: { name, email }, committer: { name, email } } : {}),
      });
      try {
        await this.request(`refs/heads/${this.settings.branch}`, "PATCH", { sha: commit.sha, force: false });
        return { updated: true, commitSha: commit.sha };
      } catch (error) {
        const conflict = error instanceof GitHubApiError && (error.status === 422 || error.status === 409);
        if (!conflict || attempt >= COMMIT_ATTEMPTS) {
          throw error;
        }
      }
    }
  }
}
