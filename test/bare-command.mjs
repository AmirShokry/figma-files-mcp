// Spawns the globally installed bare command (no args, no FIGMA_TOKEN) the way an editor does, and calls tools.
// usage: node test/bare-command.mjs <command> <fileKey>
import { Client } from "@modelcontextprotocol/sdk/client/index.js";
import { StdioClientTransport } from "@modelcontextprotocol/sdk/client/stdio.js";
const [command, file] = process.argv.slice(2);
const env = { ...process.env, FIGMA_MCP_QUIET: "1" };
delete env.FIGMA_TOKEN; delete env.FIGMA_ACCESS_TOKEN;
const client = new Client({ name: "bare-test", version: "1" });
await client.connect(new StdioClientTransport({ command, args: [], env }));
console.log("tools:", (await client.listTools()).tools.length);
const r = await client.callTool({ name: "figma_get_file_overview", arguments: { file } });
console.log(r.isError ? "ERROR: " + r.content[0].text : "OK: " + JSON.parse(r.content[0].text).name);
await client.close();
