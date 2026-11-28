// End-to-end: spawn the MCP server over stdio with a real MCP client and call every tool against a real Figma file.
// usage: FIGMA_TOKEN=... node test/mcp-e2e.mjs <fileKeyOrUrl> [nodeId] [componentNodeId]
// Network cost: 0 if the file is already cached (plus at most 1 Tier 3 version check). Tier 1 tools are NOT called
// unless E2E_ALLOW_TIER1=1.
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
import { fileURLToPath } from "node:url";
import path from "node:path";

const [file, nodeArg, compArg] = process.argv.slice(2);
if (!file) { console.error("usage: node test/mcp-e2e.mjs <fileKeyOrUrl> [nodeId] [componentNodeId]"); process.exit(2); }
const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), "..");
const transport = new StdioClientTransport({ command: process.execPath, args: [path.join(root, "dist", "cli.js")], env: { ...process.env, FIGMA_MCP_QUIET: "1" }, stderr: "inherit" });
const client = new Client({ name: "e2e", version: "1.0.0" });
await client.connect(transport);

const instr = client.getInstructions();
const tools = (await client.listTools()).tools;
console.log(`server instructions: ${instr?.length ?? 0} chars; tools: ${tools.length}`);
let failures = 0;
const call = async (name, args, check) => {
  const t = Date.now();
  const r = await client.callTool({ name, arguments: args });
  const text = r.content?.[0]?.text ?? "";
  let ok = !r.isError, why = "";
  if (ok && check) { try { const v = check(text); if (v !== true) { ok = false; why = String(v); } } catch (e) { ok = false; why = e.message; } }
  if (!ok) failures++;
  console.log(`${ok ? "PASS" : "FAIL"} ${name.padEnd(28)} ${String(Date.now() - t).padStart(5)}ms ${String(text.length).padStart(7)} chars ${ok ? "" : "-> " + (why || text.slice(0, 300))}`);
  return text;
};
const J = (t) => JSON.parse(t);

const ov = J(await call("figma_get_file_overview", { file }, (t) => J(t).pages.length > 0 || "no pages"));
const firstFrame = nodeArg || ov.pages[0].topLevel.find((x) => x.children > 0)?.id;
await call("figma_rate_limit_status", {}, (t) => "last_30_days" in J(t) || "missing counts");
const s = J(await call("figma_search_nodes", { file, types: ["COMPONENT", "COMPONENT_SET", "INSTANCE"], limit: 5 }, (t) => J(t).total >= 0 || "bad"));
await call("figma_search_nodes", { file, text: "/./", limit: 3 }, (t) => Array.isArray(J(t).results) || "bad");
await call("figma_get_node", { file, nodeId: firstFrame, depth: 2 }, (t) => J(t).node.id === firstFrame || "wrong node");
await call("figma_get_node", { file, nodeId: firstFrame, format: "raw", depth: 1 }, (t) => J(t).node.type !== undefined || "no type");
await call("figma_get_css", { file, nodeId: firstFrame, includeChildren: true, maxDepth: 1 }, (t) => J(t).items.length > 0 || "no items");
await call("figma_get_code", { file, nodeId: firstFrame, maxDepth: 4 }, (t) => t.includes("<!-- HTML -->") && t.includes("data-figma-id") || "no html");
await call("figma_get_text", { file, nodeId: firstFrame }, (t) => "texts" in J(t) || "bad");
await call("figma_get_svg", { file, nodeId: s.results.find((r) => r.type !== "INSTANCE")?.id ?? firstFrame }, (t) => J(t).svg.startsWith("<svg") || "no svg");
await call("figma_get_styles", { file }, (t) => Array.isArray(J(t).styles) || "bad");
await call("figma_get_design_tokens", { file }, (t) => Array.isArray(J(t).colorPalette) || "bad");
await call("figma_get_design_tokens", { file, format: "css" }, (t) => J(t).css.startsWith(":root {") || "bad css");
await call("figma_get_variables", { file }, (t) => "boundVariables" in J(t) || "bad");
await call("figma_get_fonts", { file }, (t) => J(t).fonts.length >= 0 || "bad");
await call("figma_get_colors", { file }, (t) => J(t).colors.length >= 0 || "bad");
const comps = J(await call("figma_get_components", { file }, (t) => "local" in J(t) || "bad"));
const comp = compArg || (comps.local.find((c) => c.type === "COMPONENT_SET")?.id ?? comps.local[0]?.id);
if (comp) await call("figma_get_component_states", { file, nodeId: comp }, (t) => "stateGroups" in J(t) || "bad");
await call("figma_get_prototype_flows", { file }, (t) => Array.isArray(J(t).pages) || "bad");
await call("figma_get_interactions", { file, nodeId: firstFrame }, (t) => Array.isArray(J(t).interactions) || "bad");
// error handling paths

const bad = await client.callTool({ name: "figma_get_node", arguments: { file, nodeId: "999999:1" } });
console.log(`${bad.isError && /not found/.test(bad.content[0].text) ? "PASS" : "FAIL"} unknown node gives a helpful error`); if (!bad.isError) failures++;

if (process.env.E2E_ALLOW_TIER1 === "1") await call("figma_export_images", { file, nodeIds: [firstFrame], format: "png", scale: 1 }, (t) => J(t).results[0].path || "no path");
await client.close();
console.log(failures ? `\n${failures} FAILURE(S)` : "\nALL PASS");
process.exit(failures ? 1 : 0);
