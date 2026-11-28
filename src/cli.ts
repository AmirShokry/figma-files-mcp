#!/usr/bin/env node
import fs from "node:fs";
import readline from "node:readline";
import { fileURLToPath } from "node:url";
import path from "node:path";
import { main } from "./mcp/server.js";
import { APP, configPath, mask, readConfig, resolveToken, writeConfig, homeDir } from "./config.js";

const version = (() => {
  try { return JSON.parse(fs.readFileSync(path.join(path.dirname(fileURLToPath(import.meta.url)), "..", "package.json"), "utf8")).version; } catch { return "?"; }
})();

const HELP = `${APP} ${version}: read-only Figma MCP server (Figma REST API + personal access token)

Usage:
  ${APP}                  start the MCP server on stdio (what your editor runs)
  ${APP} login [token]    save your Figma token (validated against Figma); prompts if omitted
  ${APP} logout           remove the saved token
  ${APP} status           show where the token comes from, the account, cache and API usage
  ${APP} --help | --version

Token lookup order: --token <t>  >  FIGMA_TOKEN env  >  saved login (${configPath()})
Create a token: Figma > Settings > Security > Personal access tokens (scope: File content > Read).
`;

async function validate(token: string): Promise<{ handle?: string }> {
  const res = await fetch("https://api.figma.com/v1/me", { headers: { "X-Figma-Token": token } });
  if (res.status === 403 || res.status === 401) throw new Error("Figma rejected this token (invalid, expired, or revoked).");
  if (!res.ok) throw new Error(`Figma returned HTTP ${res.status} while validating the token.`);
  const me: any = await res.json();
  return { handle: me.handle };
}

function ask(q: string): Promise<string> {
  const rl = readline.createInterface({ input: process.stdin, output: process.stdout, terminal: true });
  return new Promise((r) => rl.question(q, (a) => { rl.close(); r(a.trim()); }));
}

async function run() {
  const [cmd, ...rest] = process.argv.slice(2).filter((a, i, all) => !(a === "--token" || all[i - 1] === "--token"));
  switch (cmd) {
    case undefined:
    case "serve":
      return main();
    case "-h": case "--help": case "help":
      return void process.stdout.write(HELP);
    case "-v": case "--version": case "version":
      return void process.stdout.write(version + "\n");
    case "login": {
      let token = rest[0] || "";
      if (!token) token = await ask("Paste your Figma personal access token: ");
      if (!/^figd_/.test(token)) process.stdout.write("Note: Figma personal access tokens normally start with 'figd_'.\n");
      const user = await validate(token);
      writeConfig({ token, savedAt: new Date().toISOString(), user });
      process.stdout.write(`Saved. Authenticated as ${user.handle ?? "?"}. Token stored in ${configPath()}\nYour MCP config needs no token now; restart is not required.\n`);
      return;
    }
    case "logout": {
      const c = readConfig();
      delete c.token; delete c.user;
      writeConfig(c);
      return void process.stdout.write(`Removed the saved token from ${configPath()}\n`);
    }
    case "status": {
      const { token, source } = resolveToken();
      process.stdout.write(`${APP} ${version}\nToken: ${mask(token)} (source: ${source})\nHome: ${homeDir()}\n`);
      if (token) {
        try { const u = await validate(token); process.stdout.write(`Figma account: ${u.handle}\n`); }
        catch (e: any) { process.stdout.write(`Token check failed: ${e.message}\n`); process.exitCode = 1; }
      }
      const { FigmaDesign } = await import("./design.js");
      const u = await new FigmaDesign({}).usage();
      process.stdout.write(`API calls, last 30 days: tier1=${u.last_30_days.tier1} tier2=${u.last_30_days.tier2} tier3=${u.last_30_days.tier3}\n`);
      process.stdout.write(`Cached files: ${u.cachedFiles.map((f: any) => `${f.name} (v${f.version})`).join(", ") || "none"}\n`);
      return;
    }
    default:
      process.stderr.write(`Unknown command "${cmd}".\n\n${HELP}`);
      process.exitCode = 2;
  }
}

run().catch((e) => { process.stderr.write(`${APP}: ${e?.message ?? e}\n`); process.exit(1); });
