import { promises as fs } from "node:fs";
import path from "node:path";

/**
 * Figma REST API rate-limit tiers (docs: https://developers.figma.com/docs/rest-api/rate-limits/,
 * limits in effect since 2025-11-17). Figma uses a leaky bucket per user (PAT owner) per plan.
 *
 *                 View/Collab seat ("low")     Dev/Full seat ("high", Pro/Org/Ent)
 *   Tier 1        up to 20 / MONTH (6 Starter)  10 / 15 / 20 per minute
 *   Tier 2        up to 5 / min                 25 / 50 / 100 per minute
 *   Tier 3        up to 10 / min                50 / 100 / 150 per minute
 *
 * Tier 1: GET /v1/files/:key, GET /v1/files/:key/nodes, GET /v1/images/:key
 * Tier 2: GET /v1/files/:key/images (image fills), comments, dev resources, variables, versions, projects
 * Tier 3: GET /v1/files/:key/meta, components, component sets, styles, users (/v1/me)
 */
export type Tier = 1 | 2 | 3;

export function tierForPath(p: string): Tier {
  const clean = p.split("?")[0];
  if (/^\/v1\/images\//.test(clean)) return 1;
  if (/^\/v1\/files\/[^/]+$/.test(clean)) return 1;
  if (/^\/v1\/files\/[^/]+\/nodes$/.test(clean)) return 1;
  if (/^\/v1\/files\/[^/]+\/meta$/.test(clean)) return 3;
  if (/^\/v1\/files\/[^/]+\/(components|component_sets|styles)$/.test(clean)) return 3;
  if (/^\/v1\/(components|component_sets|styles)\//.test(clean)) return 3;
  if (/^\/v1\/teams\/[^/]+\/(components|component_sets|styles)$/.test(clean)) return 3;
  if (/^\/v1\/me$/.test(clean)) return 3;
  return 2; // images fills, comments, versions, variables, dev_resources, projects...
}

export interface RateLimitConfig {
  /** Client-side max requests per minute for each tier (sliding window). */
  perMinute: Record<Tier, number>;
  /** Optional hard cap on Tier 1 calls per rolling 30 days (0 = no cap, only reported). */
  tier1MonthlyBudget: number;
  /** Max seconds we are willing to sleep on a 429 Retry-After before failing fast. */
  maxRetryWaitSec: number;
  maxRetries: number;
  /** Sliding window length in ms (default 60000). */
  windowMs?: number;
}

export function rateLimitConfigFromEnv(env = process.env): RateLimitConfig {
  const seat = (env.FIGMA_SEAT_TYPE || "low").toLowerCase(); // low = View/Collab, high = Dev/Full
  const high = seat === "high" || seat === "dev" || seat === "full";
  const num = (v: string | undefined, d: number) => (v !== undefined && v !== "" && !isNaN(Number(v)) ? Number(v) : d);
  return {
    perMinute: {
      1: num(env.FIGMA_RATE_TIER1_PER_MIN, high ? 10 : 3),
      2: num(env.FIGMA_RATE_TIER2_PER_MIN, high ? 25 : 5),
      3: num(env.FIGMA_RATE_TIER3_PER_MIN, high ? 50 : 10),
    },
    tier1MonthlyBudget: num(env.FIGMA_TIER1_MONTHLY_BUDGET, 0),
    maxRetryWaitSec: num(env.FIGMA_MAX_RETRY_WAIT_SEC, 90),
    maxRetries: num(env.FIGMA_MAX_RETRIES, 4),
  };
}

interface LedgerEntry { t: number; tier: Tier; path: string; status: number }
interface LedgerData {
  calls: LedgerEntry[];
  last429?: { t: number; path: string; retryAfter: number | null; planTier: string | null; rateLimitType: string | null; upgradeLink: string | null };
  lastSeen?: { planTier: string | null; rateLimitType: string | null };
}

const MONTH_MS = 30 * 24 * 3600 * 1000;

/**
 * Persistent ledger of real API calls, shared by every process using the same home dir (several editors /
 * agents on one token). Calls are APPENDED as JSON lines (one atomic small write each), so concurrent
 * processes never overwrite each other's entries. The small "state" file (last 429, last headers) is last-write-wins.
 */
export class UsageLedger {
  private callsFile: string;
  private stateFile: string;
  private legacyFile: string;
  constructor(file: string) {
    this.legacyFile = file;
    this.callsFile = file.replace(/.json$/, "") + ".calls.jsonl";
    this.stateFile = file.replace(/.json$/, "") + ".state.json";
  }

  private async readCalls(): Promise<LedgerEntry[]> {
    let text = "";
    try { text = await fs.readFile(this.callsFile, "utf8"); } catch {
      // one-time migration from the pre-1.0 single-JSON ledger
      try {
        const old = JSON.parse(await fs.readFile(this.legacyFile, "utf8"));
        if (Array.isArray(old.calls) && old.calls.length) {
          text = old.calls.map((e: LedgerEntry) => JSON.stringify(e)).join("\n") + "\n";
          await fs.writeFile(this.callsFile, text);
          await fs.rename(this.legacyFile, this.legacyFile + ".migrated").catch(() => {});
        } else return [];
      } catch { return []; }
    }
    const cutoff = Date.now() - MONTH_MS;
    const out: LedgerEntry[] = [];
    for (const line of text.split("\n")) { if (!line) continue; try { const e = JSON.parse(line); if (e.t >= cutoff) out.push(e); } catch { /* partial line */ } }
    // occasional compaction of entries older than 30 days (rare: only when the file is big)
    if (text.length > 2_000_000) await fs.writeFile(this.callsFile, out.map((e) => JSON.stringify(e)).join("\n") + "\n").catch(() => {});
    return out;
  }
  private async readState(): Promise<Omit<LedgerData, "calls">> { try { return JSON.parse(await fs.readFile(this.stateFile, "utf8")); } catch { return {}; } }
  private async writeState(patch: Partial<Omit<LedgerData, "calls">>) {
    const st = { ...(await this.readState()), ...patch };
    await fs.mkdir(path.dirname(this.stateFile), { recursive: true });
    await fs.writeFile(this.stateFile, JSON.stringify(st)).catch(() => {});
  }

  async record(e: LedgerEntry) {
    await fs.mkdir(path.dirname(this.callsFile), { recursive: true });
    await fs.appendFile(this.callsFile, JSON.stringify(e) + "\n");
  }
  async record429(info: NonNullable<LedgerData["last429"]>) { await this.writeState({ last429: info }); }
  async recordHeaders(planTier: string | null, rateLimitType: string | null) {
    if (!planTier && !rateLimitType) return;
    await this.writeState({ lastSeen: { planTier, rateLimitType } });
  }

  async summary() {
    const calls = await this.readCalls();
    const st = await this.readState();
    const now = Date.now();
    const count = (tier: Tier, ms: number) => calls.filter((c) => c.tier === tier && c.t >= now - ms).length;
    return {
      last_minute: { tier1: count(1, 60e3), tier2: count(2, 60e3), tier3: count(3, 60e3) },
      last_hour: { tier1: count(1, 3600e3), tier2: count(2, 3600e3), tier3: count(3, 3600e3) },
      last_30_days: { tier1: count(1, MONTH_MS), tier2: count(2, MONTH_MS), tier3: count(3, MONTH_MS) },
      recent_tier1_calls: calls.filter((c) => c.tier === 1).slice(-10).map((c) => ({ at: new Date(c.t).toISOString(), path: c.path, status: c.status })),
      last_429: st.last429 ? { ...st.last429, at: new Date(st.last429.t).toISOString() } : null,
      last_seen_headers: st.lastSeen ?? null,
    };
  }

  async tier1InLastMonth() { return (await this.readCalls()).filter((x) => x.tier === 1).length; }
}

/** In-process sliding-window limiter per tier; queues callers instead of hitting 429s. */
export class TierLimiter {
  private windows: Record<Tier, number[]> = { 1: [], 2: [], 3: [] };
  private queues: Record<Tier, Promise<void>> = { 1: Promise.resolve(), 2: Promise.resolve(), 3: Promise.resolve() };
  /** If Figma told us to back off, nothing in that tier goes out before this timestamp. */
  private blockedUntil: Record<Tier, number> = { 1: 0, 2: 0, 3: 0 };
  constructor(private cfg: RateLimitConfig) {}

  block(tier: Tier, untilMs: number) { this.blockedUntil[tier] = Math.max(this.blockedUntil[tier], untilMs); }

  acquire(tier: Tier): Promise<void> {
    const run = async () => {
      for (;;) {
        const now = Date.now();
        const win = this.cfg.windowMs ?? 60_000;
        const w = this.windows[tier].filter((t) => t > now - win);
        this.windows[tier] = w;
        const limit = Math.max(1, this.cfg.perMinute[tier]);
        let waitMs = 0;
        if (this.blockedUntil[tier] > now) waitMs = this.blockedUntil[tier] - now;
        else if (w.length >= limit) waitMs = w[0] + win - now + 25;
        if (waitMs <= 0) { w.push(now); return; }
        await new Promise((r) => setTimeout(r, waitMs));
      }
    };
    const p = this.queues[tier].then(run);
    this.queues[tier] = p.catch(() => {});
    return p;
  }
}
