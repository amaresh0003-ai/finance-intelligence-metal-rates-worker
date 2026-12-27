import { isValidIsoDate } from "./dateChunks.ts";

export const TROY_OUNCE_GRAMS_STR = "31.1034768";
export const TROY_OUNCE_GRAMS = 31.1034768;

export type MetalType = "GOLD" | "SILVER";
export type MetalSymbol = "XAU" | "XAG";
export type RateDataType = "DAILY_10AM_IST_SNAPSHOT" | "HISTORICAL_DAILY_REFERENCE";

export interface GoldApiPayload {
  date?: string;
  datetime?: string;
  timestamp?: number;
  metal?: string;
  currency?: string;
  unit?: string;
  price?: number;
  price_gram_24k?: number;
  price_gram_22k?: number;
  price_gram_20k?: number;
  price_gram_18k?: number;
  price_gram_14k?: number;
  price_per_unit?: {
    troy_ounce?: number;
    gram?: number;
    kilogram?: number;
  };
  melt_price_per_gram?: Record<string, number | undefined>;
}

export interface NormalizedRateRow {
  metalType: MetalType;
  currency: "INR";
  rateDate: string;
  dataType: RateDataType;
  source: string;
  unitBasis: "INR_PER_GRAM_PROVIDER" | "INR_PER_GRAM_FROM_TROY_OZ";
  troyOzDivisor: number;
  rawTroyOzPrice: number | null;
  providerTimestampMs: number;
  capturedTimestampMs: number;
  priceGram24k: number | null;
  priceGram22k: number | null;
  priceGram20k: number | null;
  priceGram18k: number | null;
  priceGram14k: number | null;
  priceGram999: number | null;
}

/**
 * Exact BigInt fixed-point decimal scaling to avoid IEEE-754 drift when dividing by
 * 31.1034768 or deriving karat/fineness ratios.
 */
function parseDecimalToScaled(value: number | string, targetScale: number): bigint {
  const raw = typeof value === "number" ? value.toString() : value.trim();
  if (!/^-?\d+(\.\d+)?(e[+-]?\d+)?$/i.test(raw)) {
    throw new Error(`Invalid decimal value: "${raw}"`);
  }
  const lower = raw.toLowerCase();
  const [mantissaPart, expPart] = lower.split("e");
  const exp = expPart ? parseInt(expPart, 10) : 0;
  const negative = mantissaPart.startsWith("-");
  const unsigned = negative ? mantissaPart.slice(1) : mantissaPart;
  const [intPart, fracPart = ""] = unsigned.split(".");
  const digits = (intPart + fracPart).replace(/^0+(?=\d)/, "");
  const effectiveExp = exp - fracPart.length + targetScale;

  let bi = BigInt(digits || "0");
  if (effectiveExp >= 0) {
    bi *= 10n ** BigInt(effectiveExp);
  } else {
    const divisor = 10n ** BigInt(-effectiveExp);
    const half = divisor / 2n;
    const rem = bi % divisor;
    bi = bi / divisor + (rem >= half ? 1n : 0n);
  }
  return negative ? -bi : bi;
}

export function divideDecimal(numerator: number | string, divisor: number | string, resultScale = 4): number {
  const workScale = 12;
  const numScaled = parseDecimalToScaled(numerator, workScale + resultScale);
  const denScaled = parseDecimalToScaled(divisor, workScale);
  if (denScaled <= 0n) {
    throw new Error("Divisor must be positive.");
  }
  const half = denScaled / 2n;
  const quotient = (numScaled + half) / denScaled;
  const factor = 10 ** resultScale;
  return Number(quotient) / factor;
}

export function scaleRatioDecimal(basePerGram: number | string, ratioNum: number | string, ratioDen: number | string, resultScale = 4): number {
  const extraScale = 10;
  const baseScaled = parseDecimalToScaled(basePerGram, resultScale + extraScale);
  const numScaled = parseDecimalToScaled(ratioNum, extraScale);
  const denScaled = parseDecimalToScaled(ratioDen, extraScale);
  if (denScaled <= 0n) {
    throw new Error("Ratio denominator must be positive.");
  }
  const product = baseScaled * numScaled;
  const denom = denScaled * 10n ** BigInt(extraScale);
  const half = denom / 2n;
  const rounded = (product + half) / denom;
  return Number(rounded) / 10 ** resultScale;
}

export function validateFinitePositive(v: unknown): number | null {
  return typeof v === "number" && Number.isFinite(v) && v > 0 ? v : null;
}

export function extractMeltGram(payload: GoldApiPayload, key: string): number | null {
  const melt = payload.melt_price_per_gram;
  if (!melt || typeof melt !== "object") return null;
  return (
    validateFinitePositive(melt[key.toLowerCase()]) ??
    validateFinitePositive(melt[key.toUpperCase()])
  );
}

export function extractIsoDateFromPayload(payload: GoldApiPayload): string | null {
  if (typeof payload.date === "string" && isValidIsoDate(payload.date.trim())) {
    return payload.date.trim();
  }
  if (typeof payload.datetime === "string") {
    const prefix = payload.datetime.trim().slice(0, 10);
    if (isValidIsoDate(prefix)) return prefix;
  }
  if (typeof payload.timestamp === "number" && Number.isFinite(payload.timestamp) && payload.timestamp > 0) {
    const d = new Date(payload.timestamp * 1000);
    const iso = `${d.getUTCFullYear()}-${String(d.getUTCMonth() + 1).padStart(2, "0")}-${String(d.getUTCDate()).padStart(2, "0")}`;
    if (isValidIsoDate(iso)) return iso;
  }
  return null;
}

/**
 * Normalizes a live `/api/price/{symbol}/INR` response or single-date `/api/price/{symbol}/INR/{date}`
 * into per-gram INR values. Supports both v2 (`price_per_unit`, `melt_price_per_gram`) and legacy fields.
 */
export function normalizePricePayload(
  metalType: MetalType,
  expectedSymbol: MetalSymbol,
  data: GoldApiPayload,
  snapshotDate: string,
  options: {
    dataType: RateDataType;
    source: string;
    capturedTimestampMs?: number;
  }
): NormalizedRateRow | null {
  if (!data.currency || data.currency.trim().toUpperCase() !== "INR") return null;
  if (data.metal && data.metal.trim().toUpperCase() !== expectedSymbol) return null;

  const spotOz =
    validateFinitePositive(data.price_per_unit?.troy_ounce) ??
    validateFinitePositive(data.price);

  const directGram =
    (metalType === "GOLD" ? extractMeltGram(data, "24k") : null) ??
    validateFinitePositive(data.price_per_unit?.gram) ??
    validateFinitePositive(data.price_gram_24k);

  const base24Or999 = directGram ?? (spotOz ? divideDecimal(spotOz, TROY_OUNCE_GRAMS_STR, 4) : null);
  if (!base24Or999 || base24Or999 <= 0) return null;

  const unitBasis: "INR_PER_GRAM_PROVIDER" | "INR_PER_GRAM_FROM_TROY_OZ" = directGram
    ? "INR_PER_GRAM_PROVIDER"
    : "INR_PER_GRAM_FROM_TROY_OZ";

  const capturedMs = options.capturedTimestampMs ?? Date.now();
  const providerTsMs =
    typeof data.timestamp === "number" && Number.isFinite(data.timestamp) && data.timestamp > 0
      ? Math.round(data.timestamp * 1000)
      : 0;

  if (metalType === "GOLD") {
    const g22 =
      extractMeltGram(data, "22k") ??
      validateFinitePositive(data.price_gram_22k) ??
      scaleRatioDecimal(base24Or999, 22, 24, 4);
    const g20 =
      extractMeltGram(data, "20k") ??
      validateFinitePositive(data.price_gram_20k) ??
      scaleRatioDecimal(base24Or999, 20, 24, 4);
    const g18 =
      extractMeltGram(data, "18k") ??
      validateFinitePositive(data.price_gram_18k) ??
      scaleRatioDecimal(base24Or999, 18, 24, 4);
    const g14 =
      extractMeltGram(data, "14k") ??
      validateFinitePositive(data.price_gram_14k) ??
      scaleRatioDecimal(base24Or999, 14, 24, 4);

    return {
      metalType: "GOLD",
      currency: "INR",
      rateDate: snapshotDate,
      dataType: options.dataType,
      source: options.source,
      unitBasis,
      troyOzDivisor: TROY_OUNCE_GRAMS,
      rawTroyOzPrice: spotOz,
      providerTimestampMs: providerTsMs || capturedMs,
      capturedTimestampMs: capturedMs,
      priceGram24k: base24Or999,
      priceGram22k: g22,
      priceGram20k: g20,
      priceGram18k: g18,
      priceGram14k: g14,
      priceGram999: base24Or999
    };
  }

  return {
    metalType: "SILVER",
    currency: "INR",
    rateDate: snapshotDate,
    dataType: options.dataType,
    source: options.source,
    unitBasis,
    troyOzDivisor: TROY_OUNCE_GRAMS,
    rawTroyOzPrice: spotOz,
    providerTimestampMs: providerTsMs || capturedMs,
    capturedTimestampMs: capturedMs,
    priceGram24k: null,
    priceGram22k: null,
    priceGram20k: null,
    priceGram18k: null,
    priceGram14k: null,
    priceGram999: base24Or999
  };
}

/**
 * Normalizes a daily item returned from `/api/history/{metal}/INR?from=...&to=...`.
 * Rejects non-INR currency or invalid prices rather than fabricating values.
 */
export function normalizeHistoricalRangeItem(
  metalType: MetalType,
  expectedSymbol: MetalSymbol,
  item: GoldApiPayload,
  capturedTimestampMs = Date.now()
): NormalizedRateRow | null {
  const rateDate = extractIsoDateFromPayload(item);
  if (!rateDate) return null;
  if (!item.currency || item.currency.trim().toUpperCase() !== "INR") return null;
  if (item.metal && item.metal.trim().toUpperCase() !== expectedSymbol) return null;

  return normalizePricePayload(metalType, expectedSymbol, item, rateDate, {
    dataType: "HISTORICAL_DAILY_REFERENCE",
    source: "goldapi_history_range",
    capturedTimestampMs
  });
}

export interface HistoryExtractionResult {
  currencyRejected: boolean;
  detectedCurrency: string | null;
  items: GoldApiPayload[];
}

/**
 * Extracts historical daily entries from GoldAPI `/api/history/{symbol}/INR` payloads.
 * Supports `{ metal, currency, prices: [{ date, price }] }` as well as array/data/history/rates shapes.
 * Strictly rejects responses where currency is non-INR (never silently treats USD as INR).
 */
export function extractHistoryResult(
  rawJson: unknown,
  expectedSymbol?: MetalSymbol
): HistoryExtractionResult {
  if (Array.isArray(rawJson)) {
    const objs = rawJson.filter((x): x is GoldApiPayload => Boolean(x) && typeof x === "object");
    const nonInr = objs.find(
      (x) => typeof x.currency === "string" && x.currency.trim().toUpperCase() !== "INR"
    );
    return {
      currencyRejected: Boolean(nonInr) && objs.every((x) => !x.currency || x.currency.trim().toUpperCase() !== "INR"),
      detectedCurrency: nonInr?.currency ?? null,
      items: objs
    };
  }
  if (rawJson && typeof rawJson === "object") {
    const obj = rawJson as Record<string, unknown>;
    const envCurrency =
      typeof obj.currency === "string" && obj.currency.trim() !== ""
        ? obj.currency.trim().toUpperCase()
        : null;
    const envMetal =
      typeof obj.metal === "string" && obj.metal.trim() !== ""
        ? obj.metal.trim().toUpperCase()
        : null;

    if (envCurrency && envCurrency !== "INR") {
      return { currencyRejected: true, detectedCurrency: envCurrency, items: [] };
    }
    if (expectedSymbol && envMetal && envMetal !== expectedSymbol) {
      return { currencyRejected: false, detectedCurrency: envCurrency, items: [] };
    }

    const candidate = obj.prices ?? obj.data ?? obj.history ?? obj.rates ?? obj.items;
    if (Array.isArray(candidate)) {
      const items = candidate
        .filter((x): x is GoldApiPayload => Boolean(x) && typeof x === "object")
        .map((item) => {
          const itemCurrency =
            typeof item.currency === "string" && item.currency.trim() !== ""
              ? item.currency.trim().toUpperCase()
              : envCurrency;
          const itemMetal =
            typeof item.metal === "string" && item.metal.trim() !== ""
              ? item.metal.trim().toUpperCase()
              : envMetal;
          return {
            ...item,
            ...(itemCurrency ? { currency: itemCurrency } : {}),
            ...(itemMetal ? { metal: itemMetal } : {})
          };
        });
      const nonInr = items.find((x) => x.currency && x.currency.toUpperCase() !== "INR");
      return {
        currencyRejected: Boolean(nonInr) && items.every((x) => !x.currency || x.currency.toUpperCase() !== "INR"),
        detectedCurrency: nonInr?.currency ?? envCurrency,
        items
      };
    }
  }
  return { currencyRejected: false, detectedCurrency: null, items: [] };
}

export function extractHistoryArray(rawJson: unknown): GoldApiPayload[] {
  return extractHistoryResult(rawJson).items;
}

/**
 * Verifies unit consistency between a `/api/history/...` daily entry and the single-date
 * `/api/price/{symbol}/INR/{date}` response during preflight.
 */
export function validatePreflightComparison(
  metalType: MetalType,
  rangeRow: NormalizedRateRow,
  singlePayload: GoldApiPayload
): { ok: boolean; reason: string; ratioDiffPercent: number | null; melt22kMatchesFormula: boolean | null } {
  if (!singlePayload.currency || singlePayload.currency.toUpperCase() !== "INR") {
    return {
      ok: false,
      reason: `Single-date preflight currency mismatch (expected INR, got ${String(singlePayload.currency)})`,
      ratioDiffPercent: null,
      melt22kMatchesFormula: null
    };
  }
  const singleNormalized = normalizePricePayload(
    metalType,
    metalType === "GOLD" ? "XAU" : "XAG",
    singlePayload,
    rangeRow.rateDate,
    { dataType: "HISTORICAL_DAILY_REFERENCE", source: "goldapi_single_date" }
  );
  if (!singleNormalized) {
    return {
      ok: false,
      reason: `Single-date response missing valid ${metalType} INR price on ${rangeRow.rateDate}.`,
      ratioDiffPercent: null,
      melt22kMatchesFormula: null
    };
  }

  const rangeGram = metalType === "GOLD" ? rangeRow.priceGram24k : rangeRow.priceGram999;
  const singleGram = metalType === "GOLD" ? singleNormalized.priceGram24k : singleNormalized.priceGram999;
  if (!rangeGram || !singleGram) {
    return {
      ok: false,
      reason: "Unable to compare per-gram prices (missing normalized rate).",
      ratioDiffPercent: null,
      melt22kMatchesFormula: null
    };
  }

  const diffPct = Math.abs(rangeGram - singleGram) / singleGram * 100;
  // Require normalized prices to be in the same gram scale (never a ~31.1x troy-ounce unit mismatch)
  if (diffPct > 2.0) {
    return {
      ok: false,
      reason: `Unit/price mismatch on ${rangeRow.rateDate}: range=${rangeGram}/g vs single=${singleGram}/g (${diffPct.toFixed(2)}% diff).`,
      ratioDiffPercent: Number(diffPct.toFixed(4)),
      melt22kMatchesFormula: null
    };
  }

  let melt22kMatches: boolean | null = null;
  if (metalType === "GOLD") {
    const provider22 = extractMeltGram(singlePayload, "22k");
    const provider24 = extractMeltGram(singlePayload, "24k") ?? singleGram;
    if (provider22 && provider24) {
      const derived22 = scaleRatioDecimal(provider24, 22, 24, 4);
      const meltDiffPct = Math.abs(provider22 - derived22) / provider22 * 100;
      melt22kMatches = meltDiffPct <= 0.5;
    }
  }

  return {
    ok: true,
    reason: "Normalized gram price and currency verified against single-date GoldAPI response.",
    ratioDiffPercent: Number(diffPct.toFixed(4)),
    melt22kMatchesFormula: melt22kMatches
  };
}
