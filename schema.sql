-- Public market-rate snapshots ONLY.
-- NEVER store personal profiles, family member names, or household financial records in this database.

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

CREATE TABLE IF NOT EXISTS api_quota_usage (
  year_month_ist TEXT PRIMARY KEY,
  requests_made INTEGER NOT NULL DEFAULT 0,
  last_request_ms INTEGER NOT NULL DEFAULT 0
);
