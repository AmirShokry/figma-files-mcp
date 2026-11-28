import { McpServer } from "@modelcontextprotocol/sdk/server/mcp.js";
import { StdioServerTransport } from "@modelcontextprotocol/sdk/server/stdio.js";
import { z } from "zod";
import { FigmaDesign } from "../design.js";
import { FigmaRateLimitError } from "../client/figma-api.js";
import { APP, resolveToken } from "../config.js";

export const SERVER_INSTRUCTIONS = `
Read-only access to Figma designs through the Figma REST API (personal access token). Nothing here can modify a Figma file.

## How to work (IMPORTANT: Figma rate limits)
Figma meters REST calls per token owner, per plan, in three tiers:
- Tier 1 (GET file, GET file nodes, image RENDERS): View/Collab seats get only "up to 20 per MONTH" (as low as 6 on Starter-plan files). Dev/Full seats: 10-20 per minute.
- Tier 2 (image fills, comments, variables, dev resources): 5/min on View/Collab seats; 25-100/min on Dev/Full.
- Tier 3 (file metadata, styles/components metadata, /me): 10/min on View/Collab; 50-150/min on Dev/Full.

This server costs at most ONE Tier 1 call per file VERSION. The first tool call on a file downloads the whole document (with vector geometry) and caches it on disk. Every other tool (nodes, CSS, code, text, local SVG, styles, tokens, components, states, prototype flows, colors, fonts, search) runs locally on that cache at ZERO API cost. Freshness is checked with the cheap Tier 3 /meta endpoint (at most every few minutes); the file is re-downloaded only when Figma reports a new version.

Rules:
1. Prefer local tools. Only these tools call Figma beyond the cached file: figma_export_images (TIER 1), figma_get_image_fills (Tier 2, once per version), figma_get_variables / figma_get_design_tokens (Tier 2 once per version, Enterprise only, the negative result is cached too), figma_get_comments, figma_get_dev_resources (Tier 2, cached per version).
2. For icons and vectors, use figma_get_svg (local, free). Use figma_export_images only for raster previews, photos with effects, or when pixel-exact output from Figma is required. Batch ALL node ids into ONE figma_export_images call, since each call costs a Tier 1 request.
3. Never loop on errors. On a 429 the error message gives Retry-After: if it is long (hours or days), tell the user and continue with cached data.
4. Use figma_rate_limit_status to see how many calls were made (persisted across sessions) and which files are cached.
5. Use freshness="force" only when the user says the design just changed.

## Typical workflow
1. figma_get_file_overview(file): see pages, top-level frames (screens), and counts. "file" accepts a URL or a key. A URL's node-id is used automatically by node tools when nodeId is omitted.
2. figma_search_nodes to find a node by name, type, or text.
3. figma_get_node (structure + CSS, depth-limited) and/or figma_get_code (HTML+CSS for a whole frame).
4. figma_get_design_tokens / figma_get_styles (colors, typography, effects), figma_get_fonts.
5. figma_get_component_states for hover/pressed/focus/disabled CSS derived from variants, plus their transitions.
6. figma_get_prototype_flows for screen-to-screen navigation, overlays, triggers and animations.
7. figma_get_svg for icons; figma_get_image_fills to download bitmap assets; figma_export_images for renders.

Node ids use the "123:456" form (URL form "123-456" is accepted). Notes in the results flag places where CSS can't express a Figma feature exactly (diamond gradients, corner smoothing, noise effects, ...). Mention them to the user instead of guessing.
`.trim();

const MAX_OUT = Number(process.env.FIGMA_MCP_MAX_OUTPUT_CHARS || 120_000);
const log = (m: string) => { if (process.env.FIGMA_MCP_QUIET !== "1") process.stderr.write(`[${APP}] ${m}\n`); };

function ok(data: unknown) {
  let text = typeof data === "string" ? data : JSON.stringify(data);
  if (text.length > MAX_OUT) {
    // last-resort guard (tools budget their own output): keep the result valid JSON
    const note = `Output exceeded ${MAX_OUT} chars and was cut. Narrow the request: smaller depth, a child nodeId, or a filter.`;
    text = typeof data === "string" ? `${text.slice(0, MAX_OUT)}\n\n[${note}]` : JSON.stringify({ truncated: true, note, partialJson: text.slice(0, MAX_OUT) });
  }
  return { content: [{ type: "text" as const, text }] };
}
function fail(e: any) {
  const msg = e instanceof FigmaRateLimitError ? e.message : e?.message ?? String(e);
  return { content: [{ type: "text" as const, text: `Error: ${msg}` }], isError: true };
}
const wrap = <A,>(fn: (a: A) => Promise<unknown>) => async (a: A) => { try { return ok(await fn(a)); } catch (e) { log(`tool error: ${(e as Error).message}`); return fail(e); } };

const fileArg = z.string().describe("Figma file URL (figma.com/design/..., /file/..., /proto/..., branch URLs) or bare file key");
const nodeArg = z.string().optional().describe('Node id like "12:345" (or URL form "12-345"). Optional when the file URL contains ?node-id=');
const freshArg = z.enum(["cache-first", "check", "force"]).optional().describe('cache-first (default): use the cache and re-check the version via Tier 3 /meta at most every FIGMA_FRESHNESS_TTL_SEC. check: always re-check the version (1 Tier 3 call). force: re-download (1 TIER 1 call, avoid).');

export function createServer(design: FigmaDesign) {
  const server = new McpServer({ name: APP, version: "1.0.0" }, { instructions: SERVER_INSTRUCTIONS });
  const need = (file: string, nodeId?: string) => {
    const id = design.resolveNodeId(file, nodeId);
    if (!id) throw new Error("nodeId is required (or pass a URL containing ?node-id=). Use figma_get_file_overview / figma_search_nodes to find ids.");
    return id;
  };
  const ro = { readOnlyHint: true, openWorldHint: true } as const;

  server.registerTool("figma_rate_limit_status", {
    title: "Rate limit & cache status",
    description: "FREE (no API call). Shows the Figma REST calls made with this token per tier (last minute/hour/30 days, persisted across sessions), the last 429 response (Retry-After, plan tier, seat type), the client-side limits, and which files are cached locally. Check it before any Tier 1 operation.",
    inputSchema: {}, annotations: ro,
  }, wrap(async () => design.usage()));

  server.registerTool("figma_get_file_overview", {
    title: "File overview",
    description: "Start here. Shows file name/version, pages, the top-level frames (screens) on each page with sizes, prototype starting points, and component/style counts. COST: first use of a file = 1 Tier 1 call (whole file cached on disk); afterwards free (plus an occasional Tier 3 version check).",
    inputSchema: { file: fileArg, freshness: freshArg }, annotations: ro,
  }, wrap(async (a: any) => design.overview(a.file, a.freshness)));

  server.registerTool("figma_search_nodes", {
    title: "Search nodes",
    description: "FREE (local). Find nodes by layer name (substring or /regex/), type (FRAME, TEXT, INSTANCE, COMPONENT, COMPONENT_SET, VECTOR, RECTANGLE, GROUP, SECTION, ...), text content, page, or ancestor. Returns ids, paths, sizes.",
    inputSchema: {
      file: fileArg,
      query: z.string().optional().describe("Layer-name filter: case-insensitive substring, or /regex/"),
      types: z.array(z.string()).optional(),
      text: z.string().optional().describe("Match TEXT nodes whose characters contain this (substring or /regex/)"),
      pageId: z.string().optional(),
      withinNodeId: z.string().optional().describe("Only descendants of this node"),
      includeHidden: z.boolean().optional(),
      limit: z.number().int().min(1).max(500).optional(),
    }, annotations: ro,
  }, wrap(async (a: any) => design.search(a.file, a)));

  server.registerTool("figma_get_node", {
    title: "Get node (structure + CSS)",
    description: "FREE (local). Node subtree as compact JSON: id, name, type, size, position relative to the parent, text, applied style names, component/instance props, variant definitions, interactions, bound variables, export settings, and computed CSS per node (+ notes where CSS can't match Figma). Depth-limited and size-capped. format=raw returns Figma's untouched JSON (every property, for exactness). Set geometry=true for vector paths.",
    inputSchema: {
      file: fileArg, nodeId: nodeArg,
      depth: z.number().int().min(0).max(50).optional().describe("Child depth (default 4). Reduced automatically if the output is too big."),
      format: z.enum(["simplified", "raw"]).optional(),
      includeCss: z.boolean().optional().describe("simplified format: include CSS (default true)"),
      includeHidden: z.boolean().optional(),
      geometry: z.boolean().optional().describe("raw format: include fillGeometry/strokeGeometry paths"),
      maxChars: z.number().int().optional(),
    }, annotations: ro,
  }, wrap(async (a: any) => design.node(a.file, need(a.file, a.nodeId), a)));

  server.registerTool("figma_get_css", {
    title: "Get CSS",
    description: "FREE (local). Exact CSS for a node (optionally its descendants): layout (auto layout -> flex/grid, sizing hug/fill/fixed, min/max, absolute positioning with constraints), backgrounds (solid, linear/radial/conic gradients with Figma's exact handle geometry, image fills), borders/outlines (inside/center/outside, per-side), radius, shadows, blurs, backdrop blur, opacity, blend modes, typography, text truncation, overflow/scroll, sticky. Includes fidelity notes.",
    inputSchema: { file: fileArg, nodeId: nodeArg, includeChildren: z.boolean().optional(), maxDepth: z.number().int().min(0).max(20).optional(), maxChars: z.number().int().optional() }, annotations: ro,
  }, wrap(async (a: any) => design.css(a.file, need(a.file, a.nodeId), a)));

  server.registerTool("figma_get_code", {
    title: "Generate HTML + CSS",
    description: "FREE (local). HTML + CSS for a frame/component subtree: semantic text (spans for mixed styles, lists, links), vector groups inlined as SVG, image fills as backgrounds (local paths once figma_get_image_fills has been run), data-figma-id on every element, data-on-* attributes for prototype interactions, data-component for instances. Use it as a structural reference and adapt it to your framework.",
    inputSchema: { file: fileArg, nodeId: nodeArg, maxDepth: z.number().int().min(1).max(60).optional(), inlineSvg: z.boolean().optional(), maxChars: z.number().int().optional().describe("Size budget (default 90000); depth is reduced to fit") }, annotations: ro,
  }, wrap(async (a: any) => {
    const r = await design.code(a.file, need(a.file, a.nodeId), a);
    const notes = r.notes.slice(0, 80).map((n) => "- " + n).join("\n") + (r.notes.length > 80 ? `\n- ... ${r.notes.length - 80} more notes` : "");
    const depth = r.depthUsed ? `<!-- depth limited to ${r.depthUsed} levels to fit the size budget; call figma_get_code on deeper child ids (see data-figma-id) -->\n` : "";
    return `${depth}<!-- HTML -->\n${r.html}\n/* CSS */\n${r.css}\n\n/* NOTES */\n${notes}`;
  }));

  server.registerTool("figma_get_text", {
    title: "Get text content & styles",
    description: "FREE (local). Every TEXT node under a node: exact characters, base CSS, applied text style, per-run style overrides (bold/colour/size spans), hyperlinks, list types, and ready-to-use HTML.",
    inputSchema: { file: fileArg, nodeId: nodeArg, includeCss: z.boolean().optional().describe("Include per-text CSS (default true)"), maxChars: z.number().int().optional() }, annotations: ro,
  }, wrap(async (a: any) => design.text(a.file, need(a.file, a.nodeId), a)));

  server.registerTool("figma_get_svg", {
    title: "Get SVG (local)",
    description: "FREE (local, no Tier 1 cost). SVG for an icon/vector/frame, rebuilt from Figma's own vector geometry (fillGeometry/strokeGeometry, so it matches Figma's outlines and stroke alignment), with gradients, masks, clipping, opacity, blend modes, drop/inner shadows and blur. Text becomes <text> elements. When pixel-exact text outlines are needed, use figma_export_images format=svg (Tier 1).",
    inputSchema: { file: fileArg, nodeId: nodeArg, saveTo: z.string().optional().describe("Optional file path to write the .svg"), includeIds: z.boolean().optional(), bounds: z.enum(["render", "node"]).optional().describe("render (default): viewBox covers shadows and outside strokes. node: viewBox = the layer box with overflow visible, best for embedding in a layout at the layer position") }, annotations: ro,
  }, wrap(async (a: any) => design.svgLocal(a.file, need(a.file, a.nodeId), a)));

  server.registerTool("figma_get_styles", {
    title: "Get styles",
    description: "FREE (local). Color, text, effect and grid styles used in the file (local + library) with their resolved CSS, description, usage count and an example node. Values come from the nodes that apply each style, so remote library styles resolve too. Filter by type/query; includeRaw adds the raw Figma objects.",
    inputSchema: {
      file: fileArg,
      type: z.enum(["FILL", "TEXT", "EFFECT", "GRID"]).optional(),
      query: z.string().optional().describe("Style-name filter (substring or /regex/)"),
      includeRaw: z.boolean().optional().describe("Also return the raw Figma paint/type/effect objects"),
      includeUnused: z.boolean().optional().describe("Include styles declared but not applied to any node in this file"),
    }, annotations: ro,
  }, wrap(async (a: any) => design.stylesFiltered(a.file, a)));

  server.registerTool("figma_get_design_tokens", {
    title: "Get design tokens",
    description: "Design tokens: styles (color/typography/effects) with values, variables with modes/themes (Enterprise plans via REST; otherwise every variable binding found in the file with its resolved value), the color palette with usage counts, and fonts. format=css gives :root custom properties (+ [data-theme] blocks per variable mode). COST: free, except one Tier 2 variables call per file version (the result, including 'not available', is cached).",
    inputSchema: { file: fileArg, format: z.enum(["json", "css"]).optional(), includeRaw: z.boolean().optional().describe("json format: include the raw Figma values of each style") }, annotations: ro,
  }, wrap(async (a: any) => design.tokens(a.file, a.format ?? "json", a)));

  server.registerTool("figma_get_variables", {
    title: "Get variables / themes",
    description: "Figma variables (collections, modes such as light/dark, values per mode, aliases, code syntax) via GET /v1/files/:key/variables/local (Tier 2, Enterprise-only, cached per version). Always included as a fallback: the variable bindings in the file with resolved values, and the nodes that override a variable mode (theme switches).",
    inputSchema: { file: fileArg }, annotations: ro,
  }, wrap(async (a: any) => design.variables(a.file)));

  server.registerTool("figma_get_fonts", {
    title: "Get fonts",
    description: "FREE (local). Font families, weights and italics used, PostScript names, sizes used, and a Google Fonts CSS URL per family (valid only if the family is on Google Fonts).",
    inputSchema: { file: fileArg }, annotations: ro,
  }, wrap(async (a: any) => design.fonts(a.file)));

  server.registerTool("figma_get_colors", {
    title: "Get color palette",
    description: "FREE (local). Every distinct color used (fills, strokes, gradient stops, shadows), sorted by usage, with the style names that apply it.",
    inputSchema: { file: fileArg, limit: z.number().int().min(1).max(5000).optional().describe("Max colors (default 100, most used first)") }, annotations: ro,
  }, wrap(async (a: any) => design.colors(a.file, a.limit)));

  server.registerTool("figma_get_components", {
    title: "List components",
    description: "FREE (local). Local component sets/components with property definitions (variants, booleans, text, instance swap), descriptions, page and instance counts, plus the remote library components that are referenced. Filter with query; default limit 150.",
    inputSchema: { file: fileArg, query: z.string().optional().describe("Name filter (substring or /regex/)"), limit: z.number().int().min(1).max(5000).optional(), includeRemote: z.boolean().optional() }, annotations: ro,
  }, wrap(async (a: any) => design.components(a.file, a)));

  server.registerTool("figma_get_component_states", {
    title: "Component states -> pseudo-classes",
    description: "FREE (local). For a component set (or one of its variants or instances): finds the interaction-state property (State=Default/Hover/Pressed/Focused/Disabled..., also older '<Name> – HOVER' naming), diffs each state against the default (per child layer: CSS changes, shown/hidden/added layers, text changes), maps states to :hover / :active / :focus-visible / :disabled / [aria-*], and adds the interactive-component transitions (ON_HOVER/ON_PRESS -> CHANGE_TO with duration and easing, springs converted to CSS linear()). Includes a CSS example. Pass property (e.g. 'Color Mode', 'Size') to diff any other variant property instead; the result uses [data-<property>=<value>] selectors, which is handy for themes.",
    inputSchema: {
      file: fileArg, nodeId: nodeArg,
      property: z.string().optional().describe("Variant property to diff (default: the detected interaction-state property)"),
      maxGroups: z.number().int().min(1).max(200).optional().describe("Max combinations of the other properties to diff (default 4)"),
    }, annotations: ro,
  }, wrap(async (a: any) => design.componentStates(a.file, need(a.file, a.nodeId), { property: a.property, maxGroups: a.maxGroups })));

  server.registerTool("figma_get_prototype_flows", {
    title: "Prototype flows",
    description: "FREE (local). The prototype's behaviour: flow starting points, the screens reachable from each flow, and every interaction as a readable line (screen > layer on TRIGGER: NAVIGATE/OVERLAY/SWAP/SCROLL_TO/CHANGE_TO/BACK/CLOSE/URL -> destination [transition, duration, easing]). Also covers conditionals, set-variable actions, timeouts and delays. Set includeEdges=true for structured edges with overlay settings.",
    inputSchema: { file: fileArg, pageId: z.string().optional(), includeEdges: z.boolean().optional() }, annotations: ro,
  }, wrap(async (a: any) => design.flows(a.file, a.pageId, a.includeEdges)));

  server.registerTool("figma_get_interactions", {
    title: "Interactions of a node",
    description: "FREE (local). Every prototype interaction on a node and its descendants: what happens on click/hover/press/drag/key/timeout, the destination, and the transition/animation (type, direction, duration ms, CSS easing).",
    inputSchema: { file: fileArg, nodeId: nodeArg }, annotations: ro,
  }, wrap(async (a: any) => design.interactions(a.file, need(a.file, a.nodeId))));

  server.registerTool("figma_get_image_fills", {
    title: "Download image fills",
    description: "Downloads the original bitmap assets (photos, illustrations) used as image fills, for the whole file or a subtree, and returns local paths keyed by imageRef. COST: 1 Tier 2 call per file version (skipped when everything is already downloaded); the downloads themselves are not rate limited. Afterwards figma_get_css/figma_get_code use the local paths in url().",
    inputSchema: { file: fileArg, nodeId: z.string().optional(), outputDir: z.string().optional().describe("Directory to save into (default: the cache assets dir)") }, annotations: ro,
  }, wrap(async (a: any) => design.downloadImageFills(a.file, { nodeId: a.nodeId, outputDir: a.outputDir })));

  server.registerTool("figma_export_images", {
    title: "Render nodes (Tier 1!)",
    description: "Renders nodes with Figma's renderer as PNG/JPG/SVG/PDF and saves them locally. COST: 1 TIER 1 call per invocation (the scarcest quota: View/Collab seats get ~20/month). Pass ALL the node ids you need in ONE call. Results are cached per file version + options, so repeating a call is free. Prefer figma_get_svg (free) for icons. Use this for visual references of whole screens or exact text-outlined SVGs.",
    inputSchema: {
      file: fileArg,
      nodeIds: z.array(z.string()).min(1).describe("All node ids to render, batched in one request"),
      format: z.enum(["png", "jpg", "svg", "pdf"]).optional(),
      scale: z.number().min(0.01).max(4).optional().describe("Raster scale (default 2)"),
      outputDir: z.string().optional(),
      svgOutlineText: z.boolean().optional(), svgIncludeId: z.boolean().optional(), svgSimplifyStroke: z.boolean().optional(),
      useAbsoluteBounds: z.boolean().optional(), contentsOnly: z.boolean().optional(),
    }, annotations: ro,
  }, wrap(async (a: any) => design.exportImages(a.file, a.nodeIds, a)));

  server.registerTool("figma_get_comments", {
    title: "Design comments",
    description: "Comments on the file (designer notes to developers), with the node each one is pinned to. COST: 1 Tier 2 call per file version (cached).",
    inputSchema: { file: fileArg }, annotations: ro,
  }, wrap(async (a: any) => design.comments(a.file)));

  server.registerTool("figma_get_dev_resources", {
    title: "Dev resources",
    description: "Dev Mode resources (links to code, Storybook, docs) attached to nodes. COST: 1 Tier 2 call per file version (cached).",
    inputSchema: { file: fileArg }, annotations: ro,
  }, wrap(async (a: any) => design.devResources(a.file)));

  return server;
}

export async function main() {
  const { token, source } = resolveToken();
  if (!token) log(`WARNING: no Figma token yet. Tools will explain how to add one (npx ${APP} login, or FIGMA_TOKEN in the MCP config).`);
  const design = new FigmaDesign({
    cacheDir: process.env.FIGMA_CACHE_DIR || undefined,
    assetsDir: process.env.FIGMA_ASSETS_DIR || undefined,
    freshnessTtlSec: process.env.FIGMA_FRESHNESS_TTL_SEC ? Number(process.env.FIGMA_FRESHNESS_TTL_SEC) : undefined,
    log,
  });
  const server = createServer(design);
  await server.connect(new StdioServerTransport());
  log(`ready (token: ${source}, cache: ${design.store.cacheDir})`);
}
