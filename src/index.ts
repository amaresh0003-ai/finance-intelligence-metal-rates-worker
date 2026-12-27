export interface Env {
  RATES_DB: D1Database;
  GOLDAPI_API_KEY: string; // Cloudflare Worker Secret (never hardcoded)
  MONTHLY_REQUEST_LIMIT: string;
  PROVIDER_NAME: string;
}

interface GoldApiResponse {
  timestamp?: number;
  metal?: string;
  currency?: string;
  price?: number;
  price_gram_24k?: number;
  price_gram_22k?: number;
  price_gram_20k?: number;
  price_gram_18k?: number;
  price_gram_14k?: number;
  price_gram_16k?: number;
  price_gram_10k?: number;
}

// In-memory best-effort per-isolate rate limiter (configure Cloudflare WAF/Rate Limiting rules in production)
const ipHits = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_PER_MIN = 30;
const TROY_OUNCE_GRAMS = 31.1034768;

function getIstDateParts(now: Date): { dateIst: string; yearMonthIst: string } {
  // Asia/Kolkata is fixed UTC+05:30 (no DST)
  const istMs = now.getTime() + 5.5 * 60 * 60 * 1000;
  const ist = new Date(istMs);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const d = String(ist.getUTCDate()).padStart(2, "0");
  return { dateIst: `${y}-${m}-${d}`, yearMonthIst: `${y}-${m}` };
}

function isRateLimited(ip: string): boolean {
  const now = Date.now();
  const entry = ipHits.get(ip);
  if (!entry || entry.resetAt <= now) {
    ipHits.set(ip, { count: 1, resetAt: now + RATE_LIMIT_WINDOW_MS });
    return false;
  }
  entry.count += 1;
  return entry.count > RATE_LIMIT_MAX_PER_MIN;
}

function jsonResponse(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": status === 200 ? "public, max-age=300" : "no-store",
      "x-content-type-options": "nosniff"
    }
  });
}

async function consumeQuotaSlot(db: D1Database, yearMonthIst: string, limit: number): Promise<boolean> {
  const row = await db
    .prepare("SELECT requests_made FROM api_quota_usage WHERE year_month_ist = ?")
    .bind(yearMonthIst)
    .first<{ requests_made: number }>();

  const current = row?.requests_made ?? 0;
  if (current >= limit) {
    return false;
  }
  await db
    .prepare(
      `INSERT INTO api_quota_usage (year_month_ist, requests_made, last_request_ms)
       VALUES (?, 1, ?)
       ON CONFLICT(year_month_ist) DO UPDATE SET
         requests_made = requests_made + 1,
         last_request_ms = excluded.last_request_ms`
    )
    .bind(yearMonthIst, Date.now())
    .run();
  return true;
}

function validateFinitePositive(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

async function fetchAndStoreDailySnapshot(
  env: Env,
  metalType: "GOLD" | "SILVER",
  symbol: "XAU" | "XAG",
  dateIst: string,
  yearMonthIst: string
): Promise<void> {
  // Never overwrite an already-captured daily snapshot (no intraday updates)
  const existing = await env.RATES_DB
    .prepare("SELECT id FROM daily_metal_rates WHERE metal_type = ? AND snapshot_date_ist = ?")
    .bind(metalType, dateIst)
    .first<{ id: number }>();
  if (existing) {
    return;
  }

  const limit = Math.min(Math.max(parseInt(env.MONTHLY_REQUEST_LIMIT || "120", 10), 2), 140);
  const slotOk = await consumeQuotaSlot(env.RATES_DB, yearMonthIst, limit);
  if (!slotOk) {
    return;
  }

  // Fixed upstream URL only (never derived from user input)
  const url = `https://www.goldapi.io/api/${symbol}/INR`;
  const resp = await fetch(url, {
    method: "GET",
    headers: {
      "x-access-token": env.GOLDAPI_API_KEY,
      "accept": "application/json"
    }
  });
  if (!resp.ok) {
    return;
  }

  const data = (await resp.json()) as GoldApiResponse;
  if (data.currency !== "INR" || data.metal !== symbol) {
    return;
  }

  const spotOz = validateFinitePositive(data.price);
  const g24 = validateFinitePositive(data.price_gram_24k) ?? (spotOz ? spotOz / TROY_OUNCE_GRAMS : null);
  if (!g24) {
    return;
  }

  const providerTsMs =
    typeof data.timestamp === "number" && Number.isFinite(data.timestamp) && data.timestamp > 0
      ? Math.round(data.timestamp * 1000)
      : Date.now();

  if (metalType === "GOLD") {
    const g22 = validateFinitePositive(data.price_gram_22k) ?? (g24 * 22) / 24;
    const g20 = validateFinitePositive(data.price_gram_20k) ?? (g24 * 20) / 24;
    const g18 = validateFinitePositive(data.price_gram_18k) ?? (g24 * 18) / 24;
    const g14 = validateFinitePositive(data.price_gram_14k) ?? (g24 * 14) / 24;

    await env.RATES_DB
      .prepare(
        `INSERT OR IGNORE INTO daily_metal_rates (
           metal_type, snapshot_date_ist, provider_timestamp_ms, captured_timestamp_ms,
           currency, price_gram_24k, price_gram_22k, price_gram_20k, price_gram_18k, price_gram_14k,
           price_gram_999, provider_name, response_status, snapshot_version
         ) VALUES ('GOLD', ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, 'OK', 1)`
      )
      .bind(dateIst, providerTsMs, Date.now(), g24, g22, g20, g18, g14, g24, env.PROVIDER_NAME || "goldapi.io")
      .run();
  } else {
    await env.RATES_DB
      .prepare(
        `INSERT OR IGNORE INTO daily_metal_rates (
           metal_type, snapshot_date_ist, provider_timestamp_ms, captured_timestamp_ms,
           currency, price_gram_24k, price_gram_22k, price_gram_20k, price_gram_18k, price_gram_14k,
           price_gram_999, provider_name, response_status, snapshot_version
         ) VALUES ('SILVER', ?, ?, ?, 'INR', NULL, NULL, NULL, NULL, NULL, ?, ?, 'OK', 1)`
      )
      .bind(dateIst, providerTsMs, Date.now(), g24, env.PROVIDER_NAME || "goldapi.io")
      .run();
  }
}

export default {
  async scheduled(_event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    if (!env.GOLDAPI_API_KEY) {
      return;
    }
    const { dateIst, yearMonthIst } = getIstDateParts(new Date());
    ctx.waitUntil(
      Promise.all([
        fetchAndStoreDailySnapshot(env, "GOLD", "XAU", dateIst, yearMonthIst),
        fetchAndStoreDailySnapshot(env, "SILVER", "XAG", dateIst, yearMonthIst)
      ])
    );
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    if (request.method !== "GET") {
      return jsonResponse({ error: "method_not_allowed" }, 405);
    }
    const ip = request.headers.get("cf-connecting-ip") || "unknown";
    if (isRateLimited(ip)) {
      return jsonResponse({ error: "rate_limited" }, 429);
    }

    const url = new URL(request.url);
    const { dateIst: todayIst } = getIstDateParts(new Date());

    if (url.pathname === "/rates/latest") {
      const gold = await env.RATES_DB
        .prepare("SELECT * FROM daily_metal_rates WHERE metal_type = 'GOLD' ORDER BY snapshot_date_ist DESC LIMIT 1")
        .first<Record<string, unknown>>();
      const silver = await env.RATES_DB
        .prepare("SELECT * FROM daily_metal_rates WHERE metal_type = 'SILVER' ORDER BY snapshot_date_ist DESC LIMIT 1")
        .first<Record<string, unknown>>();

      return jsonResponse({
        todayDateIst: todayIst,
        gold: gold ? { ...gold, isStale: gold.snapshot_date_ist !== todayIst } : null,
        silver: silver ? { ...silver, isStale: silver.snapshot_date_ist !== todayIst } : null
      });
    }

    if (url.pathname === "/rates/history") {
      const daysParam = parseInt(url.searchParams.get("days") || "90", 10);
      const days = Number.isFinite(daysParam) ? Math.min(Math.max(daysParam, 1), 365) : 90;
      const rows = await env.RATES_DB
        .prepare(
          `SELECT * FROM daily_metal_rates
           WHERE snapshot_date_ist >= date('now', '+' || '330 minutes', '-' || ? || ' days')
           ORDER BY snapshot_date_ist ASC, metal_type ASC`
        )
        .bind(String(days))
        .all();
      return jsonResponse({ todayDateIst: todayIst, snapshots: rows.results ?? [] });
    }

    return jsonResponse({ error: "not_found" }, 404);
  }
};
