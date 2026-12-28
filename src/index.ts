import {
  DEFAULT_BACKFILL_ID,
  computeQuotaPlan,
  ensureLatest90DayHistory,
  fetchDailySnapshotWithNormalization,
  fetchGoldApiUsage,
  getProgressRows,
  lookupOrFetchRateOnDate,
  runBackfillStep,
  runPreflightCheck,
  sanitizeSecretText,
  type FetchLike,
  type WorkerEnv
} from "./backfill.ts";
import { MAX_HISTORY_RANGE_DAYS, addDaysIso, getIstDateParts, isValidIsoDate } from "./dateChunks.ts";
import {
  enrichRateRecordWithDomesticPricing,
  parseAndValidateDomesticGoldPricingConfig
} from "./domesticGoldPricing.ts";
import {
  IBJA_SILVER_PRICING_BASIS,
  IBJA_SILVER_UNAVAILABLE_MESSAGE,
  IBJA_SILVER_UNAVAILABLE_STATUS,
  computeDailyPriceMovement,
  findPreviousSameSessionIbjaSnapshot,
  normalizeIbjaSilverRecord,
  selectPreferredIbjaSession,
  type DailyPriceMovement,
  type IbjaSilverDomesticSnapshot,
  type IbjaSilverRawRecord
} from "./domesticSilverPricing.ts";

export type Env = WorkerEnv;

interface CombinedRateRecord {
  metal_type: "GOLD" | "SILVER";
  snapshot_date_ist: string;
  rate_date: string;
  provider_timestamp_ms: number;
  captured_timestamp_ms: number;
  currency: "INR";
  price_gram_24k: number | null;
  price_gram_22k: number | null;
  price_gram_20k: number | null;
  price_gram_18k: number | null;
  price_gram_14k: number | null;
  price_gram_999: number | null;
  provider_name: string;
  response_status: string;
  snapshot_version: number;
  data_type: "DAILY_10AM_IST_SNAPSHOT" | "HISTORICAL_DAILY_REFERENCE";
  source: string;
  unit_basis: string;
}

interface MonthlyAggregateRecord {
  metal_type: "GOLD" | "SILVER";
  year_month: string;
  opening_date: string;
  closing_date: string;
  opening_rate_per_gram: number;
  closing_rate_per_gram: number;
  min_rate_per_gram: number;
  max_rate_per_gram: number;
  average_rate_per_gram: number;
  rate_change_amount: number;
  rate_change_percent: number;
  sample_count: number;
  daily_10am_count: number;
  historical_reference_count: number;
}

// In-memory best-effort per-isolate rate limiter (configure Cloudflare WAF/Rate Limiting rules in production)
const ipHits = new Map<string, { count: number; resetAt: number }>();
const RATE_LIMIT_WINDOW_MS = 60_000;
const RATE_LIMIT_MAX_PER_MIN = 60;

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

function jsonResponse(body: unknown, status = 200, privateNoStore = false): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: {
      "content-type": "application/json; charset=utf-8",
      "cache-control": !privateNoStore && status === 200 ? "public, max-age=300" : "no-store",
      "x-content-type-options": "nosniff"
    }
  });
}

function constantTimeEqual(a: string, b: string): boolean {
  const encoder = new TextEncoder();
  const bytesA = encoder.encode(a);
  const bytesB = encoder.encode(b);
  const len = Math.max(bytesA.length, bytesB.length);
  let diff = bytesA.length ^ bytesB.length;
  for (let i = 0; i < len; i += 1) {
    diff |= (bytesA[i] ?? 0) ^ (bytesB[i] ?? 0);
  }
  return diff === 0;
}

function authorizeAdminRequest(request: Request, env: Env): Response | null {
  const expected = env.HISTORY_BACKFILL_TOKEN?.trim();
  if (!expected) {
    return jsonResponse(
      { error: "admin_token_not_configured", message: "Configure HISTORY_BACKFILL_TOKEN Worker secret first." },
      503,
      true
    );
  }
  const authHeader = request.headers.get("authorization") || "";
  const match = /^Bearer\s+(.+)$/i.exec(authHeader.trim());
  if (!match || !constantTimeEqual(match[1].trim(), expected)) {
    return jsonResponse({ error: "unauthorized" }, 401, true);
  }
  return null;
}

function normalizeMetalFilter(raw: string | null): "ALL" | "GOLD" | "SILVER" | null {
  if (!raw || raw.trim() === "" || raw.trim().toUpperCase() === "ALL") return "ALL";
  const upper = raw.trim().toUpperCase();
  if (upper === "GOLD" || upper === "XAU") return "GOLD";
  if (upper === "SILVER" || upper === "XAG") return "SILVER";
  return null;
}

function primaryGramRate(row: CombinedRateRecord): number | null {
  return row.metal_type === "GOLD"
    ? (row.price_gram_24k ?? row.price_gram_999)
    : (row.price_gram_999 ?? row.price_gram_24k);
}

export async function queryMergedRates(
  db: D1Database,
  fromDate: string,
  toDate: string,
  metalFilter: "ALL" | "GOLD" | "SILVER"
): Promise<CombinedRateRecord[]> {
  const metalClause = metalFilter === "ALL" ? "" : "AND metal_type = ?";
  const dailySql = `SELECT * FROM daily_metal_rates WHERE snapshot_date_ist >= ? AND snapshot_date_ist <= ? ${metalClause} ORDER BY snapshot_date_ist ASC, metal_type ASC`;
  const histSql = `SELECT * FROM historical_daily_rates WHERE rate_date >= ? AND rate_date <= ? ${metalClause} ORDER BY rate_date ASC, metal_type ASC`;

  const bindArgs = metalFilter === "ALL" ? [fromDate, toDate] : [fromDate, toDate, metalFilter];

  const dailyRes = await db.prepare(dailySql).bind(...bindArgs).all<Record<string, unknown>>();
  const histRes = await db.prepare(histSql).bind(...bindArgs).all<Record<string, unknown>>();

  const merged = new Map<string, CombinedRateRecord>();

  for (const h of histRes.results ?? []) {
    const metalType = String(h.metal_type) as "GOLD" | "SILVER";
    const rateDate = String(h.rate_date);
    const key = `${metalType}:${rateDate}`;
    merged.set(key, {
      metal_type: metalType,
      snapshot_date_ist: rateDate,
      rate_date: rateDate,
      provider_timestamp_ms: Number(h.provider_timestamp_ms ?? 0),
      captured_timestamp_ms: Number(h.captured_timestamp_ms ?? 0),
      currency: "INR",
      price_gram_24k: h.price_gram_24k != null ? Number(h.price_gram_24k) : null,
      price_gram_22k: h.price_gram_22k != null ? Number(h.price_gram_22k) : null,
      price_gram_20k: h.price_gram_20k != null ? Number(h.price_gram_20k) : null,
      price_gram_18k: h.price_gram_18k != null ? Number(h.price_gram_18k) : null,
      price_gram_14k: h.price_gram_14k != null ? Number(h.price_gram_14k) : null,
      price_gram_999: h.price_gram_999 != null ? Number(h.price_gram_999) : null,
      provider_name: String(h.source || "goldapi_history_range"),
      response_status: String(h.response_status || "OK"),
      snapshot_version: Number(h.snapshot_version ?? 1),
      data_type: "HISTORICAL_DAILY_REFERENCE",
      source: String(h.source || "goldapi_history_range"),
      unit_basis: String(h.unit_basis || "INR_PER_GRAM_FROM_TROY_OZ")
    });
  }

  // Daily 10:00 AM IST snapshot strictly wins over historical reference on the same date
  for (const d of dailyRes.results ?? []) {
    const metalType = String(d.metal_type) as "GOLD" | "SILVER";
    const rateDate = String(d.snapshot_date_ist);
    const key = `${metalType}:${rateDate}`;
    merged.set(key, {
      metal_type: metalType,
      snapshot_date_ist: rateDate,
      rate_date: rateDate,
      provider_timestamp_ms: Number(d.provider_timestamp_ms ?? 0),
      captured_timestamp_ms: Number(d.captured_timestamp_ms ?? 0),
      currency: "INR",
      price_gram_24k: d.price_gram_24k != null ? Number(d.price_gram_24k) : null,
      price_gram_22k: d.price_gram_22k != null ? Number(d.price_gram_22k) : null,
      price_gram_20k: d.price_gram_20k != null ? Number(d.price_gram_20k) : null,
      price_gram_18k: d.price_gram_18k != null ? Number(d.price_gram_18k) : null,
      price_gram_14k: d.price_gram_14k != null ? Number(d.price_gram_14k) : null,
      price_gram_999: d.price_gram_999 != null ? Number(d.price_gram_999) : null,
      provider_name: String(d.provider_name || "goldapi.io"),
      response_status: String(d.response_status || "OK"),
      snapshot_version: Number(d.snapshot_version ?? 1),
      data_type: "DAILY_10AM_IST_SNAPSHOT",
      source: "goldapi_live_10am_ist",
      unit_basis: "INR_PER_GRAM_PROVIDER"
    });
  }

  return Array.from(merged.values()).sort((a, b) => {
    const cmp = a.rate_date.localeCompare(b.rate_date);
    return cmp !== 0 ? cmp : a.metal_type.localeCompare(b.metal_type);
  });
}

function buildMonthlyAggregates(records: CombinedRateRecord[]): MonthlyAggregateRecord[] {
  const groups = new Map<string, CombinedRateRecord[]>();
  for (const row of records) {
    const yearMonth = row.rate_date.slice(0, 7);
    const key = `${row.metal_type}:${yearMonth}`;
    const list = groups.get(key) ?? [];
    list.push(row);
    groups.set(key, list);
  }

  const out: MonthlyAggregateRecord[] = [];
  for (const [, rows] of groups) {
    rows.sort((a, b) => a.rate_date.localeCompare(b.rate_date));
    const validPairs = rows
      .map((r) => ({ row: r, rate: primaryGramRate(r) }))
      .filter((x): x is { row: CombinedRateRecord; rate: number } => x.rate != null && x.rate > 0);
    if (validPairs.length === 0) continue;

    const first = validPairs[0];
    const last = validPairs[validPairs.length - 1];
    let min = first.rate;
    let max = first.rate;
    let sum = 0;
    let dailyCount = 0;
    let histCount = 0;
    for (const pair of validPairs) {
      if (pair.rate < min) min = pair.rate;
      if (pair.rate > max) max = pair.rate;
      sum += pair.rate;
      if (pair.row.data_type === "DAILY_10AM_IST_SNAPSHOT") dailyCount += 1;
      else histCount += 1;
    }

    const changeAmt = Number((last.rate - first.rate).toFixed(4));
    const changePct = first.rate > 0 ? Number((((last.rate - first.rate) / first.rate) * 100).toFixed(4)) : 0;

    out.push({
      metal_type: first.row.metal_type,
      year_month: first.row.rate_date.slice(0, 7),
      opening_date: first.row.rate_date,
      closing_date: last.row.rate_date,
      opening_rate_per_gram: first.rate,
      closing_rate_per_gram: last.rate,
      min_rate_per_gram: min,
      max_rate_per_gram: max,
      average_rate_per_gram: Number((sum / validPairs.length).toFixed(4)),
      rate_change_amount: changeAmt,
      rate_change_percent: changePct,
      sample_count: validPairs.length,
      daily_10am_count: dailyCount,
      historical_reference_count: histCount
    });
  }

  return out.sort((a, b) => {
    const cmp = a.year_month.localeCompare(b.year_month);
    return cmp !== 0 ? cmp : a.metal_type.localeCompare(b.metal_type);
  });
}

export interface ScheduledTaskRunResult {
  executionDate: string;
  taskName: string;
  dailyGold: { ok: boolean; status: string; errorMessage?: string };
  dailySilver: { ok: boolean; status: string; errorMessage?: string };
  latest90DayStatus: string;
  backfillStatus: string;
  recordsProcessed: number;
  errorDetails: string[];
}

export async function runScheduledTasks(
  env: Env,
  now: Date = new Date(),
  fetchImpl: FetchLike = fetch
): Promise<ScheduledTaskRunResult> {
  const { dateIst, yearMonthIst } = getIstDateParts(now);
  const taskName = "daily_metal_rates_and_90d_catchup";

  if (!env.GOLDAPI_API_KEY) {
    return {
      executionDate: dateIst,
      taskName,
      dailyGold: { ok: false, status: "NO_API_KEY", errorMessage: "GOLDAPI_API_KEY secret is not configured." },
      dailySilver: { ok: false, status: "NO_API_KEY", errorMessage: "GOLDAPI_API_KEY secret is not configured." },
      latest90DayStatus: "NO_API_KEY",
      backfillStatus: "NO_API_KEY",
      recordsProcessed: 0,
      errorDetails: ["GOLDAPI_API_KEY secret is not configured."]
    };
  }

  // PRIORITY 1: Daily 10:00 AM IST Gold snapshot (XAU/INR?melt_price=true)
  const dailyGold = await fetchDailySnapshotWithNormalization(
    env,
    "GOLD",
    "XAU",
    dateIst,
    yearMonthIst,
    fetchImpl,
    now.getTime()
  );

  // PRIORITY 2: Daily 10:00 AM IST Silver snapshot (XAG/INR)
  const dailySilver = await fetchDailySnapshotWithNormalization(
    env,
    "SILVER",
    "XAG",
    dateIst,
    yearMonthIst,
    fetchImpl,
    now.getTime()
  );

  // PRIORITY 3: Latest 90-day INR history when needed & monthly quota reserve permits.
  // Never auto-imports from 2020 onwards.
  const latest90Res = await ensureLatest90DayHistory(
    env,
    { now, reconcileStat: false },
    fetchImpl
  );

  const secrets = [env.GOLDAPI_API_KEY, env.HISTORY_BACKFILL_TOKEN];
  const errorDetails: string[] = [];
  if (!dailyGold.ok) {
    errorDetails.push(
      sanitizeSecretText(
        `dailyGold(${dailyGold.status}): ${dailyGold.errorMessage ?? "failed"}`,
        secrets
      )
    );
  }
  if (!dailySilver.ok) {
    errorDetails.push(
      sanitizeSecretText(
        `dailySilver(${dailySilver.status}): ${dailySilver.errorMessage ?? "failed"}`,
        secrets
      )
    );
  }
  if (latest90Res.status === "ERROR" || latest90Res.status === "PARTIAL") {
    errorDetails.push(
      sanitizeSecretText(
        `history90Day(${latest90Res.status}): ${latest90Res.message}`,
        secrets
      )
    );
  }

  const recordsProcessed =
    (dailyGold.status === "STORED" ? 1 : 0) +
    (dailySilver.status === "STORED" ? 1 : 0) +
    latest90Res.rowsUpserted;

  return {
    executionDate: dateIst,
    taskName,
    dailyGold,
    dailySilver,
    latest90DayStatus: latest90Res.status,
    backfillStatus: latest90Res.status,
    recordsProcessed,
    errorDetails
  };
}

export interface ScheduledLogger {
  log: (message?: unknown, ...optionalParams: unknown[]) => void;
  error: (message?: unknown, ...optionalParams: unknown[]) => void;
}

export async function executeScheduledTrigger(
  env: Env,
  options: {
    cron?: string;
    now?: Date;
  } = {},
  fetchImpl: FetchLike = fetch,
  logger: ScheduledLogger = console
): Promise<ScheduledTaskRunResult> {
  const now = options.now ?? new Date();
  const { dateIst } = getIstDateParts(now);
  const taskName = "daily_metal_rates_and_90d_catchup";
  const secrets = [env.GOLDAPI_API_KEY, env.HISTORY_BACKFILL_TOKEN];

  try {
    const result = await runScheduledTasks(env, now, fetchImpl);
    const hasFailure =
      !result.dailyGold.ok ||
      !result.dailySilver.ok ||
      result.latest90DayStatus === "ERROR" ||
      result.latest90DayStatus === "PARTIAL" ||
      result.latest90DayStatus === "NO_API_KEY";

    const logEntry = {
      event: "scheduled_execution",
      executionDate: result.executionDate,
      taskName: result.taskName,
      cron: options.cron ?? "30 4 * * *",
      ok: !hasFailure,
      goldStatus: result.dailyGold.status,
      silverStatus: result.dailySilver.status,
      history90DayStatus: result.latest90DayStatus,
      recordsProcessed: result.recordsProcessed,
      errorDetails: result.errorDetails.length > 0 ? result.errorDetails : null
    };

    if (hasFailure) {
      logger.error(JSON.stringify(logEntry));
    } else {
      logger.log(JSON.stringify(logEntry));
    }
    return result;
  } catch (err) {
    const rawMsg = err instanceof Error ? err.message : String(err);
    const safeMsg = sanitizeSecretText(rawMsg, secrets);
    logger.error(
      JSON.stringify({
        event: "scheduled_execution",
        executionDate: dateIst,
        taskName,
        cron: options.cron ?? "30 4 * * *",
        ok: false,
        goldStatus: "FAILED",
        silverStatus: "FAILED",
        history90DayStatus: "FAILED",
        recordsProcessed: 0,
        errorDetails: [safeMsg]
      })
    );
    throw err;
  }
}

export async function handleRequest(
  request: Request,
  env: Env,
  now: Date = new Date(),
  fetchImpl: FetchLike = fetch
): Promise<Response> {
  const url = new URL(request.url);
  const { dateIst: todayIst } = getIstDateParts(now);

  if (url.pathname.startsWith("/admin/")) {
    const authErr = authorizeAdminRequest(request, env);
    if (authErr) return authErr;

    if (url.pathname === "/admin/backfill/preflight") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "method_not_allowed" }, 405, true);
      }
      const body = (await request.json().catch(() => ({}))) as {
        startDate?: string;
        endDate?: string;
        backfillId?: string;
      };
      const report = await runPreflightCheck(
        env,
        {
          startDate: body.startDate,
          endDate: body.endDate,
          backfillId: body.backfillId,
          now
        },
        fetchImpl
      );
      return jsonResponse(report, report.ok ? 200 : 400, true);
    }

    if (url.pathname === "/admin/backfill/step") {
      if (request.method !== "POST") {
        return jsonResponse({ error: "method_not_allowed" }, 405, true);
      }
      const body = (await request.json().catch(() => ({}))) as {
        backfillId?: string;
        maxChunkPairs?: number;
        endDate?: string;
        forceResume?: boolean;
      };
      const result = await runBackfillStep(
        env,
        {
          backfillId: body.backfillId,
          maxChunkPairs: body.maxChunkPairs,
          endDate: body.endDate,
          forceResume: body.forceResume,
          now
        },
        fetchImpl
      );
      return jsonResponse(result, 200, true);
    }

    if (url.pathname === "/admin/backfill/status") {
      if (request.method !== "GET") {
        return jsonResponse({ error: "method_not_allowed" }, 405, true);
      }
      const backfillId = url.searchParams.get("backfillId") || DEFAULT_BACKFILL_ID;
      const progress = await getProgressRows(env.RATES_DB, backfillId);
      const quotaPlan = await computeQuotaPlan(env.RATES_DB, env, now);

      const histCoverage = await env.RATES_DB
        .prepare(
          `SELECT metal_type, MIN(rate_date) AS min_date, MAX(rate_date) AS max_date, COUNT(*) AS row_count
           FROM historical_daily_rates
           GROUP BY metal_type`
        )
        .all();
      const dailyCoverage = await env.RATES_DB
        .prepare(
          `SELECT metal_type, MIN(snapshot_date_ist) AS min_date, MAX(snapshot_date_ist) AS max_date, COUNT(*) AS row_count
           FROM daily_metal_rates
           GROUP BY metal_type`
        )
        .all();

      const includeStats = url.searchParams.get("includeProviderStats") === "true";
      const providerStats = includeStats ? await fetchGoldApiUsage(env, fetchImpl) : null;

      return jsonResponse(
        {
          todayDateIst: todayIst,
          backfillId,
          quotaPlan,
          progress,
          historicalCoverage: histCoverage.results ?? [],
          daily10AmCoverage: dailyCoverage.results ?? [],
          providerStats
        },
        200,
        true
      );
    }

    return jsonResponse({ error: "not_found" }, 404, true);
  }

  if (request.method !== "GET") {
    return jsonResponse({ error: "method_not_allowed" }, 405);
  }

  const ip = request.headers.get("cf-connecting-ip") || "unknown";
  if (isRateLimited(ip)) {
    return jsonResponse({ error: "rate_limited" }, 429);
  }

  if (url.pathname === "/rates/latest") {
    const pricingValidation = parseAndValidateDomesticGoldPricingConfig(env);
    if (!pricingValidation.ok) {
      return jsonResponse({ error: pricingValidation.error.code, message: pricingValidation.error.message }, 500, true);
    }
    const pricingConfig = pricingValidation.config;

    const gold = await env.RATES_DB
      .prepare("SELECT * FROM daily_metal_rates WHERE metal_type = 'GOLD' ORDER BY snapshot_date_ist DESC LIMIT 1")
      .first<Record<string, unknown>>();
    const silver = await env.RATES_DB
      .prepare("SELECT * FROM daily_metal_rates WHERE metal_type = 'SILVER' ORDER BY snapshot_date_ist DESC LIMIT 1")
      .first<Record<string, unknown>>();

    let enrichedGold: Record<string, unknown> | null = null;
    if (gold) {
      try {
        enrichedGold = enrichRateRecordWithDomesticPricing(
          {
            ...gold,
            rate_date: gold.snapshot_date_ist,
            data_type: "DAILY_10AM_IST_SNAPSHOT",
            source: "goldapi_live_10am_ist",
            unit_basis: "INR_PER_GRAM_PROVIDER",
            isStale: gold.snapshot_date_ist !== todayIst
          },
          pricingConfig,
          { mode: "latest" }
        );

        const prevGold = await env.RATES_DB
          .prepare(
            "SELECT * FROM daily_metal_rates WHERE metal_type = 'GOLD' AND snapshot_date_ist < ? ORDER BY snapshot_date_ist DESC LIMIT 1"
          )
          .bind(String(gold.snapshot_date_ist))
          .first<Record<string, unknown>>();

        let prevGoldEnriched: Record<string, unknown> | null = null;
        if (prevGold) {
          prevGoldEnriched = enrichRateRecordWithDomesticPricing(
            {
              ...prevGold,
              rate_date: prevGold.snapshot_date_ist,
              data_type: "DAILY_10AM_IST_SNAPSHOT",
              source: "goldapi_live_10am_ist",
              unit_basis: "INR_PER_GRAM_PROVIDER",
              isStale: false
            },
            pricingConfig,
            { mode: "historical" }
          );
        }

        const goldDomCur = (enrichedGold.india_domestic_reference as Record<string, unknown> | undefined) ?? null;
        const goldMovement: DailyPriceMovement | null = computeDailyPriceMovement(
          {
            metal_type: "GOLD",
            purity: "24K",
            rate_date: String(enrichedGold.rate_date ?? gold.snapshot_date_ist),
            session: "DAILY_10AM_IST",
            pricing_basis: String(enrichedGold.pricing_basis ?? ""),
            rate_per_gram:
              goldDomCur?.price_gram_24k != null
                ? Number(goldDomCur.price_gram_24k)
                : enrichedGold.price_gram_24k != null
                  ? Number(enrichedGold.price_gram_24k)
                  : null,
            is_stale: gold.snapshot_date_ist !== todayIst
          },
          prevGoldEnriched
            ? {
                metal_type: "GOLD",
                purity: "24K",
                rate_date: String(prevGoldEnriched.rate_date ?? prevGold?.snapshot_date_ist ?? ""),
                session: "DAILY_10AM_IST",
                pricing_basis: String(prevGoldEnriched.pricing_basis ?? ""),
                rate_per_gram:
                  prevGoldEnriched.price_gram_24k != null ? Number(prevGoldEnriched.price_gram_24k) : null,
                is_stale: false
              }
            : null
        );

        enrichedGold = {
          ...enrichedGold,
          session: "DAILY_10AM_IST",
          previous_domestic_reference: goldMovement ? prevGoldEnriched : null,
          daily_change: goldMovement
        };
      } catch (err) {
        return jsonResponse(
          {
            error: "domestic_gold_pricing_error",
            message: err instanceof Error ? err.message : "Failed to compute domestic gold reference rate."
          },
          500,
          true
        );
      }
    }

    // Safely query optional additive IBJA Silver 999 table (tolerates remote D1 before schema migration).
    const ibjaRecords: IbjaSilverDomesticSnapshot[] = [];
    try {
      const ibjaRes = await env.RATES_DB
        .prepare("SELECT * FROM ibja_silver_daily_rates ORDER BY business_date DESC LIMIT 30")
        .all<Record<string, unknown>>();
      for (const row of ibjaRes.results ?? []) {
        const normalized = normalizeIbjaSilverRecord({
          business_date: String(row.business_date ?? ""),
          session: String(row.session ?? "") as "AM" | "PM",
          rate_per_kg_inr: Number(row.rate_per_kg_inr),
          currency: String(row.currency ?? "") as "INR",
          rate_per_gram_999: row.rate_per_gram_999 != null ? Number(row.rate_per_gram_999) : null,
          source: row.source != null ? String(row.source) : undefined,
          pricing_basis: row.pricing_basis != null ? String(row.pricing_basis) : undefined,
          captured_timestamp_ms: row.captured_timestamp_ms != null ? Number(row.captured_timestamp_ms) : 0
        } satisfies IbjaSilverRawRecord);
        if (normalized) {
          ibjaRecords.push(normalized);
        }
      }
    } catch {
      // Table not yet migrated on remote D1; treat as unavailable without breaking existing GoldAPI response.
    }

    const ibjaPreferred = selectPreferredIbjaSession(ibjaRecords);
    const ibjaPrevSameSession = ibjaPreferred
      ? findPreviousSameSessionIbjaSnapshot(ibjaRecords, ibjaPreferred)
      : null;
    const ibjaMovement: DailyPriceMovement | null = ibjaPreferred
      ? computeDailyPriceMovement(
          {
            metal_type: "SILVER",
            purity: "999",
            rate_date: ibjaPreferred.business_date,
            session: ibjaPreferred.session,
            pricing_basis: IBJA_SILVER_PRICING_BASIS,
            rate_per_gram: ibjaPreferred.rate_per_gram_999,
            is_stale: ibjaPreferred.business_date !== todayIst
          },
          ibjaPrevSameSession
            ? {
                metal_type: "SILVER",
                purity: "999",
                rate_date: ibjaPrevSameSession.business_date,
                session: ibjaPrevSameSession.session,
                pricing_basis: ibjaPrevSameSession.pricing_basis,
                rate_per_gram: ibjaPrevSameSession.rate_per_gram_999,
                is_stale: false
              }
            : null
        )
      : null;

    const ibjaSummary = ibjaPreferred
      ? {
          status: "AVAILABLE",
          message: null,
          session: ibjaPreferred.session,
          current: ibjaPreferred,
          previous: ibjaPrevSameSession,
          daily_change: ibjaMovement
        }
      : {
          status: IBJA_SILVER_UNAVAILABLE_STATUS,
          message: IBJA_SILVER_UNAVAILABLE_MESSAGE,
          session: null,
          current: null,
          previous: null,
          daily_change: null
        };

    const enrichedSilver = silver
      ? {
          ...enrichRateRecordWithDomesticPricing(
            {
              ...silver,
              rate_date: silver.snapshot_date_ist,
              data_type: "DAILY_10AM_IST_SNAPSHOT",
              source: "goldapi_live_10am_ist",
              unit_basis: "INR_PER_GRAM_PROVIDER",
              isStale: silver.snapshot_date_ist !== todayIst
            },
            pricingConfig,
            { mode: "latest" }
          ),
          ibja_status: ibjaSummary.status,
          ibja_message: ibjaSummary.message,
          session: ibjaSummary.session,
          ibja_domestic_reference: ibjaSummary.current,
          previous_domestic_reference: ibjaSummary.previous,
          daily_change: ibjaSummary.daily_change
        }
      : null;

    return jsonResponse({
      todayDateIst: todayIst,
      goldPricingConfigVersion: pricingConfig.version,
      goldPricingEffectiveDate: pricingConfig.effectiveDate,
      gold: enrichedGold,
      silver: enrichedSilver,
      ibjaSilver: ibjaSummary
    });
  }

  if (url.pathname === "/rates/on-date") {
    const pricingValidation = parseAndValidateDomesticGoldPricingConfig(env);
    if (!pricingValidation.ok) {
      return jsonResponse({ error: pricingValidation.error.code, message: pricingValidation.error.message }, 500, true);
    }
    const pricingConfig = pricingValidation.config;

    const metalFilter = normalizeMetalFilter(url.searchParams.get("metal"));
    if (metalFilter !== "GOLD" && metalFilter !== "SILVER") {
      return jsonResponse(
        { error: "invalid_metal", message: "Specify metal=GOLD (or XAU) or metal=SILVER (or XAG)." },
        400,
        true
      );
    }
    const requestedDate = (url.searchParams.get("date") || "").trim();
    if (!isValidIsoDate(requestedDate) || requestedDate > todayIst) {
      return jsonResponse(
        { error: "invalid_date", message: "Provide a valid past or current YYYY-MM-DD date." },
        400,
        true
      );
    }

    const result = await lookupOrFetchRateOnDate(
      env,
      metalFilter,
      requestedDate,
      { now },
      fetchImpl
    );

    const enrichedResult = {
      ...result,
      snapshot: result.snapshot
        ? enrichRateRecordWithDomesticPricing(
            result.snapshot as unknown as Record<string, unknown>,
            pricingConfig,
            { mode: "historical" }
          )
        : null,
      previousAvailableSnapshot: result.previousAvailableSnapshot
        ? enrichRateRecordWithDomesticPricing(
            result.previousAvailableSnapshot as unknown as Record<string, unknown>,
            pricingConfig,
            { mode: "historical" }
          )
        : null
    };

    const httpStatus = result.ok
      ? 200
      : result.status === "INVALID_DATE"
        ? 400
        : result.status === "QUOTA_PAUSED"
          ? 429
          : result.status === "UNAVAILABLE" || result.status === "UNAVAILABLE_WITH_PREVIOUS"
            ? 404
            : result.status === "CURRENCY_REJECTED" || result.status === "UPSTREAM_ERROR"
              ? 502
              : 503;

    return jsonResponse(enrichedResult, httpStatus, !result.ok);
  }

  if (url.pathname === "/rates/history") {
    const metalFilter = normalizeMetalFilter(url.searchParams.get("metal"));
    if (!metalFilter) {
      return jsonResponse({ error: "invalid_metal_filter", message: "Use GOLD, SILVER, XAU, XAG, or ALL." }, 400);
    }

    const aggregationRaw = (url.searchParams.get("aggregation") || "daily").trim().toLowerCase();
    if (aggregationRaw !== "daily" && aggregationRaw !== "monthly") {
      return jsonResponse({ error: "invalid_aggregation", message: "Use daily or monthly." }, 400);
    }

    const fromParam = url.searchParams.get("from")?.trim() || null;
    const toParam = url.searchParams.get("to")?.trim() || null;
    const daysParamRaw = url.searchParams.get("days");

    if (fromParam && !isValidIsoDate(fromParam)) {
      return jsonResponse({ error: "invalid_from_date" }, 400);
    }
    if (toParam && !isValidIsoDate(toParam)) {
      return jsonResponse({ error: "invalid_to_date" }, 400);
    }

    const defaultTo = toParam ?? todayIst;
    let defaultFrom: string;
    if (fromParam) {
      defaultFrom = fromParam;
    } else {
      const daysParam = parseInt(daysParamRaw || String(MAX_HISTORY_RANGE_DAYS), 10);
      const clampedDays = Number.isFinite(daysParam)
        ? Math.min(Math.max(daysParam, 1), MAX_HISTORY_RANGE_DAYS)
        : MAX_HISTORY_RANGE_DAYS;
      defaultFrom = addDaysIso(defaultTo, -(clampedDays - 1));
    }

    if (defaultFrom > defaultTo) {
      return jsonResponse({ error: "invalid_date_range", message: "'from' must be <= 'to'." }, 400);
    }

    const pageParam = parseInt(url.searchParams.get("page") || "1", 10);
    const page = Number.isFinite(pageParam) && pageParam >= 1 ? pageParam : 1;
    const maxLimit = aggregationRaw === "monthly" ? 500 : 2000;
    const defaultLimit = aggregationRaw === "monthly" ? 240 : 1000;
    const limitParam = parseInt(url.searchParams.get("limit") || String(defaultLimit), 10);
    const limit = Number.isFinite(limitParam) ? Math.min(Math.max(limitParam, 1), maxLimit) : defaultLimit;

    const pricingValidation = parseAndValidateDomesticGoldPricingConfig(env);
    if (!pricingValidation.ok) {
      return jsonResponse({ error: pricingValidation.error.code, message: pricingValidation.error.message }, 500, true);
    }
    const pricingConfig = pricingValidation.config;

    const mergedDaily = await queryMergedRates(env.RATES_DB, defaultFrom, defaultTo, metalFilter);

    if (aggregationRaw === "monthly") {
      const monthlyAll = buildMonthlyAggregates(mergedDaily);
      const totalItems = monthlyAll.length;
      const totalPages = Math.max(1, Math.ceil(totalItems / limit));
      const offset = (page - 1) * limit;
      const pagedMonthly = monthlyAll.slice(offset, offset + limit);

      return jsonResponse({
        todayDateIst: todayIst,
        from: defaultFrom,
        to: defaultTo,
        metal: metalFilter,
        aggregation: "monthly",
        goldPricingConfigVersion: pricingConfig.version,
        goldPricingEffectiveDate: pricingConfig.effectiveDate,
        monthlyRateBasis: "INTERNATIONAL_SPOT_INR_RAW",
        page,
        limit,
        totalItems,
        totalPages,
        hasMore: offset + pagedMonthly.length < totalItems,
        monthlySummaries: pagedMonthly,
        snapshots: []
      });
    }

    const enrichedDaily = mergedDaily.map((row) =>
      enrichRateRecordWithDomesticPricing(row as unknown as Record<string, unknown>, pricingConfig, {
        mode: "historical"
      })
    );

    const totalItems = enrichedDaily.length;
    const totalPages = Math.max(1, Math.ceil(totalItems / limit));
    const offset = (page - 1) * limit;
    const pagedDaily = enrichedDaily.slice(offset, offset + limit);

    return jsonResponse({
      todayDateIst: todayIst,
      from: defaultFrom,
      to: defaultTo,
      metal: metalFilter,
      aggregation: "daily",
      goldPricingConfigVersion: pricingConfig.version,
      goldPricingEffectiveDate: pricingConfig.effectiveDate,
      page,
      limit,
      totalItems,
      totalPages,
      hasMore: offset + pagedDaily.length < totalItems,
      snapshots: pagedDaily
    });
  }

  return jsonResponse({ error: "not_found" }, 404);
}

export default {
  async scheduled(event: ScheduledEvent, env: Env, ctx: ExecutionContext): Promise<void> {
    ctx.waitUntil(executeScheduledTrigger(env, { cron: event.cron, now: new Date() }, fetch));
  },

  async fetch(request: Request, env: Env): Promise<Response> {
    return handleRequest(request, env, new Date(), fetch);
  }
};
