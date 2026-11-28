// Unit tests on synthetic Figma JSON (shapes taken from the REST API spec) + a mock HTTP server for rate limiting.
import { test } from "node:test";
import assert from "node:assert/strict";
import http from "node:http";
import os from "node:os";
import path from "node:path";
import fs from "node:fs";
import {
  LoadedFile, parseFigmaRef, normalizeNodeId, nodeToCss, paintToCss, textRuns, textToHtml, nodeToSvg,
  prototypeFlows, componentStates, resolveStyles, collectFonts, collectBoundVariables, springToCss, easingToCss,
  tierForPath, FigmaApi, UsageLedger, FigmaRateLimitError, FileStore, generateCode,
} from "../dist/index.js";

const C = (r, g, b, a = 1) => ({ r, g, b, a });
const box = (x, y, w, h) => ({ absoluteBoundingBox: { x, y, width: w, height: h }, size: { x: w, y: h }, relativeTransform: [[1, 0, x], [0, 1, y]] });

function makeFile() {
  const button = (id, name, fill, extra = {}) => ({
    id, name, type: "COMPONENT", ...box(0, id === "1:11" ? 0 : 60, 120, 40),
    layoutMode: "HORIZONTAL", primaryAxisAlignItems: "CENTER", counterAxisAlignItems: "CENTER", itemSpacing: 8,
    paddingLeft: 16, paddingRight: 16, paddingTop: 10, paddingBottom: 10, cornerRadius: 8,
    fills: [{ type: "SOLID", color: fill }], strokes: [], effects: [],
    children: [{ id: id + "1", name: "Label", type: "TEXT", ...box(16, 10, 88, 20), characters: "Buy", fills: [{ type: "SOLID", color: C(1, 1, 1) }], style: { fontFamily: "Inter", fontWeight: 600, fontSize: 14, lineHeightPx: 20, lineHeightUnit: "PIXELS", letterSpacing: 0, textAutoResize: "WIDTH_AND_HEIGHT" }, layoutSizingHorizontal: "HUG", layoutSizingVertical: "HUG" }],
    ...extra,
  });
  const doc = {
    id: "0:0", name: "Document", type: "DOCUMENT",
    children: [{
      id: "0:1", name: "Page", type: "CANVAS",
      flowStartingPoints: [{ nodeId: "2:1", name: "Checkout flow" }],
      children: [
        {
          id: "1:10", name: "Button", type: "COMPONENT_SET", ...box(0, 0, 120, 100),
          componentPropertyDefinitions: { State: { type: "VARIANT", defaultValue: "Default", variantOptions: ["Default", "Hover", "Disabled"] } },
          children: [
            button("1:11", "State=Default", C(0.1, 0.4, 1), { interactions: [{ trigger: { type: "ON_HOVER" }, actions: [{ type: "NODE", destinationId: "1:12", navigation: "CHANGE_TO", transition: { type: "SMART_ANIMATE", easing: { type: "EASE_OUT" }, duration: 0.2 } }] }] }),
            button("1:12", "State=Hover", C(0, 0.3, 0.9)),
            { ...button("1:13", "State=Disabled", C(0.8, 0.8, 0.8)), opacity: 0.5 },
          ],
        },
        {
          id: "2:1", name: "Cart", type: "FRAME", ...box(200, 0, 375, 812), layoutMode: "VERTICAL", itemSpacing: 12, paddingTop: 24, paddingLeft: 16, paddingRight: 16, paddingBottom: 24,
          primaryAxisAlignItems: "MIN", counterAxisAlignItems: "MIN", clipsContent: true,
          fills: [{ type: "GRADIENT_LINEAR", gradientHandlePositions: [{ x: 0.5, y: 0 }, { x: 0.5, y: 1 }, { x: 0, y: 0 }], gradientStops: [{ position: 0, color: C(1, 1, 1) }, { position: 1, color: C(0, 0, 0) }] }],
          effects: [{ type: "DROP_SHADOW", visible: true, color: C(0, 0, 0, 0.25), offset: { x: 0, y: 4 }, radius: 12, spread: 2 }, { type: "BACKGROUND_BLUR", visible: true, radius: 20 }],
          strokes: [{ type: "SOLID", color: C(0, 0, 0, 0.1) }], strokeWeight: 1, strokeAlign: "INSIDE",
          children: [
            { id: "2:2", name: "Title", type: "TEXT", ...box(216, 24, 343, 32), layoutSizingHorizontal: "FILL", layoutSizingVertical: "HUG", characters: "Hello world\nSecond", characterStyleOverrides: [0, 0, 0, 0, 0, 0, 1, 1, 1, 1, 1], styleOverrideTable: { 1: { fontWeight: 700, fills: [{ type: "SOLID", color: C(1, 0, 0) }] } }, fills: [{ type: "SOLID", color: C(0, 0, 0) }], style: { fontFamily: "Inter", fontWeight: 400, fontSize: 24, lineHeightPercentFontSize: 120, lineHeightUnit: "FONT_SIZE_%", letterSpacing: -0.5, textCase: "UPPER", textAutoResize: "HEIGHT" }, styles: { text: "S:t" } },
            { id: "2:3", name: "Buy", type: "INSTANCE", componentId: "1:11", ...box(216, 68, 120, 40), layoutSizingHorizontal: "FIXED", layoutSizingVertical: "FIXED", fills: [], children: [],
              interactions: [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "NODE", destinationId: "3:1", navigation: "NAVIGATE", transition: { type: "SLIDE_IN", direction: "LEFT", easing: { type: "GENTLE" }, duration: 0.6 } }] }] },
            { id: "2:4", name: "Badge", type: "FRAME", ...box(540, 4, 20, 20), layoutPositioning: "ABSOLUTE", constraints: { horizontal: "RIGHT", vertical: "TOP" }, cornerRadius: 10, fills: [{ type: "SOLID", color: C(1, 0, 0) }], boundVariables: { fills: [{ type: "VARIABLE_ALIAS", id: "VariableID:1:2" }] }, children: [] },
          ],
        },
        { id: "3:1", name: "Payment", type: "FRAME", ...box(700, 0, 375, 812), fills: [], children: [
          { id: "3:2", name: "Back", type: "VECTOR", ...box(716, 16, 24, 24), fills: [{ type: "SOLID", color: C(0, 0, 0) }], fillGeometry: [{ path: "M0 0L24 12L0 24Z", windingRule: "NONZERO" }], strokes: [],
            interactions: [{ trigger: { type: "ON_CLICK" }, actions: [{ type: "BACK" }] }] },
        ] },
      ],
    }],
  };
  // fix relative transforms of children to be parent-relative (as the REST API does)
  const fix = (n, px = 0, py = 0) => { for (const c of n.children ?? []) { const b = c.absoluteBoundingBox; if (b && c.relativeTransform) c.relativeTransform = [[1, 0, b.x - px], [0, 1, b.y - py]]; fix(c, b ? b.x : px, b ? b.y : py); } };
  fix(doc.children[0]);
  return new LoadedFile("TESTKEY", { name: "Test", version: "1", lastModified: "", document: doc, components: { "1:11": { key: "k", name: "State=Default", componentSetId: "1:10" } }, componentSets: { "1:10": { key: "ks", name: "Button" } }, styles: { "S:t": { key: "st", name: "Heading/H1", styleType: "TEXT" } } }, Date.now());
}

test("parseFigmaRef handles design/proto/branch URLs and node ids", () => {
  assert.deepEqual(parseFigmaRef("https://www.figma.com/design/AbC123/Name?node-id=12-345&t=x"), { fileKey: "AbC123", branchKey: undefined, nodeId: "12:345" });
  assert.equal(parseFigmaRef("https://www.figma.com/proto/K1/N?starting-point-node-id=1%3A2").nodeId, "1:2");
  assert.equal(parseFigmaRef("https://www.figma.com/design/MAIN/branch/BR4NCH/Name").fileKey, "BR4NCH");
  assert.equal(parseFigmaRef("AbC123").fileKey, "AbC123");
  assert.equal(normalizeNodeId("I1-2;3-4"), "I1:2;3:4");
});

test("tiers map endpoints correctly", () => {
  assert.equal(tierForPath("/v1/files/abc"), 1);
  assert.equal(tierForPath("/v1/files/abc/nodes"), 1);
  assert.equal(tierForPath("/v1/images/abc"), 1);
  assert.equal(tierForPath("/v1/files/abc/images"), 2);
  assert.equal(tierForPath("/v1/files/abc/variables/local"), 2);
  assert.equal(tierForPath("/v1/files/abc/meta"), 3);
  assert.equal(tierForPath("/v1/files/abc/styles"), 3);
  assert.equal(tierForPath("/v1/me"), 3);
});

test("auto layout -> flexbox, gradient, shadow, backdrop blur, border", () => {
  const f = makeFile();
  const { css } = nodeToCss(f.node("2:1"), f.parentOf("2:1"));
  assert.equal(css.display, "flex");
  assert.equal(css["flex-direction"], "column");
  assert.equal(css.gap, "12px");
  assert.equal(css.padding, "24px 16px");
  assert.equal(css.width, "375px");
  assert.equal(css.background, "linear-gradient(180deg, #FFFFFF 0%, #000000 100%)");
  assert.equal(css["box-shadow"], "0 4px 12px 2px rgba(0, 0, 0, 0.25)");
  assert.equal(css["backdrop-filter"], "blur(10px)");
  // inside stroke takes no layout space in Figma -> layout-neutral outline, not a border
  assert.equal(css.border, undefined);
  assert.equal(css.outline, "1px solid rgba(0, 0, 0, 0.1)");
  assert.equal(css["outline-offset"], "-1px");
  // "include stroke in layout" -> a real border
  const inLayout = nodeToCss({ ...f.node("2:1"), strokesIncludedInLayout: true }, null).css;
  assert.equal(inLayout.border, "1px solid rgba(0, 0, 0, 0.1)");
  // per-side weights -> inset shadows merged with effect shadows
  const sides = nodeToCss({ ...f.node("2:1"), individualStrokeWeights: { top: 0, right: 0, bottom: 2, left: 0 } }, null).css;
  assert.equal(sides["box-shadow"], "inset 0 -2px 0 0 rgba(0, 0, 0, 0.1), 0 4px 12px 2px rgba(0, 0, 0, 0.25)");
  assert.equal(css.overflow, "hidden");
});

test("flex children sizing + absolute child with RIGHT constraint", () => {
  const f = makeFile();
  const title = nodeToCss(f.node("2:2"), f.node("2:1")).css;
  assert.equal(title["align-self"], "stretch");
  assert.equal(title["text-transform"], "uppercase");
  assert.equal(title["line-height"], "1.2");
  assert.equal(title["letter-spacing"], "-0.5px");
  const badge = nodeToCss(f.node("2:4"), f.node("2:1")).css;
  assert.equal(badge.position, "absolute");
  assert.equal(badge.right, "15px");
  assert.equal(badge.top, "4px");
  assert.equal(badge["border-radius"], "10px");
});

test("linear gradient projection matches CSS geometry for diagonal handles", () => {
  // handles from top-left corner to bottom-right corner of a 200x100 box == CSS 'to bottom right' equivalent
  const p = { type: "GRADIENT_LINEAR", gradientHandlePositions: [{ x: 0, y: 0 }, { x: 1, y: 1 }, { x: 0, y: 1 }], gradientStops: [{ position: 0, color: C(1, 0, 0) }, { position: 1, color: C(0, 0, 1) }] };
  const css = paintToCss(p, 200, 100, {}, []);
  const m = css.match(/linear-gradient\(([-\d.]+)deg, #FF0000 ([-\d.]+)%, #0000FF ([-\d.]+)%\)/);
  assert.ok(m, css);
  assert.ok(Math.abs(Number(m[1]) - 116.57) < 0.05, css);
  // corners project onto 0%/100% of the CSS gradient line only for 'magic corners'; here they land at symmetric positions
  assert.ok(Math.abs(Number(m[2]) + Number(m[3]) - 100) < 0.05, css);
});

test("rich text runs + HTML", () => {
  const f = makeFile();
  const runs = textRuns(f.node("2:2"));
  // "Hello " | "world" (override 1) | newline + "Second" (past the end of the override array = base style)
  assert.equal(runs.length, 3);
  assert.equal(runs[1].text, "world");
  assert.equal(runs[2].text, "\nSecond");
  assert.equal(runs[1].diffCss["font-weight"], "700");
  assert.equal(runs[1].diffCss.color, "#FF0000");
  const html = textToHtml(f.node("2:2"));
  assert.match(html, /Hello <span style="font-weight: 700; color: #FF0000">world<\/span><br>\nSecond/);
});

test("component variants -> :hover / :disabled with transition", () => {
  const f = makeFile();
  const r = componentStates(f, "2:3"); // from an instance
  assert.equal(r.stateProperty, "State");
  const g = r.stateGroups[0];
  assert.equal(g.baseVariant.name, "State=Default");
  const hover = g.states.find((s) => s.value === "Hover");
  assert.equal(hover.pseudo, ":hover");
  assert.equal(hover.changes[0].css.background, "#004DE6");
  assert.equal(hover.transition.durationMs, 200);
  assert.equal(hover.transition.easingCss, "cubic-bezier(0, 0, 0.58, 1)");
  const dis = g.states.find((s) => s.value === "Disabled");
  assert.equal(dis.pseudo, ":disabled");
  assert.equal(dis.changes[0].css.opacity, "0.5");
  assert.match(r.cssExample, /\.button:hover \{\n  background: #004DE6;/);
  assert.match(r.cssExample, /transition: all 200ms cubic-bezier/);
});

test("prototype flows: start point, reachable screens, transitions, BACK", () => {
  const f = makeFile();
  const [page] = prototypeFlows(f);
  assert.equal(page.flows[0].name, "Checkout flow");
  assert.deepEqual(page.flows[0].screens.map((s) => s.name), ["Cart", "Payment"]);
  const nav = page.edges.find((e) => e.action === "NODE" && e.navigation === "NAVIGATE");
  assert.equal(nav.destinationName, "Payment");
  assert.equal(nav.transition.type, "SLIDE_IN");
  assert.match(nav.transition.easingCss, /^linear\(/); // GENTLE spring sampled
  assert.ok(page.edges.some((e) => e.action === "BACK" && e.fromScreenName === "Payment"));
  assert.ok(page.summary.some((l) => l.includes('Cart › "Buy" (2:3) on ON_CLICK: NAVIGATE -> "Payment" [SLIDE_IN')));
});

test("springs settle and produce valid linear() easing", () => {
  const r = springToCss({ mass: 1, stiffness: 100, damping: 15 });
  assert.ok(r.durationMs > 300 && r.durationMs < 2000, String(r.durationMs));
  assert.match(r.easing, /^linear\(0, /);
  assert.ok(r.easing.endsWith(", 1)"));
  assert.equal(easingToCss({ type: "CUSTOM_CUBIC_BEZIER", easingFunctionCubicBezier: { x1: 0.1, y1: 0.2, x2: 0.3, y2: 0.4 } }).css, "cubic-bezier(0.1, 0.2, 0.3, 0.4)");
});

test("styles, fonts and variable bindings resolve from nodes", () => {
  const f = makeFile();
  const st = resolveStyles(f);
  const h1 = st.find((s) => s.name === "Heading/H1");
  assert.equal(h1.value.fontSize, 24);
  assert.equal(h1.css["font-size"], "24px");
  const fonts = collectFonts(f);
  assert.ok(fonts.some((x) => x.family === "Inter" && x.weight === 700)); // from the style override run
  const bv = collectBoundVariables(f);
  assert.equal(bv[0].variableId, "VariableID:1:2");
  assert.deepEqual(bv[0].resolvedValues[0], { hex: "#FF0000", css: "#FF0000" });
});

test("SVG uses vector geometry and codegen emits flex HTML", () => {
  const f = makeFile();
  const { svg } = nodeToSvg(f, "3:2");
  assert.match(svg, /<path d="M0 0L24 12L0 24Z" fill="#000000"\/>/);
  const code = generateCode(f, "2:1");
  assert.match(code.html, /<div class="cart" data-figma-id="2:1">/);
  assert.match(code.html, /data-on-on-click="NAVIGATE:Payment"/);
  assert.match(code.css, /\.cart \{[^}]*display: flex;/);
});

// ---------------- network layer against a mock Figma ----------------

function mockFigma(handler) {
  return new Promise((resolve) => {
    const srv = http.createServer(handler);
    srv.listen(0, "127.0.0.1", () => resolve({ srv, url: `http://127.0.0.1:${srv.address().port}` }));
  });
}
const tmp = () => fs.mkdtempSync(path.join(os.tmpdir(), "figma-mcp-test-"));
const cfg = (o = {}) => ({ perMinute: { 1: 100, 2: 100, 3: 100 }, tier1MonthlyBudget: 0, maxRetryWaitSec: 5, maxRetries: 3, ...o });

test("429 with short Retry-After is waited out and retried", async () => {
  let n = 0;
  const { srv, url } = await mockFigma((req, res) => {
    n++;
    if (n === 1) { res.writeHead(429, { "Retry-After": "1", "X-Figma-Plan-Tier": "starter", "X-Figma-Rate-Limit-Type": "low" }); return res.end("{}"); }
    res.writeHead(200, { "content-type": "application/json" }); res.end(JSON.stringify({ ok: true }));
  });
  const dir = tmp();
  const ledger = new UsageLedger(path.join(dir, "l.json"));
  const api = new FigmaApi({ token: "t", baseUrl: url, rateLimit: cfg(), ledger });
  const t0 = Date.now();
  assert.deepEqual(await api.get("/v1/files/abc/meta"), { ok: true });
  assert.ok(Date.now() - t0 >= 1000);
  assert.equal(n, 2);
  const s = await ledger.summary();
  assert.equal(s.last_429.planTier, "starter");
  assert.equal(s.last_429.rateLimitType, "low");
  srv.close();
});

test("429 with a long Retry-After fails fast with an actionable error (no retry storm)", async () => {
  let n = 0;
  const { srv, url } = await mockFigma((req, res) => { n++; res.writeHead(429, { "Retry-After": "345600", "X-Figma-Rate-Limit-Type": "low", "X-Figma-Upgrade-Link": "https://www.figma.com/pricing" }); res.end("{}"); });
  const api = new FigmaApi({ token: "t", baseUrl: url, rateLimit: cfg(), ledger: new UsageLedger(path.join(tmp(), "l.json")) });
  await assert.rejects(api.get("/v1/files/abc"), (e) => e instanceof FigmaRateLimitError && e.retryAfterSec === 345600 && /4\.0 days/.test(e.message) && /pricing/.test(e.message));
  assert.equal(n, 1);
  srv.close();
});

test("client-side limiter spaces calls within a tier", async () => {
  const { srv, url } = await mockFigma((req, res) => { res.writeHead(200); res.end("{}"); });
  const api = new FigmaApi({ token: "t", baseUrl: url, rateLimit: cfg({ perMinute: { 1: 100, 2: 100, 3: 2 }, windowMs: 1500 }), ledger: new UsageLedger(path.join(tmp(), "l.json")) });
  await api.get("/v1/me"); await api.get("/v1/me");
  const started = Date.now();
  const third = api.get("/v1/me");
  const timeout = new Promise((r) => setTimeout(() => r("queued"), 400));
  assert.equal(await Promise.race([third.then(() => "sent"), timeout]), "queued");
  await third;
  assert.ok(Date.now() - started >= 1000, "third call waited for the window");
  srv.close();
});

test("monthly Tier 1 budget guard refuses before calling Figma", async () => {
  let n = 0;
  const { srv, url } = await mockFigma((req, res) => { n++; res.writeHead(200); res.end("{}"); });
  const ledger = new UsageLedger(path.join(tmp(), "l.json"));
  const api = new FigmaApi({ token: "t", baseUrl: url, rateLimit: cfg({ tier1MonthlyBudget: 1 }), ledger });
  await api.get("/v1/files/a");
  await assert.rejects(api.get("/v1/files/b"), /budget exhausted: 1\/1/);
  assert.equal(n, 1);
  srv.close();
});

test("file store: one Tier 1 fetch per version, Tier 3 freshness checks, refetch on new version", async () => {
  let version = "100";
  const hits = { file: 0, meta: 0 };
  const { srv, url } = await mockFigma((req, res) => {
    const u = new URL(req.url, "http://x");
    res.writeHead(200, { "content-type": "application/json" });
    if (u.pathname === "/v1/files/KEY") { hits.file++; assert.equal(u.searchParams.get("geometry"), "paths"); return res.end(JSON.stringify({ name: "F", version, lastModified: "x", document: { id: "0:0", type: "DOCUMENT", children: [{ id: "0:1", type: "CANVAS", children: [] }] } })); }
    if (u.pathname === "/v1/files/KEY/meta") { hits.meta++; return res.end(JSON.stringify({ file: { version } })); }
    res.end("{}");
  });
  const dir = tmp();
  const mk = () => new FileStore(new FigmaApi({ token: "t", baseUrl: url, rateLimit: cfg(), ledger: new UsageLedger(path.join(dir, "l.json")) }), { cacheDir: dir, freshnessTtlSec: 0 });
  const a = mk();
  assert.equal((await a.getFile("KEY")).version, "100");
  assert.equal((await a.getFile("KEY")).version, "100");
  assert.equal(hits.file, 1);
  assert.equal(hits.meta, 1);
  // new process, same disk cache: no Tier 1
  const b = mk();
  await b.getFile("KEY");
  assert.equal(hits.file, 1);
  version = "101";
  assert.equal((await b.getFile("KEY")).version, "101");
  assert.equal(hits.file, 2);
  // concurrent callers share one request
  version = "102";
  const c = mk();
  await Promise.all([c.getFile("KEY", "check"), c.getFile("KEY", "check"), c.getFile("KEY", "check")]);
  assert.equal(hits.file, 3);
  srv.close();
});

test("ledger: concurrent writers (separate processes/instances) never lose entries", async () => {
  const file = path.join(tmp(), "usage-ledger.json");
  const a = new UsageLedger(file), b = new UsageLedger(file);
  await Promise.all(Array.from({ length: 40 }, (_, i) => (i % 2 ? a : b).record({ t: Date.now(), tier: (i % 3) + 1, path: "/v1/x" + i, status: 200 })));
  const s = await new UsageLedger(file).summary();
  assert.equal(s.last_30_days.tier1 + s.last_30_days.tier2 + s.last_30_days.tier3, 40);
});

test("token resolution: --token > env > saved login, placeholders ignored", async () => {
  const { resolveToken, writeConfig } = await import("../dist/config.js");
  const home = tmp();
  const env = { FIGMA_MCP_HOME: home };
  assert.equal(resolveToken(["node", "cli"], env).source, "none");
  writeConfig({ token: "figd_saved" }, env);
  assert.deepEqual(resolveToken(["node", "cli"], env), { token: "figd_saved", source: "saved login" });
  assert.equal(resolveToken(["node", "cli"], { ...env, FIGMA_TOKEN: "${input:figma-token}" }).token, "figd_saved");
  assert.equal(resolveToken(["node", "cli"], { ...env, FIGMA_TOKEN: "figd_env" }).token, "figd_env");
  assert.equal(resolveToken(["node", "cli", "--token", "figd_flag"], { ...env, FIGMA_TOKEN: "figd_env" }).token, "figd_flag");
});
