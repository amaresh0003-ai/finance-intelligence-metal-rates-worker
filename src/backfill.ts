import {
  addDaysIso,
  buildHistoricalChunks,
  getIstDateParts,
  getYesterdayIstDate,
  isValidIsoDate
} from "./dateChunks.ts";
import {
  extractHistoryArray,
  normalizeHistoricalRangeItem,
  normalizePricePayload,
  validatePreflightComparison,
  type GoldApiPayload,
  type MetalSymbol,
  type MetalType,
  type NormalizedRateRow
} from "./rateNormalization.ts";

export interface WorkerEnv {
  RATES_DB: D1Database;
  GOLDAPI_API_KEY: string; // Cloudflare Worker Secret (never hardcoded)
  HISTORY_BACKFILL_TOKEN?: string; // Cloudflare Worker Secret for admin backfill endpoints
  MONTHLY_REQUEST_LIMIT: string;
  PROVIDER_NAME: string;
  HISTORICAL_START_DATE?: string;
}

export type FetchLike = typeof fetch;

export type BackfillStatus =
  | "PENDING"
  | "IN_PROGRESS"
  | "PAUSED_QUOTA"
  | "PAUSED_ERROR"
  | "FAILED_PREFLIGHT"
  | "COMPLETED";

export interface BackfillProgressRow {
  backfill_id: string;
  metal_type: MetalType;
  requested_start_date: string;
  requested_end_date: string;
  next_unprocessed_date: string;
  last_successful_date: string | null;
  completed_chunk_count: number;
  failed_chunk_count: number;
  consecutive_failures: number;
  status: BackfillStatus;
  last_error_category: string;
  last_error_message: string;
  preflight_verified: number;
  preflight_summary_json: string;
  updated_timestamp_ms: number;
}

export interface QuotaPlanSummary {
  yearMonthIst: string;
  monthlyLimit: number;
  requestsMadeThisMonth: number;
  dailyReserveNeeded: number;
  backfillRequestsAvailableThisMonth: number;
}

export interface GoldApiCallResult {
  ok: boolean;
  status: number;
  category:
    | "OK"
    | "QUOTA_EXCEEDED"
    | "AUTH_ERROR"
    | "INVALID_RANGE_OR_ENDPOINT"
    | "UPSTREAM_SERVER_ERROR"
    | "NETWORK_ERROR"
    | "INVALID_JSON";
  message: string;
  payload: unknown;
}

export interface PreflightReport {
  ok: boolean;
  backfillId: string;
  startDate: string;
  endDate: string;
  totalChunksPerMetal: number;
  totalEstimatedRequests: number;
  quotaPlan: QuotaPlanSummary;
  accountStats: Record<string, unknown> | null;
  goldCheck: {
    rangeItemCount: number;
    earliestDate: string | null;
    comparisonOk: boolean;
    reason: string;
    ratioDiffPercent: number | null;
    melt22kMatchesFormula: boolean | null;
  } | null;
  silverCheck: {
    rangeItemCount: number;
    earliestDate: string | null;
    comparisonOk: boolean;
    reason: string;
    ratioDiffPercent: number | null;
  } | null;
  rowsInsertedFromPreflightChunk: number;
  errorCategory: string | null;
  errorMessage: string | null;
}

export interface BackfillStepResult {
  status: BackfillStatus | "PREFLIGHT_REQUIRED" | "SKIPPED_QUOTA_RESERVE";
  backfillId: string;
  chunkPairsProcessed: number;
  rowsUpserted: number;
  quotaPlan: QuotaPlanSummary;
  metals: Record<MetalType, BackfillProgressRow | null>;
  message: string;
}

export const DEFAULT_BACKFILL_ID = "hist_2020_inr";
export const MAX_CONSECUTIVE_FAILURES = 3;

export function getMonthlyLimit(env: Pick<WorkerEnv, "MONTHLY_REQUEST_LIMIT">): number {
  const parsed = parseInt(env.MONTHLY_REQUEST_LIMIT || "120", 10);
  if (!Number.isFinite(parsed)) return 120;
  return Math.min(Math.max(parsed, 2), 140);
}

export async function getMonthlyRequestsMade(
  db: D1Database,
  yearMonthIst: string
): Promise<number> {
  const row = await db
    .prepare("SELECT requests_made FROM api_quota_usage WHERE year_month_ist = ?")
    .bind(yearMonthIst)
    .first<{ requests_made: number }>();
  return Number(row?.requests_made ?? 0);
}

export async function consumeQuotaSlot(
  db: D1Database,
  yearMonthIst: string,
  limit: number,
  nowMs = Date.now()
): Promise<boolean> {
  const current = await getMonthlyRequestsMade(db, yearMonthIst);
  if (current >= limit) {
    return false;
  }
  const result = await db
    .prepare(
      `INSERT INTO api_quota_usage (year_month_ist, requests_made, last_request_ms)
       VALUES (?, 1, ?)
       ON CONFLICT(year_month_ist) DO UPDATE SET
         requests_made = requests_made + 1,
         last_request_ms = excluded.last_request_ms
       WHERE requests_made < ?`
    )
    .bind(yearMonthIst, nowMs, limit)
    .run();
  return (result.meta?.changes ?? 1) > 0;
}

/**
 * Computes how many GoldAPI calls must remain reserved for the rest of the current IST month's
 * priority daily 10:00 AM IST snapshots (2 calls/day: XAU/INR + XAG/INR) plus a 2-call safety buffer.
 */
export async function computeQuotaPlan(
  db: D1Database,
  env: Pick<WorkerEnv, "MONTHLY_REQUEST_LIMIT">,
  now: Date = new Date()
): Promise<QuotaPlanSummary> {
  const { dateIst, yearMonthIst, dayOfMonthIst, daysInMonthIst } = getIstDateParts(now);
  const monthlyLimit = getMonthlyLimit(env);
  const requestsMadeThisMonth = await getMonthlyRequestsMade(db, yearMonthIst);

  const todayRow = await db
    .prepare("SELECT COUNT(*) AS cnt FROM daily_metal_rates WHERE snapshot_date_ist = ?")
    .bind(dateIst)
    .first<{ cnt: number }>();
  const todayCaptured = Math.min(Number(todayRow?.cnt ?? 0), 2);
  const todayRemaining = Math.max(0, 2 - todayCaptured);
  const futureDaysInMonth = Math.max(0, daysInMonthIst - dayOfMonthIst);
  const safetyBuffer = 2;
  const dailyReserveNeeded = todayRemaining + futureDaysInMonth * 2 + safetyBuffer;
  const backfillRequestsAvailableThisMonth = Math.max(
    0,
    monthlyLimit - requestsMadeThisMonth - dailyReserveNeeded
  );

  return {
    yearMonthIst,
    monthlyLimit,
    requestsMadeThisMonth,
    dailyReserveNeeded,
    backfillRequestsAvailableThisMonth
  };
}

function sleepMs(ms: number): Promise<void> {
  if (ms <= 0) return Promise.resolve();
  return new Promise((resolve) => setTimeout(resolve, ms));
}

export async function callGoldApiJson(
  url: string,
  apiKey: string,
  fetchImpl: FetchLike = fetch,
  options: { maxRetries?: number; retryBaseDelayMs?: number } = {}
): Promise<GoldApiCallResult> {
  const maxRetries = options.maxRetries ?? 2;
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 250;

  let attempt = 0;
  while (true) {
    try {
      const resp = await fetchImpl(url, {
        method: "GET",
        headers: {
          "x-access-token": apiKey,
          accept: "application/json"
        }
      });

      const status = resp.status;
      if (status === 429) {
        return {
          ok: false,
          status,
          category: "QUOTA_EXCEEDED",
          message: "GoldAPI returned HTTP 429 (quota or rate limit reached).",
          payload: null
        };
      }
      if (status === 401 || status === 403) {
        return {
          ok: false,
          status,
          category: "AUTH_ERROR",
          message: `GoldAPI rejected authentication with HTTP ${status}.`,
          payload: null
        };
      }
      if (status === 400 || status === 404 || status === 422) {
        const errText = await resp.text().catch(() => "");
        return {
          ok: false,
          status,
          category: "INVALID_RANGE_OR_ENDPOINT",
          message: `GoldAPI returned non-retryable HTTP ${status}: ${errText.slice(0, 180)}`,
          payload: null
        };
      }
      if (status >= 500) {
        if (attempt < maxRetries) {
          attempt += 1;
          await sleepMs(retryBaseDelayMs * 2 ** (attempt - 1));
          continue;
        }
        return {
          ok: false,
          status,
          category: "UPSTREAM_SERVER_ERROR",
          message: `GoldAPI upstream error HTTP ${status} after ${attempt + 1} attempts.`,
          payload: null
        };
      }
      if (!resp.ok) {
        return {
          ok: false,
          status,
          category: "INVALID_RANGE_OR_ENDPOINT",
          message: `Unexpected GoldAPI HTTP ${status}.`,
          payload: null
        };
      }

      try {
        const payload = await resp.json();
        return {
          ok: true,
          status,
          category: "OK",
          message: "OK",
          payload
        };
      } catch {
        return {
          ok: false,
          status,
          category: "INVALID_JSON",
          message: "GoldAPI returned malformed JSON.",
          payload: null
        };
      }
    } catch (err) {
      if (attempt < maxRetries) {
        attempt += 1;
        await sleepMs(retryBaseDelayMs * 2 ** (attempt - 1));
        continue;
      }
      return {
        ok: false,
        status: 0,
        category: "NETWORK_ERROR",
        message: err instanceof Error ? err.message : "Network error calling GoldAPI.",
        payload: null
      };
    }
  }
}

export async function fetchGoldApiUsage(
  env: Pick<WorkerEnv, "GOLDAPI_API_KEY">,
  fetchImpl: FetchLike = fetch
): Promise<{ ok: boolean; status: number; stats: Record<string, unknown> | null; message: string }> {
  if (!env.GOLDAPI_API_KEY) {
    return { ok: false, status: 500, stats: null, message: "GOLDAPI_API_KEY secret is not configured." };
  }
  const result = await callGoldApiJson("https://www.goldapi.io/api/stat", env.GOLDAPI_API_KEY, fetchImpl, {
    maxRetries: 1,
    retryBaseDelayMs: 100
  });
  if (!result.ok || !result.payload || typeof result.payload !== "object") {
    return { ok: false, status: result.status, stats: null, message: result.message };
  }
  return {
    ok: true,
    status: result.status,
    stats: result.payload as Record<string, unknown>,
    message: "OK"
  };
}

export async function upsertDailySnapshot(
  db: D1Database,
  row: NormalizedRateRow,
  providerName: string
): Promise<void> {
  await db
    .prepare(
      `INSERT OR IGNORE INTO daily_metal_rates (
         metal_type, snapshot_date_ist, provider_timestamp_ms, captured_timestamp_ms,
         currency, price_gram_24k, price_gram_22k, price_gram_20k, price_gram_18k, price_gram_14k,
         price_gram_999, provider_name, response_status, snapshot_version
       ) VALUES (?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, 'OK', 1)`
    )
    .bind(
      row.metalType,
      row.rateDate,
      row.providerTimestampMs,
      row.capturedTimestampMs,
      row.priceGram24k,
      row.priceGram22k,
      row.priceGram20k,
      row.priceGram18k,
      row.priceGram14k,
      row.priceGram999,
      providerName
    )
    .run();
}

export async function upsertHistoricalRows(
  db: D1Database,
  rows: NormalizedRateRow[]
): Promise<number> {
  let count = 0;
  for (const row of rows) {
    await db
      .prepare(
        `INSERT INTO historical_daily_rates (
           metal_type, currency, rate_date, data_type, source, unit_basis,
           troy_oz_divisor, raw_troy_oz_price, provider_timestamp_ms, captured_timestamp_ms,
           price_gram_24k, price_gram_22k, price_gram_20k, price_gram_18k, price_gram_14k,
           price_gram_999, response_status, snapshot_version
         ) VALUES (?, 'INR', ?, 'HISTORICAL_DAILY_REFERENCE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OK', 1)
         ON CONFLICT(metal_type, currency, rate_date, source, snapshot_version) DO UPDATE SET
           unit_basis = excluded.unit_basis,
           raw_troy_oz_price = excluded.raw_troy_oz_price,
           provider_timestamp_ms = excluded.provider_timestamp_ms,
           captured_timestamp_ms = excluded.captured_timestamp_ms,
           price_gram_24k = excluded.price_gram_24k,
           price_gram_22k = excluded.price_gram_22k,
           price_gram_20k = excluded.price_gram_20k,
           price_gram_18k = excluded.price_gram_18k,
           price_gram_14k = excluded.price_gram_14k,
           price_gram_999 = excluded.price_gram_999`
      )
      .bind(
        row.metalType,
        row.rateDate,
        row.source,
        row.unitBasis,
        row.troyOzDivisor,
        row.rawTroyOzPrice,
        row.providerTimestampMs,
        row.capturedTimestampMs,
        row.priceGram24k,
        row.priceGram22k,
        row.priceGram20k,
        row.priceGram18k,
        row.priceGram14k,
        row.priceGram999
      )
      .run();
    count += 1;
  }
  return count;
}

export async function saveProgressRow(db: D1Database, row: BackfillProgressRow): Promise<void> {
  await db
    .prepare(
      `INSERT INTO historical_backfill_progress (
         backfill_id, metal_type, requested_start_date, requested_end_date,
         next_unprocessed_date, last_successful_date, completed_chunk_count,
         failed_chunk_count, consecutive_failures, status, last_error_category,
         last_error_message, preflight_verified, preflight_summary_json, updated_timestamp_ms
       ) VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)
       ON CONFLICT(backfill_id, metal_type) DO UPDATE SET
         requested_start_date = excluded.requested_start_date,
         requested_end_date = excluded.requested_end_date,
         next_unprocessed_date = excluded.next_unprocessed_date,
         last_successful_date = excluded.last_successful_date,
         completed_chunk_count = excluded.completed_chunk_count,
         failed_chunk_count = excluded.failed_chunk_count,
         consecutive_failures = excluded.consecutive_failures,
         status = excluded.status,
         last_error_category = excluded.last_error_category,
         last_error_message = excluded.last_error_message,
         preflight_verified = excluded.preflight_verified,
         preflight_summary_json = excluded.preflight_summary_json,
         updated_timestamp_ms = excluded.updated_timestamp_ms`
    )
    .bind(
      row.backfill_id,
      row.metal_type,
      row.requested_start_date,
      row.requested_end_date,
      row.next_unprocessed_date,
      row.last_successful_date,
      row.completed_chunk_count,
      row.failed_chunk_count,
      row.consecutive_failures,
      row.status,
      row.last_error_category,
      row.last_error_message,
      row.preflight_verified,
      row.preflight_summary_json,
      row.updated_timestamp_ms
    )
    .run();
}

export async function getProgressRows(
  db: D1Database,
  backfillId = DEFAULT_BACKFILL_ID
): Promise<Record<MetalType, BackfillProgressRow | null>> {
  const gold = await db
    .prepare("SELECT * FROM historical_backfill_progress WHERE backfill_id = ? AND metal_type = 'GOLD'")
    .bind(backfillId)
    .first<BackfillProgressRow>();
  const silver = await db
    .prepare("SELECT * FROM historical_backfill_progress WHERE backfill_id = ? AND metal_type = 'SILVER'")
    .bind(backfillId)
    .first<BackfillProgressRow>();
  return { GOLD: gold ?? null, SILVER: silver ?? null };
}

export async function fetchDailySnapshotWithNormalization(
  env: WorkerEnv,
  metalType: MetalType,
  symbol: MetalSymbol,
  dateIst: string,
  yearMonthIst: string,
  fetchImpl: FetchLike = fetch,
  nowMs = Date.now()
): Promise<{ ok: boolean; status: string }> {
  const existing = await env.RATES_DB
    .prepare("SELECT id FROM daily_metal_rates WHERE metal_type = ? AND snapshot_date_ist = ?")
    .bind(metalType, dateIst)
    .first<{ id: number }>();
  if (existing) {
    return { ok: true, status: "ALREADY_CAPTURED" };
  }

  const limit = getMonthlyLimit(env);
  const slotOk = await consumeQuotaSlot(env.RATES_DB, yearMonthIst, limit, nowMs);
  if (!slotOk) {
    return { ok: false, status: "QUOTA_EXCEEDED" };
  }

  const url =
    symbol === "XAU"
      ? "https://www.goldapi.io/api/price/XAU/INR?melt_price=true"
      : "https://www.goldapi.io/api/price/XAG/INR";

  const call = await callGoldApiJson(url, env.GOLDAPI_API_KEY, fetchImpl, {
    maxRetries: 2,
    retryBaseDelayMs: 200
  });
  if (!call.ok || !call.payload || typeof call.payload !== "object") {
    return { ok: false, status: call.category };
  }

  const normalized = normalizePricePayload(
    metalType,
    symbol,
    call.payload as GoldApiPayload,
    dateIst,
    {
      dataType: "DAILY_10AM_IST_SNAPSHOT",
      source: "goldapi_live_10am_ist",
      capturedTimestampMs: nowMs
    }
  );
  if (!normalized) {
    return { ok: false, status: "INVALID_PAYLOAD" };
  }

  await upsertDailySnapshot(env.RATES_DB, normalized, env.PROVIDER_NAME || "goldapi.io");
  return { ok: true, status: "STORED" };
}

/**
 * Mandatory preflight verification:
 * 1) Fetches /api/stat (non-quota).
 * 2) Computes dynamic chunks & estimated requests.
 * 3) Verifies earliest 90-day XAU/INR & XAG/INR range endpoints from startDate.
 * 4) Cross-checks earliest returned date against single-date /api/price/{symbol}/INR/{date} for INR & gram scale.
 * 5) Stores verified first chunk into historical_daily_rates so zero quota is wasted, and saves preflight state.
 */
export async function runPreflightCheck(
  env: WorkerEnv,
  options: {
    startDate?: string;
    endDate?: string;
    backfillId?: string;
    now?: Date;
    retryBaseDelayMs?: number;
  } = {},
  fetchImpl: FetchLike = fetch
): Promise<PreflightReport> {
  const now = options.now ?? new Date();
  const backfillId = options.backfillId ?? DEFAULT_BACKFILL_ID;
  const startDate = options.startDate ?? env.HISTORICAL_START_DATE ?? "2020-01-01";
  const endDate = options.endDate ?? getYesterdayIstDate(now);

  const quotaPlan = await computeQuotaPlan(env.RATES_DB, env, now);

  if (!isValidIsoDate(startDate) || !isValidIsoDate(endDate) || startDate > endDate) {
    return {
      ok: false,
      backfillId,
      startDate,
      endDate,
      totalChunksPerMetal: 0,
      totalEstimatedRequests: 0,
      quotaPlan,
      accountStats: null,
      goldCheck: null,
      silverCheck: null,
      rowsInsertedFromPreflightChunk: 0,
      errorCategory: "INVALID_RANGE",
      errorMessage: `Invalid backfill date range [${startDate} .. ${endDate}].`
    };
  }

  const chunks = buildHistoricalChunks(startDate, endDate, 90);
  const totalChunksPerMetal = chunks.length;
  const totalEstimatedRequests = totalChunksPerMetal * 2;

  if (!env.GOLDAPI_API_KEY) {
    return {
      ok: false,
      backfillId,
      startDate,
      endDate,
      totalChunksPerMetal,
      totalEstimatedRequests,
      quotaPlan,
      accountStats: null,
      goldCheck: null,
      silverCheck: null,
      rowsInsertedFromPreflightChunk: 0,
      errorCategory: "AUTH_ERROR",
      errorMessage: "GOLDAPI_API_KEY secret is not configured in Cloudflare Worker."
    };
  }

  const statsResp = await fetchGoldApiUsage(env, fetchImpl);
  if (!statsResp.ok) {
    await persistFailedPreflight(
      env.RATES_DB,
      backfillId,
      startDate,
      endDate,
      "PREFLIGHT_STAT_FAILED",
      statsResp.message,
      now.getTime()
    );
    return {
      ok: false,
      backfillId,
      startDate,
      endDate,
      totalChunksPerMetal,
      totalEstimatedRequests,
      quotaPlan,
      accountStats: null,
      goldCheck: null,
      silverCheck: null,
      rowsInsertedFromPreflightChunk: 0,
      errorCategory: "PREFLIGHT_STAT_FAILED",
      errorMessage: statsResp.message
    };
  }

  if (quotaPlan.backfillRequestsAvailableThisMonth < 4) {
    const msg =
      `Insufficient monthly quota headroom for 4 preflight calls (${quotaPlan.backfillRequestsAvailableThisMonth} available after reserving ${quotaPlan.dailyReserveNeeded} daily 10 AM IST calls).`;
    await persistFailedPreflight(env.RATES_DB, backfillId, startDate, endDate, "QUOTA_RESERVE_BLOCKED", msg, now.getTime());
    return {
      ok: false,
      backfillId,
      startDate,
      endDate,
      totalChunksPerMetal,
      totalEstimatedRequests,
      quotaPlan,
      accountStats: statsResp.stats,
      goldCheck: null,
      silverCheck: null,
      rowsInsertedFromPreflightChunk: 0,
      errorCategory: "QUOTA_RESERVE_BLOCKED",
      errorMessage: msg
    };
  }

  const firstChunk = chunks[0];
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 200;
  const { yearMonthIst } = getIstDateParts(now);
  const limit = getMonthlyLimit(env);

  const goldRangeOk = await consumeQuotaSlot(env.RATES_DB, yearMonthIst, limit, now.getTime());
  const silverRangeOk = await consumeQuotaSlot(env.RATES_DB, yearMonthIst, limit, now.getTime());
  if (!goldRangeOk || !silverRangeOk) {
    const msg = "Monthly request ceiling reached while reserving preflight slots.";
    await persistFailedPreflight(env.RATES_DB, backfillId, startDate, endDate, "QUOTA_EXCEEDED", msg, now.getTime());
    return {
      ok: false,
      backfillId,
      startDate,
      endDate,
      totalChunksPerMetal,
      totalEstimatedRequests,
      quotaPlan: await computeQuotaPlan(env.RATES_DB, env, now),
      accountStats: statsResp.stats,
      goldCheck: null,
      silverCheck: null,
      rowsInsertedFromPreflightChunk: 0,
      errorCategory: "QUOTA_EXCEEDED",
      errorMessage: msg
    };
  }

  const goldHistCall = await callGoldApiJson(
    `https://www.goldapi.io/api/history/XAU/INR?from=${firstChunk.from}&to=${firstChunk.to}`,
    env.GOLDAPI_API_KEY,
    fetchImpl,
    { maxRetries: 1, retryBaseDelayMs }
  );
  const silverHistCall = await callGoldApiJson(
    `https://www.goldapi.io/api/history/XAG/INR?from=${firstChunk.from}&to=${firstChunk.to}`,
    env.GOLDAPI_API_KEY,
    fetchImpl,
    { maxRetries: 1, retryBaseDelayMs }
  );

  const goldRows = goldHistCall.ok
    ? extractHistoryArray(goldHistCall.payload)
        .map((item) => normalizeHistoricalRangeItem("GOLD", "XAU", item, now.getTime()))
        .filter((r): r is NormalizedRateRow => r !== null)
        .sort((a, b) => a.rateDate.localeCompare(b.rateDate))
    : [];
  const silverRows = silverHistCall.ok
    ? extractHistoryArray(silverHistCall.payload)
        .map((item) => normalizeHistoricalRangeItem("SILVER", "XAG", item, now.getTime()))
        .filter((r): r is NormalizedRateRow => r !== null)
        .sort((a, b) => a.rateDate.localeCompare(b.rateDate))
    : [];

  if (!goldHistCall.ok || goldRows.length === 0) {
    const msg = !goldHistCall.ok
      ? `Gold historical preflight failed: ${goldHistCall.message}`
      : `Gold historical endpoint returned 0 valid INR rows for ${firstChunk.from}..${firstChunk.to}.`;
    await persistFailedPreflight(env.RATES_DB, backfillId, startDate, endDate, "GOLD_HISTORY_PREFLIGHT_FAILED", msg, now.getTime());
    return {
      ok: false,
      backfillId,
      startDate,
      endDate,
      totalChunksPerMetal,
      totalEstimatedRequests,
      quotaPlan: await computeQuotaPlan(env.RATES_DB, env, now),
      accountStats: statsResp.stats,
      goldCheck: {
        rangeItemCount: goldRows.length,
        earliestDate: null,
        comparisonOk: false,
        reason: msg,
        ratioDiffPercent: null,
        melt22kMatchesFormula: null
      },
      silverCheck: null,
      rowsInsertedFromPreflightChunk: 0,
      errorCategory: "GOLD_HISTORY_PREFLIGHT_FAILED",
      errorMessage: msg
    };
  }

  if (!silverHistCall.ok || silverRows.length === 0) {
    const msg = !silverHistCall.ok
      ? `Silver historical preflight failed: ${silverHistCall.message}`
      : `Silver historical endpoint returned 0 valid INR rows for ${firstChunk.from}..${firstChunk.to}.`;
    await persistFailedPreflight(env.RATES_DB, backfillId, startDate, endDate, "SILVER_HISTORY_PREFLIGHT_FAILED", msg, now.getTime());
    return {
      ok: false,
      backfillId,
      startDate,
      endDate,
      totalChunksPerMetal,
      totalEstimatedRequests,
      quotaPlan: await computeQuotaPlan(env.RATES_DB, env, now),
      accountStats: statsResp.stats,
      goldCheck: {
        rangeItemCount: goldRows.length,
        earliestDate: goldRows[0].rateDate,
        comparisonOk: false,
        reason: "Aborted before single-date verification due to silver range failure.",
        ratioDiffPercent: null,
        melt22kMatchesFormula: null
      },
      silverCheck: {
        rangeItemCount: silverRows.length,
        earliestDate: null,
        comparisonOk: false,
        reason: msg,
        ratioDiffPercent: null
      },
      rowsInsertedFromPreflightChunk: 0,
      errorCategory: "SILVER_HISTORY_PREFLIGHT_FAILED",
      errorMessage: msg
    };
  }

  // Verify earliest returned dates via single-date price endpoints
  const gSingleSlot = await consumeQuotaSlot(env.RATES_DB, yearMonthIst, limit, now.getTime());
  const sSingleSlot = await consumeQuotaSlot(env.RATES_DB, yearMonthIst, limit, now.getTime());
  if (!gSingleSlot || !sSingleSlot) {
    const msg = "Quota limit reached before completing single-date preflight cross-check.";
    await persistFailedPreflight(env.RATES_DB, backfillId, startDate, endDate, "QUOTA_EXCEEDED", msg, now.getTime());
    return {
      ok: false,
      backfillId,
      startDate,
      endDate,
      totalChunksPerMetal,
      totalEstimatedRequests,
      quotaPlan: await computeQuotaPlan(env.RATES_DB, env, now),
      accountStats: statsResp.stats,
      goldCheck: null,
      silverCheck: null,
      rowsInsertedFromPreflightChunk: 0,
      errorCategory: "QUOTA_EXCEEDED",
      errorMessage: msg
    };
  }

  const earliestGold = goldRows[0];
  const earliestSilver = silverRows[0];
  const gSingleCall = await callGoldApiJson(
    `https://www.goldapi.io/api/price/XAU/INR/${earliestGold.rateDate}?melt_price=true`,
    env.GOLDAPI_API_KEY,
    fetchImpl,
    { maxRetries: 1, retryBaseDelayMs }
  );
  const sSingleCall = await callGoldApiJson(
    `https://www.goldapi.io/api/price/XAG/INR/${earliestSilver.rateDate}`,
    env.GOLDAPI_API_KEY,
    fetchImpl,
    { maxRetries: 1, retryBaseDelayMs }
  );

  const gComparison =
    gSingleCall.ok && gSingleCall.payload && typeof gSingleCall.payload === "object"
      ? validatePreflightComparison("GOLD", earliestGold, gSingleCall.payload as GoldApiPayload)
      : {
          ok: false,
          reason: `Gold single-date check failed: ${gSingleCall.message}`,
          ratioDiffPercent: null,
          melt22kMatchesFormula: null
        };

  const sComparison =
    sSingleCall.ok && sSingleCall.payload && typeof sSingleCall.payload === "object"
      ? validatePreflightComparison("SILVER", earliestSilver, sSingleCall.payload as GoldApiPayload)
      : {
          ok: false,
          reason: `Silver single-date check failed: ${sSingleCall.message}`,
          ratioDiffPercent: null,
          melt22kMatchesFormula: null
        };

  const goldCheck = {
    rangeItemCount: goldRows.length,
    earliestDate: earliestGold.rateDate,
    comparisonOk: gComparison.ok,
    reason: gComparison.reason,
    ratioDiffPercent: gComparison.ratioDiffPercent,
    melt22kMatchesFormula: gComparison.melt22kMatchesFormula
  };
  const silverCheck = {
    rangeItemCount: silverRows.length,
    earliestDate: earliestSilver.rateDate,
    comparisonOk: sComparison.ok,
    reason: sComparison.reason,
    ratioDiffPercent: sComparison.ratioDiffPercent
  };

  if (!gComparison.ok || !sComparison.ok) {
    const errMsg = [!gComparison.ok ? gComparison.reason : null, !sComparison.ok ? sComparison.reason : null]
      .filter(Boolean)
      .join(" | ");
    await persistFailedPreflight(env.RATES_DB, backfillId, startDate, endDate, "PREFLIGHT_UNIT_MISMATCH", errMsg, now.getTime());
    return {
      ok: false,
      backfillId,
      startDate,
      endDate,
      totalChunksPerMetal,
      totalEstimatedRequests,
      quotaPlan: await computeQuotaPlan(env.RATES_DB, env, now),
      accountStats: statsResp.stats,
      goldCheck,
      silverCheck,
      rowsInsertedFromPreflightChunk: 0,
      errorCategory: "PREFLIGHT_UNIT_MISMATCH",
      errorMessage: errMsg
    };
  }

  // Persist verified first chunk immediately so preflight quota also populates earliest history
  const insertedGold = await upsertHistoricalRows(env.RATES_DB, goldRows);
  const insertedSilver = await upsertHistoricalRows(env.RATES_DB, silverRows);
  const nextCursor = addDaysIso(firstChunk.to, 1);
  const completedAll = nextCursor > endDate;
  const summaryJson = JSON.stringify({
    verifiedAtMs: now.getTime(),
    goldCheck,
    silverCheck,
    totalChunksPerMetal,
    totalEstimatedRequests
  });

  const baseStatus: BackfillStatus = completedAll ? "COMPLETED" : "IN_PROGRESS";
  for (const metalType of ["GOLD", "SILVER"] as const) {
    await saveProgressRow(env.RATES_DB, {
      backfill_id: backfillId,
      metal_type: metalType,
      requested_start_date: startDate,
      requested_end_date: endDate,
      next_unprocessed_date: nextCursor,
      last_successful_date: firstChunk.to,
      completed_chunk_count: 1,
      failed_chunk_count: 0,
      consecutive_failures: 0,
      status: baseStatus,
      last_error_category: "",
      last_error_message: "",
      preflight_verified: 1,
      preflight_summary_json: summaryJson,
      updated_timestamp_ms: now.getTime()
    });
  }

  return {
    ok: true,
    backfillId,
    startDate,
    endDate,
    totalChunksPerMetal,
    totalEstimatedRequests,
    quotaPlan: await computeQuotaPlan(env.RATES_DB, env, now),
    accountStats: statsResp.stats,
    goldCheck,
    silverCheck,
    rowsInsertedFromPreflightChunk: insertedGold + insertedSilver,
    errorCategory: null,
    errorMessage: null
  };
}

async function persistFailedPreflight(
  db: D1Database,
  backfillId: string,
  startDate: string,
  endDate: string,
  category: string,
  message: string,
  nowMs: number
): Promise<void> {
  for (const metalType of ["GOLD", "SILVER"] as const) {
    await saveProgressRow(db, {
      backfill_id: backfillId,
      metal_type: metalType,
      requested_start_date: startDate,
      requested_end_date: endDate,
      next_unprocessed_date: startDate,
      last_successful_date: null,
      completed_chunk_count: 0,
      failed_chunk_count: 0,
      consecutive_failures: 0,
      status: "FAILED_PREFLIGHT",
      last_error_category: category,
      last_error_message: message.slice(0, 400),
      preflight_verified: 0,
      preflight_summary_json: JSON.stringify({ errorCategory: category, message }),
      updated_timestamp_ms: nowMs
    });
  }
}

/**
 * Executes bounded, resumable backfill chunk pairs while preserving monthly quota for daily
 * 10:00 AM IST snapshots and avoiding duplicate fetches on partial pair failure.
 */
export async function runBackfillStep(
  env: WorkerEnv,
  options: {
    backfillId?: string;
    maxChunkPairs?: number;
    endDate?: string;
    forceResume?: boolean;
    now?: Date;
    retryBaseDelayMs?: number;
  } = {},
  fetchImpl: FetchLike = fetch
): Promise<BackfillStepResult> {
  const now = options.now ?? new Date();
  const backfillId = options.backfillId ?? DEFAULT_BACKFILL_ID;
  const maxChunkPairs = Math.min(Math.max(options.maxChunkPairs ?? 1, 1), 5);
  const targetEndDate = options.endDate ?? getYesterdayIstDate(now);
  const retryBaseDelayMs = options.retryBaseDelayMs ?? 250;

  let progress = await getProgressRows(env.RATES_DB, backfillId);
  let quotaPlan = await computeQuotaPlan(env.RATES_DB, env, now);

  if (
    !progress.GOLD ||
    !progress.SILVER ||
    progress.GOLD.preflight_verified !== 1 ||
    progress.SILVER.preflight_verified !== 1
  ) {
    return {
      status: "PREFLIGHT_REQUIRED",
      backfillId,
      chunkPairsProcessed: 0,
      rowsUpserted: 0,
      quotaPlan,
      metals: progress,
      message: "Preflight verification has not passed yet. Run POST /admin/backfill/preflight first."
    };
  }

  // Stop retrying if repeated non-retryable failures triggered PAUSED_ERROR unless admin overrides
  if (
    !options.forceResume &&
    (progress.GOLD.status === "PAUSED_ERROR" || progress.SILVER.status === "PAUSED_ERROR")
  ) {
    return {
      status: "PAUSED_ERROR",
      backfillId,
      chunkPairsProcessed: 0,
      rowsUpserted: 0,
      quotaPlan,
      metals: progress,
      message: "Backfill is paused after consecutive non-retryable errors. Pass forceResume=true to retry."
    };
  }

  let chunkPairsProcessed = 0;
  let rowsUpserted = 0;

  for (let i = 0; i < maxChunkPairs; i += 1) {
    const goldCursor = progress.GOLD.next_unprocessed_date;
    const silverCursor = progress.SILVER.next_unprocessed_date;
    const goldPending = goldCursor <= targetEndDate;
    const silverPending = silverCursor <= targetEndDate;

    if (!goldPending && !silverPending) {
      for (const metalType of ["GOLD", "SILVER"] as const) {
        const row = progress[metalType]!;
        if (row.status !== "COMPLETED" || row.requested_end_date < targetEndDate) {
          const updated: BackfillProgressRow = {
            ...row,
            requested_end_date: targetEndDate,
            status: "COMPLETED",
            consecutive_failures: 0,
            last_error_category: "",
            last_error_message: "",
            updated_timestamp_ms: now.getTime()
          };
          await saveProgressRow(env.RATES_DB, updated);
          progress[metalType] = updated;
        }
      }
      return {
        status: "COMPLETED",
        backfillId,
        chunkPairsProcessed,
        rowsUpserted,
        quotaPlan,
        metals: progress,
        message: `Historical backfill is complete through ${targetEndDate}.`
      };
    }

    // Determine next chronological 90-day window starting from the earliest pending cursor
    const earliestPendingDate =
      goldPending && silverPending
        ? goldCursor <= silverCursor
          ? goldCursor
          : silverCursor
        : goldPending
          ? goldCursor
          : silverCursor;

    const [chunk] = buildHistoricalChunks(earliestPendingDate, targetEndDate, 90);
    if (!chunk) {
      break;
    }

    // If a metal failed halfway in the previous pair, catch ONLY that metal up so we never waste quota
    const runGold = goldPending && goldCursor <= chunk.from;
    const runSilver = silverPending && silverCursor <= chunk.from;
    const callsNeeded = (runGold ? 1 : 0) + (runSilver ? 1 : 0);

    quotaPlan = await computeQuotaPlan(env.RATES_DB, env, now);
    if (quotaPlan.backfillRequestsAvailableThisMonth < callsNeeded) {
      for (const metalType of ["GOLD", "SILVER"] as const) {
        const row = progress[metalType]!;
        if (row.next_unprocessed_date <= targetEndDate) {
          const paused: BackfillProgressRow = {
            ...row,
            requested_end_date: targetEndDate,
            status: "PAUSED_QUOTA",
            last_error_category: "QUOTA_RESERVE_BLOCKED",
            last_error_message: `Preserving ${quotaPlan.dailyReserveNeeded} daily 10 AM IST calls for ${quotaPlan.yearMonthIst}.`,
            updated_timestamp_ms: now.getTime()
          };
          await saveProgressRow(env.RATES_DB, paused);
          progress[metalType] = paused;
        }
      }
      return {
        status: chunkPairsProcessed > 0 ? "PAUSED_QUOTA" : "SKIPPED_QUOTA_RESERVE",
        backfillId,
        chunkPairsProcessed,
        rowsUpserted,
        quotaPlan,
        metals: progress,
        message: `Paused backfill to preserve monthly quota for daily 10:00 AM IST snapshots (${quotaPlan.dailyReserveNeeded} reserved).`
      };
    }

    const limit = getMonthlyLimit(env);
    let pairHadQuotaOrFatalError = false;

    const targets: Array<{ metalType: MetalType; symbol: MetalSymbol }> = [];
    if (runGold) targets.push({ metalType: "GOLD", symbol: "XAU" });
    if (runSilver) targets.push({ metalType: "SILVER", symbol: "XAG" });

    for (const target of targets) {
      const slotOk = await consumeQuotaSlot(env.RATES_DB, quotaPlan.yearMonthIst, limit, now.getTime());
      if (!slotOk) {
        pairHadQuotaOrFatalError = true;
        const row = progress[target.metalType]!;
        const paused: BackfillProgressRow = {
          ...row,
          requested_end_date: targetEndDate,
          status: "PAUSED_QUOTA",
          last_error_category: "QUOTA_EXCEEDED",
          last_error_message: "Monthly ceiling reached before dispatching GoldAPI chunk.",
          updated_timestamp_ms: now.getTime()
        };
        await saveProgressRow(env.RATES_DB, paused);
        progress[target.metalType] = paused;
        continue;
      }

      const url = `https://www.goldapi.io/api/history/${target.symbol}/INR?from=${chunk.from}&to=${chunk.to}`;
      const call = await callGoldApiJson(url, env.GOLDAPI_API_KEY, fetchImpl, {
        maxRetries: 2,
        retryBaseDelayMs
      });

      const currentRow = progress[target.metalType]!;
      if (!call.ok) {
        pairHadQuotaOrFatalError = true;
        const failures = currentRow.consecutive_failures + 1;
        const nextStatus: BackfillStatus =
          call.category === "QUOTA_EXCEEDED"
            ? "PAUSED_QUOTA"
            : call.category === "INVALID_RANGE_OR_ENDPOINT" ||
                call.category === "AUTH_ERROR" ||
                failures >= MAX_CONSECUTIVE_FAILURES
              ? "PAUSED_ERROR"
              : "IN_PROGRESS";
        const updated: BackfillProgressRow = {
          ...currentRow,
          requested_end_date: targetEndDate,
          failed_chunk_count: currentRow.failed_chunk_count + 1,
          consecutive_failures: failures,
          status: nextStatus,
          last_error_category: call.category,
          last_error_message: call.message.slice(0, 400),
          updated_timestamp_ms: now.getTime()
        };
        await saveProgressRow(env.RATES_DB, updated);
        progress[target.metalType] = updated;
        continue;
      }

      const normalized = extractHistoryArray(call.payload)
        .map((item) => normalizeHistoricalRangeItem(target.metalType, target.symbol, item, now.getTime()))
        .filter((r): r is NormalizedRateRow => r !== null);

      const inserted = await upsertHistoricalRows(env.RATES_DB, normalized);
      rowsUpserted += inserted;

      const nextDate = addDaysIso(chunk.to, 1);
      const metalDone = nextDate > targetEndDate;
      const updated: BackfillProgressRow = {
        ...currentRow,
        requested_end_date: targetEndDate,
        next_unprocessed_date: nextDate,
        last_successful_date: chunk.to,
        completed_chunk_count: currentRow.completed_chunk_count + 1,
        consecutive_failures: 0,
        status: metalDone ? "COMPLETED" : "IN_PROGRESS",
        last_error_category: "",
        last_error_message: "",
        updated_timestamp_ms: now.getTime()
      };
      await saveProgressRow(env.RATES_DB, updated);
      progress[target.metalType] = updated;
    }

    chunkPairsProcessed += 1;
    if (pairHadQuotaOrFatalError) {
      quotaPlan = await computeQuotaPlan(env.RATES_DB, env, now);
      const overallStatus =
        progress.GOLD?.status === "PAUSED_ERROR" || progress.SILVER?.status === "PAUSED_ERROR"
          ? "PAUSED_ERROR"
          : progress.GOLD?.status === "PAUSED_QUOTA" || progress.SILVER?.status === "PAUSED_QUOTA"
            ? "PAUSED_QUOTA"
            : "IN_PROGRESS";
      return {
        status: overallStatus,
        backfillId,
        chunkPairsProcessed,
        rowsUpserted,
        quotaPlan,
        metals: progress,
        message: "Chunk paused or stopped due to upstream quota/error; progress persisted for resume."
      };
    }
  }

  quotaPlan = await computeQuotaPlan(env.RATES_DB, env, now);
  const doneNow =
    (progress.GOLD?.next_unprocessed_date ?? "") > targetEndDate &&
    (progress.SILVER?.next_unprocessed_date ?? "") > targetEndDate;

  return {
    status: doneNow ? "COMPLETED" : "IN_PROGRESS",
    backfillId,
    chunkPairsProcessed,
    rowsUpserted,
    quotaPlan,
    metals: progress,
    message: doneNow
      ? `Historical backfill completed through ${targetEndDate}.`
      : `Processed ${chunkPairsProcessed} chunk pair(s); ${rowsUpserted} historical row(s) stored.`
  };
}
