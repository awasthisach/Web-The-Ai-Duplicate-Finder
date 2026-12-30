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
  hasLocalChangesToPersist: boolean;
}

/**
 * Pure 3-way merge for ID-keyed state arrays (`files`, `folders`).
 * - Non-overlapping edits/additions/deletions from both tabs are preserved.
 * - True same-item conflicts keep the newer committed remote entry and report
 *   `hasConflict: true` so the caller reconciles UI state to the merged result
 *   and informs the user.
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
  let hasLocalChangesToPersist = false;
  let differsFromRemote = false;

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
      hasLocalChangesToPersist = true;
      differsFromRemote = true;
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
      // Remote deleted the item while local modified it; keep local edit and persist it.
      hasLocalChangesToPersist = true;
      differsFromRemote = true;
      merged.push(l);
    }
  }

  return {
    merged: !differsFromRemote ? remote : merged,
    hasConflict: conflictedIds.length > 0,
    conflictedIds,
    hasLocalChangesToPersist,
  };
}

export interface ListPersistCoordinatorOptions<T extends { id: string }> {
  saveIfRevision: (value: T[], expectedRevision: number) => Promise<number>;
  loadWithRevision: () => Promise<{ value: T[] | null; revision: number }>;
  isConflictError: (err: unknown) => boolean;
  /**
   * Brings UI state onto the merged result so stale conflicted state is never paired
   * with a newer revision. If newer local edits arrived during the in-flight merge,
   * `rebasedPending` carries those edits rebased onto `merged` (still keeping remote
   * for conflicted items).
   */
  applyReconciledState: (
    fromSnapshot: T[],
    merged: T[],
    pendingSnapshot: T[] | null,
    rebasedPending: T[] | null
  ) => void;
  onMergedCleanly: () => void;
  onConflict: (conflictedIds: string[], savedNonConflictingChanges: boolean) => void;
  onExhaustedConflicts: () => void;
  onError: (err: unknown) => void;
  maxAttempts?: number;
}

export interface ListPersistCoordinator<T extends { id: string }> {
  setBaseline(value: T[] | null, revision: number): void;
  getRevision(): number;
  getLastPersisted(): T[] | null;
  enqueue(snapshot: T[]): Promise<void>;
  whenIdle(): Promise<void>;
}

/**
 * Serializes IndexedDB persistence for an ID-keyed list (`files` or `folders`) with
 * atomic revision checks, 3-way conflict merging, immediate UI state reconciliation
 * on conflict, and coalesced rebasing so rapid edits made during an in-flight merge
 * are never lost and stale conflicted items are never re-saved with a newer revision.
 */
export function createListPersistCoordinator<T extends { id: string }>(
  opts: ListPersistCoordinatorOptions<T>
): ListPersistCoordinator<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  let lastPersisted: T[] | null = null;
  let revision = 0;
  let exhaustedWarned = false;
  let skipSnapshot: T[] | null = null;
  let pendingSnapshot: T[] | null = null;
  let draining = false;
  let idlePromise: Promise<void> = Promise.resolve();

  const drain = async (initialSnapshot: T[]): Promise<void> => {
    let activeSnapshot: T[] | null = initialSnapshot;
    while (activeSnapshot !== null) {
      if (activeSnapshot === lastPersisted || activeSnapshot === skipSnapshot) {
        activeSnapshot = pendingSnapshot;
        pendingSnapshot = null;
        continue;
      }

      const startingSnapshot = activeSnapshot;
      let expectedRev = revision;
      let baseSnapshot = lastPersisted ?? [];
      let localSnapshot = startingSnapshot;
      let candidate = startingSnapshot;
      let hasLocalToPersist = true;
      let lastRemote: T[] | null = null;
      let lastRemoteRev: number | null = null;
      const allConflictedIds = new Set<string>();
      let persistedThisPass = false;
      let succeeded = false;

      try {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          try {
            const nextRev = await opts.saveIfRevision(candidate, expectedRev);
            revision = nextRev;
            lastPersisted = candidate;
            persistedThisPass = true;
            succeeded = true;
            break;
          } catch (err) {
            if (!opts.isConflictError(err)) {
              throw err;
            }
            const latest = await opts.loadWithRevision();
            const remote = latest.value ?? [];
            const mergeRes = mergeStateListsById(baseSnapshot, localSnapshot, remote);
            for (const id of mergeRes.conflictedIds) {
              allConflictedIds.add(id);
            }
            baseSnapshot = remote;
            localSnapshot = mergeRes.merged;
            candidate = mergeRes.merged;
            expectedRev = latest.revision;
            lastRemote = remote;
            lastRemoteRev = latest.revision;
            hasLocalToPersist = mergeRes.hasLocalChangesToPersist;

            if (!hasLocalToPersist) {
              // Conflict resolved completely to remote: no IDB write needed, and we
              // still reconcile UI state below before advancing to any pending edit.
              revision = lastRemoteRev;
              lastPersisted = lastRemote;
              succeeded = true;
              break;
            }
          }
        }

        if (!succeeded) {
          // Exhausted retries: align baseline with the newest remote we actually read,
          // and reconcile UI state to `candidate` so stale conflicted items cannot be
          // re-saved under the newer revision.
          if (lastRemote !== null && lastRemoteRev !== null) {
            revision = lastRemoteRev;
            lastPersisted = lastRemote;
            if (candidate !== lastRemote) {
              skipSnapshot = candidate;
            }
          }
        } else if (allConflictedIds.size === 0) {
          exhaustedWarned = false;
        }

        const nextPendingRaw = pendingSnapshot;
        pendingSnapshot = null;
        let nextToProcess: T[] | null = null;
        let rebasedPending: T[] | null = null;

        if (candidate !== startingSnapshot) {
          if (
            nextPendingRaw !== null &&
            nextPendingRaw !== startingSnapshot &&
            nextPendingRaw !== candidate
          ) {
            const rebaseRes = mergeStateListsById(startingSnapshot, nextPendingRaw, candidate);
            for (const id of rebaseRes.conflictedIds) {
              allConflictedIds.add(id);
            }
            rebasedPending = rebaseRes.merged;
            if (rebasedPending !== candidate && rebasedPending !== lastPersisted) {
              nextToProcess = rebasedPending;
              skipSnapshot = null;
            }
          }
          opts.applyReconciledState(startingSnapshot, candidate, nextPendingRaw, rebasedPending);
        } else if (
          nextPendingRaw !== null &&
          nextPendingRaw !== startingSnapshot &&
          nextPendingRaw !== lastPersisted
        ) {
          nextToProcess = nextPendingRaw;
        }

        if (allConflictedIds.size > 0) {
          opts.onConflict(Array.from(allConflictedIds), persistedThisPass);
        } else if (!succeeded) {
          if (!exhaustedWarned) {
            exhaustedWarned = true;
            opts.onExhaustedConflicts();
          }
        } else if (candidate !== startingSnapshot) {
          opts.onMergedCleanly();
        }

        activeSnapshot = nextToProcess;
      } catch (err) {
        opts.onError(err);
        const nextPendingRaw = pendingSnapshot;
        pendingSnapshot = null;
        // Avoid spinning on the exact failing snapshot; only retry if a newer edit arrived.
        activeSnapshot =
          nextPendingRaw !== null && nextPendingRaw !== startingSnapshot ? nextPendingRaw : null;
      }
    }
  };

  const enqueue = (snapshot: T[]): Promise<void> => {
    if (snapshot === lastPersisted || snapshot === skipSnapshot) {
      return idlePromise;
    }
    skipSnapshot = null;
    if (draining) {
      pendingSnapshot = snapshot;
      return idlePromise;
    }
    draining = true;
    idlePromise = drain(snapshot).finally(() => {
      draining = false;
      if (pendingSnapshot !== null) {
        const next = pendingSnapshot;
        pendingSnapshot = null;
        if (next !== lastPersisted && next !== skipSnapshot) {
          void enqueue(next);
        }
      }
    });
    return idlePromise;
  };

  return {
    setBaseline(value, nextRevision) {
      lastPersisted = value;
      revision = nextRevision;
      exhaustedWarned = false;
      skipSnapshot = null;
      pendingSnapshot = null;
    },
    getRevision() {
      return revision;
    },
    getLastPersisted() {
      return lastPersisted;
    },
    enqueue,
    whenIdle() {
      return idlePromise;
    },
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
