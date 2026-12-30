import { DriveFile } from '../types';

export interface MoveAuthGuardResult {
  allowed: boolean;
  message?: string;
}

/**
 * Blocks moving real Google Drive files when no valid OAuth token is present,
 * preventing fallback into local-only/demo mode with misleading Undo history.
 * Local-only and demo sample files remain movable locally.
 */
export function checkSignedOutDriveMoveGuard(
  targets: Array<Pick<DriveFile, 'id' | 'isGoogleDriveItem'>>,
  token: string | null | undefined,
  demoFileIds: ReadonlySet<string>
): MoveAuthGuardResult {
  const hasRealDriveFile = targets.some(
    file => file.isGoogleDriveItem === true && !demoFileIds.has(file.id)
  );
  if (hasRealDriveFile && !token) {
    return {
      allowed: false,
      message: 'Sign in to Google Drive to move these files.',
    };
  }
  return { allowed: true };
}

/**
 * Fail-closed mid-download revision check: if the pre-download GET returned a
 * `modifiedTime`, the post-download GET must also return the exact same value.
 */
export function assertRemoteModifiedTimeUnchanged(
  beforeModifiedTime: string | undefined,
  afterModifiedTime: string | undefined,
  errorMessage: string
): void {
  if (!beforeModifiedTime) return;
  if (!afterModifiedTime || beforeModifiedTime !== afterModifiedTime) {
    throw new Error(errorMessage);
  }
}

export async function commitOfflineBlobIfSessionCurrent(opts: {
  fileId: string;
  blob: Blob;
  capturedSessionGen: number;
  getCurrentSessionGen: () => number;
  saveBlob: (fileId: string, blob: Blob) => Promise<void>;
  removeBlob: (fileId: string) => Promise<void>;
}): Promise<void> {
  if (opts.getCurrentSessionGen() !== opts.capturedSessionGen) {
    throw new DOMException('Offline pin cancelled due to sign-out.', 'AbortError');
  }
  await opts.saveBlob(opts.fileId, opts.blob);
  if (opts.getCurrentSessionGen() !== opts.capturedSessionGen) {
    await opts.removeBlob(opts.fileId).catch(() => {});
    throw new DOMException('Offline pin discarded due to sign-out.', 'AbortError');
  }
}

export async function clearDriveOfflineCacheOnSignOut(opts: {
  driveFileIds: string[];
  inFlightPins: ReadonlyMap<string, Promise<unknown>>;
  removeBlobs: (fileIds: string[]) => Promise<void>;
  timeoutMs?: number;
}): Promise<void> {
  const pending = Array.from(opts.inFlightPins.values());
  const allIds = Array.from(new Set([...opts.driveFileIds, ...opts.inFlightPins.keys()]));
  if (pending.length > 0) {
    const timeoutMs = opts.timeoutMs ?? 5000;
    let timer: ReturnType<typeof setTimeout> | undefined;
    try {
      await Promise.race([
        Promise.allSettled(pending),
        new Promise<void>(resolve => {
          timer = setTimeout(resolve, timeoutMs);
        }),
      ]);
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  if (allIds.length > 0) {
    await opts.removeBlobs(allIds);
  }
}
