/** Shared pure UI/modal/toast/scanner helpers for deterministic unit testing. */

export function canDismissModal(isBusy: boolean): boolean {
  return !isBusy;
}

export interface AuthErrorClassification {
  isUnauthorizedDomain: boolean;
  isPopupBlocked: boolean;
  isPopupClosed: boolean;
}

/**
 * Classifies auth errors strictly by explicit Firebase/GIS error codes —
 * never by broad substrings such as "origin", "mismatch", "popup", or "blocked".
 */
export function classifyAuthError(errorMessage: string): AuthErrorClassification {
  const msg = errorMessage || '';
  return {
    isUnauthorizedDomain: /\bauth\/unauthorized-domain\b/i.test(msg),
    isPopupBlocked: /\bauth\/popup-blocked\b/i.test(msg),
    isPopupClosed: /\bauth\/popup-closed-by-user\b/i.test(msg),
  };
}

/** Builds a deterministic ID from file path, size, and lastModified (no Date.now()). */
export function buildStableDeviceFileId(
  source: string,
  filePath: string,
  size: number,
  lastModified: number
): string {
  const input = `${source}\0${filePath}\0${size}\0${lastModified}`;
  let hash = 0x811c9dc5;
  for (let i = 0; i < input.length; i++) {
    hash ^= input.charCodeAt(i);
    hash = Math.imul(hash, 0x01000193);
  }
  return `scanned-${source}-${(hash >>> 0).toString(16).padStart(8, '0')}`;
}

/**
 * Dispatches a toast update only while mounted, ensuring neither the immediate
 * update nor the auto-dismiss timer mutates state after unmount.
 */
export function dispatchMountedToast(
  msg: string,
  mountedRef: { current: boolean },
  timerRef: { current: ReturnType<typeof setTimeout> | null },
  setNotification: (value: string | ((prev: string | null) => string | null)) => void,
  durationMs: number = 4500
): void {
  if (!mountedRef.current) return;
  setNotification(msg);
  if (timerRef.current) clearTimeout(timerRef.current);
  timerRef.current = setTimeout(() => {
    if (!mountedRef.current) return;
    setNotification(prev => (prev === msg ? null : prev));
  }, durationMs);
}
