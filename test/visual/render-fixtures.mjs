// Downloads Figma's own renders of the nodes listed in a fixture file (reference images for compare.mjs).
// COST: 1 Tier 1 call (all nodes batched into one /v1/images request); cached afterwards.
// usage: FIGMA_TOKEN=... node test/visual/render-fixtures.mjs test/fixtures/ui2-nodes.json test/fixtures/ui2-renders
import fs from "node:fs";
import { FigmaDesign } from "../../dist/index.js";

const [fixturePath, outDir] = process.argv.slice(2);
if (!fixturePath || !outDir) { console.error("usage: node test/visual/render-fixtures.mjs <nodes.json> <outDir>"); process.exit(2); }
const fx = JSON.parse(fs.readFileSync(fixturePath, "utf8"));
const d = new FigmaDesign({ log: console.error });
const r = await d.exportImages(fx.file, fx.nodes, { format: "png", scale: 2, useAbsoluteBounds: true, outputDir: outDir });
console.log(`Tier 1 calls used: ${r.tier1CallsUsed}`);
for (const x of r.results) console.log(`${x.nodeId}  ${x.error ? "ERROR " + x.error : x.path}`);
