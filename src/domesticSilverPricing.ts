import { isValidIsoDate } from "./dateChunks.ts";

/**
 * IBJA (India Bullion and Jewellers Association) Silver 999 Domestic Benchmark &
 * Shared Daily Price Movement Engine (Gold & Silver).
 *
 * VERIFIED DATA SOURCE STATUS:
 * - Neither https://ibja.co/ nor https://www.ibjarates.com/ provides a free, authorized public JSON API.
 * - Official IBJA Silver 999 AM/PM rates are distributed via paid/authorized subscription feeds
 *   (e.g., official IBJA API / authorized portal indiagoldratesapi.com).
 * - This Worker NEVER scrapes ibjarates.com, NEVER invents an API endpoint, and NEVER labels
 *   GoldAPI international spot Silver as IBJA domestic benchmark data.
 * - Until an authorized IBJA feed is configured (via optional IBJA_SILVER_API_URL + IBJA_API_KEY secret
 *   and/or verified rows in `ibja_silver_daily_rates`), Silver responses clearly report
 *   `ibja_status: "UNAVAILABLE_NO_AUTHORIZED_SOURCE"` and keep GoldAPI spot unchanged.
 *
 * CONVERSION:
 *   Silver rate per gram (INR) = IBJA Silver 999 rate per kg (INR) / 1000
 *   Example: ₹147,800 / kg -> ₹147.80 / g
 *   No Gold BCD/AIDC/1.23% multiplier, GST, making charges, or retail premiums are applied.
 */

export type IbjaSession = "AM" | "PM";
export type RateSession = IbjaSession | "DAILY_10AM_IST";
export type DailyMovementDirection = "UP" | "DOWN" | "UNCHANGED";

export interface IbjaSilverRawRecord {
  business_date: string; // YYYY-MM-DD
  session: IbjaSession;
  rate_per_kg_inr: number;
  currency: "INR";
  rate_per_gram_999?: number | null;
  source?: string;
  pricing_basis?: string;
  captured_timestamp_ms?: number;
}

export interface IbjaSilverDomesticSnapshot {
  metal_type: "SILVER";
  business_date: string;
  snapshot_date_ist: string;
  rate_date: string;
  session: IbjaSession;
  currency: "INR";
  purity: "999";
  rate_per_kg_inr: number;
  rate_per_gram_999: number;
  display_rate_per_gram_999: number;
  unit_basis: "INR_PER_GRAM_FROM_IBJA_KG";
  pricing_basis: "IBJA_SILVER_999_DOMESTIC_REFERENCE";
  source: string;
  captured_timestamp_ms: number;
  domestic_adjustment_applied: true;
  gold_multiplier_applied: false;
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

export const IBJA_SILVER_PRICING_BASIS = "IBJA_SILVER_999_DOMESTIC_REFERENCE";
export const IBJA_SILVER_UNAVAILABLE_STATUS = "UNAVAILABLE_NO_AUTHORIZED_SOURCE";
export const IBJA_SILVER_UNAVAILABLE_MESSAGE =
  "Official IBJA Silver 999 requires an authorized subscription API (no free public API exists). GoldAPI international spot is kept separate and is not labelled as IBJA.";

const DECIMAL_RE = /^\d+(?:\.\d+)?$/;

function parsePositiveDecimalToScaled(raw: string, scaleDecimals = 8): bigint | null {
  const s = raw.trim();
  if (!DECIMAL_RE.test(s)) return null;
  const [intPart, fracPart = ""] = s.split(".");
  if (fracPart.length > scaleDecimals) return null;
  return BigInt(intPart) * 10n ** BigInt(scaleDecimals) + BigInt(fracPart.padEnd(scaleDecimals, "0"));
}

function formatScaledFixed(value: bigint, scaleDecimals: number, outDecimals: number): string {
  const isNeg = value < 0n;
  const abs = isNeg ? -value : value;
  const factor = 10n ** BigInt(scaleDecimals);
  const intPart = abs / factor;
  const fullFrac = (abs % factor).toString().padStart(scaleDecimals, "0");
  let kept = fullFrac.slice(0, outDecimals);
  if (outDecimals < scaleDecimals && fullFrac.charAt(outDecimals) >= "5") {
    const bumped = BigInt(intPart.toString() + kept) + 1n;
    const bumpedStr = bumped.toString().padStart(outDecimals + 1, "0");
    const bInt = bumpedStr.slice(0, bumpedStr.length - outDecimals);
    const bFrac = bumpedStr.slice(bumpedStr.length - outDecimals);
    return `${isNeg ? "-" : ""}${bInt}.${bFrac}`;
  }
  return `${isNeg ? "-" : ""}${intPart.toString()}.${kept}`;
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
 * Converts a validated IBJA Silver 999 INR-per-kg rate to INR-per-gram using exact BigInt math.
 * Example: 147800 -> 147.80
 * Strictly independent of Gold BCD/AIDC/1.23% multiplier, GST, making charges, or premiums.
 */
export function convertIbjaSilverKgToGram(
  ratePerKgInr: number | null | undefined,
  outDecimals = 4
): number | null {
  if (ratePerKgInr == null || !Number.isFinite(ratePerKgInr) || ratePerKgInr <= 0) {
    return null;
  }
  const normalized = ratePerKgInr.toFixed(6).replace(/\.?0+$/, "");
  const scaledKg = parsePositiveDecimalToScaled(normalized, 6);
  if (scaledKg === null || scaledKg <= 0n) return null;
  // Divide by 1000 == shift decimal left by 3 (scale 6 -> scale 9)
  return Number(formatScaledFixed(scaledKg, 9, outDecimals));
}

export function normalizeIbjaSilverRecord(raw: IbjaSilverRawRecord): IbjaSilverDomesticSnapshot | null {
  const currency = String(raw.currency ?? "").trim().toUpperCase();
  if (currency !== "INR") return null;

  const businessDate = String(raw.business_date ?? "").trim();
  if (!isValidIsoDate(businessDate)) return null;

  const sessionUpper = String(raw.session ?? "").trim().toUpperCase();
  if (sessionUpper !== "AM" && sessionUpper !== "PM") return null;
  const session: IbjaSession = sessionUpper;

  const ratePerKg = Number(raw.rate_per_kg_inr);
  if (!Number.isFinite(ratePerKg) || ratePerKg <= 0) return null;

  const ratePerGram = convertIbjaSilverKgToGram(ratePerKg, 4);
  const displayPerGram = convertIbjaSilverKgToGram(ratePerKg, 2);
  if (ratePerGram === null || displayPerGram === null) return null;

  return {
    metal_type: "SILVER",
    business_date: businessDate,
    snapshot_date_ist: businessDate,
    rate_date: businessDate,
    session,
    currency: "INR",
    purity: "999",
    rate_per_kg_inr: ratePerKg,
    rate_per_gram_999: ratePerGram,
    display_rate_per_gram_999: displayPerGram,
    unit_basis: "INR_PER_GRAM_FROM_IBJA_KG",
    pricing_basis: IBJA_SILVER_PRICING_BASIS,
    source: String(raw.source || "ibja_authorized_api"),
    captured_timestamp_ms: Number(raw.captured_timestamp_ms ?? 0),
    domestic_adjustment_applied: true,
    gold_multiplier_applied: false
  };
}

/**
 * Selects the latest valid IBJA Silver 999 snapshot preferring PM over AM on the latest business day.
 * Falls back to AM only when PM is unavailable for that business day.
 */
export function selectPreferredIbjaSession(
  records: IbjaSilverDomesticSnapshot[]
): IbjaSilverDomesticSnapshot | null {
  if (records.length === 0) return null;
  const valid = records.filter((r) => isValidIsoDate(r.business_date) && r.rate_per_gram_999 > 0);
  if (valid.length === 0) return null;
  valid.sort((a, b) => {
    const dateCmp = b.business_date.localeCompare(a.business_date);
    if (dateCmp !== 0) return dateCmp;
    // Prefer PM over AM on the same business date
    if (a.session === b.session) return 0;
    return a.session === "PM" ? -1 : 1;
  });
  return valid[0];
}

/**
 * Finds the latest previous business-day IBJA Silver 999 snapshot matching the EXACT same session
 * (PM-to-PM or AM-to-AM). Naturally handles weekends and holidays. Never mixes AM and PM.
 */
export function findPreviousSameSessionIbjaSnapshot(
  records: IbjaSilverDomesticSnapshot[],
  current: IbjaSilverDomesticSnapshot
): IbjaSilverDomesticSnapshot | null {
  const candidates = records.filter(
    (r) =>
      r.business_date < current.business_date &&
      r.session === current.session &&
      r.pricing_basis === current.pricing_basis &&
      r.rate_per_gram_999 > 0
  );
  if (candidates.length === 0) return null;
  candidates.sort((a, b) => b.business_date.localeCompare(a.business_date));
  return candidates[0];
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
 * - Same metal_type and purity
 * - Same domestic pricing_basis (never compares international spot vs domestic, or actual vs modelled)
 * - Same session (PM-to-PM, AM-to-AM, or DAILY_10AM_IST-to-DAILY_10AM_IST — never mixes sessions)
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

  // Compare at 2dp retail domestic precision (matching displayed values) to avoid ₹0.01 rounding mismatches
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
