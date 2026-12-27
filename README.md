# Finance Intelligence — Gold & Silver Rate Gateway + Historical Backfill (Cloudflare Worker)

**Status:** Source code on disk — deploy and run remote D1 migrations/preflight on a machine with Wrangler & your GoldAPI key.

## What this Worker does
- **Priority Daily Snapshot (`30 4 * * *` UTC / 10:00 AM IST):**
  - Fetches live `XAU/INR` (`https://www.goldapi.io/api/price/XAU/INR?melt_price=true`) and `XAG/INR` (`https://www.goldapi.io/api/price/XAG/INR`).
  - Persists immutable `DAILY_10AM_IST_SNAPSHOT` rows in `daily_metal_rates`.
- **Resumable Historical Reference Backfill (`2020-01-01` → yesterday IST):**
  - Uses `GET https://www.goldapi.io/api/history/{XAU|XAG}/INR?from=YYYY-MM-DD&to=YYYY-MM-DD` (clamped strictly to max **90 inclusive calendar days** per request).
  - Stores `HISTORICAL_DAILY_REFERENCE` rows in `historical_daily_rates` with exact BigInt decimal normalization from troy ounce (`31.1034768` g/oz) when per-gram values are not directly returned.
  - Preserves monthly quota (`MONTHLY_REQUEST_LIMIT = 120` out of GoldAPI's 150/month free limit) by reserving enough calls for every remaining 10:00 AM IST daily snapshot in the current month before allowing backfill chunks.
  - Tracks per-metal cursors and preflight verification in `historical_backfill_progress`.
- **Read-Only Public Endpoints:**
  - `GET /rates/latest`
  - `GET /rates/history?days=90` (backward-compatible)
  - `GET /rates/history?from=YYYY-MM-DD&to=YYYY-MM-DD&metal=GOLD|SILVER|XAU|XAG|ALL&aggregation=daily|monthly&page=1&limit=1000`
- **Token-Protected Admin Endpoints (`Authorization: Bearer <HISTORY_BACKFILL_TOKEN>`):**
  - `POST /admin/backfill/preflight`
  - `POST /admin/backfill/step`
  - `GET /admin/backfill/status?includeProviderStats=true`

## Deployment & Historical Import Steps (run on your machine)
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

# 4. Run mandatory preflight check before triggering multi-chunk backfill
curl -sS -X POST "https://finance-intel-metal-rates.<your-subdomain>.workers.dev/admin/backfill/preflight" \
  -H "Authorization: Bearer <HISTORY_BACKFILL_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"startDate":"2020-01-01"}'

# 5. Run bounded backfill steps (e.g. 5 chunk pairs = 10 requests at a time) until COMPLETED or PAUSED_QUOTA
curl -sS -X POST "https://finance-intel-metal-rates.<your-subdomain>.workers.dev/admin/backfill/step" \
  -H "Authorization: Bearer <HISTORY_BACKFILL_TOKEN>" \
  -H "Content-Type: application/json" \
  -d '{"maxChunkPairs":5}'

# 6. Inspect backfill progress and D1 date coverage
curl -sS "https://finance-intel-metal-rates.<your-subdomain>.workers.dev/admin/backfill/status?includeProviderStats=true" \
  -H "Authorization: Bearer <HISTORY_BACKFILL_TOKEN>"
```

## Running Worker Unit Tests Locally
Uses Node.js 22+ built-in TypeScript stripping and test runner (no extra npm packages required):
```bash
cd app/cloudflare/metal-rates-worker
node --experimental-strip-types --test test/*.test.ts
```
