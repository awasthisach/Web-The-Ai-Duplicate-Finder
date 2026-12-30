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

    // Reference-equality fast paths avoid JSON.stringify for untouched items.
    if (l === r) {
      if (r !== undefined) merged.push(r);
      continue;
    }
    if (l === b) {
      // localChanged is guaranteed false; keep remote regardless of whether remote changed.
      if (r !== undefined) merged.push(r);
      continue;
    }

    const bJson = b !== undefined ? JSON.stringify(b) : null;
    const lJson = l !== undefined ? JSON.stringify(l) : null;
    const rJson = r === b ? bJson : r !== undefined ? JSON.stringify(r) : null;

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
  /** Optional auth/session generation guard; changes invalidate in-flight merges. */
  getSessionGeneration?: () => number;
  /** Optional mount guard; false stops persistence continuations and UI updates. */
  isMounted?: () => boolean;
  /**
   * Optional session-aware UI reconciliation boundary. Applied ONLY to UI state
   * reconciliation (never to the 3-way persistence merge written to IndexedDB), so
   * stale Drive metadata from a prior session cannot reappear in a signed-out UI
   * while legitimate remote edits remain preserved in IndexedDB.
   */
  filterForUi?: (items: T[]) => T[];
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
  onExhaustedConflicts: (hasUnsavedLocalChanges: boolean, conflictedIds: string[]) => void;
  onError: (err: unknown) => void;
  maxAttempts?: number;
}

/**
 * Filters a persisted list for the current UI visibility policy without allocating
 * a new array when every item remains visible.
 */
export function filterItemsForUi<T extends { id: string }>(
  items: T[],
  opts: {
    isGoogleSessionActive: boolean;
    hideDemoItems: boolean;
    allowOfflineDriveItems?: boolean;
    isOfflinePinned?: (item: T) => boolean;
    demoIds: ReadonlySet<string>;
    isDriveItem: (item: T) => boolean;
  }
): T[] {
  if (opts.isGoogleSessionActive) return items;
  const filtered = items.filter(item => {
    if (opts.demoIds.has(item.id)) return !opts.hideDemoItems;
    if (opts.isDriveItem(item)) {
      return Boolean(opts.allowOfflineDriveItems && opts.isOfflinePinned?.(item));
    }
    return true;
  });
  return filtered.length === items.length ? items : filtered;
}

export interface ListPersistCoordinator<T extends { id: string }> {
  setBaseline(value: T[] | null, revision: number, visibleUiSnapshot?: T[] | null): void;
  getRevision(): number;
  getLastPersisted(): T[] | null;
  /** Invalidates any in-flight merge/save callbacks for the previous session or mount. */
  invalidate(): void;
  enqueue(snapshot: T[]): Promise<void>;
  whenIdle(): Promise<void>;
}

function sameItemRefs<T>(a: T[], b: T[]): boolean {
  if (a === b) return true;
  if (a.length !== b.length) return false;
  for (let i = 0; i < a.length; i++) {
    if (a[i] !== b[i] && JSON.stringify(a[i]) !== JSON.stringify(b[i])) return false;
  }
  return true;
}

/**
 * Serializes IndexedDB persistence for an ID-keyed list (`files` or `folders`) with
 * atomic revision checks, 3-way conflict merging, immediate UI state reconciliation
 * on conflict, coalesced rebasing for rapid edits during an in-flight merge, and
 * session/unmount invalidation so stale operations never resurrect Drive metadata
 * or mutate state after sign-out or unmount.
 */
export function createListPersistCoordinator<T extends { id: string }>(
  opts: ListPersistCoordinatorOptions<T>
): ListPersistCoordinator<T> {
  const maxAttempts = opts.maxAttempts ?? 3;
  let lastPersisted: T[] | null = null;
  let lastReconciledUi: T[] | null = null;
  let revision = 0;
  let exhaustedWarned = false;
  let skipSnapshot: T[] | null = null;
  let pendingSnapshot: T[] | null = null;
  let draining = false;
  let internalGeneration = 0;
  let activeDrainId = 0;
  let idlePromise: Promise<void> = Promise.resolve();

  const applyUiFilter = (items: T[]): T[] =>
    opts.filterForUi ? opts.filterForUi(items) : items;

  const isOpActive = (opInternalGen: number, opSessionGen: number): boolean =>
    internalGeneration === opInternalGen &&
    (!opts.isMounted || opts.isMounted()) &&
    (!opts.getSessionGeneration || opts.getSessionGeneration() === opSessionGen);

  const drain = async (
    initialSnapshot: T[],
    opInternalGen: number,
    opSessionGen: number
  ): Promise<void> => {
    let activeSnapshot: T[] | null = initialSnapshot;
    while (activeSnapshot !== null) {
      if (!isOpActive(opInternalGen, opSessionGen)) {
        return;
      }
      if (
        activeSnapshot === lastPersisted ||
        activeSnapshot === skipSnapshot ||
        activeSnapshot === lastReconciledUi
      ) {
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

      // When UI is a filtered projection of lastPersisted (e.g. signed-out view
      // hiding remote Drive metadata), compute the persistence candidate against
      // lastPersisted so subsequent local edits never wipe hidden remote records.
      if (lastReconciledUi !== null && lastPersisted !== null) {
        const projected = mergeStateListsById(lastReconciledUi, startingSnapshot, lastPersisted);
        localSnapshot = projected.merged;
        candidate = projected.merged;
        hasLocalToPersist = projected.hasLocalChangesToPersist;
      }

      try {
        for (let attempt = 0; attempt < maxAttempts; attempt++) {
          if (!isOpActive(opInternalGen, opSessionGen)) {
            return;
          }
          if (!hasLocalToPersist && lastRemote !== null && lastRemoteRev !== null) {
            revision = lastRemoteRev;
            lastPersisted = lastRemote;
            succeeded = true;
            break;
          }
          try {
            const nextRev = await opts.saveIfRevision(candidate, expectedRev);
            if (!isOpActive(opInternalGen, opSessionGen)) {
              // An already-started IDB transaction may have committed, which cannot be
              // cancelled; do not overwrite the newer session's baseline or mutate UI.
              return;
            }
            revision = nextRev;
            lastPersisted = candidate;
            persistedThisPass = true;
            succeeded = true;
            break;
          } catch (err) {
            if (!isOpActive(opInternalGen, opSessionGen)) {
              return;
            }
            if (!opts.isConflictError(err)) {
              throw err;
            }
            const latest = await opts.loadWithRevision();
            if (!isOpActive(opInternalGen, opSessionGen)) {
              return;
            }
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

        if (!isOpActive(opInternalGen, opSessionGen)) {
          return;
        }

        const hasUnsavedLocalChanges =
          !succeeded && (lastRemote !== null ? candidate !== lastRemote : hasLocalToPersist);

        if (!succeeded) {
          // Exhausted retries: align baseline with the newest remote we actually read,
          // and reconcile UI state to `uiCandidate` so stale conflicted items cannot be
          // re-saved under the newer revision. Skip auto-re-enqueue of `uiCandidate` to
          // avoid infinite retry loops, and explicitly notify the user if edits remain unsaved.
          if (lastRemote !== null && lastRemoteRev !== null) {
            revision = lastRemoteRev;
            lastPersisted = lastRemote;
          }
        } else if (allConflictedIds.size === 0) {
          exhaustedWarned = false;
        }

        // Session-aware UI reconciliation boundary: keep remote items in IndexedDB
        // (lastPersisted/candidate) while preventing filtered items from reappearing in UI.
        const uiCandidate = applyUiFilter(candidate);
        const uiFilteredOutItems = uiCandidate !== candidate;
        const hiddenIds = uiFilteredOutItems
          ? (() => {
              const visibleIds = new Set(uiCandidate.map(item => item.id));
              const hidden = new Set<string>();
              for (const item of candidate) {
                if (!visibleIds.has(item.id)) {
                  hidden.add(item.id);
                }
              }
              return hidden;
            })()
          : null;
        const uiMatchesStarting = sameItemRefs(uiCandidate, startingSnapshot);

        if (uiFilteredOutItems) {
          lastReconciledUi = uiMatchesStarting ? startingSnapshot : uiCandidate;
        } else if (succeeded) {
          lastReconciledUi = null;
        }

        if (!succeeded && lastRemote !== null && uiCandidate !== lastRemote) {
          skipSnapshot = uiMatchesStarting ? startingSnapshot : uiCandidate;
        }

        const nextPendingRaw = pendingSnapshot;
        pendingSnapshot = null;
        let nextToProcess: T[] | null = null;
        let rebasedPending: T[] | null = null;

        if (!uiMatchesStarting) {
          if (
            nextPendingRaw !== null &&
            nextPendingRaw !== startingSnapshot &&
            nextPendingRaw !== uiCandidate
          ) {
            const rebaseRes = mergeStateListsById(startingSnapshot, nextPendingRaw, uiCandidate);
            for (const id of rebaseRes.conflictedIds) {
              allConflictedIds.add(id);
            }
            rebasedPending = applyUiFilter(rebaseRes.merged);
            if (
              rebasedPending !== uiCandidate &&
              rebasedPending !== lastPersisted &&
              rebasedPending !== lastReconciledUi
            ) {
              nextToProcess = rebasedPending;
              skipSnapshot = null;
            }
          }
          opts.applyReconciledState(startingSnapshot, uiCandidate, nextPendingRaw, rebasedPending);
        } else if (
          nextPendingRaw !== null &&
          nextPendingRaw !== startingSnapshot &&
          nextPendingRaw !== lastPersisted &&
          nextPendingRaw !== lastReconciledUi
        ) {
          nextToProcess = nextPendingRaw;
        }

        const visibleConflictedIds =
          hiddenIds && allConflictedIds.size > 0
            ? Array.from(allConflictedIds).filter(id => !hiddenIds.has(id))
            : Array.from(allConflictedIds);

        if (!succeeded) {
          if (hasUnsavedLocalChanges || !exhaustedWarned) {
            exhaustedWarned = true;
            opts.onExhaustedConflicts(hasUnsavedLocalChanges, visibleConflictedIds);
          }
        } else if (visibleConflictedIds.length > 0) {
          opts.onConflict(visibleConflictedIds, persistedThisPass);
        } else if (!uiMatchesStarting) {
          opts.onMergedCleanly();
        }

        activeSnapshot = nextToProcess;
      } catch (err) {
        if (!isOpActive(opInternalGen, opSessionGen)) {
          return;
        }
        opts.onError(err);
        const nextPendingRaw = pendingSnapshot;
        pendingSnapshot = null;
        // Avoid spinning on the exact failing snapshot; only retry if a newer edit arrived.
        activeSnapshot =
          nextPendingRaw !== null && nextPendingRaw !== startingSnapshot ? nextPendingRaw : null;
      }
    }
  };

  const invalidate = (): void => {
    internalGeneration += 1;
    pendingSnapshot = null;
    skipSnapshot = null;
    // Keep lastReconciledUi paired with lastPersisted/revision until setBaseline replaces
    // both; otherwise an async auth-state invalidation (e.g. initAuth onAuthFailure)
    // between hydration setBaseline and enqueue would treat filtered-out Drive items
    // as deletions and overwrite appState['files'] / appState['folders'].
    exhaustedWarned = false;
    draining = false;
  };

  const enqueue = (snapshot: T[]): Promise<void> => {
    if (opts.isMounted && !opts.isMounted()) {
      return idlePromise;
    }
    if (
      snapshot === lastPersisted ||
      snapshot === skipSnapshot ||
      snapshot === lastReconciledUi
    ) {
      return idlePromise;
    }
    skipSnapshot = null;
    if (draining) {
      pendingSnapshot = snapshot;
      return idlePromise;
    }
    draining = true;
    const drainId = ++activeDrainId;
    const opInternalGen = internalGeneration;
    const opSessionGen = opts.getSessionGeneration ? opts.getSessionGeneration() : 0;
    const currentDrain = drain(snapshot, opInternalGen, opSessionGen).finally(() => {
      if (activeDrainId !== drainId) {
        return;
      }
      draining = false;
      if (pendingSnapshot !== null && isOpActive(opInternalGen, opSessionGen)) {
        const next = pendingSnapshot;
        pendingSnapshot = null;
        if (next !== lastPersisted && next !== skipSnapshot && next !== lastReconciledUi) {
          void enqueue(next);
        }
      }
    });
    idlePromise = currentDrain;
    return currentDrain;
  };

  return {
    setBaseline(value, nextRevision, visibleUiSnapshot) {
      lastPersisted = value;
      lastReconciledUi =
        value !== null &&
        visibleUiSnapshot !== undefined &&
        visibleUiSnapshot !== null &&
        visibleUiSnapshot !== value
          ? visibleUiSnapshot
          : null;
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
    invalidate,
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
