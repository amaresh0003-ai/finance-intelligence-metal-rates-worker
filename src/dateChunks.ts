export interface DateChunk {
  index: number;
  from: string; // YYYY-MM-DD inclusive
  to: string;   // YYYY-MM-DD inclusive
  inclusiveDays: number;
}

const ISO_DATE_RE = /^\d{4}-\d{2}-\d{2}$/;
const MS_PER_DAY = 86_400_000;

export function parseIsoDateUtcMs(dateStr: string): number {
  if (!ISO_DATE_RE.test(dateStr)) {
    throw new Error(`Invalid ISO date format: "${dateStr}"`);
  }
  const [yStr, mStr, dStr] = dateStr.split("-");
  const y = Number(yStr);
  const m = Number(mStr);
  const d = Number(dStr);
  const ms = Date.UTC(y, m - 1, d);
  const check = new Date(ms);
  if (
    check.getUTCFullYear() !== y ||
    check.getUTCMonth() + 1 !== m ||
    check.getUTCDate() !== d
  ) {
    throw new Error(`Non-existent calendar date: "${dateStr}"`);
  }
  return ms;
}

export function isValidIsoDate(dateStr: string): boolean {
  try {
    parseIsoDateUtcMs(dateStr);
    return true;
  } catch {
    return false;
  }
}

export function formatUtcDateMs(ms: number): string {
  const d = new Date(ms);
  const y = d.getUTCFullYear();
  const m = String(d.getUTCMonth() + 1).padStart(2, "0");
  const day = String(d.getUTCDate()).padStart(2, "0");
  return `${y}-${m}-${day}`;
}

export function addDaysIso(dateStr: string, deltaDays: number): string {
  const base = parseIsoDateUtcMs(dateStr);
  return formatUtcDateMs(base + deltaDays * MS_PER_DAY);
}

export function diffInclusiveDays(fromDate: string, toDate: string): number {
  const startMs = parseIsoDateUtcMs(fromDate);
  const endMs = parseIsoDateUtcMs(toDate);
  if (endMs < startMs) return 0;
  return Math.round((endMs - startMs) / MS_PER_DAY) + 1;
}

/**
 * Splits [startDate, endDate] into sequential, non-overlapping inclusive date chunks
 * each containing at most [maxInclusiveDays] calendar days (GoldAPI hard cap: 90).
 */
export function buildHistoricalChunks(
  startDate: string,
  endDate: string,
  maxInclusiveDays = 90
): DateChunk[] {
  if (!Number.isInteger(maxInclusiveDays) || maxInclusiveDays < 1 || maxInclusiveDays > 90) {
    throw new Error(`maxInclusiveDays must be between 1 and 90 (got ${maxInclusiveDays})`);
  }
  const startMs = parseIsoDateUtcMs(startDate);
  const endMs = parseIsoDateUtcMs(endDate);
  if (endMs < startMs) {
    return [];
  }

  const chunks: DateChunk[] = [];
  let cursorMs = startMs;
  let index = 0;
  while (cursorMs <= endMs) {
    const maxChunkEndMs = cursorMs + (maxInclusiveDays - 1) * MS_PER_DAY;
    const chunkEndMs = Math.min(maxChunkEndMs, endMs);
    const inclusiveDays = Math.round((chunkEndMs - cursorMs) / MS_PER_DAY) + 1;
    chunks.push({
      index,
      from: formatUtcDateMs(cursorMs),
      to: formatUtcDateMs(chunkEndMs),
      inclusiveDays
    });
    cursorMs = chunkEndMs + MS_PER_DAY;
    index += 1;
  }
  return chunks;
}

export function getIstDateParts(now: Date = new Date()): {
  dateIst: string;
  yearMonthIst: string;
  dayOfMonthIst: number;
  daysInMonthIst: number;
} {
  // Asia/Kolkata is fixed UTC+05:30 (no DST)
  const istMs = now.getTime() + 5.5 * 60 * 60 * 1000;
  const ist = new Date(istMs);
  const y = ist.getUTCFullYear();
  const mIdx = ist.getUTCMonth();
  const m = String(mIdx + 1).padStart(2, "0");
  const day = ist.getUTCDate();
  const d = String(day).padStart(2, "0");
  const daysInMonthIst = new Date(Date.UTC(y, mIdx + 1, 0)).getUTCDate();
  return {
    dateIst: `${y}-${m}-${d}`,
    yearMonthIst: `${y}-${m}`,
    dayOfMonthIst: day,
    daysInMonthIst
  };
}

export function getYesterdayIstDate(now: Date = new Date()): string {
  const { dateIst } = getIstDateParts(now);
  return addDaysIso(dateIst, -1);
}
