import test from "node:test";
import assert from "node:assert/strict";

import {
  addDaysIso,
  buildHistoricalChunks,
  diffInclusiveDays,
  getIstDateParts
} from "../src/dateChunks.ts";
import {
  divideDecimal,
  normalizeHistoricalRangeItem,
  normalizePricePayload,
  scaleRatioDecimal,
  validatePreflightComparison
} from "../src/rateNormalization.ts";
import {
  computeQuotaPlan,
  runBackfillStep,
  runPreflightCheck,
  type WorkerEnv
} from "../src/backfill.ts";
import { handleRequest, runScheduledTasks } from "../src/index.ts";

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
        if (normalizedSql.startsWith("SELECT * FROM daily_metal_rates WHERE metal_type = 'GOLD'")) {
          const sorted = db.dailyRates
            .filter((r) => r.metal_type === "GOLD")
            .sort((a, b2) => String(b2.snapshot_date_ist).localeCompare(String(a.snapshot_date_ist)));
          return { results: sorted.slice(0, 1) as T[] };
        }
        if (normalizedSql.startsWith("SELECT * FROM daily_metal_rates WHERE metal_type = 'SILVER'")) {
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
    return jsonResp({
      metal: "XAG",
      currency: "INR",
      price_per_unit: { gram: 98.5 }
    });
  });
  assert.equal(sched.dailyGold.status, "STORED");
  assert.equal(sched.dailySilver.status, "STORED");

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
