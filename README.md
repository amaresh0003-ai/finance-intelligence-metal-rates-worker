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
