import fs from "node:fs";
import os from "node:os";
import path from "node:path";

export const APP = "figma-files-mcp";

/** ~/.figma-files-mcp (override with FIGMA_MCP_HOME). Holds config.json, cache/, assets/. */
export function homeDir(env = process.env): string {
  return env.FIGMA_MCP_HOME || path.join(os.homedir(), `.${APP}`);
}
export const configPath = (env = process.env) => path.join(homeDir(env), "config.json");

export interface StoredConfig { token?: string; savedAt?: string; user?: { handle?: string; email?: string } }

export function readConfig(env = process.env): StoredConfig {
  try { return JSON.parse(fs.readFileSync(configPath(env), "utf8")); } catch { return {}; }
}

export function writeConfig(c: StoredConfig, env = process.env) {
  fs.mkdirSync(homeDir(env), { recursive: true });
  fs.writeFileSync(configPath(env), JSON.stringify(c, null, 2), { mode: 0o600 });
  try { fs.chmodSync(configPath(env), 0o600); } catch { /* windows */ }
}

export type TokenSource = "--token flag" | "FIGMA_TOKEN env" | "saved login" | "none";

/**
 * Token resolution order: --token <t>  >  FIGMA_TOKEN / FIGMA_ACCESS_TOKEN env  >  saved login (config.json).
 * Called per request, so `figma-files-mcp login` takes effect without restarting the MCP client.
 */
export function resolveToken(argv = process.argv, env = process.env): { token?: string; source: TokenSource } {
  const i = argv.indexOf("--token");
  if (i > 0 && argv[i + 1]) return { token: argv[i + 1], source: "--token flag" };
  const e = env.FIGMA_TOKEN || env.FIGMA_ACCESS_TOKEN || env.FIGMA_PERSONAL_ACCESS_TOKEN;
  // ignore unexpanded placeholders such as "${input:figma-token}" from clients that don't support inputs
  if (e && !/^\$\{.*\}$/.test(e)) return { token: e.trim(), source: "FIGMA_TOKEN env" };
  const c = readConfig(env);
  if (c.token) return { token: c.token, source: "saved login" };
  return { source: "none" };
}

export const mask = (t?: string) => (t ? `${t.slice(0, 5)}…${t.slice(-4)}` : "(none)");

export const NO_TOKEN_MESSAGE =
  "No Figma access token configured. Fix it with ONE of:\n" +
  `  1. Run once in a terminal:  npx ${APP} login   (saves the token to ${"~/." + APP + "/config.json"})\n` +
  "  2. Set FIGMA_TOKEN in the MCP server's env block of your editor config\n" +
  `  3. Pass --token <token> in the server args\n` +
  "Create a token in Figma: Settings > Security > Personal access tokens (scope: File content > Read).";
