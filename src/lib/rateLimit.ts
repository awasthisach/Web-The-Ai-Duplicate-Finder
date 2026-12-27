/** Google Drive / API rate-limit helpers: exponential backoff + jitter + Retry-After. */

const RATE_LIMIT_REASONS = new Set([
  'rateLimitExceeded',
  'userRateLimitExceeded',
  'dailyLimitExceeded',
  'sharingRateLimitExceeded',
]);

export function isRateLimitStatus(status: number): boolean {
  return status === 429;
}

async function isRetryableRateLimitResponse(response: Response): Promise<boolean> {
  if (response.status === 429) return true;
  if (response.status !== 403) return false;
  if (response.headers.has('Retry-After')) return true;

  try {
    const body = await response.clone().json();
    const reasons: string[] = body?.error?.errors?.map((item: { reason?: string }) => item.reason || '') || [];
    return reasons.some(reason => RATE_LIMIT_REASONS.has(reason));
  } catch {
    return false;
  }
}

function isSafeToRetry(method?: string): boolean {
  return ['GET', 'HEAD', 'OPTIONS'].includes((method || 'GET').toUpperCase());
}

function getRetryAfterMs(value: string | null): number | null {
  if (!value) return null;
  const seconds = Number(value);
  if (Number.isFinite(seconds) && seconds >= 0) return seconds * 1000;
  const date = Date.parse(value);
  return Number.isNaN(date) ? null : Math.max(0, date - Date.now());
}

export async function sleep(ms: number, signal?: AbortSignal): Promise<void> {
  if (signal?.aborted) {
    throw new DOMException('The operation was aborted.', 'AbortError');
  }
  return new Promise((resolve, reject) => {
    const onAbort = () => {
      clearTimeout(timer);
      reject(new DOMException('The operation was aborted.', 'AbortError'));
    };
    const timer = setTimeout(() => {
      signal?.removeEventListener('abort', onAbort);
      resolve();
    }, ms);
    signal?.addEventListener('abort', onAbort, { once: true });
  });
}

export type BackoffOpts = {
  maxRetries?: number;
  baseMs?: number;
  label?: string;
  /** Soft timeout per attempt (ms). Does not replace AbortSignal. */
  timeoutMs?: number;
};

/**
 * Retries rate-limited responses and transient network errors only for
 * idempotent read methods. Mutating requests are never replayed automatically.
 * Pass AbortSignal via init.signal — aborted requests are not retried.
 */
export async function fetchWithBackoff(
  input: RequestInfo | URL,
  init?: RequestInit,
  opts: BackoffOpts = {}
): Promise<Response> {
  const maxRetries = opts.maxRetries ?? 5;
  const baseMs = opts.baseMs ?? 500;
  const requestMethod = init?.method ?? (typeof Request !== 'undefined' && input instanceof Request ? input.method : 'GET');
  const retrySafe = isSafeToRetry(requestMethod);
  let last: Response | null = null;

  for (let attempt = 0; attempt <= maxRetries; attempt++) {
    if (init?.signal?.aborted) {
      throw new DOMException('The operation was aborted.', 'AbortError');
    }

    let attemptInit = init;
    let timeoutId: ReturnType<typeof setTimeout> | undefined;
    let parentAbortHandler: (() => void) | undefined;
    if (opts.timeoutMs && opts.timeoutMs > 0) {
      const ctrl = new AbortController();
      const parent = init?.signal;
      if (parent) {
        if (parent.aborted) throw new DOMException('The operation was aborted.', 'AbortError');
        parentAbortHandler = () => ctrl.abort();
        parent.addEventListener('abort', parentAbortHandler, { once: true });
      }
      timeoutId = setTimeout(() => ctrl.abort(), opts.timeoutMs);
      attemptInit = { ...init, signal: ctrl.signal };
    }

    try {
      const res = await fetch(input, attemptInit);
      last = res;
      if (res.ok || !retrySafe || attempt === maxRetries || !(await isRetryableRateLimitResponse(res))) {
        return res;
      }

      const retryAfterMs = getRetryAfterMs(res.headers.get('Retry-After'));
      let waitMs = baseMs * Math.pow(2, attempt);
      if (retryAfterMs !== null) {
        waitMs = Math.max(waitMs, retryAfterMs);
      } else {
        waitMs = Math.round(waitMs * (0.75 + Math.random() * 0.5));
      }
      waitMs = Math.min(waitMs, 60_000);
      console.warn(
        `[rateLimit] ${opts.label || 'Drive API'} ${res.status}, retry ${attempt + 1}/${maxRetries} in ${waitMs}ms`
      );
      await sleep(waitMs, init?.signal ?? undefined);
    } catch (err: any) {
      if (init?.signal?.aborted || err?.name === 'AbortError') {
        throw err;
      }
      if (!retrySafe || attempt >= maxRetries) {
        console.warn(`[rateLimit] ${opts.label || 'Fetch'} network retries exhausted: ${err?.message || err}`);
        throw err;
      }
      let waitMs = baseMs * Math.pow(2, attempt);
      waitMs = Math.round(waitMs * (0.75 + Math.random() * 0.5));
      waitMs = Math.min(waitMs, 30_000);
      console.warn(
        `[rateLimit] ${opts.label || 'Fetch'} transient network error (${err?.message || err}), retry ${attempt + 1}/${maxRetries} in ${waitMs}ms`
      );
      await sleep(waitMs, init?.signal ?? undefined);
    } finally {
      if (timeoutId) clearTimeout(timeoutId);
      if (parentAbortHandler && init?.signal) {
        init.signal.removeEventListener('abort', parentAbortHandler);
      }
    }
  }
  return last!;
}
