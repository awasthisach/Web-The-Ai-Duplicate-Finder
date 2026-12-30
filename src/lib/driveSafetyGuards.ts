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
