import { VAULT_AUTO_LOCK_MS } from './vaultCrypto';

export interface VaultAutoLockController {
  reset: () => void;
  stop: () => void;
}

/**
 * Schedules a single inactivity timeout that locks the Privacy Vault and invokes
 * `onLock` after `timeoutMs` (defaults to 5 minutes) without user activity.
 */
export function startVaultAutoLockTimer(
  onLock: () => void,
  timeoutMs: number = VAULT_AUTO_LOCK_MS
): VaultAutoLockController {
  let timer: ReturnType<typeof setTimeout> | null = setTimeout(onLock, timeoutMs);

  const stop = () => {
    if (timer !== null) {
      clearTimeout(timer);
      timer = null;
    }
  };

  const reset = () => {
    stop();
    timer = setTimeout(onLock, timeoutMs);
  };

  return { reset, stop };
}
