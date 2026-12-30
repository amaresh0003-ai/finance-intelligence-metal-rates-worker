import { isValidIsoDate } from "./dateChunks.ts";

/**
 * Centralized India Domestic Gold Reference Rate configuration and calculation module.
 *
 * IMPORTANT:
 * - Raw GoldAPI international INR-per-gram spot prices are ALWAYS stored untouched in D1.
 * - Adjustments are applied strictly at API response serialization time — never to stored raw
 *   D1 rows and never twice.
 * - Calculation uses exact BigInt fixed-point decimal arithmetic (zero IEEE-754 rounding drift).
 *
 * FORMULA NOTE (additive customs duty base + separate market-calibration adjustment):
 *   customsFactor = 1 + (BCD_RATE_PERCENT / 100) + (AIDC_RATE_PERCENT / 100)
 *   marketFactor  = 1 + (DOMESTIC_MARKET_ADJUSTMENT_PERCENT / 100)
 *   combinedMultiplier = customsFactor * marketFactor
 *
 * With default parameters (BCD=10%, AIDC=5%, Domestic Market Adjustment=1.23%):
 *   combinedMultiplier = (1 + 0.10 + 0.05) * (1 + 0.0123) = 1.15 * 1.0123 = 1.164145
 *   Example: 10819.5332 * 1.164145 = 12595.505477174 -> internal 4dp: 12595.5055, display 2dp: 12595.51
 *
 * Note: Under Indian customs law, both BCD and AIDC are assessed on the CIF value (additive base
 * 1 + 0.10 + 0.05 = 1.15). Compounding (1.10 * 1.05 * 1.0123) would yield 1.1692065 instead.
 * The DOMESTIC_MARKET_ADJUSTMENT_PERCENT is a separate market-calibration adjustment, NOT a tax.
 */

export type PricingBasis =
  | "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE"
  | "MODELLED_HISTORICAL_DOMESTIC_REFERENCE"
  | "INTERNATIONAL_SPOT_INR_UNCHANGED";

export interface DomesticGoldPricingEnv {
  GOLD_BCD_RATE_PERCENT?: string;
  GOLD_AIDC_RATE_PERCENT?: string;
  GOLD_DOMESTIC_MARKET_ADJUSTMENT_PERCENT?: string;
  GOLD_PRICING_CONFIG_VERSION?: string;
  GOLD_PRICING_EFFECTIVE_DATE?: string;
}

export interface DomesticPricingConfig {
  bcdRatePercent: number;
  aidcRatePercent: number;
  domesticMarketAdjustmentPercent: number;
  bcdDecimal: string;
  aidcDecimal: string;
  marketAdjustmentDecimal: string;
  combinedMultiplierDecimal: string;
  combinedMultiplier: number;
  version: string;
  effectiveDate: string; // YYYY-MM-DD (IST)
}

export type DomesticGoldPricingConfig = DomesticPricingConfig;

export type ConfigValidationResult<M extends "GOLD" | "SILVER" = "GOLD"> =
  | { ok: true; config: DomesticPricingConfig }
  | {
      ok: false;
      error: {
        code: M extends "GOLD"
          ? "MISSING_GOLD_PRICING_CONFIG" | "INVALID_GOLD_PRICING_CONFIG"
          : "MISSING_SILVER_PRICING_CONFIG" | "INVALID_SILVER_PRICING_CONFIG";
        message: string;
      };
    };

export interface GoldRatePerGramSet {
  price_gram_24k: number | null;
  price_gram_22k: number | null;
  price_gram_20k: number | null;
  price_gram_18k: number | null;
  price_gram_14k: number | null;
  price_gram_999: number | null;
  currency: "INR";
  unit: "INR_PER_GRAM";
}

export interface IndiaDomesticReferenceSet extends GoldRatePerGramSet {
  display_price_gram_24k: number | null;
  display_price_gram_22k: number | null;
  display_price_gram_20k: number | null;
  display_price_gram_18k: number | null;
  display_price_gram_14k: number | null;
  pricing_basis: Exclude<PricingBasis, "INTERNATIONAL_SPOT_INR_UNCHANGED">;
  is_modelled_historical: boolean;
  note?: string;
}

export interface PricingConfigSummary {
  version: string;
  effective_date: string;
  bcd_rate_percent: number;
  aidc_rate_percent: number;
  domestic_market_adjustment_percent: number;
  market_adjustment_note: string;
  combined_multiplier: number;
  formula_basis: "ADDITIVE_CUSTOMS_DUTY_BASE_TIMES_MARKET_ADJUSTMENT";
  pricing_basis: PricingBasis;
  is_modelled_historical: boolean;
}

export interface EnrichOptions {
  /**
   * "latest": sets top-level price_gram_* to calculated domestic reference (still flagging
   *           is_modelled_historical if snapshot date precedes effective_date).
   * "historical": respects effective_date strictly — dates < effective_date keep raw
   *               international spot in top-level price_gram_* while attaching modelled
   *               india_domestic_reference separately.
   */
  mode: "latest" | "historical";
}

const DECIMAL_RE = /^\d+(?:\.\d+)?$/;
const SCALE_INTERNAL = 10n ** 12n;

function parseDecimalToScaled(raw: string, scaleDecimals = 12): bigint | null {
  const s = raw.trim();
  if (!DECIMAL_RE.test(s)) return null;
  const [intPart, fracPart = ""] = s.split(".");
  if (fracPart.length > scaleDecimals) {
    // Reject excessive precision rather than silently truncating config
    return null;
  }
  const padded = fracPart.padEnd(scaleDecimals, "0");
  return BigInt(intPart) * 10n ** BigInt(scaleDecimals) + BigInt(padded);
}

function formatScaled(value: bigint, scaleDecimals: number, outDecimals: number): string {
  const isNeg = value < 0n;
  const abs = isNeg ? -value : value;
  const scaleFactor = 10n ** BigInt(scaleDecimals);
  const intPart = abs / scaleFactor;
  const fracPart = abs % scaleFactor;
  const fullFrac = fracPart.toString().padStart(scaleDecimals, "0");

  if (outDecimals <= 0) {
    const roundDigit = fullFrac.charAt(0);
    const rounded = intPart + (roundDigit >= "5" ? 1n : 0n);
    return `${isNeg && rounded > 0n ? "-" : ""}${rounded.toString()}`;
  }

  let kept = fullFrac.slice(0, outDecimals);
  if (outDecimals < scaleDecimals) {
    const nextDigit = fullFrac.charAt(outDecimals);
    if (nextDigit >= "5") {
      const bumped = BigInt(intPart.toString() + kept) + 1n;
      const bumpedStr = bumped.toString().padStart(outDecimals + 1, "0");
      const bInt = bumpedStr.slice(0, bumpedStr.length - outDecimals);
      const bFrac = bumpedStr.slice(bumpedStr.length - outDecimals);
      return `${isNeg ? "-" : ""}${bInt}.${bFrac}`;
    }
  }
  return `${isNeg ? "-" : ""}${intPart.toString()}.${kept}`;
}

function trimTrailingZeros(decStr: string): string {
  if (!decStr.includes(".")) return decStr;
  return decStr.replace(/0+$/, "").replace(/\.$/, "");
}

function parsePercentParam(
  raw: string | undefined,
  name: string
): { ok: true; percent: number; percentStr: string; fractionScaled: bigint } | { ok: false; missing: boolean; message: string } {
  if (raw === undefined) {
    return { ok: false, missing: true, message: `Missing required Worker variable ${name}.` };
  }
  const trimmed = raw.trim();
  if (trimmed === "") {
    return { ok: false, missing: true, message: `Empty value for Worker variable ${name}.` };
  }
  if (!DECIMAL_RE.test(trimmed)) {
    return {
      ok: false,
      missing: false,
      message: `Invalid ${name}="${trimmed}": must be a non-negative finite percentage between 0 and 100.`
    };
  }
  const numeric = Number(trimmed);
  if (!Number.isFinite(numeric) || numeric < 0 || numeric > 100) {
    return {
      ok: false,
      missing: false,
      message: `Out-of-range ${name}="${trimmed}": must be between 0 and 100.`
    };
  }
  const pctScaled = parseDecimalToScaled(trimmed, 8);
  if (pctScaled === null) {
    return {
      ok: false,
      missing: false,
      message: `Invalid precision for ${name}="${trimmed}": max 8 decimal places allowed.`
    };
  }
  // Divide percent by 100 to convert to decimal fraction scaled to 1e12 (pctScaled is at 1e8, *1e4 / 1e2 = *1e2)
  const fractionScaled = pctScaled * 100n;
  return {
    ok: true,
    percent: numeric,
    percentStr: trimmed,
    fractionScaled
  };
}

/**
 * Strictly validates domestic pricing environment variables for GOLD or SILVER.
 * Fails closed on missing, blank, non-numeric, negative, NaN, Infinity, or out-of-range values.
 */
export function parseAndValidateDomesticPricingConfig<M extends "GOLD" | "SILVER">(
  metal: M,
  raw: {
    bcdRatePercent?: string;
    aidcRatePercent?: string;
    domesticMarketAdjustmentPercent?: string;
    configVersion?: string;
    effectiveDate?: string;
  }
): ConfigValidationResult<M> {
  const missingCode = (metal === "GOLD" ? "MISSING_GOLD_PRICING_CONFIG" : "MISSING_SILVER_PRICING_CONFIG") as
    M extends "GOLD" ? "MISSING_GOLD_PRICING_CONFIG" : "MISSING_SILVER_PRICING_CONFIG";
  const invalidCode = (metal === "GOLD" ? "INVALID_GOLD_PRICING_CONFIG" : "INVALID_SILVER_PRICING_CONFIG") as
    M extends "GOLD" ? "INVALID_GOLD_PRICING_CONFIG" : "INVALID_SILVER_PRICING_CONFIG";

  const bcd = parsePercentParam(raw.bcdRatePercent, `${metal}_BCD_RATE_PERCENT`);
  if (!bcd.ok) {
    return {
      ok: false,
      error: {
        code: bcd.missing ? missingCode : invalidCode,
        message: bcd.message
      }
    };
  }
  const aidc = parsePercentParam(raw.aidcRatePercent, `${metal}_AIDC_RATE_PERCENT`);
  if (!aidc.ok) {
    return {
      ok: false,
      error: {
        code: aidc.missing ? missingCode : invalidCode,
        message: aidc.message
      }
    };
  }
  const market = parsePercentParam(
    raw.domesticMarketAdjustmentPercent,
    `${metal}_DOMESTIC_MARKET_ADJUSTMENT_PERCENT`
  );
  if (!market.ok) {
    return {
      ok: false,
      error: {
        code: market.missing ? missingCode : invalidCode,
        message: market.message
      }
    };
  }

  const version = (raw.configVersion ?? "").trim();
  if (!version) {
    return {
      ok: false,
      error: {
        code: raw.configVersion === undefined ? missingCode : invalidCode,
        message: `Missing or empty Worker variable ${metal}_PRICING_CONFIG_VERSION.`
      }
    };
  }

  const effectiveDate = (raw.effectiveDate ?? "").trim();
  if (!effectiveDate || !isValidIsoDate(effectiveDate)) {
    return {
      ok: false,
      error: {
        code: raw.effectiveDate === undefined ? missingCode : invalidCode,
        message: `Invalid ${metal}_PRICING_EFFECTIVE_DATE="${effectiveDate}": expected YYYY-MM-DD.`
      }
    };
  }

  // Exact BigInt fixed-point multiplier: (1 + BCD + AIDC) * (1 + DOMESTIC_MARKET_ADJUSTMENT)
  const customsFactorScaled = SCALE_INTERNAL + bcd.fractionScaled + aidc.fractionScaled;
  const marketFactorScaled = SCALE_INTERNAL + market.fractionScaled;
  const combinedScaled = (customsFactorScaled * marketFactorScaled + SCALE_INTERNAL / 2n) / SCALE_INTERNAL;
  const combinedMultiplierDecimal = trimTrailingZeros(formatScaled(combinedScaled, 12, 12));

  return {
    ok: true,
    config: {
      bcdRatePercent: bcd.percent,
      aidcRatePercent: aidc.percent,
      domesticMarketAdjustmentPercent: market.percent,
      bcdDecimal: trimTrailingZeros(formatScaled(bcd.fractionScaled, 12, 10)),
      aidcDecimal: trimTrailingZeros(formatScaled(aidc.fractionScaled, 12, 10)),
      marketAdjustmentDecimal: trimTrailingZeros(formatScaled(market.fractionScaled, 12, 10)),
      combinedMultiplierDecimal,
      combinedMultiplier: Number(combinedMultiplierDecimal),
      version,
      effectiveDate
    }
  };
}

export function parseAndValidateDomesticGoldPricingConfig(
  env: DomesticGoldPricingEnv
): ConfigValidationResult<"GOLD"> {
  return parseAndValidateDomesticPricingConfig("GOLD", {
    bcdRatePercent: env.GOLD_BCD_RATE_PERCENT,
    aidcRatePercent: env.GOLD_AIDC_RATE_PERCENT,
    domesticMarketAdjustmentPercent: env.GOLD_DOMESTIC_MARKET_ADJUSTMENT_PERCENT,
    configVersion: env.GOLD_PRICING_CONFIG_VERSION,
    effectiveDate: env.GOLD_PRICING_EFFECTIVE_DATE
  });
}

/**
 * Multiplies a validated INR-per-gram spot value by the exact decimal combined multiplier.
 * Uses BigInt arithmetic with HALF_UP rounding to preserve decimal precision.
 */
export function applyDomesticMultiplier(
  rawInrPerGram: number | null | undefined,
  multiplierDecimal: string,
  outDecimals = 4
): number | null {
  if (rawInrPerGram == null || !Number.isFinite(rawInrPerGram) || rawInrPerGram <= 0) {
    return null;
  }
  const valueStr = rawInrPerGram.toFixed(8).replace(/\.?0+$/, "");
  const valScaled = parseDecimalToScaled(valueStr, 8);
  const multScaled = parseDecimalToScaled(multiplierDecimal, 12);
  if (valScaled === null || multScaled === null || valScaled <= 0n || multScaled <= 0n) {
    return null;
  }
  // Product scale = 8 + 12 = 20 decimals
  const product = valScaled * multScaled;
  return Number(formatScaled(product, 20, outDecimals));
}

export function applyDomesticGoldMultiplier(
  rawInrPerGram: number | null | undefined,
  multiplierDecimal: string,
  outDecimals = 4
): number | null {
  return applyDomesticMultiplier(rawInrPerGram, multiplierDecimal, outDecimals);
}

export function roundCurrency2dp(value: number | null | undefined): number | null {
  if (value == null || !Number.isFinite(value) || value <= 0) {
    return null;
  }
  const str = value.toFixed(8);
  const scaled = parseDecimalToScaled(str, 8);
  if (scaled === null) return null;
  return Number(formatScaled(scaled, 8, 2));
}

export function formatIstTimestampLabel(epochMs: number | null | undefined): string | null {
  if (epochMs == null || !Number.isFinite(epochMs) || epochMs <= 0) {
    return null;
  }
  // Asia/Kolkata is fixed UTC+05:30 (no DST)
  const ist = new Date(epochMs + 5.5 * 60 * 60 * 1000);
  const y = ist.getUTCFullYear();
  const m = String(ist.getUTCMonth() + 1).padStart(2, "0");
  const d = String(ist.getUTCDate()).padStart(2, "0");
  const hh = String(ist.getUTCHours()).padStart(2, "0");
  const mm = String(ist.getUTCMinutes()).padStart(2, "0");
  const ss = String(ist.getUTCSeconds()).padStart(2, "0");
  return `${y}-${m}-${d} ${hh}:${mm}:${ss} IST`;
}

export function isValidatedPerGramInrUnit(unitBasis: unknown): boolean {
  if (typeof unitBasis !== "string") return false;
  const upper = unitBasis.trim().toUpperCase();
  if (upper === "" || upper.includes("TROY_OZ_RAW") || upper.includes("USD")) {
    return false;
  }
  return upper.includes("INR_PER_GRAM");
}

function derivePurityFrom24k(base24: number | null, karat: number, outDecimals = 4): number | null {
  if (base24 == null || !Number.isFinite(base24) || base24 <= 0) return null;
  const valScaled = parseDecimalToScaled(base24.toFixed(8), 8);
  if (valScaled === null) return null;
  const scaled = (valScaled * BigInt(karat) + 12n) / 24n;
  return Number(formatScaled(scaled, 8, outDecimals));
}

function asPositiveNumberOrNull(v: unknown): number | null {
  if (v == null) return null;
  const n = Number(v);
  return Number.isFinite(n) && n > 0 ? n : null;
}

/**
 * Enriches a raw D1 rate snapshot record at API serialization time.
 *
 * Guarantees:
 * - Never mutates the input record.
 * - Never applies gold BCD/AIDC/market adjustment to SILVER.
 * - Rejects non-INR or non-gram unit basis before applying multiplier.
 * - Never applies the multiplier twice (idempotent guard on `domestic_adjustment_applied`).
 * - Clearly separates `international_spot`, `india_domestic_reference`, and `pricing_config`.
 * - Respects `config.effectiveDate` and flags pre-effective-date domestic figures as modelled.
 */
export function enrichRateRecordWithDomesticPricing<T extends Record<string, unknown>>(
  row: T,
  config: DomesticGoldPricingConfig,
  options: EnrichOptions
): T & Record<string, unknown> {
  // Idempotency guard: never re-apply domestic adjustment if already serialized
  if (row.domestic_adjustment_applied === true) {
    return { ...row };
  }

  const metalType = String(row.metal_type ?? "").toUpperCase();
  const capturedMs = Number(row.captured_timestamp_ms ?? 0);
  const capturedAtIst = formatIstTimestampLabel(capturedMs);
  const currency = String(row.currency ?? "").trim().toUpperCase();

  if (metalType === "SILVER") {
    return {
      ...row,
      currency: "INR",
      captured_at_ist: capturedAtIst,
      domestic_adjustment_applied: false,
      pricing_basis: "INTERNATIONAL_SPOT_INR_UNCHANGED" as PricingBasis,
      is_modelled_historical: false
    };
  }

  if (metalType !== "GOLD") {
    return { ...row, captured_at_ist: capturedAtIst };
  }

  if (currency !== "INR") {
    throw new Error(`Refusing to apply domestic gold pricing to non-INR currency: "${currency || "missing"}".`);
  }

  const unitBasis = row.unit_basis;
  if (!isValidatedPerGramInrUnit(unitBasis)) {
    throw new Error(
      `Refusing to apply domestic gold pricing without validated INR-per-gram unit_basis (got "${String(unitBasis ?? "")}").`
    );
  }

  const rateDate = String(row.rate_date ?? row.snapshot_date_ist ?? "").trim();
  const isModelledHistorical = Boolean(rateDate && isValidIsoDate(rateDate) && rateDate < config.effectiveDate);
  const domesticBasis: Exclude<PricingBasis, "INTERNATIONAL_SPOT_INR_UNCHANGED"> = isModelledHistorical
    ? "MODELLED_HISTORICAL_DOMESTIC_REFERENCE"
    : "ACTUAL_CONFIGURED_DOMESTIC_REFERENCE";

  const spot24 = asPositiveNumberOrNull(row.price_gram_24k);
  const spot22 = asPositiveNumberOrNull(row.price_gram_22k) ?? derivePurityFrom24k(spot24, 22, 4);
  const spot20 = asPositiveNumberOrNull(row.price_gram_20k) ?? derivePurityFrom24k(spot24, 20, 4);
  const spot18 = asPositiveNumberOrNull(row.price_gram_18k) ?? derivePurityFrom24k(spot24, 18, 4);
  const spot14 = asPositiveNumberOrNull(row.price_gram_14k) ?? derivePurityFrom24k(spot24, 14, 4);
  const spot999 = asPositiveNumberOrNull(row.price_gram_999) ?? spot24;

  const internationalSpot: GoldRatePerGramSet = {
    price_gram_24k: spot24,
    price_gram_22k: spot22,
    price_gram_20k: spot20,
    price_gram_18k: spot18,
    price_gram_14k: spot14,
    price_gram_999: spot999,
    currency: "INR",
    unit: "INR_PER_GRAM"
  };

  const dom24 = applyDomesticGoldMultiplier(spot24, config.combinedMultiplierDecimal, 4);
  const dom22 = applyDomesticGoldMultiplier(spot22, config.combinedMultiplierDecimal, 4) ?? derivePurityFrom24k(dom24, 22, 4);
  const dom20 = applyDomesticGoldMultiplier(spot20, config.combinedMultiplierDecimal, 4) ?? derivePurityFrom24k(dom24, 20, 4);
  const dom18 = applyDomesticGoldMultiplier(spot18, config.combinedMultiplierDecimal, 4) ?? derivePurityFrom24k(dom24, 18, 4);
  const dom14 = applyDomesticGoldMultiplier(spot14, config.combinedMultiplierDecimal, 4) ?? derivePurityFrom24k(dom24, 14, 4);
  const dom999 = applyDomesticGoldMultiplier(spot999, config.combinedMultiplierDecimal, 4) ?? dom24;

  const indiaDomesticReference: IndiaDomesticReferenceSet = {
    price_gram_24k: dom24,
    price_gram_22k: dom22,
    price_gram_20k: dom20,
    price_gram_18k: dom18,
    price_gram_14k: dom14,
    price_gram_999: dom999,
    display_price_gram_24k: roundCurrency2dp(dom24),
    display_price_gram_22k: roundCurrency2dp(dom22),
    display_price_gram_20k: roundCurrency2dp(dom20),
    display_price_gram_18k: roundCurrency2dp(dom18),
    display_price_gram_14k: roundCurrency2dp(dom14),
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
    price_gram_24k: exposeDomesticAtTopLevel ? dom24 : spot24,
    price_gram_22k: exposeDomesticAtTopLevel ? dom22 : spot22,
    price_gram_20k: exposeDomesticAtTopLevel ? dom20 : spot20,
    price_gram_18k: exposeDomesticAtTopLevel ? dom18 : spot18,
    price_gram_14k: exposeDomesticAtTopLevel ? dom14 : spot14,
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
