function parseDurationMs(s: string): number {
  if (!s) return 0;
  const matches = [...s.matchAll(/(\d+(?:\.\d+)?)(ms|s|m)/g)];
  if (matches.length === 0) {
    const n = Number(s);
    return Number.isFinite(n) && n > 0 ? n * 1000 : 0;
  }
  let total = 0;
  for (const m of matches) {
    const num = parseFloat(m[1]!);
    if (m[2] === 'ms') total += num;
    else if (m[2] === 's') total += num * 1000;
    else if (m[2] === 'm') total += num * 60 * 1000;
  }
  return total;
}

/** x-ratelimit-reset-tokens is the exact time left until the TPM limit clears, so it is read before retry-after. 0 means the caller uses backoff. */
export function openaiWaitMs(res: Response): number {
  const resetMs = parseDurationMs(res.headers.get('x-ratelimit-reset-tokens') || '');
  if (resetMs > 0) return resetMs + 1000;  // 1s safety buffer
  const raMs = parseDurationMs(res.headers.get('retry-after') || '');
  if (raMs > 0) return raMs + 1000;
  return 0;
}

export function isRetryableStatus(s: number): boolean {
  return s === 429 || s === 502 || s === 503 || s === 504;
}

/** The default cap of 60 seconds matches the period in which the TPM limit clears. */
export function fallbackBackoffMs(attempt: number, maxMs = 60000): number {
  return Math.min(maxMs, 1000 * 2 ** attempt);
}

export const DEFAULT_MAX_RETRIES = 8;
