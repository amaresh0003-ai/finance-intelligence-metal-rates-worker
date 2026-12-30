import { isValidIsoDate } from "./dateChunks.ts";
import {
  applyDomesticMultiplier,
  formatIstTimestampLabel,
  isValidatedPerGramInrUnit,
  parseAndValidateDomesticPricingConfig,
  roundCurrency2dp,
  type ConfigValidationResult,
  type DomesticPricingConfig,
  type PricingBasis,
  type PricingConfigSummary
} from "./domesticGoldPricing.ts";

/**
 * India Silver Reference Rate calculation (using GoldAPI INR-per-gram spot data) &
 * Shared Daily Price Movement Engine (Gold & Silver).
 *
 * GoldAPI (https://www.goldapi.io/) is the sole provider for both Gold and Silver.
 * Raw international INR-per-gram spot prices are ALWAYS preserved untouched in D1.
 * Domestic reference rates are computed strictly at API response serialization time
 * using exact BigInt fixed-point decimal arithmetic (zero IEEE-754 drift, never applied twice):
 *
 *   customsFactor = 1 + (SILVER_BCD_RATE_PERCENT / 100) + (SILVER_AIDC_RATE_PERCENT / 100)
 *   marketFactor  = 1 + (SILVER_DOMESTIC_MARKET_ADJUSTMENT_PERCENT / 100)
 *   combinedMultiplier = customsFactor * marketFactor
 *
 * With default parameters (BCD=10%, AIDC=5%, Domestic Market Adjustment=1.23%):
 *   combinedMultiplier = (1 + 0.10 + 0.05) * (1 + 0.0123) = 1.15 * 1.0123 = 1.164145
 *   Example: 123.7032 * 1.164145 = 144.008461764 -> internal 4dp: 144.0085, display 2dp: 144.01
 *
 * Note: The domestic market adjustment is a market-calibration factor, NOT a government tax.
 */

export type RateSession = "DAILY_10AM_IST";
export type DailyMovementDirection = "UP" | "DOWN" | "UNCHANGED";

export interface DomesticSilverPricingEnv {
  SILVER_BCD_RATE_PERCENT?: string;
  SILVER_AIDC_RATE_PERCENT?: string;
  SILVER_DOMESTIC_MARKET_ADJUSTMENT_PERCENT?: string;
  SILVER_PRICING_CONFIG_VERSION?: string;
  SILVER_PRICING_EFFECTIVE_DATE?: string;
}

export type DomesticSilverPricingConfig = DomesticPricingConfig;

export interface SilverRatePerGramSet {
  price_gram_24k: null;
  price_gram_22k: null;
  price_gram_20k: null;
  price_gram_18k: null;
  price_gram_14k: null;
  price_gram_999: number | null;
  currency: "INR";
  unit: "INR_PER_GRAM";
}

export interface SilverDomesticReferenceSet extends SilverRatePerGramSet {
  display_price_gram_24k: null;
  display_price_gram_22k: null;
  display_price_gram_20k: null;
  display_price_gram_18k: null;
  display_price_gram_14k: null;
  display_price_gram_999: number | null;
  pricing_basis: Exclude<PricingBasis, "INTERNATIONAL_SPOT_INR_UNCHANGED">;
  is_modelled_historical: boolean;
  note?: string;
}

export interface EnrichSilverOptions {
  mode: "latest" | "historical";
}

export interface MovementCandidate {
  metal_type: "GOLD" | "SILVER";
  purity: string; // "24K" for Gold, "999" for Silver
  rate_date: string; // YYYY-MM-DD
  session: RateSession;
  pricing_basis: string;
  rate_per_gram: number | null;
  is_stale?: boolean;
}

export interface DailyPriceMovement {
  metal_type: "GOLD" | "SILVER";
  purity: string;
  current_date: string;
  previous_date: string;
  session: RateSession;
  pricing_basis: string;
  current_rate_per_gram: number;
  previous_rate_per_gram: number;
  change_amount: number;
  direction: DailyMovementDirection;
  formatted_change: string; // e.g. "+₹100.00 ▲", "−₹100.00 ▼", "₹0.00 —"
}

export function parseAndValidateDomesticSilverPricingConfig(
  env: DomesticSilverPricingEnv
): ConfigValidationResult<"SILVER"> {
  return parseAndValidateDomesticPricingConfig("SILVER", {
    bcdRatePercent: env.SILVER_BCD_RATE_PERCENT,
    aidcRatePercent: env.SILVER_AIDC_RATE_PERCENT,
    domesticMarketAdjustmentPercent: env.SILVER_DOMESTIC_MARKET_ADJUSTMENT_PERCENT,
    configVersion: env.SILVER_PRICING_CONFIG_VERSION,
    effectiveDate: env.SILVER_PRICING_EFFECTIVE_DATE
  });
}

export function applyDomesticSilverMultiplier(
  rawInrPerGram: number | null | undefined,
  multiplierDecimal: string,
  outDecimals = 4
): number | null {
  return applyDomesticMultiplier(rawInrPerGram, multiplierDecimal, outDecimals);
}

function asPositiveNumberOrNull(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Enriches a raw GoldAPI Silver D1 snapshot record at API serialization time.
 *
 * Guarantees:
 * - Never mutates the input record.
 * - Rejects non-INR currency or non-gram/raw-troy-oz/USD unit_basis.
 * - Never applies the multiplier twice (idempotent guard on `domestic_adjustment_applied`).
 * - Clearly separates `international_spot`, `india_domestic_reference`, and `pricing_config`
 *   using the exact same response shape as Gold.
 * - Respects `config.effectiveDate` and flags pre-effective-date domestic figures as modelled.
 */
export function enrichSilverRateRecordWithDomesticPricing<T extends Record<string, unknown>>(
  row: T,
  config: DomesticSilverPricingConfig,
  options: EnrichSilverOptions
): T & Record<string, unknown> {
  if (row.domestic_adjustment_applied === true) {
    return { ...row };
  }

  const metalType = String(row.metal_type ?? "").toUpperCase();
  const capturedMs = Number(row.captured_timestamp_ms ?? 0);
  const capturedAtIst = formatIstTimestampLabel(capturedMs);
  if (metalType !== "SILVER") {
    return { ...row, captured_at_ist: capturedAtIst };
  }

  const currency = String(row.currency ?? "").trim().toUpperCase();
  if (currency !== "INR") {
    throw new Error(`Refusing to apply domestic silver pricing to non-INR currency: "${currency || "missing"}".`);
  }

  const unitBasis = row.unit_basis;
  if (!isValidatedPerGramInrUnit(unitBasis)) {
    throw new Error(
      `Refusing to apply domestic silver pricing without validated INR-per-gram unit_basis (got "${String(unitBasis ?? "")}").`
    );
  }

  const rateDate = String(row.rate_date ?? row.snapshot_date_ist ?? "").trim();
  const isModelledHistorical = Boolean(rateDate && isValidIsoDate(rateDate) && rateDate < config.effectiveDate);
  const domesticBasis: Exclude<PricingBasis, "INTERNATIONAL_SPOT_INR_UNCHANGED"> = isModelledHistorical
    ? "MODELLED_HISTORICAL_DOMESTIC_REFERENCE"
    : "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE";

  const pricePerUnit = row.price_per_unit as Record<string, unknown> | undefined;
  const spot999 =
    asPositiveNumberOrNull(row.price_gram_999) ??
    asPositiveNumberOrNull(pricePerUnit?.gram) ??
    asPositiveNumberOrNull(row.price_gram_24k);

  const internationalSpot: SilverRatePerGramSet = {
    price_gram_24k: null,
    price_gram_22k: null,
    price_gram_20k: null,
    price_gram_18k: null,
    price_gram_14k: null,
    price_gram_999: spot999,
    currency: "INR",
    unit: "INR_PER_GRAM"
  };

  const dom999 = applyDomesticSilverMultiplier(spot999, config.combinedMultiplierDecimal, 4);
  const display999 = roundCurrency2dp(dom999);

  const indiaDomesticReference: SilverDomesticReferenceSet = {
    price_gram_24k: null,
    price_gram_22k: null,
    price_gram_20k: null,
    price_gram_18k: null,
    price_gram_14k: null,
    price_gram_999: dom999,
    display_price_gram_24k: null,
    display_price_gram_22k: null,
    display_price_gram_20k: null,
    display_price_gram_18k: null,
    display_price_gram_14k: null,
    display_price_gram_999: display999,
    currency: "INR",
    unit: "INR_PER_GRAM",
    pricing_basis: domesticBasis,
    is_modelled_historical: isModelledHistorical,
    ...(isModelledHistorical
      ? { note: "Modelled using current pricing config; not an actual historical domestic quotation." }
      : {})
  };

  const pricingConfig: PricingConfigSummary = {
    version: config.version,
    effective_date: config.effectiveDate,
    bcd_rate_percent: config.bcdRatePercent,
    aidc_rate_percent: config.aidcRatePercent,
    domestic_market_adjustment_percent: config.domesticMarketAdjustmentPercent,
    market_adjustment_note: "Market-calibration adjustment, separate from government taxes (BCD/AIDC).",
    combined_multiplier: config.combinedMultiplier,
    formula_basis: "ADDITIVE_CUSTOMS_DUTY_BASE_TIMES_MARKET_ADJUSTMENT",
    pricing_basis: options.mode === "latest" || !isModelledHistorical ? domesticBasis : "INTERNATIONAL_SPOT_INR_UNCHANGED",
    is_modelled_historical: isModelledHistorical
  };

  const exposeDomesticAtTopLevel = options.mode === "latest" || !isModelledHistorical;

  return {
    ...row,
    currency: "INR",
    price_gram_24k: null,
    price_gram_22k: null,
    price_gram_20k: null,
    price_gram_18k: null,
    price_gram_14k: null,
    price_gram_999: exposeDomesticAtTopLevel ? dom999 : spot999,
    captured_at_ist: capturedAtIst,
    domestic_adjustment_applied: exposeDomesticAtTopLevel,
    pricing_basis: exposeDomesticAtTopLevel ? domesticBasis : ("INTERNATIONAL_SPOT_INR_UNCHANGED" as PricingBasis),
    is_modelled_historical: isModelledHistorical,
    international_spot: internationalSpot,
    india_domestic_reference: indiaDomesticReference,
    pricing_config: pricingConfig
  };
}

function formatIndianNumber(absVal2dp: string): string {
  const [intStr, decStr = "00"] = absVal2dp.split(".");
  if (intStr.length <= 3) return `${intStr}.${decStr}`;
  const lastThree = intStr.slice(-3);
  const rest = intStr.slice(0, -3);
  const grouped = rest
    .split("")
    .reverse()
    .join("")
    .match(/.{1,2}/g)
    ?.join(",")
    .split("")
    .reverse()
    .join("") ?? rest;
  return `${grouped},${lastThree}.${decStr}`;
}

/**
 * Formats a 2dp daily INR movement delta with directional arrow.
 * - Positive: "+₹100.00 ▲"
 * - Negative: "−₹100.00 ▼" (Unicode minus)
 * - Unchanged: "₹0.00 —"
 */
export function formatDailyMovementText(deltaPerGram2dp: number): {
  direction: DailyMovementDirection;
  text: string;
} {
  const scaledCents = Math.round(deltaPerGram2dp * 100);
  if (scaledCents > 0) {
    const absStr = (scaledCents / 100).toFixed(2);
    return { direction: "UP", text: `+₹${formatIndianNumber(absStr)} ▲` };
  }
  if (scaledCents < 0) {
    const absStr = (Math.abs(scaledCents) / 100).toFixed(2);
    return { direction: "DOWN", text: `\u2212₹${formatIndianNumber(absStr)} ▼` };
  }
  return { direction: "UNCHANGED", text: "₹0.00 —" };
}

/**
 * Computes daily domestic price movement strictly enforcing:
 * - Same metal_type and purity ("24K" for Gold, "999" for Silver)
 * - Same domestic pricing_basis (never compares international spot vs domestic, or actual vs modelled)
 * - Same session (DAILY_10AM_IST)
 * - Strictly earlier business date (handles weekends/holidays automatically)
 * - Rejects missing, invalid (<= 0, NaN, Infinity), or stale values
 */
export function computeDailyPriceMovement(
  current: MovementCandidate | null | undefined,
  previous: MovementCandidate | null | undefined
): DailyPriceMovement | null {
  if (!current || !previous) return null;
  if (current.is_stale === true || previous.is_stale === true) return null;
  if (current.metal_type !== previous.metal_type) return null;
  if (current.purity.toUpperCase() !== previous.purity.toUpperCase()) return null;
  if (current.session !== previous.session) return null;
  if (current.pricing_basis !== previous.pricing_basis) return null;
  if (current.pricing_basis === "INTERNATIONAL_SPOT_INR_UNCHANGED") return null;
  if (!isValidIsoDate(current.rate_date) || !isValidIsoDate(previous.rate_date)) return null;
  if (previous.rate_date >= current.rate_date) return null;

  const curRate = current.rate_per_gram;
  const prevRate = previous.rate_per_gram;
  if (curRate == null || prevRate == null) return null;
  if (!Number.isFinite(curRate) || !Number.isFinite(prevRate)) return null;
  if (curRate <= 0 || prevRate <= 0) return null;

  // Compare at 2dp domestic reference precision (matching displayed values) to avoid ₹0.01 rounding mismatches
  const curCents = Math.round(curRate * 100);
  const prevCents = Math.round(prevRate * 100);
  const diffCents = curCents - prevCents;
  const diffAmount = Number((diffCents / 100).toFixed(2));
  const formatted = formatDailyMovementText(diffAmount);

  return {
    metal_type: current.metal_type,
    purity: current.purity,
    current_date: current.rate_date,
    previous_date: previous.rate_date,
    session: current.session,
    pricing_basis: current.pricing_basis,
    current_rate_per_gram: Number((curCents / 100).toFixed(2)),
    previous_rate_per_gram: Number((prevCents / 100).toFixed(2)),
    change_amount: diffAmount,
    direction: formatted.direction,
    formatted_change: formatted.text
  };
}
