import { promises as fs } from "node:fs";
import path from "node:path";
import os from "node:os";
import crypto from "node:crypto";
import { FigmaApi, FigmaApiError } from "./figma-api.js";
import { homeDir } from "../config.js";

export type Freshness = "cache-first" | "check" | "force";

export interface ParsedFigmaRef { fileKey: string; nodeId?: string; branchKey?: string }

/**
 * Accepts a bare file key or any Figma URL:
 *   https://www.figma.com/design/<key>/<name>?node-id=12-345
 *   https://www.figma.com/file/<key>/...      https://www.figma.com/proto/<key>/...?node-id=..&starting-point-node-id=..
 *   https://www.figma.com/design/<key>/branch/<branchKey>/...
 */
export function parseFigmaRef(input: string): ParsedFigmaRef {
  const s = input.trim();
  if (!/^https?:\/\//i.test(s) && !s.includes("figma.com")) return { fileKey: s };
  const url = new URL(/^https?:/i.test(s) ? s : "https://" + s);
  const parts = url.pathname.split("/").filter(Boolean);
  const i = parts.findIndex((p) => ["file", "design", "proto", "board", "slides", "deck", "make"].includes(p));
  if (i < 0 || !parts[i + 1]) throw new Error(`Cannot find a file key in URL: ${input}`);
  let fileKey = parts[i + 1];
  let branchKey: string | undefined;
  if (parts[i + 2] === "branch" && parts[i + 3]) { branchKey = parts[i + 3]; fileKey = branchKey; }
  const rawNode = url.searchParams.get("node-id") ?? url.searchParams.get("starting-point-node-id") ?? undefined;
  return { fileKey, branchKey, nodeId: rawNode ? normalizeNodeId(rawNode) : undefined };
}

/** URL form "12-345" -> API form "12:345". Instance-sublayer ids like "I1:2;3:4" are preserved. */
export function normalizeNodeId(id: string): string {
  const t = decodeURIComponent(id.trim());
  if (t.includes(":")) return t;
  return t.replace(/^(I?)(\d+)-(\d+)/, "$1$2:$3").replace(/;(\d+)-(\d+)/g, ";$1:$2");
}

export interface NodeEntry { node: any; parentId: string | null; pageId: string | null; depth: number }

export class LoadedFile {
  readonly index = new Map<string, NodeEntry>();
  constructor(
    public readonly key: string,
    public readonly json: any,
    public readonly fetchedAt: number,
    public stale = false,
  ) {
    const walk = (n: any, parentId: string | null, pageId: string | null, depth: number) => {
      this.index.set(n.id, { node: n, parentId, pageId, depth });
      const pid = n.type === "CANVAS" ? n.id : pageId;
      for (const c of n.children ?? []) walk(c, n.id, pid, depth + 1);
    };
    walk(json.document, null, null, 0);
  }
  get version(): string { return String(this.json.version); }
  get name(): string { return this.json.name; }
  get document(): any { return this.json.document; }
  get pages(): any[] { return this.json.document.children ?? []; }

  node(id: string): any {
    const e = this.index.get(normalizeNodeId(id));
    if (!e) throw new FigmaApiError(`Node ${id} not found in file ${this.key} (version ${this.version}). Use figma_search_nodes or figma_get_file_overview to find ids.`, 404, id);
    return e.node;
  }
  entry(id: string | null | undefined) { return id ? this.index.get(normalizeNodeId(id)) : undefined; }
  parentOf(id: string): any | null { const p = this.index.get(id)?.parentId; return p ? this.index.get(p)!.node : null; }
  pageOf(id: string): any | null { const p = this.index.get(id)?.pageId; return p ? this.index.get(p)!.node : null; }
  /** Ancestor chain from the page down to (not including) the node. */
  ancestors(id: string): any[] {
    const out: any[] = [];
    let cur = this.index.get(id)?.parentId;
    while (cur) { const e = this.index.get(cur)!; if (e.node.type === "DOCUMENT") break; out.unshift(e.node); cur = e.parentId; }
    return out;
  }
}

export interface CacheIndex { version: string; lastModified: string; fetchedAt: number; checkedAt: number; name: string; bytes: number }

/**
 * Single source of truth for file JSON. ONE Tier 1 call per file version, ever (persisted on disk),
 * freshness checked with the cheap Tier 3 /meta endpoint.
 */
export class FileStore {
  readonly cacheDir: string;
  private mem = new Map<string, LoadedFile>();
  private inflight = new Map<string, Promise<LoadedFile>>();
  private checkedAt = new Map<string, number>();
  constructor(private api: FigmaApi, opts: { cacheDir?: string; freshnessTtlSec?: number; log?: (m: string) => void } = {}) {
    this.cacheDir = opts.cacheDir ?? path.join(homeDir(), "cache");
    this.ttl = (opts.freshnessTtlSec ?? 600) * 1000;
    this.log = opts.log ?? (() => {});
  }
  private ttl: number;
  private log: (m: string) => void;

  private dir(key: string) { return path.join(this.cacheDir, "files", key.replace(/[^\w-]/g, "_")); }

  async getFile(ref: string, freshness: Freshness = "cache-first"): Promise<LoadedFile> {
    const { fileKey } = parseFigmaRef(ref);
    const k = `${fileKey}|${freshness}`;
    if (this.inflight.has(k)) return this.inflight.get(k)!;
    const p = this.load(fileKey, freshness).finally(() => this.inflight.delete(k));
    this.inflight.set(k, p);
    return p;
  }

  private async readIndex(key: string): Promise<CacheIndex | null> {
    try { return JSON.parse(await fs.readFile(path.join(this.dir(key), "index.json"), "utf8")); } catch { return null; }
  }

  private async load(key: string, freshness: Freshness): Promise<LoadedFile> {
    let cached = this.mem.get(key) ?? null;
    let idx = await this.readIndex(key);
    if (!cached && idx) {
      try {
        const json = JSON.parse(await fs.readFile(path.join(this.dir(key), `${idx.version}.json`), "utf8"));
        cached = new LoadedFile(key, json, idx.fetchedAt);
        this.mem.set(key, cached);
      } catch { idx = null; }
    }

    if (cached && freshness !== "force") {
      const last = this.checkedAt.get(key) ?? idx?.checkedAt ?? 0;
      const needCheck = freshness === "check" || this.ttl <= 0 || Date.now() - last > this.ttl;
      if (!needCheck) return cached;
      try {
        const meta = await this.meta(key);
        this.checkedAt.set(key, Date.now());
        if (idx) { idx.checkedAt = Date.now(); await this.writeIndex(key, idx); }
        if (String(meta.version) === cached.version) { cached.stale = false; return cached; }
        this.log(`file ${key} changed: cached v${cached.version} -> remote v${meta.version}; refetching`);
      } catch (e: any) {
        this.log(`freshness check failed for ${key} (${e.message}); serving cached v${cached.version}`);
        cached.stale = true;
        return cached;
      }
    }

    // Tier 1: full document with vector geometry so SVGs can be rebuilt locally without more Tier 1 calls.
    let json: any;
    try {
      json = await this.api.get(`/v1/files/${key}`, { geometry: "paths", branch_data: true });
    } catch (e) {
      if (cached) { cached.stale = true; this.log(`refetch failed (${(e as Error).message}); serving cached`); return cached; }
      throw e;
    }
    const text = JSON.stringify(json);
    await fs.mkdir(this.dir(key), { recursive: true });
    await fs.writeFile(path.join(this.dir(key), `${json.version}.json`), text);
    const now = Date.now();
    await this.writeIndex(key, { version: String(json.version), lastModified: json.lastModified, fetchedAt: now, checkedAt: now, name: json.name, bytes: text.length });
    // drop older versions
    for (const f of await fs.readdir(this.dir(key))) {
      if (f.endsWith(".json") && f !== "index.json" && f !== `${json.version}.json` && /^\d+\.json$/.test(f)) await fs.rm(path.join(this.dir(key), f)).catch(() => {});
    }
    const lf = new LoadedFile(key, json, now);
    this.mem.set(key, lf);
    this.checkedAt.set(key, now);
    return lf;
  }

  private async writeIndex(key: string, idx: CacheIndex) {
    await fs.mkdir(this.dir(key), { recursive: true });
    await fs.writeFile(path.join(this.dir(key), "index.json"), JSON.stringify(idx, null, 2));
  }

  /** Tier 3. Returns { name, version, last_touched_at, ... }. */
  async meta(ref: string): Promise<any> {
    const { fileKey } = parseFigmaRef(ref);
    const body = await this.api.get(`/v1/files/${fileKey}/meta`);
    return body.file ?? body;
  }

  /** Generic JSON side-cache (per file version) for Tier 2/3 endpoints: image fills, styles metadata, variables, ... */
  async cached<T>(fileKey: string, version: string, name: string, fetcher: () => Promise<T>, force = false): Promise<T> {
    const f = path.join(this.dir(fileKey), "aux", `${version}-${crypto.createHash("sha1").update(name).digest("hex").slice(0, 16)}.json`);
    if (!force) { try { return JSON.parse(await fs.readFile(f, "utf8")); } catch { /* miss */ } }
    const v = await fetcher();
    await fs.mkdir(path.dirname(f), { recursive: true });
    await fs.writeFile(f, JSON.stringify(v));
    return v;
  }

  async listCached(): Promise<Array<CacheIndex & { key: string }>> {
    const root = path.join(this.cacheDir, "files");
    const out: Array<CacheIndex & { key: string }> = [];
    try {
      for (const d of await fs.readdir(root)) { const idx = await this.readIndex(d); if (idx) out.push({ ...idx, key: d }); }
    } catch { /* none */ }
    return out;
  }
}
