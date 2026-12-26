export interface RetryAfterParseOptions {
  now: number;
  fallbackMs: number;
  minMs: number;
  maxMs: number;
}

export function parseRetryAfterMs(
  rawHeader: string | null | undefined,
  options: RetryAfterParseOptions,
): number {
  const { now, fallbackMs, minMs, maxMs } = options;
  const header = rawHeader?.trim();
  if (!header) return fallbackMs;

  let delay: number;
  if (/^\d+$/.test(header)) {
    delay = Number(header) * 1_000;
  } else {
    // Date.parse también acepta números con signo y fechas parciales ajenas a HTTP.
    if (!/^(Mon|Tue|Wed|Thu|Fri|Sat|Sun).*\d{2}:\d{2}:\d{2}/i.test(header)) return fallbackMs;
    delay = Date.parse(header) - now;
    if (!Number.isFinite(delay) || delay <= 0) return fallbackMs;
  }

  return Math.min(maxMs, Math.max(minMs, delay));
}
