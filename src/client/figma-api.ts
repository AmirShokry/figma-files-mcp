import { NO_TOKEN_MESSAGE } from "../config.js";
import { RateLimitConfig, TierLimiter, UsageLedger, tierForPath, Tier } from "./rate-limit.js";

export class FigmaApiError extends Error {
  constructor(
    message: string,
    public status: number,
    public path: string,
    public body?: unknown,
  ) { super(message); }
}

export class FigmaRateLimitError extends FigmaApiError {
  constructor(
    path: string,
    public retryAfterSec: number | null,
    public tier: Tier,
    public planTier: string | null,
    public rateLimitType: string | null,
    public upgradeLink: string | null,
  ) {
    super(
      `Figma rate limit hit (HTTP 429) on Tier ${tier} endpoint ${path}. ` +
        `Retry-After: ${retryAfterSec ?? "unknown"}s` +
        (retryAfterSec && retryAfterSec > 3600 ? ` (~${(retryAfterSec / 86400).toFixed(1)} days)` : "") +
        `. Plan tier: ${planTier ?? "?"}, rate-limit type: ${rateLimitType ?? "?"} (low = View/Collab seat, high = Dev/Full seat).` +
        (upgradeLink ? ` Upgrade/settings: ${upgradeLink}` : "") +
        ` Use cached data (already-fetched files remain fully queryable) and do not retry this call before the Retry-After window.`,
      429,
      path,
    );
  }
}

export interface FigmaApiOptions {
  /** Token string, or a function resolving it per request (so a later `login` is picked up live). */
  token: string | (() => string | undefined);
  baseUrl?: string;
  rateLimit: RateLimitConfig;
  ledger: UsageLedger;
  /** Called with human-readable log lines (stderr in the MCP server). */
  log?: (msg: string) => void;
}

/** Low-level, rate-limited, retrying GET client for api.figma.com. Read-only by design. */
export class FigmaApi {
  private limiter: TierLimiter;
  private base: string;
  constructor(private opts: FigmaApiOptions) {
    this.limiter = new TierLimiter(opts.rateLimit);
    this.base = opts.baseUrl ?? "https://api.figma.com";
  }

  get ledger() { return this.opts.ledger; }

  async get<T = any>(path: string, query?: Record<string, string | number | boolean | undefined>): Promise<T> {
    const qs = query
      ? Object.entries(query)
          .filter(([, v]) => v !== undefined && v !== "")
          .map(([k, v]) => `${encodeURIComponent(k)}=${encodeURIComponent(String(v))}`)
          .join("&")
      : "";
    const full = qs ? `${path}?${qs}` : path;
    const tier = tierForPath(path);
    const { maxRetries, maxRetryWaitSec, tier1MonthlyBudget } = this.opts.rateLimit;

    if (tier === 1 && tier1MonthlyBudget > 0) {
      const used = await this.opts.ledger.tier1InLastMonth();
      if (used >= tier1MonthlyBudget) {
        throw new FigmaApiError(
          `Local Tier 1 budget exhausted: ${used}/${tier1MonthlyBudget} Tier 1 calls in the last 30 days (FIGMA_TIER1_MONTHLY_BUDGET). ` +
            `Refusing ${path} to protect your Figma quota. Work from cached data or raise the budget.`,
          429, path,
        );
      }
    }

    const token = typeof this.opts.token === "function" ? this.opts.token() : this.opts.token;
    if (!token) throw new FigmaApiError(NO_TOKEN_MESSAGE, 401, path);

    let attempt = 0;
    for (;;) {
      await this.limiter.acquire(tier);
      const started = Date.now();
      let res: Response;
      try {
        res = await fetch(this.base + full, {
          headers: { "X-Figma-Token": token, "Accept-Encoding": "gzip" },
        });
      } catch (e: any) {
        if (attempt++ < maxRetries) {
          const wait = Math.min(30_000, 1000 * 2 ** attempt);
          this.opts.log?.(`network error on ${path}: ${e?.message}; retrying in ${wait}ms`);
          await sleep(wait);
          continue;
        }
        throw new FigmaApiError(`Network error calling Figma ${path}: ${e?.message}`, 0, path);
      }
      const planTier = res.headers.get("x-figma-plan-tier");
      const rlType = res.headers.get("x-figma-rate-limit-type");
      await this.opts.ledger.record({ t: started, tier, path, status: res.status });
      await this.opts.ledger.recordHeaders(planTier, rlType);
      this.opts.log?.(`GET ${path} [tier ${tier}] -> ${res.status} (${Date.now() - started}ms)`);

      if (res.status === 429) {
        const ra = parseRetryAfter(res.headers.get("retry-after"));
        const upgrade = res.headers.get("x-figma-upgrade-link");
        await this.opts.ledger.record429({ t: Date.now(), path, retryAfter: ra, planTier, rateLimitType: rlType, upgradeLink: upgrade });
        const waitSec = ra ?? Math.min(60, 2 ** (attempt + 1));
        this.limiter.block(tier, Date.now() + waitSec * 1000);
        if (attempt++ < maxRetries && waitSec <= maxRetryWaitSec) {
          this.opts.log?.(`429 on ${path}; waiting ${waitSec}s (attempt ${attempt}/${maxRetries})`);
          await sleep(waitSec * 1000 + Math.random() * 500);
          continue;
        }
        throw new FigmaRateLimitError(path, ra, tier, planTier, rlType, upgrade);
      }
      if (res.status >= 500 && attempt++ < maxRetries) {
        const wait = Math.min(30_000, 1000 * 2 ** attempt);
        this.opts.log?.(`HTTP ${res.status} on ${path}; retrying in ${wait}ms`);
        await sleep(wait);
        continue;
      }
      const text = await res.text();
      let body: any;
      try { body = JSON.parse(text); } catch { body = text; }
      if (!res.ok) {
        const msg = typeof body === "object" && body ? body.err || body.message || JSON.stringify(body) : String(body).slice(0, 300);
        throw new FigmaApiError(`Figma API ${res.status} on ${path}: ${msg}${hintFor(res.status, path, body)}`, res.status, path, body);
      }
      return body as T;
    }
  }

  /** Download a binary asset (S3 URLs returned by Figma; not rate limited by Figma). */
  async download(url: string): Promise<{ bytes: Buffer; contentType: string | null }> {
    let attempt = 0;
    for (;;) {
      try {
        const res = await fetch(url);
        if (!res.ok) throw new Error(`HTTP ${res.status}`);
        return { bytes: Buffer.from(await res.arrayBuffer()), contentType: res.headers.get("content-type") };
      } catch (e) {
        if (attempt++ >= 3) throw e;
        await sleep(500 * 2 ** attempt);
      }
    }
  }
}

function hintFor(status: number, path: string, body?: any) {
  const err = typeof body === "object" && body ? String(body.err ?? body.message ?? "") : "";
  if (status === 403 && /not exportable/i.test(err)) return " (The file owner has disabled 'Allow viewers to copy, share, and export'. The REST API cannot read such files with a view-only token. Ask the owner to enable that setting, give you edit access, or duplicate the file to your drafts.)";
  if (status === 403) {
    if (path.includes("/variables")) return " (Variables REST endpoints require an Enterprise plan + file_variables:read scope; design tokens are still derived from styles and bound variables in the file JSON.)";
    return " (Token invalid/expired, missing scope (needs file_content:read), or you have no access to this file.)";
  }
  if (status === 404) return " (File/node not found. Check the file key; branch files use the branch key.)";
  if (status === 400) return " (Bad request: check node ids use the '1:2' form.)";
  return "";
}

function parseRetryAfter(v: string | null): number | null {
  if (!v) return null;
  const n = Number(v);
  if (!isNaN(n)) return Math.max(0, n);
  const d = Date.parse(v);
  return isNaN(d) ? null : Math.max(0, Math.round((d - Date.now()) / 1000));
}

const sleep = (ms: number) => new Promise((r) => setTimeout(r, ms));
