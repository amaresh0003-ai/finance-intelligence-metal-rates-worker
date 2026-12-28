# Finance Intelligence — Gold & Silver Rate Gateway (Cloudflare Worker)

**Status:** Source code on disk — deploy and run remote D1 migrations on a machine with Wrangler & your GoldAPI key.

## What this Worker does
- **Priority 1 & 2 — Daily 10:00 AM IST Snapshots (`30 4 * * *` UTC / 10:00 AM IST):**
  - Fetches live `XAU/INR` (`https://www.goldapi.io/api/price/XAU/INR?melt_price=true`) first, then `XAG/INR` (`https://www.goldapi.io/api/price/XAG/INR`).
  - Strictly rejects any non-INR currency payload (never uses USD endpoints or USD→INR conversion).
  - Persists immutable `DAILY_10AM_IST_SNAPSHOT` rows in `daily_metal_rates`.
- **Priority 3 — V1 Latest 90-Day Historical Range (`<= 90` inclusive calendar days):**
  - Uses `GET https://www.goldapi.io/api/history/{XAU|XAG}/INR?from=YYYY-MM-DD&to=YYYY-MM-DD` (strictly validated `<= 90` inclusive days) and parses GoldAPI's `prices` array (`date`, `price`).
  - Does **not** automatically backfill daily rates from 2020 onwards.
  - Preserves monthly quota (`MONTHLY_REQUEST_LIMIT = 120` out of GoldAPI's 150/month shared tier) with `/api/stat` reconciliation so remaining daily 10:00 AM IST snapshots are never starved.
- **Priority 4 — On-Demand Purchase-Date Rate Lookup (`GET /rates/on-date`):**
  - Checks D1 cache (`daily_metal_rates` + `historical_daily_rates`) first and reuses cached INR rates across all family members & ornaments with zero extra GoldAPI calls.
  - On cache miss (and when monthly quota reserve permits), queries GoldAPI single-date endpoints (`https://www.goldapi.io/api/price/XAU/INR/YYYY-MM-DD?melt_price=true` for Gold, `.../XAG/INR/YYYY-MM-DD` for Silver) and caches the result in `historical_daily_rates`.
  - Never fabricates missing dates; returns the previous available market date when unavailable or quota-paused.
- **Public Read/Lookup Endpoints:**
  - `GET /rates/latest`
  - `GET /rates/history?days=90` (or `?from=YYYY-MM-DD&to=YYYY-MM-DD&metal=GOLD|SILVER|ALL&aggregation=daily|monthly`)
  - `GET /rates/on-date?metal=GOLD|SILVER&date=YYYY-MM-DD`

## India Domestic Gold Reference Rate Configuration
Raw GoldAPI international INR-per-gram spot prices are preserved untouched in D1. For `GOLD` API responses, the Worker calculates the domestic reference rate at serialization time from non-secret `[vars]` in `wrangler.toml`:

- `GOLD_BCD_RATE_PERCENT = "10"` (Basic Customs Duty, 10%)
- `GOLD_AIDC_RATE_PERCENT = "5"` (AIDC, 5%)
- `GOLD_DOMESTIC_MARKET_ADJUSTMENT_PERCENT = "1.23"` (separate market-calibration adjustment, not a government tax)
- `GOLD_PRICING_CONFIG_VERSION = "in-gold-2026-12-28-v1"`
- `GOLD_PRICING_EFFECTIVE_DATE = "2026-12-28"`

Formula (additive customs duty base per Indian customs law):
```
multiplier = (1 + BCD/100 + AIDC/100) * (1 + DOMESTIC_MARKET_ADJUSTMENT/100)
           = 1.15 * 1.0123 = 1.164145
```
`SILVER` responses are never adjusted. Pre-effective-date historical records keep raw international spot at the top level and separately attach `india_domestic_reference` marked `MODELLED_HISTORICAL_DOMESTIC_REFERENCE`.

To update parameters later without rebuilding Android, edit those `[vars]` in `wrangler.toml` (bump `GOLD_PRICING_CONFIG_VERSION` and `GOLD_PRICING_EFFECTIVE_DATE`) and run `npx wrangler deploy`.

## IBJA Silver 999 Domestic Reference Pricing
- **Verified Source Status:** Neither `https://ibja.co/` nor `https://www.ibjarates.com/` provides a free, authorized public JSON API. Official IBJA Silver 999 AM/PM benchmark rates require an authorized paid subscription feed.
- **No Fabrication / No Scraping:** The Worker never scrapes `ibjarates.com`, never invents an API endpoint, and never labels GoldAPI international spot Silver as IBJA.
- **Conversion:** When verified rows exist in the additive D1 table `ibja_silver_daily_rates` (keyed by `(business_date, session)` with `session IN ('AM', 'PM')`), the Worker converts INR-per-kg to INR-per-gram via exact BigInt math (`rate_per_kg / 1000`, e.g., `₹147,800/kg → ₹147.80/g`) with **no** Gold BCD/AIDC/1.23% multiplier, GST, or premiums.
- **Session Selection:** Prefers `PM`; falls back to `AM` only when `PM` is unavailable on the latest business day.
- **When Unavailable:** `/rates/latest` returns `ibja_status: "UNAVAILABLE_NO_AUTHORIZED_SOURCE"` and keeps GoldAPI international Silver spot unchanged.

## Daily Price Movement (Gold & Silver)
- `GET /rates/latest` returns `daily_change` comparing today's valid domestic reference rate against the previous available valid business-day domestic reference rate (handles weekends/holidays automatically).
- Strictly enforces same metal, same purity, same domestic `pricing_basis`, and same `session` (`DAILY_10AM_IST`-to-`DAILY_10AM_IST` for Gold; `PM`-to-`PM` or `AM`-to-`AM` for IBJA Silver). Never mixes AM/PM, international spot vs domestic, or stale/invalid values.


## Deployment Steps (run on your machine)
```bash
cd app/cloudflare/metal-rates-worker
npx wrangler login

# 1. Apply additive schema to existing D1 database (safe, no DROP statements)
npx wrangler d1 execute finance-intelligence-metal-rates --remote --file=schema.sql
npx wrangler d1 execute finance-intelligence-metal-rates --remote --command="SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name;"

# 2. Configure Worker secrets (never commit these)
npx wrangler secret put GOLDAPI_API_KEY
npx wrangler secret put HISTORY_BACKFILL_TOKEN

# 3. Deploy Worker
npx wrangler deploy
```

## Running Worker Unit Tests Locally
Uses Node.js 22+ built-in TypeScript stripping and test runner (no extra npm packages required):
```bash
node --experimental-strip-types --test app/cloudflare/metal-rates-worker/test/worker.test.ts
```

