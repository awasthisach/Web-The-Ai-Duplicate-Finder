import type { DriveFile } from '../types';
import { DEMO_FILE_IDS } from './demoData';

export type MoveAuthGuardResult =
  | { allowed: true; mode: 'drive' | 'local' }
  | { allowed: false; reason: 'auth_required' | 'auth_expired'; message: string };

/**
 * Ensures real Google Drive files are NEVER moved in local/demo mode when no valid
 * OAuth access token is present. Demo files (DEMO_FILE_IDS, which carry
 * isGoogleDriveItem: true in demoData.ts) and local-only files remain allowed without auth.
 */
export function checkMoveAuthGuard(opts: {
  targets: Array<Pick<DriveFile, 'id' | 'isGoogleDriveItem'>>;
  token: string | null;
  hadGoogleSession: boolean;
}): MoveAuthGuardResult {
  const hasDriveTargets = opts.targets.some(
    file => file.isGoogleDriveItem === true && !DEMO_FILE_IDS.has(file.id)
  );
  if (!hasDriveTargets) {
    return { allowed: true, mode: 'local' };
  }
  if (!opts.token) {
    if (opts.hadGoogleSession) {
      return {
        allowed: false,
        reason: 'auth_expired',
        message: 'Sign in expired. Please reconnect Google Drive to move Drive files.',
      };
    }
    return {
      allowed: false,
      reason: 'auth_required',
      message: 'Please sign in to Google Drive to move Drive files. Local state was not changed.',
    };
  }
  return { allowed: true, mode: 'drive' };
}

export interface MergeStateResult<T> {
  merged: T[];
  hasConflict: boolean;
  conflictedIds: string[];
}

/**
 * Pure 3-way merge for ID-keyed state arrays (`files`, `folders`).
 * - Non-overlapping edits/additions/deletions from both tabs are preserved.
 * - True same-item conflicts keep the newer committed remote entry and report
 *   `hasConflict: true` so the caller refuses to overwrite and prompts reload.
 */
export function mergeStateListsById<T extends { id: string }>(
  base: T[],
  local: T[],
  remote: T[]
): MergeStateResult<T> {
  const baseById = new Map(base.map(item => [item.id, item]));
  const localById = new Map(local.map(item => [item.id, item]));
  const remoteById = new Map(remote.map(item => [item.id, item]));

  const orderedIds: string[] = [];
  const seen = new Set<string>();
  for (const list of [remote, local, base]) {
    for (const item of list) {
      if (!seen.has(item.id)) {
        seen.add(item.id);
        orderedIds.push(item.id);
      }
    }
  }

  const merged: T[] = [];
  const conflictedIds: string[] = [];

  for (const id of orderedIds) {
    const b = baseById.get(id);
    const l = localById.get(id);
    const r = remoteById.get(id);
    const bJson = b !== undefined ? JSON.stringify(b) : null;
    const lJson = l !== undefined ? JSON.stringify(l) : null;
    const rJson = r !== undefined ? JSON.stringify(r) : null;

    if (lJson === rJson) {
      if (r !== undefined) merged.push(r);
      continue;
    }

    const localChanged = lJson !== bJson;
    const remoteChanged = rJson !== bJson;

    if (localChanged && !remoteChanged) {
      if (l !== undefined) merged.push(l);
      continue;
    }

    if (remoteChanged && !localChanged) {
      if (r !== undefined) merged.push(r);
      continue;
    }

    // Both sides changed this exact ID differently -> keep committed remote and flag conflict.
    conflictedIds.push(id);
    if (r !== undefined) {
      merged.push(r);
    } else if (l !== undefined) {
      merged.push(l);
    }
  }

  return {
    merged,
    hasConflict: conflictedIds.length > 0,
    conflictedIds,
  };
}

/**
 * Coordinates an offline Drive blob write with sign-out so a late-committing
 * IndexedDB transaction cannot leave private Drive bytes behind after sign-out.
 * Returns true only if the write committed under the still-active session.
 */
export async function commitOfflineBlobIfSessionCurrent(opts: {
  fileId: string;
  blob: Blob;
  sessionGeneration: number;
  getCurrentSessionGeneration: () => number;
  isAborted: () => boolean;
  inFlightWrites: Map<string, Promise<unknown>>;
  saveBlob: (fileId: string, blob: Blob) => Promise<void>;
  removeBlob: (fileId: string) => Promise<void>;
}): Promise<boolean> {
  if (opts.getCurrentSessionGeneration() !== opts.sessionGeneration || opts.isAborted()) {
    return false;
  }

  const writePromise = opts.saveBlob(opts.fileId, opts.blob);
  opts.inFlightWrites.set(opts.fileId, writePromise);
  try {
    await writePromise;
    if (opts.getCurrentSessionGeneration() !== opts.sessionGeneration || opts.isAborted()) {
      await opts.removeBlob(opts.fileId).catch(() => undefined);
      return false;
    }
    return true;
  } finally {
    if (opts.inFlightWrites.get(opts.fileId) === writePromise) {
      opts.inFlightWrites.delete(opts.fileId);
    }
  }
}

/**
 * Waits for any in-flight Drive offline blob writes to settle, then purges
 * both known Drive file IDs and every file ID that had an in-flight write.
 */
export async function clearDriveOfflineCacheOnSignOut(opts: {
  driveFileIds: string[];
  inFlightWrites: Map<string, Promise<unknown>>;
  removeBlobs: (fileIds: string[]) => Promise<void>;
}): Promise<void> {
  const idsToClear = new Set<string>(opts.driveFileIds);
  const pendingWrites = Array.from(opts.inFlightWrites.entries());
  for (const [fileId] of pendingWrites) {
    idsToClear.add(fileId);
  }
  if (pendingWrites.length > 0) {
    await Promise.allSettled(pendingWrites.map(([, promise]) => promise));
  }
  if (idsToClear.size > 0) {
    await opts.removeBlobs(Array.from(idsToClear));
  }
}
