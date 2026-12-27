import crypto from "crypto";
import type { GalleryManifest } from "../../managers/gallery/galleryManifest.js";

/** For tests only: GitHub's git API in memory, as strict as the real one where that matters here. */
export class FakeGitHub {
  blobs = new Map<string, Buffer>();
  trees = new Map<string, Map<string, string>>();
  commits = new Map<string, { tree: string; parent: string; message: string }>();
  head = "";
  extraBytes = 0;
  failRefUpdates = 0;
  down = false;

  constructor() {
    this.push({ "whitelist.txt": "secret list" }, "start");
  }
  private sha(value: string | Buffer) {
    return crypto.createHash("sha1").update(value).digest("hex");
  }
  addBlob(content: Buffer) {
    const sha = this.sha(content);
    this.blobs.set(sha, content);
    return sha;
  }
  private addTree(files: Map<string, string>) {
    const sha = this.sha(JSON.stringify([...files].sort()));
    this.trees.set(sha, files);
    return sha;
  }
  private addCommit(tree: string, parent: string, message: string) {
    const sha = this.sha(`${tree}${parent}${message}${this.commits.size}`);
    this.commits.set(sha, { tree, parent, message });
    return sha;
  }
  /** A commit by another part of the bot. */
  push(files: Record<string, string>, message: string) {
    const next = new Map(this.files);
    for (const [path, text] of Object.entries(files)) {
      next.set(path, this.addBlob(Buffer.from(text)));
    }
    this.head = this.addCommit(this.addTree(next), this.head, message);
  }
  get files(): Map<string, string> {
    return this.trees.get(this.commits.get(this.head)?.tree ?? "") ?? new Map();
  }
  get log(): string[] {
    const messages: string[] = [];
    for (let at = this.head; at; at = this.commits.get(at)!.parent) {
      messages.unshift(this.commits.get(at)!.message);
    }
    return messages;
  }
  read(path: string) {
    return this.blobs.get(this.files.get(path) ?? "");
  }
  manifest(root = "gallery") {
    return JSON.parse(this.read(`${root}/gallery.json`)!.toString()) as GalleryManifest;
  }

  handle(url: string, init: RequestInit = {}): Response {
    const reply = (body: unknown, status = 200) => new Response(JSON.stringify(body), { status });
    if (this.down) {
      return reply({ message: "Unavailable" }, 503);
    }
    const contents = /^https:\/\/api\.github\.com\/repos\/o\/r\/contents\/([^?]+)/.exec(url);
    if (contents) {
      const sha = this.files.get(decodeURIComponent(contents[1]!));
      return sha ? reply({ sha }) : reply({ message: "Not Found" }, 404);
    }
    const path = url.replace("https://api.github.com/repos/o/r/git/", "");
    const body = init.body ? JSON.parse(init.body as string) : undefined;
    const [kind, id = ""] = path.split("?")[0]!.split("/");
    if (kind === "ref" || (kind === "refs" && init.method !== "PATCH")) {
      return reply({ object: { sha: this.head } });
    }
    if (kind === "refs") {
      if (this.failRefUpdates > 0) {
        this.failRefUpdates--;
        this.push({ "whitelist.txt": `changed ${this.failRefUpdates}` }, "whitelist change");
      }
      if (this.commits.get(body.sha)!.parent !== this.head) {
        return reply({ message: "Update is not a fast forward" }, 422);
      }
      this.head = body.sha;
      return reply({});
    }
    if (kind === "commits") {
      return init.method === "POST"
        ? reply({ sha: this.addCommit(body.tree, body.parents[0], body.message) }, 201)
        : reply({ tree: { sha: this.commits.get(id)!.tree } });
    }
    if (kind === "blobs") {
      return init.method === "POST"
        ? reply({ sha: this.addBlob(Buffer.from(body.content, body.encoding)) }, 201)
        : reply({ content: this.blobs.get(id)!.toString("base64") });
    }
    if (init.method !== "POST") {
      const tree = [...this.trees.get(id)!].map(([p, sha]) => ({ path: p, type: "blob", size: this.blobs.get(sha)!.length }));
      return reply({ truncated: false, tree: [...tree, { path: "big", type: "blob", size: this.extraBytes }] });
    }
    const files = new Map(this.trees.get(body.base_tree)!);
    for (const entry of body.tree as Array<{ path: string; sha: string | null }>) {
      if (entry.sha === null ? !files.has(entry.path) : !this.blobs.has(entry.sha)) {
        return reply({ message: "GitRPC::BadObjectState" }, 422);
      }
      if (entry.sha === null) {
        files.delete(entry.path);
      } else {
        files.set(entry.path, entry.sha);
      }
    }
    return reply({ sha: this.addTree(files) }, 201);
  }
}
