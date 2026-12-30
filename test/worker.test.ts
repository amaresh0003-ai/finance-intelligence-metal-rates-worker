import test from "node:test";
import assert from "node:assert/strict";

import {
  addDaysIso,
  buildHistoricalChunks,
  diffInclusiveDays,
  getIstDateParts,
  getLatest90DayRange,
  validateHistoryRange
} from "../src/dateChunks.ts";
import {
  divideDecimal,
  extractHistoryResult,
  normalizeHistoricalRangeItem,
  normalizePricePayload,
  scaleRatioDecimal,
  validatePreflightComparison
} from "../src/rateNormalization.ts";
import {
  computeQuotaPlan,
  ensureLatest90DayHistory,
  lookupOrFetchRateOnDate,
  runBackfillStep,
  runPreflightCheck,
  type WorkerEnv
} from "../src/backfill.ts";
import { executeScheduledTrigger, handleRequest, runScheduledTasks } from "../src/index.ts";
import {
  applyDomesticGoldMultiplier,
  enrichRateRecordWithDomesticPricing,
  parseAndValidateDomesticGoldPricingConfig,
  roundCurrency2dp
} from "../src/domesticGoldPricing.ts";
import {
  applyDomesticSilverMultiplier,
  computeDailyPriceMovement,
  enrichSilverRateRecordWithDomesticPricing,
  parseAndValidateDomesticSilverPricingConfig
} from "../src/domesticSilverPricing.ts";

/**
 * Lightweight in-memory D1 simulator covering all SQL statements used by schema.sql, backfill.ts, and index.ts.
 */
class MockD1Database {
  dailyRates: Array<Record<string, unknown>> = [];
  historicalRates: Array<Record<string, unknown>> = [];
  progressRows: Array<Record<string, unknown>> = [];
  quotaRows: Array<{ year_month_ist: string; requests_made: number; last_request_ms: number }> = [];

  prepare(sql: string) {
    const db = this;
    const normalizedSql = sql.replace(/\s+/g, " ").trim();
    return {
      bound: [] as unknown[],
      bind(...args: unknown[]) {
        this.bound = args;
        return this;
      },
      async first<T = Record<string, unknown>>(): Promise<T | null> {
        const res = await this.all<T>();
        return res.results[0] ?? null;
      },
      async all<T = Record<string, unknown>>(): Promise<{ results: T[] }> {
        const b = this.bound;
        if (normalizedSql.startsWith("SELECT requests_made FROM api_quota_usage")) {
          const ym = String(b[0]);
          const found = db.quotaRows.find((r) => r.year_month_ist === ym);
          return { results: (found ? [{ requests_made: found.requests_made }] : []) as T[] };
        }
        if (normalizedSql.startsWith("SELECT COUNT(*) AS cnt FROM daily_metal_rates WHERE snapshot_date_ist = ?")) {
          const dt = String(b[0]);
          const cnt = db.dailyRates.filter((r) => r.snapshot_date_ist === dt).length;
          return { results: [{ cnt }] as T[] };
        }
        if (normalizedSql.startsWith("SELECT id FROM daily_metal_rates WHERE metal_type = ? AND snapshot_date_ist = ?")) {
          const [mt, dt] = [String(b[0]), String(b[1])];
          const found = db.dailyRates.find((r) => r.metal_type === mt && r.snapshot_date_ist === dt);
          return { results: (found ? [{ id: found.id ?? 1 }] : []) as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM historical_backfill_progress WHERE backfill_id = ? AND metal_type = 'GOLD'")) {
          const id = String(b[0]);
          const found = db.progressRows.find((r) => r.backfill_id === id && r.metal_type === "GOLD");
          return { results: (found ? [{ ...found }] : []) as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM historical_backfill_progress WHERE backfill_id = ? AND metal_type = 'SILVER'")) {
          const id = String(b[0]);
          const found = db.progressRows.find((r) => r.backfill_id === id && r.metal_type === "SILVER");
          return { results: (found ? [{ ...found }] : []) as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM daily_metal_rates WHERE metal_type = 'GOLD'") && !normalizedSql.includes("snapshot_date_ist < ?")) {
          const sorted = db.dailyRates
            .filter((r) => r.metal_type === "GOLD")
            .sort((a, b2) => String(b2.snapshot_date_ist).localeCompare(String(a.snapshot_date_ist)));
          return { results: sorted.slice(0, 1) as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM daily_metal_rates WHERE metal_type = 'SILVER'") && !normalizedSql.includes("snapshot_date_ist < ?")) {
          const sorted = db.dailyRates
            .filter((r) => r.metal_type === "SILVER")
            .sort((a, b2) => String(b2.snapshot_date_ist).localeCompare(String(a.snapshot_date_ist)));
          return { results: sorted.slice(0, 1) as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM daily_metal_rates WHERE snapshot_date_ist >=")) {
          const [from, to, metal] = [String(b[0]), String(b[1]), b[2] ? String(b[2]) : null];
          const rows = db.dailyRates.filter(
            (r) =>
              String(r.snapshot_date_ist) >= from &&
              String(r.snapshot_date_ist) <= to &&
              (!metal || r.metal_type === metal)
          );
          return { results: rows as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM historical_daily_rates WHERE rate_date >=")) {
          const [from, to, metal] = [String(b[0]), String(b[1]), b[2] ? String(b[2]) : null];
          const rows = db.historicalRates.filter(
            (r) =>
              String(r.rate_date) >= from &&
              String(r.rate_date) <= to &&
              (!metal || r.metal_type === metal)
          );
          return { results: rows as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM daily_metal_rates WHERE metal_type = ? AND snapshot_date_ist = ? LIMIT 1")) {
          const [mt, dt] = [String(b[0]), String(b[1])];
          const found = db.dailyRates.find((r) => r.metal_type === mt && r.snapshot_date_ist === dt);
          return { results: (found ? [{ ...found }] : []) as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM historical_daily_rates WHERE metal_type = ? AND currency = 'INR' AND rate_date = ?")) {
          const [mt, dt] = [String(b[0]), String(b[1])];
          const matches = db.historicalRates
            .filter((r) => r.metal_type === mt && r.currency === "INR" && r.rate_date === dt)
            .sort((a, b2) => {
              const pa = a.source === "goldapi_single_date" ? 0 : 1;
              const pb = b2.source === "goldapi_single_date" ? 0 : 1;
              return pa - pb;
            });
          return { results: (matches[0] ? [{ ...matches[0] }] : []) as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM daily_metal_rates WHERE metal_type = ? AND snapshot_date_ist < ?")) {
          const [mt, dt] = [String(b[0]), String(b[1])];
          const sorted = db.dailyRates
            .filter((r) => r.metal_type === mt && String(r.snapshot_date_ist) < dt)
            .sort((a, b2) => String(b2.snapshot_date_ist).localeCompare(String(a.snapshot_date_ist)));
          return { results: sorted.slice(0, 1) as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM daily_metal_rates WHERE metal_type = 'GOLD' AND snapshot_date_ist < ?")) {
          const dt = String(b[0]);
          const sorted = db.dailyRates
            .filter((r) => r.metal_type === "GOLD" && String(r.snapshot_date_ist) < dt)
            .sort((a, b2) => String(b2.snapshot_date_ist).localeCompare(String(a.snapshot_date_ist)));
          return { results: sorted.slice(0, 1) as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM daily_metal_rates WHERE metal_type = 'SILVER' AND snapshot_date_ist < ?")) {
          const dt = String(b[0]);
          const sorted = db.dailyRates
            .filter((r) => r.metal_type === "SILVER" && String(r.snapshot_date_ist) < dt)
            .sort((a, b2) => String(b2.snapshot_date_ist).localeCompare(String(a.snapshot_date_ist)));
          return { results: sorted.slice(0, 1) as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM historical_daily_rates WHERE metal_type = ? AND currency = 'INR' AND rate_date < ?")) {
          const [mt, dt] = [String(b[0]), String(b[1])];
          const sorted = db.historicalRates
            .filter((r) => r.metal_type === mt && r.currency === "INR" && String(r.rate_date) < dt)
            .sort((a, b2) => String(b2.rate_date).localeCompare(String(a.rate_date)));
          return { results: sorted.slice(0, 1) as T[] };
        }
        if (normalizedSql.includes("FROM historical_daily_rates GROUP BY metal_type")) {
          return { results: aggregateCoverage(db.historicalRates, "rate_date") as T[] };
        }
        if (normalizedSql.includes("FROM daily_metal_rates GROUP BY metal_type")) {
          return { results: aggregateCoverage(db.dailyRates, "snapshot_date_ist") as T[] };
        }
        throw new Error(`Unsupported query in MockD1Database.all: ${normalizedSql}`);
      },
      async run(): Promise<{ meta: { changes: number } }> {
        const b = this.bound;
        if (normalizedSql.includes("DO UPDATE SET requests_made = MAX(requests_made, excluded.requests_made)")) {
          const [ym, count, lastMs] = [String(b[0]), Number(b[1]), Number(b[2])];
          const existing = db.quotaRows.find((r) => r.year_month_ist === ym);
          if (!existing) {
            db.quotaRows.push({ year_month_ist: ym, requests_made: count, last_request_ms: lastMs });
          } else {
            existing.requests_made = Math.max(existing.requests_made, count);
            existing.last_request_ms = lastMs;
          }
          return { meta: { changes: 1 } };
        }
        if (normalizedSql.startsWith("INSERT INTO api_quota_usage")) {
          const [ym, lastMs, limit] = [String(b[0]), Number(b[1]), Number(b[2])];
          const existing = db.quotaRows.find((r) => r.year_month_ist === ym);
          if (!existing) {
            if (limit <= 0) return { meta: { changes: 0 } };
            db.quotaRows.push({ year_month_ist: ym, requests_made: 1, last_request_ms: lastMs });
            return { meta: { changes: 1 } };
          }
          if (existing.requests_made >= limit) {
            return { meta: { changes: 0 } };
          }
          existing.requests_made += 1;
          existing.last_request_ms = lastMs;
          return { meta: { changes: 1 } };
        }
        if (normalizedSql.startsWith("INSERT OR IGNORE INTO daily_metal_rates")) {
          const [
            metalType, dateIst, providerTsMs, capturedTsMs,
            g24, g22, g20, g18, g14, g999, providerName
          ] = b;
          const dup = db.dailyRates.find(
            (r) => r.metal_type === metalType && r.snapshot_date_ist === dateIst
          );
          if (dup) return { meta: { changes: 0 } };
          db.dailyRates.push({
            id: db.dailyRates.length + 1,
            metal_type: metalType,
            snapshot_date_ist: dateIst,
            provider_timestamp_ms: providerTsMs,
            captured_timestamp_ms: capturedTsMs,
            currency: "INR",
            price_gram_24k: g24,
            price_gram_22k: g22,
            price_gram_20k: g20,
            price_gram_18k: g18,
            price_gram_14k: g14,
            price_gram_999: g999,
            provider_name: providerName,
            response_status: "OK",
            snapshot_version: 1
          });
          return { meta: { changes: 1 } };
        }
        if (normalizedSql.startsWith("INSERT INTO historical_daily_rates")) {
          const [
            metalType, rateDate, source, unitBasis, divisor, rawOz,
            providerTsMs, capturedTsMs, g24, g22, g20, g18, g14, g999
          ] = b;
          const existingIdx = db.historicalRates.findIndex(
            (r) =>
              r.metal_type === metalType &&
              r.currency === "INR" &&
              r.rate_date === rateDate &&
              r.source === source &&
              r.snapshot_version === 1
          );
          const row = {
            id: existingIdx >= 0 ? db.historicalRates[existingIdx].id : db.historicalRates.length + 1,
            metal_type: metalType,
            currency: "INR",
            rate_date: rateDate,
            data_type: "HISTORICAL_DAILY_REFERENCE",
            source,
            unit_basis: unitBasis,
            troy_oz_divisor: divisor,
            raw_troy_oz_price: rawOz,
            provider_timestamp_ms: providerTsMs,
            captured_timestamp_ms: capturedTsMs,
            price_gram_24k: g24,
            price_gram_22k: g22,
            price_gram_20k: g20,
            price_gram_18k: g18,
            price_gram_14k: g14,
            price_gram_999: g999,
            response_status: "OK",
            snapshot_version: 1
          };
          if (existingIdx >= 0) db.historicalRates[existingIdx] = row;
          else db.historicalRates.push(row);
          return { meta: { changes: 1 } };
        }
        if (normalizedSql.startsWith("INSERT INTO historical_backfill_progress")) {
          const row = {
            backfill_id: b[0],
            metal_type: b[1],
            requested_start_date: b[2],
            requested_end_date: b[3],
            next_unprocessed_date: b[4],
            last_successful_date: b[5],
            completed_chunk_count: b[6],
            failed_chunk_count: b[7],
            consecutive_failures: b[8],
            status: b[9],
            last_error_category: b[10],
            last_error_message: b[11],
            preflight_verified: b[12],
            preflight_summary_json: b[13],
            updated_timestamp_ms: b[14]
          };
          const idx = db.progressRows.findIndex(
            (r) => r.backfill_id === row.backfill_id && r.metal_type === row.metal_type
          );
          if (idx >= 0) db.progressRows[idx] = row;
          else db.progressRows.push(row);
          return { meta: { changes: 1 } };
        }
        throw new Error(`Unsupported query in MockD1Database.run: ${normalizedSql}`);
      }
    };
  }
}

function aggregateCoverage(rows: Array<Record<string, unknown>>, dateCol: string) {
  const byMetal = new Map<string, string[]>();
  for (const r of rows) {
    const m = String(r.metal_type);
    const list = byMetal.get(m) ?? [];
    list.push(String(r[dateCol]));
    byMetal.set(m, list);
  }
  return Array.from(byMetal.entries()).map(([metal_type, dates]) => {
    dates.sort();
    return {
      metal_type,
      min_date: dates[0],
      max_date: dates[dates.length - 1],
      row_count: dates.length
    };
  });
}

function makeEnv(db: MockD1Database, overrides: Partial<WorkerEnv> = {}): WorkerEnv {
  return {
    RATES_DB: db as unknown as D1Database,
    GOLDAPI_API_KEY: "test-goldapi-key",
    HISTORY_BACKFILL_TOKEN: "test-backfill-admin-token",
    MONTHLY_REQUEST_LIMIT: "120",
    PROVIDER_NAME: "goldapi.io",
    HISTORICAL_START_DATE: "2020-01-01",
    GOLD_BCD_RATE_PERCENT: "10",
    GOLD_AIDC_RATE_PERCENT: "5",
    GOLD_DOMESTIC_MARKET_ADJUSTMENT_PERCENT: "1.23",
    GOLD_PRICING_CONFIG_VERSION: "in-gold-2026-12-28-v1",
    GOLD_PRICING_EFFECTIVE_DATE: "2026-12-28",
    SILVER_BCD_RATE_PERCENT: "10",
    SILVER_AIDC_RATE_PERCENT: "5",
    SILVER_DOMESTIC_MARKET_ADJUSTMENT_PERCENT: "1.23",
    SILVER_PRICING_CONFIG_VERSION: "in-silver-2026-12-30-v1",
    SILVER_PRICING_EFFECTIVE_DATE: "2026-12-30",
    ...overrides
  };
}

function jsonResp(body: unknown, status = 200): Response {
  return new Response(JSON.stringify(body), {
    status,
    headers: { "content-type": "application/json" }
  });
}

test("buildHistoricalChunks enforces 90-day boundary, leap years (2020/2024), and final partial chunk", () => {
  const chunks = buildHistoricalChunks("2020-01-01", "2026-12-26", 90);
  // 2020 (366) + 2021 (365) + 2022 (365) + 2023 (365) + 2024 (366) + 2025 (365) + 2026-01-01..2026-12-26 (360) = 2552 days
  assert.equal(diffInclusiveDays("2020-01-01", "2026-12-26"), 2552);
  assert.equal(chunks.length, Math.ceil(2552 / 90)); // 29 chunks
  assert.equal(chunks[0].from, "2020-01-01");
  // 2020 is a leap year (Jan 31 + Feb 29 + Mar 30 = 90 inclusive days -> 2020-03-30)
  assert.equal(chunks[0].to, "2020-03-30");
  assert.equal(chunks[0].inclusiveDays, 90);
  for (let i = 0; i < chunks.length - 1; i += 1) {
    assert.equal(chunks[i].inclusiveDays, 90);
    assert.equal(addDaysIso(chunks[i].to, 1), chunks[i + 1].from);
  }
  const last = chunks[chunks.length - 1];
  assert.equal(last.to, "2026-12-26");
  assert.equal(last.inclusiveDays, 2552 - 28 * 90); // 32 inclusive days
});

test("rateNormalization accurately converts troy ounce INR to per-gram and purity rates without IEEE-754 drift", () => {
  // 311,034.768 INR / oz -> exact 10,000.0000 INR/g
  const g24 = divideDecimal(311034.768, "31.1034768", 4);
  assert.equal(g24, 10000);
  const g22 = scaleRatioDecimal(g24, 22, 24, 4);
  assert.equal(g22, 9166.6667);

  const histGold = normalizeHistoricalRangeItem("GOLD", "XAU", {
    date: "2020-02-29",
    metal: "XAU",
    currency: "INR",
    price: 124413.9072
  });
  assert.ok(histGold);
  assert.equal(histGold.rateDate, "2020-02-29");
  assert.equal(histGold.dataType, "HISTORICAL_DAILY_REFERENCE");
  assert.equal(histGold.unitBasis, "INR_PER_GRAM_FROM_TROY_OZ");
  assert.equal(histGold.priceGram24k, 4000);
  assert.equal(histGold.priceGram22k, 3666.6667);

  const liveSilver = normalizePricePayload(
    "SILVER",
    "XAG",
    {
      metal: "XAG",
      currency: "INR",
      price: 3110.34768,
      price_per_unit: { troy_ounce: 3110.34768, gram: 100 }
    },
    "2026-12-27",
    { dataType: "DAILY_10AM_IST_SNAPSHOT", source: "goldapi_live_10am_ist" }
  );
  assert.ok(liveSilver);
  assert.equal(liveSilver.priceGram999, 100);
  assert.equal(liveSilver.unitBasis, "INR_PER_GRAM_PROVIDER");
});

test("preflight rejects unit/currency mismatch and stores verified chunk on success", async () => {
  const db = new MockD1Database();
  const env = makeEnv(db);
  const now = new Date("2026-12-26T06:00:00Z"); // late Dec -> 6 remaining days = low daily reserve

  // Case 1: single-date returns USD instead of INR -> preflight must fail
  const badReport = await runPreflightCheck(
    env,
    { startDate: "2020-01-01", endDate: "2020-06-30", now, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      if (url.endsWith("/api/stat")) return jsonResp({ requests_month: 10 });
      if (url.includes("/api/history/XAU/INR")) {
        return jsonResp([{ date: "2020-01-01", metal: "XAU", currency: "INR", price: 124413.9072 }]);
      }
      if (url.includes("/api/history/XAG/INR")) {
        return jsonResp([{ date: "2020-01-01", metal: "XAG", currency: "INR", price: 1555.17384 }]);
      }
      if (url.includes("/api/price/XAU/INR/2020-01-01")) {
        return jsonResp({ metal: "XAU", currency: "USD", price: 1520 });
      }
      return jsonResp({ metal: "XAG", currency: "INR", price: 1555.17384 });
    }
  );
  assert.equal(badReport.ok, false);
  assert.equal(badReport.errorCategory, "PREFLIGHT_UNIT_MISMATCH");
  assert.equal(db.historicalRates.length, 0);

  // Also test direct validation catch for troy-oz vs gram unit scale mismatch (~31.1x off)
  const rangeRow = normalizeHistoricalRangeItem("GOLD", "XAU", {
    date: "2020-01-01",
    metal: "XAU",
    currency: "INR",
    price: 124413.9072 // 4000/g
  })!;
  const mismatchCheck = validatePreflightComparison("GOLD", rangeRow, {
    metal: "XAU",
    currency: "INR",
    price_gram_24k: 124413.91 // wrong unit scale!
  });
  assert.equal(mismatchCheck.ok, false);

  // Case 2: valid INR historical & single-date responses -> passes preflight and persists chunk 0
  const db2 = new MockD1Database();
  const env2 = makeEnv(db2);
  const goodReport = await runPreflightCheck(
    env2,
    { startDate: "2020-01-01", endDate: "2020-06-30", now, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      if (url.endsWith("/api/stat")) return jsonResp({ requests_month: 2 });
      if (url.includes("/api/history/XAU/INR")) {
        return jsonResp([
          { date: "2020-01-01", metal: "XAU", currency: "INR", price: 124413.9072 },
          { date: "2020-01-02", metal: "XAU", currency: "INR", price: 125000 }
        ]);
      }
      if (url.includes("/api/history/XAG/INR")) {
        return jsonResp([
          { date: "2020-01-01", metal: "XAG", currency: "INR", price: 1555.17384 }
        ]);
      }
      if (url.includes("/api/price/XAU/INR/2020-01-01")) {
        return jsonResp({
          metal: "XAU",
          currency: "INR",
          price: 124413.9072,
          melt_price_per_gram: { "24k": 4000, "22k": 3666.67 }
        });
      }
      if (url.includes("/api/price/XAG/INR/2020-01-01")) {
        return jsonResp({
          metal: "XAG",
          currency: "INR",
          price: 1555.17384,
          price_per_unit: { gram: 50, troy_ounce: 1555.17384 }
        });
      }
      return jsonResp({}, 404);
    }
  );
  assert.equal(goodReport.ok, true);
  assert.equal(goodReport.totalChunksPerMetal, 3); // Jan-Jun 2020 (182 days -> 90 + 90 + 2)
  assert.equal(goodReport.totalEstimatedRequests, 6);
  assert.equal(goodReport.goldCheck?.melt22kMatchesFormula, true);
  assert.equal(goodReport.rowsInsertedFromPreflightChunk, 3);
  assert.equal(db2.historicalRates.length, 3);
});

test("resumable backfill catches up partial pair failures without duplicates and honors quota + 429 monthly reset", async () => {
  const db = new MockD1Database();
  const env = makeEnv(db);
  const nowDec25 = new Date("2026-12-25T06:00:00Z"); // 6 remaining days in Dec -> small daily reserve

  // Run valid preflight for 2020-01-01..2020-06-30 (chunk 0 stored, chunk 1 is 2020-03-31..2020-06-28)
  const pf = await runPreflightCheck(
    env,
    { startDate: "2020-01-01", endDate: "2020-06-30", now: nowDec25, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      if (url.endsWith("/api/stat")) return jsonResp({ requests_month: 0 });
      if (url.includes("/api/history/XAU/INR")) return jsonResp([{ date: "2020-01-01", metal: "XAU", currency: "INR", price: 124413.9072 }]);
      if (url.includes("/api/history/XAG/INR")) return jsonResp([{ date: "2020-01-01", metal: "XAG", currency: "INR", price: 1555.17384 }]);
      if (url.includes("/api/price/XAU/INR/2020-01-01")) return jsonResp({ metal: "XAU", currency: "INR", melt_price_per_gram: { "24k": 4000, "22k": 3666.67 } });
      return jsonResp({ metal: "XAG", currency: "INR", price_per_unit: { gram: 50 } });
    }
  );
  assert.equal(pf.ok, true);

  // Step 1: Gold succeeds for chunk 1, Silver fails 500 across retries -> partial pair failure!
  const calledUrlsStep1: string[] = [];
  const step1 = await runBackfillStep(
    env,
    { maxChunkPairs: 1, endDate: "2020-06-30", now: nowDec25, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      calledUrlsStep1.push(url);
      if (url.includes("/XAU/")) {
        return jsonResp([{ date: "2020-03-31", metal: "XAU", currency: "INR", price: 130000 }]);
      }
      return jsonResp({ error: "server_down" }, 500);
    }
  );
  assert.equal(step1.metals.GOLD?.next_unprocessed_date, "2020-06-29");
  assert.equal(step1.metals.SILVER?.next_unprocessed_date, "2020-03-31");
  assert.equal(step1.metals.SILVER?.failed_chunk_count, 1);

  // Step 2: Resuming ONLY calls Silver for 2020-03-31..2020-06-28 (does NOT re-call Gold for chunk 1)
  const calledUrlsStep2: string[] = [];
  const step2 = await runBackfillStep(
    env,
    { maxChunkPairs: 1, endDate: "2020-06-30", now: nowDec25, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      calledUrlsStep2.push(url);
      return jsonResp([{ date: "2020-03-31", metal: "XAG", currency: "INR", price: 1600 }]);
    }
  );
  assert.equal(calledUrlsStep2.some((u) => u.includes("/XAU/")), false);
  assert.equal(calledUrlsStep2.filter((u) => u.includes("/XAG/")).length, 1);
  assert.equal(step2.metals.SILVER?.next_unprocessed_date, "2020-06-29");

  // Step 3: Suppose 429 happens -> PAUSED_QUOTA, then new month Jan 2027 resumes cleanly to COMPLETED
  const step3 = await runBackfillStep(
    env,
    { maxChunkPairs: 1, endDate: "2020-06-30", now: nowDec25, retryBaseDelayMs: 0 },
    async () => jsonResp({ error: "too_many_requests" }, 429)
  );
  assert.equal(step3.status, "PAUSED_QUOTA");

  // New month date with 50+ requests available: check quota guard first on a tight month (day 1 = reserve 62)
  const jan1 = new Date("2027-01-01T06:00:00Z");
  db.quotaRows.push({ year_month_ist: "2027-01", requests_made: 59, last_request_ms: jan1.getTime() });
  const planTight = await computeQuotaPlan(db as unknown as D1Database, env, jan1);
  // 120 - 59 - (2 today + 30*2 future + 2 buffer = 64) = 0 available
  assert.equal(planTight.backfillRequestsAvailableThisMonth, 0);

  const blockedStep = await runBackfillStep(
    env,
    { maxChunkPairs: 1, endDate: "2020-06-30", now: jan1, retryBaseDelayMs: 0 },
    async () => {
      throw new Error("Should not hit GoldAPI when daily 10 AM IST reserve blocks backfill");
    }
  );
  assert.equal(blockedStep.status, "SKIPPED_QUOTA_RESERVE");

  // In a clean month late in January (e.g. Jan 28), resume finishes the final 2-day chunk without duplicates
  const jan28 = new Date("2027-01-28T06:00:00Z");
  const finalStep = await runBackfillStep(
    env,
    { maxChunkPairs: 1, endDate: "2020-06-30", now: jan28, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      if (url.includes("/XAU/")) return jsonResp([{ date: "2020-06-29", metal: "XAU", currency: "INR", price: 140000 }]);
      return jsonResp([{ date: "2020-06-29", metal: "XAG", currency: "INR", price: 1700 }]);
    }
  );
  assert.equal(finalStep.status, "COMPLETED");
  const goldCount = db.historicalRates.filter((r) => r.metal_type === "GOLD").length;
  const silverCount = db.historicalRates.filter((r) => r.metal_type === "SILVER").length;
  assert.equal(goldCount, 3); // 2020-01-01, 2020-03-31, 2020-06-29 (zero duplicates)
  assert.equal(silverCount, 3);
});

test("scheduled cron prioritizes daily 10 AM IST snapshots and /rates/history prefers DAILY_10AM_IST_SNAPSHOT over historical on date tie", async () => {
  const db = new MockD1Database();
  const env = makeEnv(db);
  const dec26 = new Date("2026-12-26T04:30:00Z"); // 10:00 AM IST

  // Seed historical reference for 2026-12-26 and 2026-12-25
  await db
    .prepare(
      `INSERT INTO historical_daily_rates (
         metal_type, currency, rate_date, data_type, source, unit_basis,
         troy_oz_divisor, raw_troy_oz_price, provider_timestamp_ms, captured_timestamp_ms,
         price_gram_24k, price_gram_22k, price_gram_20k, price_gram_18k, price_gram_14k,
         price_gram_999, response_status, snapshot_version
       ) VALUES (?, 'INR', ?, 'HISTORICAL_DAILY_REFERENCE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OK', 1)`
    )
    .bind("GOLD", "2026-12-25", "goldapi_history_range", "INR_PER_GRAM_FROM_TROY_OZ", 31.1034768, 240000, 1000, 1000, 7700, 7058.33, 6416.67, 5775, 4491.67, 7700)
    .run();
  await db
    .prepare(
      `INSERT INTO historical_daily_rates (
         metal_type, currency, rate_date, data_type, source, unit_basis,
         troy_oz_divisor, raw_troy_oz_price, provider_timestamp_ms, captured_timestamp_ms,
         price_gram_24k, price_gram_22k, price_gram_20k, price_gram_18k, price_gram_14k,
         price_gram_999, response_status, snapshot_version
       ) VALUES (?, 'INR', ?, 'HISTORICAL_DAILY_REFERENCE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OK', 1)`
    )
    .bind("GOLD", "2026-12-26", "goldapi_history_range", "INR_PER_GRAM_FROM_TROY_OZ", 31.1034768, 241000, 1000, 1000, 7748, 7102.33, 6456.67, 5811, 4519.67, 7748)
    .run();

  const sched = await runScheduledTasks(env, dec26, async (input) => {
    const url = String(input);
    if (url.includes("/price/XAU/INR")) {
      return jsonResp({
        metal: "XAU",
        currency: "INR",
        melt_price_per_gram: { "24k": 7800, "22k": 7150 }
      });
    }
    if (url.includes("/price/XAG/INR")) {
      return jsonResp({
        metal: "XAG",
        currency: "INR",
        price_per_unit: { gram: 98.5 }
      });
    }
    if (url.includes("/history/XAU/INR")) {
      return jsonResp({
        metal: "XAU",
        currency: "INR",
        prices: [{ date: "2026-12-25", price: 239496.77136 }]
      });
    }
    return jsonResp({
      metal: "XAG",
      currency: "INR",
      prices: [{ date: "2026-12-25", price: 3000 }]
    });
  });
  assert.equal(sched.dailyGold.status, "STORED");
  assert.equal(sched.dailySilver.status, "STORED");
  assert.equal(sched.latest90DayStatus, "COMPLETED");

  // Query /rates/history for GOLD -> Dec 25 comes from HISTORICAL_DAILY_REFERENCE, Dec 26 wins as DAILY_10AM_IST_SNAPSHOT (7800)
  const histResp = await handleRequest(
    new Request("https://worker.example/rates/history?from=2026-12-25&to=2026-12-26&metal=XAU"),
    env,
    dec26
  );
  assert.equal(histResp.status, 200);
  const histJson = (await histResp.json()) as {
    snapshots: Array<{ rate_date: string; data_type: string; price_gram_24k: number }>;
  };
  assert.equal(histJson.snapshots.length, 2);
  assert.equal(histJson.snapshots[0].rate_date, "2026-12-25");
  assert.equal(histJson.snapshots[0].data_type, "HISTORICAL_DAILY_REFERENCE");
  assert.equal(histJson.snapshots[1].rate_date, "2026-12-26");
  assert.equal(histJson.snapshots[1].data_type, "DAILY_10AM_IST_SNAPSHOT");
  assert.equal(histJson.snapshots[1].price_gram_24k, 7800);

  // Monthly aggregation check
  const monthlyResp = await handleRequest(
    new Request("https://worker.example/rates/history?from=2026-12-01&to=2026-12-26&metal=GOLD&aggregation=monthly"),
    env,
    dec26
  );
  assert.equal(monthlyResp.status, 200);
  const monthlyJson = (await monthlyResp.json()) as {
    monthlySummaries: Array<{ opening_rate_per_gram: number; closing_rate_per_gram: number; rate_change_amount: number }>;
  };
  assert.equal(monthlyJson.monthlySummaries.length, 1);
  assert.equal(monthlyJson.monthlySummaries[0].opening_rate_per_gram, 7700);
  assert.equal(monthlyJson.monthlySummaries[0].closing_rate_per_gram, 7800);
  assert.equal(monthlyJson.monthlySummaries[0].rate_change_amount, 100);

  // Admin auth fails closed without token / with wrong token
  const unauthResp = await handleRequest(
    new Request("https://worker.example/admin/backfill/status"),
    env,
    dec26
  );
  assert.equal(unauthResp.status, 401);

  const noSecretEnv = makeEnv(db, { HISTORY_BACKFILL_TOKEN: undefined });
  const unconfiguredResp = await handleRequest(
    new Request("https://worker.example/admin/backfill/status", {
      headers: { Authorization: "Bearer anything" }
    }),
    noSecretEnv,
    dec26
  );
  assert.equal(unconfiguredResp.status, 503);
});

test("INR-only GoldAPI enforcement parses prices array, rejects USD/missing currency, and caps V1 history at 90 inclusive days", async () => {
  const validRange = validateHistoryRange("2026-09-28", "2026-12-26", 90);
  assert.equal(validRange.ok, true);
  assert.equal(validRange.inclusiveDays, 90);

  const overLimitRange = validateHistoryRange("2026-09-27", "2026-12-26", 90);
  assert.equal(overLimitRange.ok, false);
  assert.equal(overLimitRange.inclusiveDays, 91);

  const pricesPayload = {
    metal: "XAU",
    currency: "INR",
    prices: [
      { date: "2026-12-24", price: 248827.8144 },
      { date: "2026-12-25", price: 249138.849168 }
    ]
  };
  const extracted = extractHistoryResult(pricesPayload, "XAU");
  assert.equal(extracted.currencyRejected, false);
  assert.equal(extracted.items.length, 2);
  const normalized = normalizeHistoricalRangeItem("GOLD", "XAU", extracted.items[0]);
  assert.ok(normalized);
  assert.equal(normalized.currency, "INR");
  assert.equal(normalized.priceGram24k, 8000);

  // USD historical prices envelope must be rejected
  const usdPrices = extractHistoryResult(
    { metal: "XAU", currency: "USD", prices: [{ date: "2026-12-24", price: 2650 }] },
    "XAU"
  );
  assert.equal(usdPrices.currencyRejected, true);
  assert.equal(usdPrices.items.length, 0);

  // Missing currency must also be rejected (never assume INR without INR currency field)
  assert.equal(
    normalizePricePayload(
      "GOLD",
      "XAU",
      { metal: "XAU", price: 248827.8144 },
      "2026-12-26",
      { dataType: "DAILY_10AM_IST_SNAPSHOT", source: "goldapi_live_10am_ist" }
    ),
    null
  );

  // Scheduled task fetches latest 90 days (never 2020+) and skips on repeat run once cached
  const db = new MockD1Database();
  const env = makeEnv(db);
  const dec27 = new Date("2026-12-27T04:30:00Z"); // 10:00 AM IST -> yesterday = 2026-12-26
  const requestedUrls: string[] = [];
  const res1 = await ensureLatest90DayHistory(
    env,
    { now: dec27, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      requestedUrls.push(url);
      if (url.endsWith("/api/stat")) return jsonResp({ requests_month: 2 });
      if (url.includes("/api/history/XAU/INR")) {
        return jsonResp({
          metal: "XAU",
          currency: "INR",
          prices: [{ date: "2026-12-25", price: 248827.8144 }]
        });
      }
      if (url.includes("/api/history/XAG/INR")) {
        return jsonResp({
          metal: "XAG",
          currency: "INR",
          prices: [{ date: "2026-12-25", price: 3110.34768 }]
        });
      }
      return jsonResp({}, 404);
    }
  );
  assert.equal(res1.status, "COMPLETED");
  assert.equal(res1.inclusiveDays, 90);
  const rangeWindow = getLatest90DayRange(dec27);
  assert.equal(rangeWindow.inclusiveDays, 90);
  assert.ok(requestedUrls.some((u) => u === `https://www.goldapi.io/api/history/XAU/INR?from=${rangeWindow.from}&to=${rangeWindow.to}`));
  assert.ok(requestedUrls.some((u) => u === `https://www.goldapi.io/api/history/XAG/INR?from=${rangeWindow.from}&to=${rangeWindow.to}`));
  assert.equal(requestedUrls.some((u) => u.includes("2020-01-01")), false);

  // Repeat call hits cache with 0 GoldAPI requests
  const res2 = await ensureLatest90DayHistory(env, { now: dec27, retryBaseDelayMs: 0 }, async () => {
    throw new Error("Should not call GoldAPI when latest 90-day range is already cached");
  });
  assert.equal(res2.status, "ALREADY_CACHED");
  assert.equal(res2.requestsUsed, 0);
});

test("single-date purchase lookup uses ?melt_price=true for Gold INR, reuses D1 cache across members, handles unavailable date fallback, and respects quota reserve", async () => {
  const db = new MockD1Database();
  const env = makeEnv(db);
  const dec27 = new Date("2026-12-27T06:00:00Z");

  // Seed a prior cached date so fallback can suggest previous available market date
  await db
    .prepare(
      `INSERT INTO historical_daily_rates (
         metal_type, currency, rate_date, data_type, source, unit_basis,
         troy_oz_divisor, raw_troy_oz_price, provider_timestamp_ms, captured_timestamp_ms,
         price_gram_24k, price_gram_22k, price_gram_20k, price_gram_18k, price_gram_14k,
         price_gram_999, response_status, snapshot_version
       ) VALUES (?, 'INR', ?, 'HISTORICAL_DAILY_REFERENCE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OK', 1)`
    )
    .bind("GOLD", "2023-05-09", "goldapi_single_date", "INR_PER_GRAM_PROVIDER", 31.1034768, 190000, 1000, 1000, 6100, 5591.67, 5083.33, 4575, 3558.33, 6100)
    .run();

  const apiCalls: string[] = [];
  // 1) Fetch Gold on 2024-02-14 -> uses ?melt_price=true and caches in D1
  const resp1 = await handleRequest(
    new Request("https://worker.example/rates/on-date?metal=GOLD&date=2024-02-14"),
    env,
    dec27,
    async (input) => {
      const url = String(input);
      apiCalls.push(url);
      if (url.endsWith("/api/stat")) return jsonResp({ requests_month: 4 });
      if (url === "https://www.goldapi.io/api/price/XAU/INR/2024-02-14?melt_price=true") {
        return jsonResp({
          metal: "XAU",
          currency: "INR",
          melt_price_per_gram: { "24k": 6400, "22k": 5866.67, "18k": 4800 }
        });
      }
      return jsonResp({}, 404);
    }
  );
  assert.equal(resp1.status, 200);
  const body1 = (await resp1.json()) as { ok: boolean; status: string; goldApiCalled: boolean; snapshot: { price_gram_22k: number } };
  assert.equal(body1.ok, true);
  assert.equal(body1.status, "FETCHED_AND_CACHED");
  assert.equal(body1.goldApiCalled, true);
  assert.equal(body1.snapshot.price_gram_22k, 5866.67);
  assert.ok(apiCalls.includes("https://www.goldapi.io/api/price/XAU/INR/2024-02-14?melt_price=true"));

  // 2) Second ornament / different family member on same 2024-02-14 -> 0 GoldAPI calls!
  const respCached = await handleRequest(
    new Request("https://worker.example/rates/on-date?metal=GOLD&date=2024-02-14"),
    env,
    dec27,
    async () => {
      throw new Error("Cache reuse failed: must not hit GoldAPI twice for same date");
    }
  );
  assert.equal(respCached.status, 200);
  const bodyCached = (await respCached.json()) as { ok: boolean; cacheHit: boolean; goldApiCalled: boolean; status: string };
  assert.equal(bodyCached.ok, true);
  assert.equal(bodyCached.cacheHit, true);
  assert.equal(bodyCached.goldApiCalled, false);
  assert.equal(bodyCached.status, "CACHED_HISTORICAL");

  // 3) Silver single-date uses /api/price/XAG/INR/{date} (no melt_price=true) and rejects USD
  const silverUsd = await lookupOrFetchRateOnDate(
    env,
    "SILVER",
    "2024-02-15",
    { now: dec27, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      if (url.endsWith("/api/stat")) return jsonResp({ requests_month: 5 });
      assert.equal(url, "https://www.goldapi.io/api/price/XAG/INR/2024-02-15");
      return jsonResp({ metal: "XAG", currency: "USD", price: 23.1 });
    }
  );
  assert.equal(silverUsd.ok, false);
  assert.equal(silverUsd.status, "CURRENCY_REJECTED");

  // 4) Missing market date returns UNAVAILABLE_WITH_PREVIOUS (never fabricates)
  const missingDate = await handleRequest(
    new Request("https://worker.example/rates/on-date?metal=GOLD&date=2023-05-11"),
    env,
    dec27,
    async (input) => {
      const url = String(input);
      if (url.endsWith("/api/stat")) return jsonResp({ requests_month: 6 });
      return jsonResp({ error: "not_found" }, 404);
    }
  );
  assert.equal(missingDate.status, 404);
  const missingBody = (await missingDate.json()) as {
    ok: boolean;
    status: string;
    previousAvailableSnapshot: { rate_date: string; price_gram_24k: number } | null;
  };
  assert.equal(missingBody.ok, false);
  assert.equal(missingBody.status, "UNAVAILABLE_WITH_PREVIOUS");
  assert.equal(missingBody.previousAvailableSnapshot?.rate_date, "2023-05-09");
  assert.equal(missingBody.previousAvailableSnapshot?.price_gram_24k, 6100);

  // 5) /api/stat reconciliation reveals tight remaining quota -> pauses optional purchase-date lookup cleanly
  const jan2 = new Date("2027-01-02T06:00:00Z"); // 29 future days * 2 + 2 today + 2 buffer = 62 reserve -> limit 120 - 62 = 58 headroom
  const pausedLookup = await lookupOrFetchRateOnDate(
    env,
    "GOLD",
    "2024-03-10",
    { now: jan2, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      if (url.endsWith("/api/stat")) return jsonResp({ requests_month: 65 }); // synced high usage leaves 0 headroom
      throw new Error("Should not call single-date GoldAPI when /api/stat reserve threshold blocks optional call");
    }
  );
  assert.equal(pausedLookup.ok, false);
  assert.equal(pausedLookup.status, "QUOTA_PAUSED");
  assert.equal(pausedLookup.previousAvailableSnapshot?.rate_date, "2024-02-14");
});

test("scheduled trigger logs structured execution JSON on success and failure without leaking secrets", async () => {
  const db = new MockD1Database();
  const secretKey = "super-secret-goldapi-token-value";
  const env = makeEnv(db, { GOLDAPI_API_KEY: secretKey });
  const dec27 = new Date("2026-12-27T04:30:00Z");

  const infoLogs: string[] = [];
  const errorLogs: string[] = [];
  const fakeLogger = {
    log: (msg?: unknown) => infoLogs.push(String(msg)),
    error: (msg?: unknown) => errorLogs.push(String(msg))
  };

  // 1) Success run logs structured JSON with executionDate, taskName, statuses, and recordsProcessed
  const okResult = await executeScheduledTrigger(
    env,
    { cron: "30 4 * * *", now: dec27 },
    async (input) => {
      const url = String(input);
      if (url.includes("/price/XAU/INR")) {
        return jsonResp({ metal: "XAU", currency: "INR", melt_price_per_gram: { "24k": 8100, "22k": 7425 } });
      }
      if (url.includes("/price/XAG/INR")) {
        return jsonResp({ metal: "XAG", currency: "INR", price_per_unit: { gram: 101 } });
      }
      if (url.includes("/history/XAU/INR")) {
        return jsonResp({ metal: "XAU", currency: "INR", prices: [{ date: "2026-12-26", price: 251938.16208 }] });
      }
      return jsonResp({ metal: "XAG", currency: "INR", prices: [{ date: "2026-12-26", price: 3110.34768 }] });
    },
    fakeLogger
  );
  assert.equal(okResult.recordsProcessed, 4);
  assert.equal(infoLogs.length, 1);
  assert.equal(errorLogs.length, 0);
  const parsedOk = JSON.parse(infoLogs[0]) as Record<string, unknown>;
  assert.equal(parsedOk.executionDate, "2026-12-27");
  assert.equal(parsedOk.taskName, "daily_metal_rates_and_90d_catchup");
  assert.equal(parsedOk.goldStatus, "STORED");
  assert.equal(parsedOk.silverStatus, "STORED");
  assert.equal(parsedOk.history90DayStatus, "COMPLETED");
  assert.equal(parsedOk.recordsProcessed, 4);
  assert.equal(parsedOk.ok, true);
  assert.equal(infoLogs[0].includes(secretKey), false);

  // 2) Upstream failure logs via console.error with errorDetails and zero secret leakage
  const dbFail = new MockD1Database();
  const failEnv = makeEnv(dbFail, { GOLDAPI_API_KEY: secretKey });
  const failResult = await executeScheduledTrigger(
    failEnv,
    { cron: "30 4 * * *", now: dec27 },
    async (input) => {
      const url = String(input);
      if (url.includes("/price/XAU/INR")) {
        throw new Error(`Upstream failed with token ${secretKey}`);
      }
      if (url.includes("/price/XAG/INR")) {
        return jsonResp({ metal: "XAG", currency: "INR", price_per_unit: { gram: 102 } });
      }
      if (url.includes("/history/XAU/INR")) {
        return jsonResp({ metal: "XAU", currency: "INR", prices: [] });
      }
      return jsonResp({ metal: "XAG", currency: "INR", prices: [{ date: "2026-12-26", price: 3110.34768 }] });
    },
    fakeLogger
  );
  assert.equal(failResult.dailyGold.ok, false);
  assert.equal(failResult.dailySilver.ok, true);
  assert.equal(errorLogs.length, 1);
  assert.equal(errorLogs[0].includes(secretKey), false);
  const parsedErr = JSON.parse(errorLogs[0]) as Record<string, unknown>;
  assert.equal(parsedErr.ok, false);
  assert.equal(parsedErr.goldStatus, "NETWORK_ERROR");
  assert.equal(parsedErr.silverStatus, "STORED");
  assert.equal(parsedErr.history90DayStatus, "PARTIAL");
  assert.ok(Array.isArray(parsedErr.errorDetails) && parsedErr.errorDetails.length >= 2);
});

test("ensureLatest90DayHistory runs next-day incremental catch-up without off-by-one skip and never marks empty/non-INR responses complete", async () => {
  const db = new MockD1Database();
  const env = makeEnv(db);
  const dec27 = new Date("2026-12-27T04:30:00Z"); // yesterday = 2026-12-26
  const dec28 = new Date("2026-12-28T04:30:00Z"); // yesterday = 2026-12-27

  // Day 1: Seed rolling 90-day history through 2026-12-26
  const day1 = await ensureLatest90DayHistory(
    env,
    { now: dec27, reconcileStat: false, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      if (url.includes("/history/XAU/INR")) {
        return jsonResp({ metal: "XAU", currency: "INR", prices: [{ date: "2026-12-26", price: 248827.8144 }] });
      }
      return jsonResp({ metal: "XAG", currency: "INR", prices: [{ date: "2026-12-26", price: 3110.34768 }] });
    }
  );
  assert.equal(day1.status, "COMPLETED");
  assert.equal(day1.rowsUpserted, 2);

  // Day 2: Next-day run MUST NOT skip 2026-12-27 (fixes off-by-one addDaysIso(range.to, -1) bug)
  const day2Urls: string[] = [];
  const day2 = await ensureLatest90DayHistory(
    env,
    { now: dec28, reconcileStat: false, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      day2Urls.push(url);
      if (url.includes("/history/XAU/INR")) {
        return jsonResp({ metal: "XAU", currency: "INR", prices: [{ date: "2026-12-27", price: 250000 }] });
      }
      return jsonResp({ metal: "XAG", currency: "INR", prices: [{ date: "2026-12-27", price: 3150 }] });
    }
  );
  assert.equal(day2.status, "COMPLETED");
  assert.equal(day2.requestsUsed, 2);
  assert.ok(day2Urls.includes("https://www.goldapi.io/api/history/XAU/INR?from=2026-12-27&to=2026-12-27"));
  assert.ok(day2Urls.includes("https://www.goldapi.io/api/history/XAG/INR?from=2026-12-27&to=2026-12-27"));
  // Same day repeat after catch-up uses 0 requests
  const day2Repeat = await ensureLatest90DayHistory(env, { now: dec28, reconcileStat: false, retryBaseDelayMs: 0 }, async () => {
    throw new Error("Should not refetch after Dec 28 catch-up completed");
  });
  assert.equal(day2Repeat.status, "ALREADY_CACHED");

  // Day 3: Empty/USD responses must NOT mark progress COMPLETED; retry succeeds once valid data returns
  const dec29 = new Date("2026-12-29T04:30:00Z"); // yesterday = 2026-12-28
  const day3Empty = await ensureLatest90DayHistory(
    env,
    { now: dec29, reconcileStat: false, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      if (url.includes("/history/XAU/INR")) {
        return jsonResp({ metal: "XAU", currency: "INR", prices: [] });
      }
      return jsonResp({ metal: "XAG", currency: "USD", prices: [{ date: "2026-12-28", price: 32 }] });
    }
  );
  assert.equal(day3Empty.status, "ERROR");
  assert.equal(day3Empty.rowsUpserted, 0);

  // Subsequent retry on Dec 29 STILL fetches 2026-12-28 for both metals
  const day3Retry = await ensureLatest90DayHistory(
    env,
    { now: dec29, reconcileStat: false, retryBaseDelayMs: 0 },
    async (input) => {
      const url = String(input);
      assert.ok(url.includes("from=2026-12-28&to=2026-12-28"));
      if (url.includes("/history/XAU/INR")) {
        return jsonResp({ metal: "XAU", currency: "INR", prices: [{ date: "2026-12-28", price: 251000 }] });
      }
      return jsonResp({ metal: "XAG", currency: "INR", prices: [{ date: "2026-12-28", price: 3200 }] });
    }
  );
  assert.equal(day3Retry.status, "COMPLETED");
  assert.equal(day3Retry.rowsUpserted, 2);
});

test("India domestic gold pricing calculates 24K/22K/18K accurately with additive customs duty base (1.164145), never double-applies, and leaves silver unchanged", async () => {
  const db = new MockD1Database();
  const env = makeEnv(db);
  const cfgRes = parseAndValidateDomesticGoldPricingConfig(env);
  assert.equal(cfgRes.ok, true);
  if (!cfgRes.ok) return;
  const cfg = cfgRes.config;

  // Exact multiplier: (1 + 0.10 + 0.05) * (1 + 0.0123) = 1.15 * 1.0123 = 1.164145
  assert.equal(cfg.combinedMultiplierDecimal, "1.164145");
  assert.equal(cfg.combinedMultiplier, 1.164145);

  // 24K example from specification: 10819.5332 * 1.164145 = 12595.505477174
  const d24 = applyDomesticGoldMultiplier(10819.5332, cfg.combinedMultiplierDecimal, 4);
  assert.equal(d24, 12595.5055);
  assert.equal(roundCurrency2dp(d24), 12595.51);

  // 22K & 18K derived from validated INR-per-gram international spot
  const spot22 = Number(((10819.5332 * 22) / 24).toFixed(4)); // 9917.9054
  const spot18 = Number(((10819.5332 * 18) / 24).toFixed(4)); // 8114.6499
  const rawGoldRow = {
    metal_type: "GOLD",
    snapshot_date_ist: "2026-12-28",
    rate_date: "2026-12-28",
    provider_timestamp_ms: 1798432200000,
    captured_timestamp_ms: 1798432200000,
    currency: "INR",
    price_gram_24k: 10819.5332,
    price_gram_22k: spot22,
    price_gram_20k: Number(((10819.5332 * 20) / 24).toFixed(4)),
    price_gram_18k: spot18,
    price_gram_14k: Number(((10819.5332 * 14) / 24).toFixed(4)),
    price_gram_999: 10819.5332,
    unit_basis: "INR_PER_GRAM_PROVIDER"
  };

  const once = enrichRateRecordWithDomesticPricing(rawGoldRow, cfg, { mode: "latest" });
  assert.equal(once.domestic_adjustment_applied, true);
  assert.equal(once.pricing_basis, "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE");
  assert.equal(once.is_modelled_historical, false);
  assert.equal(once.price_gram_24k, 12595.5055);
  assert.equal(once.price_gram_22k, applyDomesticGoldMultiplier(spot22, "1.164145", 4));
  assert.equal(once.price_gram_18k, applyDomesticGoldMultiplier(spot18, "1.164145", 4));
  assert.equal(once.captured_at_ist, "2026-12-28 10:00:00 IST");

  const spot = once.international_spot as Record<string, unknown>;
  const dom = once.india_domestic_reference as Record<string, unknown>;
  assert.equal(spot.price_gram_24k, 10819.5332);
  assert.equal(dom.display_price_gram_24k, 12595.51);
  assert.equal(dom.display_price_gram_22k, roundCurrency2dp(once.price_gram_22k as number));
  assert.equal(dom.display_price_gram_18k, roundCurrency2dp(once.price_gram_18k as number));

  // Idempotency: applying enrichment twice MUST NOT re-multiply
  const twice = enrichRateRecordWithDomesticPricing(once, cfg, { mode: "latest" });
  assert.equal(twice.price_gram_24k, once.price_gram_24k);
  assert.equal(twice.price_gram_22k, once.price_gram_22k);
  assert.equal(twice.price_gram_18k, once.price_gram_18k);

  // Unit & currency guards: reject raw troy-oz and USD before applying multiplier
  assert.throws(() =>
    enrichRateRecordWithDomesticPricing({ ...rawGoldRow, unit_basis: "INR_PER_TROY_OZ_RAW" }, cfg, { mode: "latest" })
  );
  assert.throws(() =>
    enrichRateRecordWithDomesticPricing({ ...rawGoldRow, currency: "USD" }, cfg, { mode: "latest" })
  );

  // Silver pricing MUST remain completely untouched
  const rawSilverRow = {
    metal_type: "SILVER",
    snapshot_date_ist: "2026-12-28",
    rate_date: "2026-12-28",
    captured_timestamp_ms: 1798432200000,
    currency: "INR",
    price_gram_24k: 102.5,
    price_gram_999: 102.5,
    unit_basis: "INR_PER_GRAM_PROVIDER"
  };
  const silverEnriched = enrichRateRecordWithDomesticPricing(rawSilverRow, cfg, { mode: "latest" });
  assert.equal(silverEnriched.price_gram_999, 102.5);
  assert.equal(silverEnriched.domestic_adjustment_applied, false);
  assert.equal(silverEnriched.pricing_basis, "INTERNATIONAL_SPOT_INR_UNCHANGED");
  assert.equal("india_domestic_reference" in silverEnriched, false);
});

test("Worker validates domestic gold pricing config, applies config updates dynamically, and preserves raw historical rates in D1", async () => {
  const db = new MockD1Database();
  const baseEnv = makeEnv(db);
  const dec28 = new Date("2026-12-28T05:00:00Z");

  // Seed raw D1 rows (one pre-effective-date, one on effective-date, plus silver)
  await db
    .prepare(
      `INSERT OR IGNORE INTO daily_metal_rates (
         metal_type, snapshot_date_ist, provider_timestamp_ms, captured_timestamp_ms,
         currency, price_gram_24k, price_gram_22k, price_gram_20k, price_gram_18k, price_gram_14k,
         price_gram_999, provider_name, response_status, snapshot_version
       ) VALUES (?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, 'OK', 1)`
    )
    .bind("GOLD", "2026-12-28", 1798432200000, 1798432200000, 10819.5332, 9917.9054, 9016.2777, 8114.6499, 6311.3944, 10819.5332, "goldapi.io")
    .run();
  await db
    .prepare(
      `INSERT OR IGNORE INTO daily_metal_rates (
         metal_type, snapshot_date_ist, provider_timestamp_ms, captured_timestamp_ms,
         currency, price_gram_24k, price_gram_22k, price_gram_20k, price_gram_18k, price_gram_14k,
         price_gram_999, provider_name, response_status, snapshot_version
       ) VALUES (?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, 'OK', 1)`
    )
    .bind("SILVER", "2026-12-28", 1798432200000, 1798432200000, 101.25, null, null, null, null, 101.25, "goldapi.io")
    .run();
  await db
    .prepare(
      `INSERT INTO historical_daily_rates (
         metal_type, currency, rate_date, data_type, source, unit_basis,
         troy_oz_divisor, raw_troy_oz_price, provider_timestamp_ms, captured_timestamp_ms,
         price_gram_24k, price_gram_22k, price_gram_20k, price_gram_18k, price_gram_14k,
         price_gram_999, response_status, snapshot_version
       ) VALUES (?, 'INR', ?, 'HISTORICAL_DAILY_REFERENCE', ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, 'OK', 1)`
    )
    .bind("GOLD", "2026-12-20", "goldapi_history_range", "INR_PER_GRAM_FROM_TROY_OZ", 31.1034768, 330000, 1000, 1000, 10609.7458, 9725.6003, 8841.4548, 7957.3094, 6189.0184, 10609.7458)
    .run();

  // 1) Missing or invalid pricing config fails closed with HTTP 500 JSON (no silent fallback)
  const missingEnv = makeEnv(db, { GOLD_BCD_RATE_PERCENT: undefined });
  const missingResp = await handleRequest(new Request("https://worker.example/rates/latest"), missingEnv, dec28);
  assert.equal(missingResp.status, 500);
  const missingBody = (await missingResp.json()) as { error: string };
  assert.equal(missingBody.error, "MISSING_GOLD_PRICING_CONFIG");

  const badEnv = makeEnv(db, { GOLD_DOMESTIC_MARKET_ADJUSTMENT_PERCENT: "-2.5" });
  const badResp = await handleRequest(new Request("https://worker.example/rates/latest"), badEnv, dec28);
  assert.equal(badResp.status, 500);
  const badBody = (await badResp.json()) as { error: string };
  assert.equal(badBody.error, "INVALID_GOLD_PRICING_CONFIG");

  const nanEnv = makeEnv(db, { GOLD_AIDC_RATE_PERCENT: "NaN" });
  assert.equal(parseAndValidateDomesticGoldPricingConfig(nanEnv).ok, false);

  // 2) /rates/latest returns domestic gold reference + domestic silver reference (modelled before SILVER_PRICING_EFFECTIVE_DATE) + raw spot preserved
  const latestResp = await handleRequest(new Request("https://worker.example/rates/latest"), baseEnv, dec28);
  assert.equal(latestResp.status, 200);
  const latestJson = (await latestResp.json()) as {
    goldPricingConfigVersion: string;
    silverPricingConfigVersion: string;
    gold: {
      price_gram_24k: number;
      domestic_adjustment_applied: boolean;
      pricing_basis: string;
      international_spot: { price_gram_24k: number };
      india_domestic_reference: { display_price_gram_24k: number };
      pricing_config: { combined_multiplier: number; bcd_rate_percent: number; aidc_rate_percent: number; domestic_market_adjustment_percent: number };
    };
    silver: {
      price_gram_999: number;
      domestic_adjustment_applied: boolean;
      pricing_basis: string;
      is_modelled_historical: boolean;
      international_spot: { price_gram_999: number };
      india_domestic_reference: { price_gram_999: number; display_price_gram_999: number };
      pricing_config: { combined_multiplier: number };
    };
  };
  assert.equal(latestJson.goldPricingConfigVersion, "in-gold-2026-12-28-v1");
  assert.equal(latestJson.silverPricingConfigVersion, "in-silver-2026-12-30-v1");
  assert.equal(latestJson.gold.price_gram_24k, 12595.5055);
  assert.equal(latestJson.gold.international_spot.price_gram_24k, 10819.5332);
  assert.equal(latestJson.gold.india_domestic_reference.display_price_gram_24k, 12595.51);
  assert.equal(latestJson.gold.pricing_config.combined_multiplier, 1.164145);
  assert.equal(latestJson.gold.domestic_adjustment_applied, true);
  // 101.25 * 1.164145 = 117.86968125 -> 117.8697, display 117.87
  assert.equal(latestJson.silver.price_gram_999, 117.8697);
  assert.equal(latestJson.silver.international_spot.price_gram_999, 101.25);
  assert.equal(latestJson.silver.india_domestic_reference.display_price_gram_999, 117.87);
  assert.equal(latestJson.silver.pricing_config.combined_multiplier, 1.164145);
  assert.equal(latestJson.silver.domestic_adjustment_applied, true);
  assert.equal(latestJson.silver.is_modelled_historical, true);
  assert.equal(latestJson.silver.pricing_basis, "MODELLED_HISTORICAL_DOMESTIC_REFERENCE");
  assert.equal(JSON.stringify(latestJson).toLowerCase().includes("ibja"), false);

  // 3) Updated config takes effect immediately on API response without modifying D1 raw rows
  const customEnv = makeEnv(db, {
    GOLD_BCD_RATE_PERCENT: "6",
    GOLD_AIDC_RATE_PERCENT: "0",
    GOLD_DOMESTIC_MARKET_ADJUSTMENT_PERCENT: "1",
    GOLD_PRICING_CONFIG_VERSION: "in-gold-custom-v2",
    SILVER_BCD_RATE_PERCENT: "8",
    SILVER_AIDC_RATE_PERCENT: "2",
    SILVER_DOMESTIC_MARKET_ADJUSTMENT_PERCENT: "0.5",
    SILVER_PRICING_CONFIG_VERSION: "in-silver-custom-v2"
  });
  const customResp = await handleRequest(new Request("https://worker.example/rates/latest"), customEnv, dec28);
  assert.equal(customResp.status, 200);
  const customJson = (await customResp.json()) as {
    goldPricingConfigVersion: string;
    silverPricingConfigVersion: string;
    gold: { price_gram_24k: number; pricing_config: { combined_multiplier: number } };
    silver: { price_gram_999: number; pricing_config: { combined_multiplier: number } };
  };
  // Gold: (1 + 0.06 + 0) * 1.01 = 1.0706
  assert.equal(customJson.goldPricingConfigVersion, "in-gold-custom-v2");
  assert.equal(customJson.gold.pricing_config.combined_multiplier, 1.0706);
  assert.equal(customJson.gold.price_gram_24k, applyDomesticGoldMultiplier(10819.5332, "1.0706", 4));
  // Silver (independent config): (1 + 0.08 + 0.02) * 1.005 = 1.1055
  assert.equal(customJson.silverPricingConfigVersion, "in-silver-custom-v2");
  assert.equal(customJson.silver.pricing_config.combined_multiplier, 1.1055);
  assert.equal(customJson.silver.price_gram_999, applyDomesticSilverMultiplier(101.25, "1.1055", 4));
  // D1 raw rows remain untouched
  assert.equal(db.dailyRates.find((r) => r.metal_type === "GOLD")?.price_gram_24k, 10819.5332);
  assert.equal(db.dailyRates.find((r) => r.metal_type === "SILVER")?.price_gram_999, 101.25);

  // 4) /rates/history respects effective_date: 2026-12-20 stays raw at top level & flags modelled reference; 2026-12-28 uses domestic reference
  const histResp = await handleRequest(
    new Request("https://worker.example/rates/history?from=2026-12-20&to=2026-12-28&metal=GOLD"),
    baseEnv,
    dec28
  );
  assert.equal(histResp.status, 200);
  const histJson = (await histResp.json()) as {
    snapshots: Array<{
      rate_date: string;
      price_gram_24k: number;
      domestic_adjustment_applied: boolean;
      pricing_basis: string;
      is_modelled_historical: boolean;
      india_domestic_reference: { pricing_basis: string; is_modelled_historical: boolean };
    }>;
  };
  assert.equal(histJson.snapshots.length, 2);
  const preRow = histJson.snapshots[0];
  const postRow = histJson.snapshots[1];
  assert.equal(preRow.rate_date, "2026-12-20");
  assert.equal(preRow.price_gram_24k, 10609.7458);
  assert.equal(preRow.domestic_adjustment_applied, false);
  assert.equal(preRow.is_modelled_historical, true);
  assert.equal(preRow.india_domestic_reference.pricing_basis, "MODELLED_HISTORICAL_DOMESTIC_REFERENCE");
  assert.equal(postRow.rate_date, "2026-12-28");
  assert.equal(postRow.price_gram_24k, 12595.5055);
  assert.equal(postRow.domestic_adjustment_applied, true);
  assert.equal(postRow.pricing_basis, "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE");
  assert.equal(JSON.stringify(histJson).toLowerCase().includes("ibja"), false);
});

test("GoldAPI Silver domestic pricing matches 30-Dec-2026 formula, validates independent config, enforces idempotency, and rejects non-INR/raw-oz", () => {
  const db = new MockD1Database();
  const baseEnv = makeEnv(db);
  const silverCfgRes = parseAndValidateDomesticSilverPricingConfig(baseEnv);
  assert.equal(silverCfgRes.ok, true);
  if (!silverCfgRes.ok) return;

  // Missing / negative / NaN independent Silver config fails closed
  assert.equal(parseAndValidateDomesticSilverPricingConfig(makeEnv(db, { SILVER_BCD_RATE_PERCENT: undefined })).ok, false);
  assert.equal(parseAndValidateDomesticSilverPricingConfig(makeEnv(db, { SILVER_AIDC_RATE_PERCENT: "-1" })).ok, false);
  assert.equal(parseAndValidateDomesticSilverPricingConfig(makeEnv(db, { SILVER_DOMESTIC_MARKET_ADJUSTMENT_PERCENT: "NaN" })).ok, false);

  // Verified 30-Dec-2026 Gold & Silver calculations (exact 1.164145 multiplier)
  const goldDom = applyDomesticGoldMultiplier(10687.937, "1.164145", 4);
  const silverDom = applyDomesticSilverMultiplier(123.7032, "1.164145", 4);
  assert.equal(goldDom, 12442.3084);
  assert.equal(roundCurrency2dp(goldDom), 12442.31);
  assert.equal(silverDom, 144.0085);
  assert.equal(roundCurrency2dp(silverDom), 144.01);

  // Enriching with price_per_unit.gram fallback when price_gram_999 is missing
  const enrichedSilver = enrichSilverRateRecordWithDomesticPricing(
    {
      metal_type: "SILVER",
      snapshot_date_ist: "2026-12-30",
      currency: "INR",
      unit_basis: "INR_PER_GRAM_PROVIDER",
      price_per_unit: { gram: 123.7032 },
      captured_timestamp_ms: 1798605000000
    },
    silverCfgRes.config,
    { mode: "latest" }
  );
  assert.equal(enrichedSilver.price_gram_999, 144.0085);
  assert.equal(enrichedSilver.domestic_adjustment_applied, true);
  assert.equal(enrichedSilver.pricing_basis, "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE");
  const domRef = enrichedSilver.india_domestic_reference as { price_gram_999: number; display_price_gram_999: number };
  assert.equal(domRef.price_gram_999, 144.0085);
  assert.equal(domRef.display_price_gram_999, 144.01);

  // Idempotency guard: calling twice never applies multiplier twice
  const reEnriched = enrichSilverRateRecordWithDomesticPricing(enrichedSilver, silverCfgRes.config, { mode: "latest" });
  assert.equal(reEnriched.price_gram_999, 144.0085);

  // Reject non-INR currency and raw troy-ounce units
  assert.throws(() =>
    enrichSilverRateRecordWithDomesticPricing(
      { metal_type: "SILVER", snapshot_date_ist: "2026-12-30", currency: "USD", unit_basis: "INR_PER_GRAM_PROVIDER", price_gram_999: 1.5 },
      silverCfgRes.config,
      { mode: "latest" }
    )
  );
  assert.throws(() =>
    enrichSilverRateRecordWithDomesticPricing(
      { metal_type: "SILVER", snapshot_date_ist: "2026-12-30", currency: "INR", unit_basis: "TROY_OZ_RAW", price_gram_999: 3847.6 },
      silverCfgRes.config,
      { mode: "latest" }
    )
  );

  // Daily movement unit checks (UP, DOWN with Unicode minus \u2212, UNCHANGED, reject mixed basis/stale)
  const silverUp = computeDailyPriceMovement(
    { metal_type: "SILVER", purity: "999", rate_date: "2026-12-31", session: "DAILY_10AM_IST", pricing_basis: "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE", rate_per_gram: 145.51 },
    { metal_type: "SILVER", purity: "999", rate_date: "2026-12-30", session: "DAILY_10AM_IST", pricing_basis: "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE", rate_per_gram: 144.01 }
  );
  assert.equal(silverUp?.direction, "UP");
  assert.equal(silverUp?.formatted_change, "+₹1.50 ▲");

  const downMove = computeDailyPriceMovement(
    { metal_type: "GOLD", purity: "24K", rate_date: "2026-12-31", session: "DAILY_10AM_IST", pricing_basis: "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE", rate_per_gram: 12342.31 },
    { metal_type: "GOLD", purity: "24K", rate_date: "2026-12-30", session: "DAILY_10AM_IST", pricing_basis: "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE", rate_per_gram: 12442.31 }
  );
  assert.equal(downMove?.direction, "DOWN");
  assert.equal(downMove?.formatted_change, "\u2212₹100.00 ▼");

  const flatMove = computeDailyPriceMovement(
    { metal_type: "SILVER", purity: "999", rate_date: "2026-12-31", session: "DAILY_10AM_IST", pricing_basis: "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE", rate_per_gram: 144.01 },
    { metal_type: "SILVER", purity: "999", rate_date: "2026-12-30", session: "DAILY_10AM_IST", pricing_basis: "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE", rate_per_gram: 144.01 }
  );
  assert.equal(flatMove?.direction, "UNCHANGED");
  assert.equal(flatMove?.formatted_change, "₹0.00 —");

  assert.equal(
    computeDailyPriceMovement(
      { metal_type: "SILVER", purity: "999", rate_date: "2026-12-30", session: "DAILY_10AM_IST", pricing_basis: "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE", rate_per_gram: 144.01 },
      { metal_type: "SILVER", purity: "999", rate_date: "2026-12-29", session: "DAILY_10AM_IST", pricing_basis: "INTERNATIONAL_SPOT_INR_UNCHANGED", rate_per_gram: 123.70 }
    ),
    null
  );
  assert.equal(
    computeDailyPriceMovement(
      { metal_type: "SILVER", purity: "999", rate_date: "2026-12-31", session: "DAILY_10AM_IST", pricing_basis: "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE", rate_per_gram: 145.01, is_stale: true },
      { metal_type: "SILVER", purity: "999", rate_date: "2026-12-30", session: "DAILY_10AM_IST", pricing_basis: "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE", rate_per_gram: 144.01 }
    ),
    null
  );
});

test("/rates/latest, /rates/on-date, and /rates/history expose consistent Gold & Silver domestic pricing and daily movement without any legacy benchmark references", async () => {
  const db = new MockD1Database();
  const env = makeEnv(db, {
    GOLD_PRICING_EFFECTIVE_DATE: "2026-12-28",
    SILVER_PRICING_EFFECTIVE_DATE: "2026-12-28"
  });
  const dec30 = new Date("2026-12-30T05:00:00Z");

  // Fail closed when SILVER config is missing
  const missingSilverEnv = makeEnv(db, { SILVER_AIDC_RATE_PERCENT: undefined });
  const badSilverResp = await handleRequest(new Request("https://worker.example/rates/latest"), missingSilverEnv, dec30);
  assert.equal(badSilverResp.status, 500);
  const badSilverJson = (await badSilverResp.json()) as { error: string };
  assert.equal(badSilverJson.error, "MISSING_SILVER_PRICING_CONFIG");

  const insertDaily = async (metal: "GOLD" | "SILVER", date: string, price: number) => {
    const isGold = metal === "GOLD";
    await db
      .prepare(
        `INSERT OR IGNORE INTO daily_metal_rates (
           metal_type, snapshot_date_ist, provider_timestamp_ms, captured_timestamp_ms,
           currency, price_gram_24k, price_gram_22k, price_gram_20k, price_gram_18k, price_gram_14k,
           price_gram_999, provider_name, response_status, snapshot_version
         ) VALUES (?, ?, ?, ?, 'INR', ?, ?, ?, ?, ?, ?, ?, 'OK', 1)`
      )
      .bind(
        metal,
        date,
        1798605000000,
        1798605000000,
        price,
        isGold ? Number(((price * 22) / 24).toFixed(4)) : null,
        isGold ? Number(((price * 20) / 24).toFixed(4)) : null,
        isGold ? Number(((price * 18) / 24).toFixed(4)) : null,
        isGold ? Number(((price * 14) / 24).toFixed(4)) : null,
        price,
        "goldapi.io"
      )
      .run();
  };

  // Seed Fri 2026-12-28 (weekend gap) and Mon 2026-12-30
  await insertDaily("GOLD", "2026-12-28", 10587.937);
  await insertDaily("GOLD", "2026-12-30", 10687.937);
  await insertDaily("SILVER", "2026-12-28", 125.7032);
  await insertDaily("SILVER", "2026-12-30", 123.7032);

  // 1) /rates/latest
  const latestResp = await handleRequest(new Request("https://worker.example/rates/latest"), env, dec30);
  assert.equal(latestResp.status, 200);
  const latestRawText = await latestResp.text();
  assert.equal(latestRawText.toLowerCase().includes("ibja"), false);
  const latestJson = JSON.parse(latestRawText) as {
    goldPricingConfigVersion: string;
    silverPricingConfigVersion: string;
    gold: {
      price_gram_24k: number;
      international_spot: { price_gram_24k: number };
      india_domestic_reference: { display_price_gram_24k: number };
      previous_domestic_reference: { rate_date: string; display_price_gram_24k: number };
      daily_change: { direction: string; change_amount: number; formatted_change: string };
      session: string;
    };
    silver: {
      price_gram_999: number;
      international_spot: { price_gram_999: number };
      india_domestic_reference: { display_price_gram_999: number };
      previous_domestic_reference: { rate_date: string; display_price_gram_999: number };
      daily_change: { direction: string; change_amount: number; formatted_change: string };
      session: string;
    };
  };
  assert.equal(latestJson.gold.price_gram_24k, 12442.3084);
  assert.equal(latestJson.gold.india_domestic_reference.display_price_gram_24k, 12442.31);
  assert.equal(latestJson.gold.session, "DAILY_10AM_IST");
  assert.equal(latestJson.gold.previous_domestic_reference.rate_date, "2026-12-28");
  assert.equal(latestJson.gold.daily_change.direction, "UP");
  // Displayed 2dp delta: 12442.31 - 12325.89 = +₹116.42 ▲
  assert.equal(latestJson.gold.daily_change.change_amount, 116.42);
  assert.equal(latestJson.gold.daily_change.formatted_change, "+₹116.42 ▲");

  assert.equal(latestJson.silver.price_gram_999, 144.0085);
  assert.equal(latestJson.silver.international_spot.price_gram_999, 123.7032);
  assert.equal(latestJson.silver.india_domestic_reference.display_price_gram_999, 144.01);
  assert.equal(latestJson.silver.session, "DAILY_10AM_IST");
  assert.equal(latestJson.silver.previous_domestic_reference.rate_date, "2026-12-28");
  assert.equal(latestJson.silver.daily_change.direction, "DOWN");
  // (123.7032 - 125.7032) * 1.164145 = -2.32829 -> −₹2.33 ▼
  assert.equal(latestJson.silver.daily_change.change_amount, -2.33);
  assert.equal(latestJson.silver.daily_change.formatted_change, "\u2212₹2.33 ▼");

  // 2) /rates/on-date for Silver 2026-12-30
  const onDateResp = await handleRequest(new Request("https://worker.example/rates/on-date?metal=SILVER&date=2026-12-30"), env, dec30);
  assert.equal(onDateResp.status, 200);
  const onDateText = await onDateResp.text();
  assert.equal(onDateText.toLowerCase().includes("ibja"), false);
  const onDateJson = JSON.parse(onDateText) as {
    snapshot: {
      price_gram_999: number;
      india_domestic_reference: { display_price_gram_999: number };
      daily_change: { direction: string; formatted_change: string };
    };
  };
  assert.equal(onDateJson.snapshot.price_gram_999, 144.0085);
  assert.equal(onDateJson.snapshot.india_domestic_reference.display_price_gram_999, 144.01);
  assert.equal(onDateJson.snapshot.daily_change.formatted_change, "\u2212₹2.33 ▼");

  // 3) /rates/history for Silver daily mode includes daily_change on second row and null on first
  const histResp = await handleRequest(new Request("https://worker.example/rates/history?from=2026-12-28&to=2026-12-30&metal=SILVER"), env, dec30);
  assert.equal(histResp.status, 200);
  const histText = await histResp.text();
  assert.equal(histText.toLowerCase().includes("ibja"), false);
  const histJson = JSON.parse(histText) as {
    silverPricingConfigVersion: string;
    snapshots: Array<{
      rate_date: string;
      price_gram_999: number;
      daily_change: { formatted_change: string } | null;
    }>;
  };
  assert.equal(histJson.silverPricingConfigVersion, "in-silver-2026-12-30-v1");
  assert.equal(histJson.snapshots.length, 2);
  assert.equal(histJson.snapshots[0].daily_change, null);
  assert.equal(histJson.snapshots[1].price_gram_999, 144.0085);
  assert.equal(histJson.snapshots[1].daily_change?.formatted_change, "\u2212₹2.33 ▼");
});
