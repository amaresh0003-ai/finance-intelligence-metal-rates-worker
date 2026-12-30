-- Public market-rate snapshots and historical daily reference rates ONLY.
-- NEVER store personal profiles, family member names, or household financial records in this database.
-- All statements are strictly additive and idempotent (no DROP or destructive ALTER statements).

CREATE TABLE IF NOT EXISTS daily_metal_rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  metal_type TEXT NOT NULL CHECK (metal_type IN ('GOLD', 'SILVER')),
  snapshot_date_ist TEXT NOT NULL,
  provider_timestamp_ms INTEGER NOT NULL,
  captured_timestamp_ms INTEGER NOT NULL,
  currency TEXT NOT NULL CHECK (currency = 'INR'),
  price_gram_24k REAL,
  price_gram_22k REAL,
  price_gram_20k REAL,
  price_gram_18k REAL,
  price_gram_14k REAL,
  price_gram_999 REAL,
  provider_name TEXT NOT NULL,
  response_status TEXT NOT NULL,
  snapshot_version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (metal_type, snapshot_date_ist)
);

CREATE INDEX IF NOT EXISTS idx_daily_metal_rates_lookup
  ON daily_metal_rates (metal_type, snapshot_date_ist DESC);

-- Historical daily reference prices imported from GoldAPI /api/history/{metal}/INR.
-- Kept distinct from daily_metal_rates (DAILY_10AM_IST_SNAPSHOT) because GoldAPI
-- historical range data does not establish a 10:00 AM IST capture time.
CREATE TABLE IF NOT EXISTS historical_daily_rates (
  id INTEGER PRIMARY KEY AUTOINCREMENT,
  metal_type TEXT NOT NULL CHECK (metal_type IN ('GOLD', 'SILVER')),
  currency TEXT NOT NULL CHECK (currency = 'INR'),
  rate_date TEXT NOT NULL, -- YYYY-MM-DD source calendar date
  data_type TEXT NOT NULL DEFAULT 'HISTORICAL_DAILY_REFERENCE' CHECK (data_type = 'HISTORICAL_DAILY_REFERENCE'),
  source TEXT NOT NULL DEFAULT 'goldapi_history_range',
  unit_basis TEXT NOT NULL DEFAULT 'INR_PER_GRAM_FROM_TROY_OZ',
  troy_oz_divisor REAL NOT NULL DEFAULT 31.1034768,
  raw_troy_oz_price REAL,
  provider_timestamp_ms INTEGER NOT NULL DEFAULT 0,
  captured_timestamp_ms INTEGER NOT NULL,
  price_gram_24k REAL,
  price_gram_22k REAL,
  price_gram_20k REAL,
  price_gram_18k REAL,
  price_gram_14k REAL,
  price_gram_999 REAL,
  response_status TEXT NOT NULL DEFAULT 'OK',
  snapshot_version INTEGER NOT NULL DEFAULT 1,
  UNIQUE (metal_type, currency, rate_date, source, snapshot_version)
);

CREATE INDEX IF NOT EXISTS idx_historical_daily_rates_lookup
  ON historical_daily_rates (metal_type, rate_date ASC);

CREATE TABLE IF NOT EXISTS historical_backfill_progress (
  backfill_id TEXT NOT NULL,
  metal_type TEXT NOT NULL CHECK (metal_type IN ('GOLD', 'SILVER')),
  requested_start_date TEXT NOT NULL,
  requested_end_date TEXT NOT NULL,
  next_unprocessed_date TEXT NOT NULL,
  last_successful_date TEXT,
  completed_chunk_count INTEGER NOT NULL DEFAULT 0,
  failed_chunk_count INTEGER NOT NULL DEFAULT 0,
  consecutive_failures INTEGER NOT NULL DEFAULT 0,
  status TEXT NOT NULL DEFAULT 'PENDING' CHECK (
    status IN ('PENDING', 'IN_PROGRESS', 'PAUSED_QUOTA', 'PAUSED_ERROR', 'FAILED_PREFLIGHT', 'COMPLETED')
  ),
  last_error_category TEXT NOT NULL DEFAULT '',
  last_error_message TEXT NOT NULL DEFAULT '',
  preflight_verified INTEGER NOT NULL DEFAULT 0,
  preflight_summary_json TEXT NOT NULL DEFAULT '',
  updated_timestamp_ms INTEGER NOT NULL,
  PRIMARY KEY (backfill_id, metal_type)
);

CREATE TABLE IF NOT EXISTS api_quota_usage (
  year_month_ist TEXT PRIMARY KEY,
  requests_made INTEGER NOT NULL DEFAULT 0,
  last_request_ms INTEGER NOT NULL DEFAULT 0
);

-- Note: GoldAPI (goldapi.io) is the sole provider for both Gold and Silver.
-- No separate provider table is created or queried by the Worker.
-- Any previously created legacy table in an existing remote D1 database is intentionally
-- NOT dropped here to avoid destructive migrations and preserve historical records.
