import { promises as fs } from "node:fs";
import path from "node:path";
import crypto from "node:crypto";
import { FigmaApi, FigmaApiError } from "./client/figma-api.js";
import { homeDir, resolveToken } from "./config.js";
import { FileStore, Freshness, LoadedFile, normalizeNodeId, parseFigmaRef } from "./client/file-store.js";
import { RateLimitConfig, UsageLedger, rateLimitConfigFromEnv } from "./client/rate-limit.js";
import { nodeToCss } from "./transform/css.js";
import { nodeToSvg } from "./transform/svg.js";
import { textRuns, textToHtml } from "./transform/text.js";
import { simplifyNode, rawNode, SimplifyOptions } from "./transform/simplify.js";
import { generateCode } from "./transform/codegen.js";
import { resolveStyles, collectBoundVariables, collectColors, collectFonts, variablesToTokens, tokensToCss } from "./transform/tokens.js";
import { prototypeFlows, collectInteractions, componentStates, componentsSummary } from "./transform/interactions.js";
import { round } from "./transform/util.js";

export interface FigmaDesignOptions {
  /** Token, or a resolver called per request. Defaults to --token / FIGMA_TOKEN / saved login. */
  token?: string | (() => string | undefined);
  cacheDir?: string;
  assetsDir?: string;
  freshnessTtlSec?: number;
  rateLimit?: Partial<RateLimitConfig>;
  log?: (m: string) => void;
}

/** High-level, read-only access to a Figma design. All derivations run locally on the cached file JSON. */
export class FigmaDesign {
  readonly api: FigmaApi;
  readonly store: FileStore;
  readonly ledger: UsageLedger;
  readonly rateLimit: RateLimitConfig;
  readonly assetsDir: string;
  private imageUrlCache = new Map<string, Record<string, string>>();

  constructor(opts: FigmaDesignOptions = {}) {
    const cacheDir = opts.cacheDir ?? path.join(homeDir(), "cache");
    this.rateLimit = { ...rateLimitConfigFromEnv(), ...opts.rateLimit, perMinute: { ...rateLimitConfigFromEnv().perMinute, ...(opts.rateLimit?.perMinute ?? {}) } };
    this.ledger = new UsageLedger(path.join(cacheDir, "usage-ledger.json"));
    this.api = new FigmaApi({ token: opts.token ?? (() => resolveToken().token), rateLimit: this.rateLimit, ledger: this.ledger, log: opts.log });
    this.store = new FileStore(this.api, { cacheDir, freshnessTtlSec: opts.freshnessTtlSec, log: opts.log });
    this.assetsDir = opts.assetsDir ?? path.join(cacheDir, "..", "assets");
  }

  file(ref: string, freshness: Freshness = "cache-first") { return this.store.getFile(ref, freshness); }

  /** Resolve "node" argument: explicit id, or node-id from URL, or undefined. */
  resolveNodeId(ref: string, nodeId?: string) { return nodeId ? normalizeNodeId(nodeId) : parseFigmaRef(ref).nodeId; }

  async overview(ref: string, freshness?: Freshness) {
    const f = await this.file(ref, freshness);
    const types: Record<string, number> = {};
    for (const [, e] of f.index) types[e.node.type] = (types[e.node.type] ?? 0) + 1;
    return {
      fileKey: f.key, name: f.name, version: f.version, lastModified: f.json.lastModified, editorType: f.json.editorType, role: f.json.role,
      servedFromCache: true, stale: f.stale || undefined, fetchedAt: new Date(f.fetchedAt).toISOString(),
      nodeCount: f.index.size, nodeTypes: types,
      pages: f.pages.map((p) => ({
        id: p.id, name: p.name,
        backgroundColor: p.backgroundColor,
        flowStartingPoints: p.flowStartingPoints?.length ? p.flowStartingPoints : undefined,
        topLevel: (p.children ?? []).map((c: any) => ({ id: c.id, name: c.name, type: c.type, size: c.absoluteBoundingBox ? `${round(c.absoluteBoundingBox.width)}x${round(c.absoluteBoundingBox.height)}` : undefined, children: (c.children ?? []).length, hasPrototype: hasInteractions(c) || undefined })),
      })),
      componentCount: Object.keys(f.json.components ?? {}).length,
      componentSetCount: Object.keys(f.json.componentSets ?? {}).length,
      styleCount: Object.keys(f.json.styles ?? {}).length,
      branches: f.json.branches?.length ? f.json.branches : undefined,
    };
  }

  async search(ref: string, q: { query?: string; types?: string[]; pageId?: string; text?: string; withinNodeId?: string; limit?: number; includeHidden?: boolean }) {
    const f = await this.file(ref);
    const re = q.query ? toRegex(q.query) : null;
    const tre = q.text ? toRegex(q.text) : null;
    const types = q.types?.map((t) => t.toUpperCase());
    const limit = q.limit ?? 50;
    const out: any[] = [];
    let total = 0;
    const within = q.withinNodeId ? normalizeNodeId(q.withinNodeId) : null;
    for (const [id, e] of f.index) {
      const n = e.node;
      if (n.type === "DOCUMENT" || n.type === "CANVAS") continue;
      if (q.pageId && e.pageId !== normalizeNodeId(q.pageId)) continue;
      if (!q.includeHidden && n.visible === false) continue;
      if (types && !types.includes(n.type)) continue;
      if (re && !re.test(n.name)) continue;
      if (tre && !(n.type === "TEXT" && tre.test(n.characters ?? ""))) continue;
      if (within && !f.ancestors(id).some((a) => a.id === within)) continue;
      total++;
      if (out.length < limit) {
        const b = n.absoluteBoundingBox;
        out.push({ id, name: n.name, type: n.type, page: f.pageOf(id)?.name, path: f.ancestors(id).filter((a) => a.type !== "CANVAS").map((a) => a.name).join(" / "), size: b ? `${round(b.width)}x${round(b.height)}` : undefined, text: n.type === "TEXT" ? String(n.characters).slice(0, 120) : undefined, component: n.type === "INSTANCE" ? f.json.components?.[n.componentId]?.name : undefined });
      }
    }
    return { total, returned: out.length, results: out };
  }

  async node(ref: string, nodeId: string, opts: SimplifyOptions & { format?: "simplified" | "raw"; geometry?: boolean } = {}) {
    const f = await this.file(ref);
    const id = normalizeNodeId(nodeId);
    if (opts.format === "raw") {
      const want = opts.depth ?? 2, max = opts.maxChars ?? 60_000;
      for (let d = want; ; d--) {
        const node = rawNode(f, id, { depth: d, geometry: opts.geometry });
        if (d <= 0 || JSON.stringify(node).length <= max) return { version: f.version, truncatedAtDepth: d < want ? d : undefined, node };
      }
    }
    const { tree, truncatedAtDepth } = simplifyNode(f, id, { ...opts, css: await this.assetCtx(f) });
    return { version: f.version, breadcrumb: f.ancestors(id).map((a) => `${a.name} (${a.id})`).join(" / "), truncatedAtDepth, node: tree };
  }

  async css(ref: string, nodeId: string, opts: { includeChildren?: boolean; maxDepth?: number; maxChars?: number } = {}) {
    const f = await this.file(ref);
    const id = normalizeNodeId(nodeId);
    const ctx = await this.assetCtx(f);
    const max = opts.maxChars ?? 60_000;
    let used = 0, omitted = 0;
    const items: any[] = [];
    const walk = (n: any, parent: any, d: number) => {
      if (n.visible === false && d > 0) return;
      const r = nodeToCss(n, parent, ctx);
      const item = { id: n.id, name: n.name, type: n.type, depth: d, css: r.css, notes: r.notes.length ? r.notes : undefined };
      const size = JSON.stringify(item).length;
      if (used + size > max && items.length) { omitted++; return; }
      used += size;
      items.push(item);
      if (opts.includeChildren && d < (opts.maxDepth ?? 3)) for (const c of n.children ?? []) walk(c, n, d + 1);
    };
    walk(f.node(id), f.parentOf(id), 0);
    return { version: f.version, items, omitted: omitted ? `${omitted} nodes omitted (size budget); request a child nodeId` : undefined };
  }

  async code(ref: string, nodeId: string, opts: { maxDepth?: number; inlineSvg?: boolean; maxChars?: number } = {}) {
    const f = await this.file(ref);
    const ctx = await this.assetCtx(f);
    const max = opts.maxChars ?? 90_000;
    const want = opts.maxDepth ?? 30;
    for (let d = want; ; d = Math.max(1, Math.min(d - 1, 8))) {
      const r = generateCode(f, normalizeNodeId(nodeId), { ...opts, ...ctx, maxDepth: d });
      if (r.html.length + r.css.length <= max || d <= 1) return { ...r, depthUsed: d < want ? d : undefined };
    }
  }

  async text(ref: string, nodeId: string, opts: { maxChars?: number; includeCss?: boolean } = {}) {
    const f = await this.file(ref);
    const out: any[] = [];
    const max = opts.maxChars ?? 60_000;
    let used = 0, total = 0;
    const walk = (n: any) => {
      if (n.type === "TEXT") {
        total++;
        const runs = textRuns(n);
        const multi = runs.length > 1 || n.lineTypes?.some((t: string) => t !== "NONE");
        const item = {
          id: n.id, name: n.name, characters: n.characters,
          textStyle: n.styles?.text ? f.json.styles?.[n.styles.text]?.name : undefined,
          css: opts.includeCss === false ? undefined : nodeToCss(n, f.parentOf(n.id)).css,
          runs: runs.length > 1 ? runs.map((r) => ({ text: r.text, css: r.diffCss, hyperlink: r.hyperlink })) : undefined,
          html: multi ? textToHtml(n) : undefined,
        };
        const size = JSON.stringify(item).length;
        if (used + size <= max || !out.length) { out.push(item); used += size; }
      }
      for (const c of n.children ?? []) if (c.visible !== false) walk(c);
    };
    walk(f.node(normalizeNodeId(nodeId)));
    return { version: f.version, total, returned: out.length, note: out.length < total ? "size budget reached; call again on a child node, or set includeCss=false" : undefined, texts: out };
  }

  async svgLocal(ref: string, nodeId: string, opts: { saveTo?: string; includeIds?: boolean; bounds?: "render" | "node" } = {}) {
    const f = await this.file(ref);
    const r = nodeToSvg(f, normalizeNodeId(nodeId), { ...(await this.assetCtx(f)), includeIds: opts.includeIds, bounds: opts.bounds });
    let savedTo: string | undefined;
    if (opts.saveTo) { savedTo = path.resolve(opts.saveTo); await fs.mkdir(path.dirname(savedTo), { recursive: true }); await fs.writeFile(savedTo, r.svg); }
    return { ...r, savedTo };
  }

  async styles(ref: string) {
    const f = await this.file(ref);
    return { version: f.version, styles: resolveStyles(f) };
  }

  /** Variables via REST (Enterprise only, Tier 2) with graceful fallback to bound-variable usage in the file. */
  async variables(ref: string, opts: { tryApi?: boolean } = {}) {
    const f = await this.file(ref);
    const bound = collectBoundVariables(f);
    const modes: any[] = [];
    for (const [, e] of f.index) if (e.node.explicitVariableModes) modes.push({ nodeId: e.node.id, name: e.node.name, modes: e.node.explicitVariableModes });
    let api: any = null, apiError: string | undefined;
    if (opts.tryApi !== false) {
      const unavailable = "Variables REST API not available for this token/plan (Enterprise-only). Showing variable bindings found in the file with their resolved values instead.";
      try {
        // a 403 is cached as {unavailable:true} for this version so no Tier 2 call is spent on it again; 429s are not cached
        const payload = await this.store.cached(f.key, f.version, "variables-local", async () => {
          try { return await this.api.get(`/v1/files/${f.key}/variables/local`); }
          catch (e) { if (e instanceof FigmaApiError && (e.status === 403 || e.status === 404)) return { unavailable: true, status: e.status }; throw e; }
        });
        if (payload?.unavailable) apiError = unavailable;
        else api = variablesToTokens(payload);
      } catch (e: any) {
        apiError = e.message;
      }
    }
    return { version: f.version, variables: api, variablesApiError: apiError, boundVariables: bound, explicitModeOverrides: modes.slice(0, 200) };
  }

  async tokens(ref: string, format: "json" | "css" = "json", opts: { includeRaw?: boolean } = {}) {
    const f = await this.file(ref);
    const styles = resolveStyles(f);
    const v = await this.variables(ref, { tryApi: true }).catch(() => ({ variables: null as any }));
    const vars = Array.isArray(v.variables) ? v.variables : [];
    const colors = collectColors(f), fonts = collectFonts(f);
    if (format === "css") return { version: f.version, css: tokensToCss(styles, vars) };
    return {
      version: f.version,
      styles: styles.filter((s) => s.usageCount > 0 || s.value !== null).map((s) => compactStyle(s, opts.includeRaw)),
      variables: vars.length ? vars : undefined,
      variablesApiError: (v as any).variablesApiError,
      boundVariables: (v as any).boundVariables?.length ? (v as any).boundVariables.map((b: any) => ({ variableId: b.variableId, fields: b.fields, resolvedValues: b.resolvedValues, uses: b.nodeIds.length })) : undefined,
      colorPalette: colors.slice(0, 64).map((c) => ({ css: c.css, count: c.count, styles: c.styleNames.length ? c.styleNames : undefined })),
      colorPaletteTruncated: colors.length > 64 ? `${colors.length - 64} rarer colors omitted (see figma_get_colors)` : undefined,
      fonts: fonts.map((x) => ({ family: x.family, weight: x.weight, italic: x.italic || undefined, style: x.style, sizes: x.sizes, count: x.count })),
    };
  }

  async stylesFiltered(ref: string, opts: { type?: string; query?: string; includeRaw?: boolean; includeUnused?: boolean } = {}) {
    const f = await this.file(ref);
    const re = opts.query ? toRegex(opts.query) : null;
    const list = resolveStyles(f)
      .filter((s) => (!opts.type || s.styleType === opts.type.toUpperCase()) && (!re || re.test(s.name)) && (opts.includeUnused || s.usageCount > 0));
    return { version: f.version, count: list.length, styles: list.map((s) => compactStyle(s, opts.includeRaw)) };
  }

  async fonts(ref: string) { const f = await this.file(ref); return { version: f.version, fonts: collectFonts(f) }; }
  async colors(ref: string, limit = 100) {
    const f = await this.file(ref);
    const all = collectColors(f);
    return { version: f.version, total: all.length, colors: all.slice(0, limit).map((c) => ({ hex: c.hex, css: c.css, count: c.count, styles: c.styleNames.length ? c.styleNames : undefined, sampleNodeIds: c.sampleNodeIds.slice(0, 2) })) };
  }
  async components(ref: string, opts: { query?: string; limit?: number; includeRemote?: boolean } = {}) {
    const f = await this.file(ref);
    const s = componentsSummary(f);
    const re = opts.query ? toRegex(opts.query) : null;
    const local = s.local.filter((c) => !re || re.test(c.name));
    const limit = opts.limit ?? 150;
    return {
      version: f.version,
      totalLocal: local.length,
      local: local.slice(0, limit).map((c) => ({ ...c, key: undefined, instances: s.instanceCounts[c.id] || undefined })),
      truncated: local.length > limit ? `${local.length - limit} more; narrow with query or raise limit` : undefined,
      remote: opts.includeRemote === false ? undefined : s.remote.filter((c) => !re || re.test(c.name)).map((c) => ({ id: c.id, name: c.name, description: c.description, instances: s.instanceCounts[c.id] || undefined })),
    };
  }
  async componentStates(ref: string, nodeId: string, opts: { property?: string; maxGroups?: number } = {}) { const f = await this.file(ref); return { version: f.version, ...componentStates(f, normalizeNodeId(nodeId), opts) }; }
  async flows(ref: string, pageId?: string, includeEdges = false) {
    const f = await this.file(ref);
    const pages = prototypeFlows(f, pageId ? normalizeNodeId(pageId) : undefined).filter((p) => p.edgeCount || p.flows.length);
    return { version: f.version, pages: pages.map((p) => (includeEdges ? p : { ...p, edges: undefined })) };
  }
  async interactions(ref: string, nodeId: string) { const f = await this.file(ref); return { version: f.version, interactions: collectInteractions(f, normalizeNodeId(nodeId)) }; }

  // ---------------- assets (network) ----------------

  /** imageRef -> URL map from the Tier 2 image-fills endpoint; cached per file version (URLs expire after ~14 days, re-fetched on new versions). */
  async imageFillUrls(f: LoadedFile, force = false): Promise<Record<string, string>> {
    const k = `${f.key}@${f.version}`;
    if (!force && this.imageUrlCache.has(k)) return this.imageUrlCache.get(k)!;
    const body = await this.store.cached(f.key, f.version, "image-fills", () => this.api.get(`/v1/files/${f.key}/images`), force);
    const map = body?.meta?.images ?? {};
    this.imageUrlCache.set(k, map);
    return map;
  }
  /** Local paths + native pixel sizes of already-downloaded image fills (no network). */
  private async assetCtx(f: LoadedFile): Promise<{ imageUrl?: (r: string) => string | undefined; imageSize?: (r: string) => { w: number; h: number } | undefined }> {
    const dir = path.join(this.assetsDir, f.key, "images");
    let files: string[] = [];
    try { files = await fs.readdir(dir); } catch { return {}; }
    const urls: Record<string, string> = {}, sizes: Record<string, { w: number; h: number }> = {};
    for (const x of files) {
      const ref = x.replace(/\.[^.]+$/, "");
      urls[ref] = path.join(dir, x).replace(/\\/g, "/");
      try {
        const fh = await fs.open(path.join(dir, x), "r");
        const buf = Buffer.alloc(65536);
        const { bytesRead } = await fh.read(buf, 0, buf.length, 0);
        await fh.close();
        const d = imageDims(buf.subarray(0, bytesRead));
        if (d) sizes[ref] = d;
      } catch { /* ignore */ }
    }
    return { imageUrl: (r) => urls[r], imageSize: (r) => sizes[r] };
  }

  async downloadImageFills(ref: string, opts: { nodeId?: string; outputDir?: string } = {}) {
    const f = await this.file(ref);
    const refs = new Map<string, string[]>();
    const root = opts.nodeId ? f.node(normalizeNodeId(opts.nodeId)) : f.document;
    const walk = (n: any) => {
      for (const p of [...(n.fills ?? []), ...(n.strokes ?? []), ...(n.background ?? [])]) if (p.type === "IMAGE" && p.imageRef) refs.set(p.imageRef, [...(refs.get(p.imageRef) ?? []), n.id]);
      for (const o of Object.values<any>(n.styleOverrideTable ?? {})) for (const p of o.fills ?? []) if (p.type === "IMAGE" && p.imageRef) refs.set(p.imageRef, [...(refs.get(p.imageRef) ?? []), n.id]);
      for (const c of n.children ?? []) walk(c);
    };
    walk(root);
    if (!refs.size) return { downloaded: [], note: "No image fills in this subtree." };
    const dir = path.resolve(opts.outputDir ?? path.join(this.assetsDir, f.key, "images"));
    await fs.mkdir(dir, { recursive: true });
    const existing = new Set((await fs.readdir(dir)).map((x) => x.replace(/\.[^.]+$/, "")));
    const missing = [...refs.keys()].filter((r) => !existing.has(r));
    let urls: Record<string, string> = {};
    if (missing.length) urls = await this.imageFillUrls(f);
    const out: any[] = [];
    await pool([...refs.keys()], 6, async (r) => {
      if (existing.has(r)) { const file = (await fs.readdir(dir)).find((x) => x.startsWith(r)); out.push({ imageRef: r, path: path.join(dir, file!), nodeIds: refs.get(r), cached: true }); return; }
      const u = urls[r];
      if (!u) { out.push({ imageRef: r, error: "no URL returned by Figma (image may be from a library file or deleted)", nodeIds: refs.get(r) }); return; }
      const { bytes, contentType } = await this.api.download(u);
      const ext = extFor(contentType, bytes);
      const p = path.join(dir, `${r}.${ext}`);
      await fs.writeFile(p, bytes);
      out.push({ imageRef: r, path: p, bytes: bytes.length, contentType, nodeIds: refs.get(r) });
    });
    return { outputDir: dir, apiCalls: missing.length ? "1 Tier 2 call (GET /v1/files/:key/images)" : "0 (all cached)", downloaded: out };
  }

  /**
   * Render nodes via GET /v1/images (TIER 1 — the scarcest quota). All ids are batched into ONE request,
   * and results are cached per file version + parameters, so repeating the call is free.
   */
  async exportImages(ref: string, nodeIds: string[], opts: { format?: "png" | "jpg" | "svg" | "pdf"; scale?: number; outputDir?: string; svgOutlineText?: boolean; svgIncludeId?: boolean; svgSimplifyStroke?: boolean; useAbsoluteBounds?: boolean; contentsOnly?: boolean } = {}) {
    const f = await this.file(ref);
    const ids = [...new Set(nodeIds.map(normalizeNodeId))];
    for (const id of ids) f.node(id); // validate locally before spending quota
    const format = opts.format ?? "png";
    const scale = format === "svg" || format === "pdf" ? 1 : opts.scale ?? 2;
    const params: Record<string, any> = { format, scale, svg_outline_text: opts.svgOutlineText, svg_include_id: opts.svgIncludeId, svg_simplify_stroke: opts.svgSimplifyStroke, use_absolute_bounds: opts.useAbsoluteBounds, contents_only: opts.contentsOnly };
    const dir = path.resolve(opts.outputDir ?? path.join(this.assetsDir, f.key, "renders"));
    await fs.mkdir(dir, { recursive: true });
    const tag = crypto.createHash("sha1").update(JSON.stringify(params)).digest("hex").slice(0, 8);
    // file names embed the file version: a new design version never serves a stale render
    const fileFor = (id: string) => path.join(dir, `${id.replace(/[:;]/g, "-")}@${scale}x-v${f.version}-${tag}.${format}`);
    const have = new Set<string>();
    for (const id of ids) { try { await fs.access(fileFor(id)); have.add(id); } catch { /* missing */ } }
    const todo = ids.filter((id) => !have.has(id));
    let calls = 0;
    const urls: Record<string, string | null> = {};
    for (let i = 0; i < todo.length; i += 400) {
      const chunk = todo.slice(i, i + 400);
      const body = await this.api.get(`/v1/images/${f.key}`, { ids: chunk.join(","), version: f.version, ...params });
      calls++;
      if (body.err) throw new FigmaApiError(`Render error: ${body.err}`, 400, "/v1/images");
      Object.assign(urls, body.images ?? {});
    }
    const results: any[] = [];
    await pool(ids, 6, async (id) => {
      const p = fileFor(id);
      if (!todo.includes(id)) { results.push({ nodeId: id, name: f.entry(id)?.node.name, path: p, cached: true }); return; }
      const u = urls[id];
      if (!u) { results.push({ nodeId: id, name: f.entry(id)?.node.name, error: "Figma returned null (node invisible, empty, or 0 size)" }); return; }
      const { bytes } = await this.api.download(u);
      await fs.writeFile(p, bytes);
      results.push({ nodeId: id, name: f.entry(id)?.node.name, path: p, bytes: bytes.length, svg: format === "svg" && bytes.length < 40_000 ? bytes.toString("utf8") : undefined });
    });
    return { format, scale, outputDir: dir, tier1CallsUsed: calls, results };
  }

  async comments(ref: string) {
    const f = await this.file(ref);
    const body = await this.store.cached(f.key, f.version, "comments", () => this.api.get(`/v1/files/${f.key}/comments`, { as_md: true }));
    return (body.comments ?? []).map((c: any) => ({ id: c.id, message: c.message, author: c.user?.handle, createdAt: c.created_at, resolvedAt: c.resolved_at || undefined, nodeId: c.client_meta?.node_id, parentId: c.parent_id || undefined }));
  }

  async devResources(ref: string) {
    const f = await this.file(ref);
    const body = await this.store.cached(f.key, f.version, "dev-resources", () => this.api.get(`/v1/files/${f.key}/dev_resources`));
    return body.dev_resources ?? [];
  }

  async usage() {
    const s = await this.ledger.summary();
    return { ...s, configuredClientLimits: this.rateLimit, cachedFiles: await this.store.listCached(), cacheDir: this.store.cacheDir, assetsDir: path.resolve(this.assetsDir) };
  }
}

function hasInteractions(n: any): boolean { return !!n.interactions?.length || (n.children ?? []).some(hasInteractions); }

function toRegex(q: string) {
  const m = q.match(/^\/(.+)\/([gimsuy]*)$/);
  if (m) return new RegExp(m[1], m[2].includes("i") ? m[2] : m[2] + "i");
  return new RegExp(q.replace(/[.*+?^${}()|[\]\\]/g, "\\$&"), "i");
}

function extFor(ct: string | null, b: Buffer) {
  if (ct?.includes("png") || b[0] === 0x89) return "png";
  if (ct?.includes("jpeg") || (b[0] === 0xff && b[1] === 0xd8)) return "jpg";
  if (ct?.includes("gif") || b.subarray(0, 3).toString() === "GIF") return "gif";
  if (ct?.includes("webp") || b.subarray(8, 12).toString() === "WEBP") return "webp";
  if (ct?.includes("svg")) return "svg";
  return "bin";
}

async function pool<T>(items: T[], n: number, fn: (t: T) => Promise<void>) {
  const q = [...items];
  await Promise.all(Array.from({ length: Math.min(n, q.length) }, async () => { while (q.length) await fn(q.shift()!); }));
}

/** Pixel dimensions from a PNG / JPEG / GIF / WEBP header. */
export function imageDims(b: Buffer): { w: number; h: number } | undefined {
  if (b.length > 24 && b[0] === 0x89 && b.toString("ascii", 1, 4) === "PNG") return { w: b.readUInt32BE(16), h: b.readUInt32BE(20) };
  if (b.length > 10 && b.toString("ascii", 0, 3) === "GIF") return { w: b.readUInt16LE(6), h: b.readUInt16LE(8) };
  if (b.length > 30 && b.toString("ascii", 8, 12) === "WEBP") {
    const t = b.toString("ascii", 12, 16);
    if (t === "VP8X") return { w: 1 + b.readUIntLE(24, 3), h: 1 + b.readUIntLE(27, 3) };
    if (t === "VP8 ") return { w: b.readUInt16LE(26) & 0x3fff, h: b.readUInt16LE(28) & 0x3fff };
    if (t === "VP8L") { const v = b.readUInt32LE(21); return { w: (v & 0x3fff) + 1, h: ((v >> 14) & 0x3fff) + 1 }; }
  }
  if (b[0] === 0xff && b[1] === 0xd8) {
    let i = 2;
    while (i + 9 < b.length) {
      if (b[i] !== 0xff) { i++; continue; }
      const m = b[i + 1];
      if (m >= 0xc0 && m <= 0xcf && m !== 0xc4 && m !== 0xc8 && m !== 0xcc) return { w: b.readUInt16BE(i + 7), h: b.readUInt16BE(i + 5) };
      i += 2 + b.readUInt16BE(i + 2);
    }
  }
  return undefined;
}

function compactStyle(s: import("./transform/tokens.js").ResolvedStyle, raw?: boolean) {
  return { id: s.id, name: s.name, type: s.styleType, description: s.description, remote: s.remote || undefined, css: s.css, usageCount: s.usageCount, exampleNodeId: s.exampleNodeId, value: raw ? s.value : undefined };
}
