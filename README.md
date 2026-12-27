# Finance Intelligence — Daily Gold & Silver Rate Gateway (Cloudflare Worker)

**Status:** Source code only — **NOT deployed yet**. Requires your Cloudflare account, D1 database, and GoldAPI.io API key.

## What this Worker does
- Runs once daily at **`30 4 * * *` UTC** (**10:00 AM IST / Asia/Kolkata**).
- Fetches `XAU/INR` (Gold) and `XAG/INR` (Silver) from `https://www.goldapi.io/api/...` using the `x-access-token` header from Cloudflare Worker Secrets (`GOLDAPI_API_KEY`).
- Stores **only public daily metal price snapshots** in Cloudflare D1 with `UNIQUE(metal_type, snapshot_date_ist)` so intraday calls never overwrite the day's reference rate.
- Never stores user profiles, family member names, ornament holdings, or any financial records.
- Enforces a monthly API quota guard (`MONTHLY_REQUEST_LIMIT = 120`, keeping headroom below GoldAPI's advertised 150 free requests/month).
- Expected usage: **2 requests/day ≈ 60–62 requests/month**.
- Exposes **fixed, read-only** endpoints only:
  - `GET /rates/latest`
  - `GET /rates/history?days=90` (clamped `1..365`)

## Deployment steps (run on your machine)
```bash
cd app/cloudflare/metal-rates-worker
npm install -g wrangler
wrangler login
# Existing D1 database already bound in wrangler.toml: finance-intelligence-metal-rates
npx wrangler d1 execute finance-intelligence-metal-rates --remote --file=schema.sql
npx wrangler d1 execute finance-intelligence-metal-rates --remote --command="SELECT name FROM sqlite_schema WHERE type='table' ORDER BY name;"
npx wrangler secret put GOLDAPI_API_KEY
npx wrangler deploy
```

## Android app configuration
After deploying, set the Worker's HTTPS URL in AI Studio Secrets or `.env` (never add `GOLDAPI_API_KEY` to Android):
```env
METAL_RATES_GATEWAY_URL=https://finance-intel-metal-rates.<your-subdomain>.workers.dev
```
You can also paste the read-only HTTPS gateway URL inside the app's **Family Metal Portfolio → Rate Settings** screen.

## Production hardening checklist
1. Enable Cloudflare WAF / Rate Limiting rules on `/rates/*` (in-memory isolate counters are best-effort only).
2. Confirm GoldAPI.io response field names against a real authenticated response from your account before going live.
3. Monitor `api_quota_usage` monthly in D1 and keep `GOLDAPI_API_KEY` rotated only in Worker Secrets.
4. Update your published Privacy Policy (`https://amaresh0003-ai.github.io/finance-intelligence-legal/`) to disclose that the app fetches public daily Gold/Silver rates from your Cloudflare Worker before enabling the gateway in production.
