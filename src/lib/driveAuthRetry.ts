export interface AuthRetryOptions {
  isAuthError: (err: unknown) => boolean;
  refreshToken: () => Promise<string | null>;
  onTokenRefreshed?: (token: string) => void;
  onAuthExpired?: (err: unknown) => void;
  shouldContinue?: () => boolean;
}

/**
 * Runs a Drive operation with at most one silent token refresh and one retry
 * on HTTP 401. Never retries with the original stale token and never loops.
 */
export async function runWithSingleAuthRetry<T>(
  initialToken: string,
  operation: (token: string) => Promise<T>,
  options: AuthRetryOptions
): Promise<T> {
  try {
    return await operation(initialToken);
  } catch (err) {
    if (!options.isAuthError(err)) {
      throw err;
    }
    if (options.shouldContinue && !options.shouldContinue()) {
      throw err;
    }

    const refreshed = await options.refreshToken();
    if (!refreshed || refreshed === initialToken) {
      options.onAuthExpired?.(err);
      throw err;
    }
    if (options.shouldContinue && !options.shouldContinue()) {
      throw err;
    }

    options.onTokenRefreshed?.(refreshed);
    try {
      return await operation(refreshed);
    } catch (retryErr) {
      if (options.isAuthError(retryErr)) {
        options.onAuthExpired?.(retryErr);
      }
      throw retryErr;
    }
  }
}
