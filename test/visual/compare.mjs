// Visual fidelity test: compares Figma's own renders (fixtures, produced once with figma_export_images)
// against (a) our locally rebuilt SVG and (b) our generated HTML/CSS, rendered in headless Chromium/Edge.
//
// usage: node test/visual/compare.mjs test/fixtures/ui2-nodes.json test/fixtures/ui2-renders [outDir]
// env:   FIGMA_TOKEN (only needed if the file is not cached), CHROME_PATH (optional)
import fs from "node:fs";
import path from "node:path";
import { PNG } from "pngjs";
import pixelmatch from "pixelmatch";
import puppeteer from "puppeteer-core";
import { FigmaDesign } from "../../dist/index.js";

const [fixturePath, rendersDir, outDir = path.join(path.dirname(fixturePath), "visual-report")] = process.argv.slice(2);
const fx = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
fs.mkdirSync(outDir, { recursive: true });

const d = new FigmaDesign({ token: process.env.FIGMA_TOKEN || "cached-only", freshnessTtlSec: 10 ** 9 });
const f = await d.file(fx.file);
let imageUrls = {};
try { const r = await d.downloadImageFills(fx.file, {}); for (const x of r.downloaded ?? []) if (x.path) imageUrls[x.imageRef] = "file:///" + x.path.replace(/\\/g, "/"); } catch (e) { console.error("image fills:", e.message); }

const exe = process.env.CHROME_PATH || ["C:/Program Files/Google/Chrome/Application/chrome.exe", "C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe", "/usr/bin/google-chrome", "/Applications/Google Chrome.app/Contents/MacOS/Google Chrome"].find((p) => fs.existsSync(p));
const browser = await puppeteer.launch({ executablePath: exe, headless: true, userDataDir: fs.mkdtempSync(path.join((await import("node:os")).tmpdir(), "figma-vis-")), args: ["--no-first-run", "--no-default-browser-check", "--allow-file-access-from-files", "--font-render-hinting=none"] });
const page = await browser.newPage();

const fonts = [...new Set((await d.fonts(fx.file)).fonts.map((x) => x.googleFontsUrl))].filter((u) => /Inter|Roboto|Poppins|DM|Manrope|Montserrat|Space|Outfit|Sora|Lexend|Nunito|Open|Lato|Work/.test(u));
const head = `<meta charset="utf-8">${fonts.map((u) => `<link rel="stylesheet" href="${u}">`).join("")}<style>html,body{margin:0;padding:0;background:transparent}</style>`;

async function shot(html, w, h) {
  await page.setViewport({ width: Math.ceil(w), height: Math.ceil(h), deviceScaleFactor: 2 });
  await page.setContent(`<!doctype html><html><head>${head}</head><body>${html}</body></html>`, { waitUntil: "load", timeout: 60000 });
  await page.evaluate(() => Promise.race([document.fonts.ready, new Promise((r) => setTimeout(r, 3000))]));
  return PNG.sync.read(await page.screenshot({ clip: { x: 0, y: 0, width: w, height: h }, omitBackground: true }));
}

function fit(img, W, H) {
  if (img.width === W && img.height === H) return img;
  const out = new PNG({ width: W, height: H });
  for (let y = 0; y < Math.min(H, img.height); y++) for (let x = 0; x < Math.min(W, img.width); x++) {
    const s = (y * img.width + x) * 4, t = (y * W + x) * 4;
    for (let k = 0; k < 4; k++) out.data[t + k] = img.data[s + k];
  }
  return out;
}

/** Boxes (in 2x px, relative to the root) of every visible TEXT layer, padded: glyph rasterisation can never match. */
function textMask(root) {
  const rb = root.absoluteBoundingBox, boxes = [];
  const walk = (n) => {
    if (n.visible === false) return;
    if (n.type === "TEXT" && n.absoluteBoundingBox) {
      const b = n.absoluteBoundingBox, pad = 3;
      boxes.push([Math.floor((b.x - rb.x) * 2) - pad, Math.floor((b.y - rb.y) * 2) - pad, Math.ceil((b.x - rb.x + b.width) * 2) + pad, Math.ceil((b.y - rb.y + b.height) * 2) + pad]);
    }
    for (const c of n.children ?? []) walk(c);
  };
  walk(root);
  return (x, y) => boxes.some(([x0, y0, x1, y1]) => x >= x0 && x < x1 && y >= y0 && y < y1);
}

function compare(ref, got, name, inText) {
  const W = ref.width, H = ref.height;
  const g = fit(got, W, H);
  const diff = new PNG({ width: W, height: H });
  const bad = pixelmatch(ref.data, g.data, diff.data, W, H, { threshold: 0.15, includeAA: false });
  let content = 0, contentNT = 0, badNT = 0;
  for (let y = 0; y < H; y++) for (let x = 0; x < W; x++) {
    const i = (y * W + x) * 4;
    const isContent = ref.data[i + 3] > 8 || g.data[i + 3] > 8;
    if (!isContent) continue;
    content++;
    if (inText(x, y)) continue;
    contentNT++;
    // pixelmatch paints mismatches red (255,0,0) and AA differences yellow; count only red
    if (diff.data[i] === 255 && diff.data[i + 1] === 0 && diff.data[i + 2] === 0) badNT++;
  }
  fs.writeFileSync(path.join(outDir, name + "-diff.png"), PNG.sync.write(diff));
  fs.writeFileSync(path.join(outDir, name + ".png"), PNG.sync.write(g));
  return {
    mismatchPx: bad, contentPx: content, pctOfContent: content ? +((100 * bad) / content).toFixed(2) : 0,
    nonTextMismatchPx: badNT, nonTextPct: contentNT ? +((100 * badNT) / contentNT).toFixed(3) : 0,
    sizeMatch: got.width === W && got.height === H, got: `${got.width}x${got.height}`, ref: `${W}x${H}`,
  };
}

const results = [];
for (const id of fx.nodes) {
  const n = f.node(id);
  const refFile = fs.readdirSync(rendersDir).find((x) => x.startsWith(id.replace(/[:;]/g, "-") + "@"));
  if (!refFile) { results.push({ id, name: n.name, error: "no reference render" }); continue; }
  const ref = PNG.sync.read(fs.readFileSync(path.join(rendersDir, refFile)));
  fs.copyFileSync(path.join(rendersDir, refFile), path.join(outDir, `${id.replace(/[:;]/g, "-")}-figma.png`));
  const w = n.absoluteBoundingBox.width, h = n.absoluteBoundingBox.height;
  const safe = id.replace(/[:;]/g, "-");

  // (a) local SVG, placed so that the node's box sits at 0,0
  // bounds "node": viewBox == the layer box (effects overflow visibly), so it sits at 0,0 with no fractional offset
  const s = (await d.svgLocal(fx.file, id, { bounds: "node" })).svg;
  const svgHtml = `<div style="position:relative;width:${w}px;height:${h}px;overflow:hidden">${s.replace(/figma-image:([0-9a-f]+)/g, (m, r) => imageUrls[r] ?? m).replace("<svg ", '<svg style="display:block;overflow:visible" ')}</div>`;
  fs.writeFileSync(path.join(outDir, safe + "-local.svg"), s);
  const inText = textMask(n);
  const svgRes = compare(ref, await shot(svgHtml, w, h), safe + "-svg", inText);

  // (b) generated HTML + CSS
  const code = await d.code(fx.file, id);
  const css = code.css.replace(/figma-image:([0-9a-f]+)/g, (m, r) => imageUrls[r] ?? m);
  const html = code.html.replace(/figma-image:([0-9a-f]+)/g, (m, r) => imageUrls[r] ?? m);
  fs.writeFileSync(path.join(outDir, safe + "-code.html"), `<!doctype html><html><head>${head}<style>${css}</style></head><body>${html}</body></html>`);
  const htmlRes = compare(ref, await shot(`<style>${css}</style>${html}`, w, h), safe + "-html", inText);
  results.push({ id, name: n.name, type: n.type, size: `${w}x${h}`, svg: svgRes, html: htmlRes });
  const f2 = (v) => String(v).padStart(6);
  console.log(`${id.padEnd(9)} ${n.name.slice(0, 34).padEnd(34)} all: svg ${f2(svgRes.pctOfContent)}% html ${f2(htmlRes.pctOfContent)}%   non-text: svg ${f2(svgRes.nonTextPct)}% (${svgRes.nonTextMismatchPx}px) html ${f2(htmlRes.nonTextPct)}% (${htmlRes.nonTextMismatchPx}px)${svgRes.sizeMatch ? "" : "  size " + svgRes.got + " vs " + svgRes.ref}`);
}
await browser.close();

// side-by-side report
const row = (r) => r.error ? `<tr><td>${r.id}</td><td colspan=6>${r.error}</td></tr>` : (() => { const s = r.id.replace(/[:;]/g, "-"); return `<tr><td><b>${r.name}</b><br><code>${r.id}</code><br>${r.size}</td><td><img src="${s}-figma.png"></td><td><img src="${s}-svg.png"><br>${r.svg.pctOfContent}%</td><td><img src="${s}-svg-diff.png"></td><td><img src="${s}-html.png"><br>${r.html.pctOfContent}%</td><td><img src="${s}-html-diff.png"></td></tr>`; })();
fs.writeFileSync(path.join(outDir, "report.html"), `<!doctype html><meta charset=utf-8><title>Fidelity report</title><style>body{font:13px system-ui;background:#eee}td{vertical-align:top;padding:6px;background:#fff}img{max-width:420px;image-rendering:pixelated;background:repeating-conic-gradient(#ddd 0 25%,#fff 0 50%) 0 0/16px 16px}</style><table><tr><th>node</th><th>Figma render</th><th>local SVG</th><th>diff</th><th>HTML/CSS</th><th>diff</th></tr>${results.map(row).join("")}</table>`);
fs.writeFileSync(path.join(outDir, "results.json"), JSON.stringify(results, null, 1));
const avg = (k) => (results.filter((r) => r[k]).reduce((a, r) => a + r[k].pctOfContent, 0) / results.filter((r) => r[k]).length).toFixed(2);
const avgNT = (k) => (results.filter((r) => r[k]).reduce((a, r) => a + r[k].nonTextPct, 0) / results.filter((r) => r[k]).length).toFixed(3);
console.log(`\nmean mismatch (% of content pixels): svg ${avg("svg")}%  html ${avg("html")}%`);
console.log(`mean NON-TEXT mismatch:               svg ${avgNT("svg")}%  html ${avgNT("html")}%\nreport: ${path.join(outDir, "report.html")}`);
